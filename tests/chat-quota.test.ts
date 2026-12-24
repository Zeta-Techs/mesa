import assert from "node:assert/strict";
import test from "node:test";
import {
  profileQuotaKind,
  quotaFilledTicks,
  QUOTA_TICKS,
  resolveChatQuotaView,
  walletRingRemainPct,
  withPushedQuota,
} from "../src/chat-quota.ts";
import type { Gateway, GatewayBalanceDto, PlanQuotaDto, Profile } from "../src/types.ts";

function makeProfile(overrides: Partial<Profile>): Profile {
  return {
    id: "p1",
    name: "测试连接",
    agent: "claude-code",
    accountType: "official",
    gatewayId: null,
    hasKey: false,
    noAuth: false,
    models: [],
    defaultModel: null,
    env: {},
    ...overrides,
  } as Profile;
}

function makePlanRow(overrides: Partial<PlanQuotaDto>): PlanQuotaDto {
  return {
    gatewayId: "official:claude-code",
    gatewayName: "官方账号",
    provider: "claude",
    planLevel: "Max",
    ok: true,
    error: null,
    windows: [
      { window: "five_hour", usedPercent: 12, resetsAt: null, used: null, total: null },
      { window: "weekly", usedPercent: 64, resetsAt: null, used: null, total: null },
    ],
    resetCardsSupported: false,
    resetCards: {
      ok: false,
      fiveHour: 0,
      weekly: 0,
      fiveHourExpiresAt: null,
      weeklyExpiresAt: null,
      lastFiveHourResetAt: null,
      lastWeekResetAt: null,
      error: null,
      general: 0,
      generalExpiresAt: null,
      generalApplicable: null,
    },
    queriedAt: 1700000000000,
    fromCache: false,
    consoleUrl: "",
    ...overrides,
  };
}

function makeWalletRow(overrides: Partial<GatewayBalanceDto>): GatewayBalanceDto {
  return {
    gatewayId: "gw-wallet",
    gatewayName: "Zeta",
    origin: "https://ent.zetatechs.com",
    account: "user1",
    kind: "newapi",
    ok: true,
    error: null,
    source: "wallet",
    unlimited: false,
    currency: "CNY",
    remaining: 50,
    used: 450,
    total: 500,
    expiresAt: null,
    hasWalletToken: true,
    tokenRemaining: null,
    tokenUsed: null,
    tokenTotal: null,
    tokenUnlimited: true,
    tokenName: null,
    queriedAt: 1700000000000,
    fromCache: false,
    ...overrides,
  };
}

test("withPushedQuota：对话里推来的额度只改这条连接变了的那一窗，没变就还是原来那份", () => {
  const profile = makeProfile({});
  const other = makePlanRow({ gatewayId: "official:codex", provider: "codex" });
  const rows = [other, makePlanRow({})];
  const pushed = (usedPercent: number, resetsAt: number | null = null) => [{ window: "five_hour", usedPercent, resetsAt, used: null, total: null }];
  const next = withPushedQuota(profile, rows, pushed(37, 60_000));
  assert.deepEqual(next[1].windows.map((w) => [w.usedPercent, w.resetsAt]), [[37, 60_000], [64, null]]);
  assert.equal(next[0], other);
  assert.equal(withPushedQuota(profile, rows, pushed(12)), rows);
  assert.equal(withPushedQuota(profile, rows, []), rows);
  assert.equal(withPushedQuota(null, rows, pushed(37)), rows);
});

