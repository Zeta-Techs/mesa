import assert from "node:assert/strict";
import test from "node:test";
import {
  buildRailQuotaItems,
  compactWalletCaption,
  shouldFetchRailQuotas,
} from "../src/rail-quota.ts";
import type { Gateway, GatewayBalanceDto, PlanQuotaDto, Profile } from "../src/types.ts";

function makePlan(overrides: Partial<PlanQuotaDto> = {}): PlanQuotaDto {
  return {
    gatewayId: "official:claude",
    gatewayName: "Claude",
    provider: "claude",
    planLevel: "Pro",
    ok: true,
    error: null,
    windows: [
      { window: "weekly", usedPercent: 12, resetsAt: 1_800_000_000_000, used: null, total: null },
      { window: "five_hour", usedPercent: 3, resetsAt: 1_799_000_000_000, used: null, total: null },
    ],
    resetCardsSupported: false,
    resetCards: { ok: false, fiveHour: 0, weekly: 0, general: 0 },
    queriedAt: 1_798_000_000_000,
    fromCache: false,
    consoleUrl: "",
    ...overrides,
  };
}

function makeWallet(overrides: Partial<GatewayBalanceDto> = {}): GatewayBalanceDto {
  return {
    gatewayId: "gw-1",
    gatewayName: "我的中转站",
    origin: "https://relay.example.com",
    account: "alice",
    kind: "newapi",
    ok: true,
    error: null,
    source: "wallet",
    unlimited: false,
    currency: "USD",
    remaining: 32,
    used: 18,
    total: 50,
    expiresAt: null,
    hasWalletToken: true,
    tokenRemaining: null,
    tokenUsed: null,
    tokenTotal: null,
    tokenUnlimited: false,
    tokenName: null,
    queriedAt: 1_798_000_000_000,
    fromCache: false,
    ...overrides,
  };
}

test("buildRailQuotaItems：按最紧窗口算剩余百分比与告警档，窗口按自然序排列，跳过失败行并去重同网关", () => {
  const items = buildRailQuotaItems({
    planRows: [
      makePlan({
        gatewayId: "official:agy",
        gatewayName: "Antigravity",
        provider: "agy",
        planLevel: "Google AI Pro",
        windows: [
          { window: "weekly", usedPercent: 8, resetsAt: null, used: null, total: null },
          { window: "five_hour", usedPercent: 1, resetsAt: null, used: null, total: null },
        ],
      }),
      makePlan({
        gatewayId: "official:claude",
        provider: "claude",
        windows: [{ window: "five_hour", usedPercent: 92, resetsAt: null, used: null, total: null }],
      }),
      makePlan({ gatewayId: "broken", ok: false }),
    ],
    walletRows: [
      // 与套餐同 gatewayId 时自动去重，不画双环
      makeWallet({ gatewayId: "official:claude" }),
      makeWallet({ gatewayId: "gw-a", gatewayName: "中转 A", origin: "https://a.example.com", account: "u1" }),
      // 同站同账户另一条网关合并进同一环
      makeWallet({ gatewayId: "gw-a2", gatewayName: "中转 A2", origin: "https://a.example.com", account: "u1" }),
    ],
  });

  assert.equal(items.length, 3);
  assert.equal(items[0].kind, "plan");
  if (items[0].kind === "plan") {
    assert.equal(items[0].remainPct, 92);
    assert.equal(items[0].caption, "92%");
    assert.equal(items[0].tone, "ok");
    assert.equal(items[0].level, "Pro");
    assert.deepEqual(items[0].windows.map((w) => w.window), ["five_hour", "weekly"]);
  }

  assert.equal(items[1].kind, "plan");
  if (items[1].kind === "plan") {
    assert.equal(items[1].remainPct, 8);
    assert.equal(items[1].tone, "danger");
  }

  assert.equal(items[2].kind, "wallet");
  if (items[2].kind === "wallet") {
    // 默认预付账户钱包（未设参考满额）：画整圈三色状态环，下方写紧凑余额 $32，不编造假百分比
    assert.equal(items[2].remainPct, 100);
    assert.equal(items[2].caption, "$32");
    assert.equal(items[2].tone, "ok");
    assert.equal(items[2].meter.mode, "balance");
  }
});