test("resolveChatQuotaView：订阅按自然序保留 5h 与周双窗，并按最紧窗口定分档", () => {
  const profile = makeProfile({ id: "p-claude", agent: "claude-code", accountType: "official" });
  const view = resolveChatQuotaView(profile, [makePlanRow({})], []);
  assert.ok(view && view.kind === "plan");
  assert.equal(view.primary.window, "weekly");
  assert.deepEqual(
    view.windows.map((w) => [w.window, w.shortTag, w.remainPct]),
    [
      ["five_hour", "5h", 88],
      ["weekly", "7d", 36],
    ],
  );
  assert.equal(view.remainPct, 36);
  assert.equal(view.usedPct, 64);
  assert.equal(view.tone, "ok");

  const dangerView = resolveChatQuotaView(
    profile,
    [
      makePlanRow({
        windows: [
          { window: "weekly", usedPercent: 40, resetsAt: null, used: null, total: null },
          { window: "five_hour", usedPercent: 93.4, resetsAt: null, used: null, total: null },
        ],
      }),
    ],
    [],
  );
  assert.ok(dangerView && dangerView.kind === "plan");
  assert.equal(dangerView.primary.window, "five_hour");
  assert.equal(dangerView.windows[0].window, "five_hour");
  assert.equal(dangerView.windows[1].window, "weekly");
  assert.equal(dangerView.remainPct, 7);
  assert.equal(dangerView.tone, "danger");
});

test("resolveChatQuotaView：New API 优先匹配同站钱包余额且高余额不因历史占比误标红", () => {
  const profile = makeProfile({
    id: "p-gw",
    agent: "codex",
    accountType: "gateway",
    gatewayId: "gw-token-only",
    hasKey: true,
  });
  const gateways: Gateway[] = [
    {
      id: "gw-token-only",
      name: "Codex",
      slots: { openai: "https://ent.zetatechs.com/v1" },
    } as Gateway,
  ];
  // 当前网关返回的是 token 不限行，应回落到同站点的钱包行；剩 ¥4,917 时即便历史消耗 91% 也保持静默 ok
  const view = resolveChatQuotaView(
    profile,
    [],
    [
      makeWalletRow({ gatewayId: "gw-token-only", source: "token", unlimited: true, remaining: null, used: 100, total: null }),
      makeWalletRow({ gatewayId: "gw-main", source: "wallet", remaining: 4917.31, used: 48010.99, total: 52928.3 }),
    ],
    gateways,
  );
  assert.ok(view && view.kind === "wallet");
  assert.equal(view.row.source, "wallet");
  assert.equal(view.row.remaining, 4917.31);
  // 钱包 total = 剩余 + 历史花费，不是上限：底栏不画比例环
  assert.equal(view.ringUsedPct, null);
  assert.equal(view.tone, "ok");

  // 真剩 ¥5 时标红告警
  const lowView = resolveChatQuotaView(
    profile,
    [],
    [makeWalletRow({ gatewayId: "gw-token-only", source: "wallet", remaining: 5, used: 495, total: 500 })],
    gateways,
  );
  assert.ok(lowView && lowView.kind === "wallet");
  assert.equal(lowView.tone, "danger");
});

test("resolveChatQuotaView：只有限额密钥画已用环，不限额度不画", () => {
  const profile = makeProfile({ id: "p-key", agent: "codex", accountType: "gateway", gatewayId: "gw-key", hasKey: true });
  const limited = resolveChatQuotaView(
    profile,
    [],
    [makeWalletRow({ gatewayId: "gw-key", source: "token", unlimited: false, remaining: 30, used: 70, total: 100 })],
  );
  assert.ok(limited && limited.kind === "wallet");
  assert.equal(limited.ringUsedPct, 70);

  const unlimited = resolveChatQuotaView(
    profile,
    [],
    [makeWalletRow({ gatewayId: "gw-key", source: "token", unlimited: true, remaining: 30, used: 70, total: 100 })],
  );
  assert.ok(unlimited && unlimited.kind === "wallet");
  assert.equal(unlimited.ringUsedPct, null);
});

test("resolveChatQuotaView：无匹配或失败行返回 null 不占空位", () => {
  const profile = makeProfile({ id: "p-none", agent: "gemini", accountType: "official" });
  assert.equal(resolveChatQuotaView(profile, [makePlanRow({})], []), null);
  const failed = makePlanRow({ ok: false, windows: [] });
  assert.equal(
    resolveChatQuotaView(makeProfile({ agent: "claude-code", accountType: "official" }), [failed], []),
    null,
  );
});

test("profileQuotaKind：区分官方套餐、网关套餐与 New API 钱包", () => {
  const gateways: Gateway[] = [
    {
      id: "gw-zhipu",
      name: "智谱",
      slots: { anthropic: "https://open.bigmodel.cn/api/anthropic" },
    } as Gateway,
    {
      id: "gw-zeta",
      name: "Zeta",
      slots: { openai: "https://ent.zetatechs.com/v1" },
    } as Gateway,
  ];
  assert.equal(
    profileQuotaKind(makeProfile({ agent: "codex", accountType: "official" }), gateways),
    "plan",
  );
  assert.equal(
    profileQuotaKind(makeProfile({ accountType: "gateway", gatewayId: "gw-zhipu" }), gateways),
    "plan",
  );
  assert.equal(
    profileQuotaKind(makeProfile({ accountType: "gateway", gatewayId: "gw-zeta" }), gateways),
    "wallet",
  );
  assert.equal(
    profileQuotaKind(makeProfile({ agent: "gemini", accountType: "official" }), gateways),
    null,
  );
});

test("剩余刻度条：向下取整、有剩余至少亮一格、满格才全亮", () => {
  assert.equal(QUOTA_TICKS, 40);
  assert.equal(quotaFilledTicks(100), 40);
  assert.equal(quotaFilledTicks(99), 39);
  assert.equal(quotaFilledTicks(50), 20);
  assert.equal(quotaFilledTicks(1), 1);
  assert.equal(quotaFilledTicks(0), 0);
  assert.equal(quotaFilledTicks(-5), 0);
  assert.equal(quotaFilledTicks(150), 40);
  assert.equal(quotaFilledTicks(Number.NaN), 0);
});

test("walletRingRemainPct：限额密钥、不限额、账户钱包有/无总量均输出有效 0–100 剩余圆环比例", () => {
  const gwProfile = makeProfile({ id: "p-w", agent: "codex", accountType: "gateway", gatewayId: "gw-wallet", hasKey: true });

  const limited = resolveChatQuotaView(
    gwProfile,
    [],
    [makeWalletRow({ source: "token", unlimited: false, remaining: 30, used: 70, total: 100 })],
  );
  assert.ok(limited && limited.kind === "wallet");
  assert.equal(walletRingRemainPct(limited), 30);

  const unlimited = resolveChatQuotaView(
    gwProfile,
    [],
    [makeWalletRow({ source: "token", unlimited: true, remaining: null, used: 100, total: null })],
  );
  assert.ok(unlimited && unlimited.kind === "wallet");
  assert.equal(walletRingRemainPct(unlimited), 100);

  const walletWithTotal = resolveChatQuotaView(
    gwProfile,
    [],
    [makeWalletRow({ source: "wallet", currency: "USD", remaining: 9.2, used: 40.8, total: 50 })],
  );
  assert.ok(walletWithTotal && walletWithTotal.kind === "wallet");
  assert.equal(walletRingRemainPct(walletWithTotal), 18);

  const walletNoTotal = resolveChatQuotaView(
    gwProfile,
    [],
    [makeWalletRow({ source: "wallet", currency: "USD", remaining: 25, used: null, total: null })],
  );
  assert.ok(walletNoTotal && walletNoTotal.kind === "wallet");
  assert.equal(walletRingRemainPct(walletNoTotal), 50);

  const walletCnyHalf = resolveChatQuotaView(
    gwProfile,
    [],
    [makeWalletRow({ source: "wallet", currency: "CNY", remaining: 1000, used: null, total: null })],
  );
  assert.ok(walletCnyHalf && walletCnyHalf.kind === "wallet");
  assert.equal(walletRingRemainPct(walletCnyHalf), 50);

  const walletTinyPositive = resolveChatQuotaView(
    gwProfile,
    [],
    [makeWalletRow({ source: "wallet", currency: "USD", remaining: 0.2, used: 999.8, total: 1000 })],
  );
  assert.ok(walletTinyPositive && walletTinyPositive.kind === "wallet");
  assert.equal(walletRingRemainPct(walletTinyPositive), 1, "正余额至少亮 1%");

  const walletEmpty = resolveChatQuotaView(
    gwProfile,
    [],
    [makeWalletRow({ source: "wallet", currency: "USD", remaining: 0, used: 50, total: 50 })],
  );
  assert.ok(walletEmpty && walletEmpty.kind === "wallet");
  assert.equal(walletRingRemainPct(walletEmpty), 0);
});