test("compactWalletCaption 与预付钱包参考满额：默认整圈纯余额，自设满额后切回真实百分比", () => {
  assert.equal(compactWalletCaption(4920.5, "CNY"), "¥4.9k");
  assert.equal(compactWalletCaption(12800, "CNY"), "¥13k");
  assert.equal(compactWalletCaption(32, "USD"), "$32");
  assert.equal(compactWalletCaption(8.5, "USD"), "$8.5");

  const items = buildRailQuotaItems({
    planRows: [],
    walletRows: [
      makeWallet({
        gatewayId: "gw-rich",
        currency: "CNY",
        remaining: 4920,
        used: 55080,
        total: 60000,
      }),
      makeWallet({
        gatewayId: "gw-mid",
        origin: "https://mid.example.com",
        currency: "CNY",
        remaining: 1000,
        used: 9000,
        total: 10000,
      }),
    ],
    walletBudgets: {
      "https://mid.example.com|alice": 2000,
    },
  });
  assert.equal(items.length, 2);
  assert.equal(items[0].kind, "wallet");
  if (items[0].kind === "wallet") {
    assert.equal(items[0].meter.mode, "balance");
    assert.equal(items[0].remainPct, 100);
    assert.equal(items[0].caption, "¥4.9k");
    assert.equal(items[0].tone, "ok");
  }
  assert.equal(items[1].kind, "wallet");
  if (items[1].kind === "wallet") {
    assert.equal(items[1].meter.mode, "budget");
    assert.equal(items[1].remainPct, 50);
    assert.equal(items[1].caption, "50%");
    assert.equal(items[1].tone, "ok");
  }
});

test("buildRailQuotaItems：遵守用量页隐藏/排序偏好与隐私遮罩", () => {
  const items = buildRailQuotaItems({
    planRows: [
      makePlan({ gatewayId: "p1", provider: "claude" }),
      makePlan({ gatewayId: "p2", provider: "codex" }),
      makePlan({ gatewayId: "p3", provider: "kimi" }),
    ],
    walletRows: [makeWallet({ gatewayId: "w1", remaining: 12, total: null, used: null })],
    planPrefs: { hiddenIds: ["p2"], orderIds: ["p3", "p1"] },
    walletPrefs: { hiddenIds: [], orderIds: [] },
    hideWallet: true,
  });

  assert.deepEqual(
    items.map((it) => it.key),
    ["plan:p3", "plan:p1", "wallet:https://relay.example.com:alice"],
  );
  const w = items[2];
  assert.equal(w.kind, "wallet");
  if (w.kind === "wallet") {
    assert.match(w.walletLabel, /•••/);
    assert.equal(w.caption, "充裕");
  }
});

test("shouldFetchRailQuotas：按本机配置与已装 CLI 按需探测", () => {
  const officialClaude = {
    id: "prof-1",
    agent: "claude-code",
    accountType: "official",
  } as unknown as Profile;
  const plainProfile = {
    id: "prof-2",
    agent: "gemini",
    accountType: "api",
  } as unknown as Profile;
  const walletGateway = {
    id: "gw-1",
    name: "Relay",
    slots: { openai: "https://api.zetatechs.com/v1" },
  } as unknown as Gateway;

  assert.deepEqual(shouldFetchRailQuotas([plainProfile], []), { plans: false, wallets: false });
  assert.deepEqual(shouldFetchRailQuotas([officialClaude], []), { plans: true, wallets: false });
  assert.deepEqual(shouldFetchRailQuotas([], [], [{ id: "agy", binaryPath: "/usr/local/bin/agy" }]), {
    plans: true,
    wallets: false,
  });
  assert.deepEqual(shouldFetchRailQuotas([], [walletGateway]), { plans: false, wallets: true });
});
