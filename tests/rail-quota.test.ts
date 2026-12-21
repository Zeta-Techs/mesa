import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import {
  buildRailQuotaItems,
  compactWalletCaption,
  getRailQuotaStyleSnapshot,
  normalizeRailQuotaStyle,
  pickPrimaryRailQuotaItem,
  railQuotaScrollMask,
  setRailQuotaStyle,
  shouldFetchRailQuotas,
  sortRailQuotaItemsForOverview,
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

test("pickPrimaryRailQuotaItem 与 sortRailQuotaItemsForOverview：告急/偏紧优先，全健康保留原序", () => {
  const items = buildRailQuotaItems({
    planRows: [
      makePlan({
        gatewayId: "official:claude",
        provider: "claude",
        windows: [{ window: "five_hour", usedPercent: 10, resetsAt: null, used: null, total: null }],
      }),
      makePlan({
        gatewayId: "official:kimi",
        gatewayName: "Kimi",
        provider: "kimi",
        windows: [{ window: "five_hour", usedPercent: 82, resetsAt: null, used: null, total: null }],
      }),
      makePlan({
        gatewayId: "official:codex",
        gatewayName: "Codex",
        provider: "codex",
        windows: [{ window: "five_hour", usedPercent: 95, resetsAt: null, used: null, total: null }],
      }),
    ],
    walletRows: [],
  });
  assert.equal(pickPrimaryRailQuotaItem(items)?.key, "plan:official:codex", "danger 优先于 warn 与 ok");
  assert.deepEqual(
    sortRailQuotaItemsForOverview(items).map((x) => x.key),
    ["plan:official:codex", "plan:official:kimi", "plan:official:claude"],
  );

  const healthy = buildRailQuotaItems({
    planRows: [
      makePlan({
        gatewayId: "official:claude",
        provider: "claude",
        windows: [{ window: "five_hour", usedPercent: 20, resetsAt: null, used: null, total: null }],
      }),
      makePlan({
        gatewayId: "official:codex",
        gatewayName: "Codex",
        provider: "codex",
        windows: [{ window: "five_hour", usedPercent: 40, resetsAt: null, used: null, total: null }],
      }),
    ],
    walletRows: [],
  });
  assert.equal(pickPrimaryRailQuotaItem(healthy)?.key, "plan:official:claude", "全健康时保持首位稳定");
});

test("railQuotaStyle 偏好归一化、持久化与多环溢出渐隐遮罩", () => {
  assert.equal(normalizeRailQuotaStyle(undefined), "multi");
  assert.equal(normalizeRailQuotaStyle("weird"), "multi");
  assert.equal(normalizeRailQuotaStyle("multi"), "multi");
  assert.equal(normalizeRailQuotaStyle("single"), "single");

  assert.equal(railQuotaScrollMask(false, false, "x"), undefined);
  assert.match(railQuotaScrollMask(false, true, "x") ?? "", /to right.*transparent\)$/);
  assert.match(railQuotaScrollMask(true, false, "y") ?? "", /to bottom.*transparent/);
  assert.match(railQuotaScrollMask(true, true, "x") ?? "", /calc\(100% - 16px\)/);

  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    },
  });
  try {
    setRailQuotaStyle("multi");
    assert.equal(getRailQuotaStyleSnapshot(), "multi");
    assert.equal(store.get("ccode.railQuotaStyle"), "multi");
    setRailQuotaStyle("single");
    assert.equal(getRailQuotaStyleSnapshot(), "single");
    assert.equal(store.get("ccode.railQuotaStyle"), "single");
  } finally {
    setRailQuotaStyle("multi");
    if (prevStorage) Object.defineProperty(globalThis, "localStorage", prevStorage);
    else delete (globalThis as Record<string, unknown>).localStorage;
  }
});

const uiBundle = await build({
  stdin: {
    contents: `
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';
      export { default as RailQuotaStrip } from './src/components/RailQuotaStrip';
      export { setRailQuotaStyle } from './src/rail-quota';
      export { useAppStore } from './src/store';
    `,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  define: { "import.meta.env.DEV": "false" },
  loader: { ".css": "empty", ".png": "dataurl", ".svg": "empty" },
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
});

function loadUiMod() {
  const req = createRequire(import.meta.url);
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", uiBundle.outputFiles[0].text)(req, mod, mod.exports);
  return mod.exports;
}

test("RailQuotaStrip UI：支持全部圆环（multi）与极简单环（single）双样式实时切换及浮层互斥", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  const { createElement, act, createRoot, RailQuotaStrip, setRailQuotaStyle: setBundledStyle, useAppStore } = loadUiMod();
  useAppStore.setState({
    profiles: [],
    gateways: [],
    agents: [],
    planQuotaRows: [makePlan()],
    walletBalanceRows: [makeWallet()],
  });
  setBundledStyle("multi");

  const doc = dom.window.document;
  const rootEl = doc.getElementById("root")!;
  const root = createRoot(rootEl);
  let onOpenCalls = 0;

  try {
    // 1) 默认「全部圆环」模式（multi）+ suppressPopover=true：展示全部 2 颗品牌圆环，悬停不抢弹
    await act(async () => {
      root.render(
        createElement(RailQuotaStrip, {
          collapsed: false,
          inline: true,
          suppressPopover: true,
          onOpenPopover: () => {
            onOpenCalls += 1;
          },
        }),
      );
    });
    const strip = doc.querySelector<HTMLElement>("[data-rail-quota-strip]");
    assert.ok(strip);
    assert.equal(strip.getAttribute("data-rail-quota-inline"), "1");
    assert.equal(strip.getAttribute("data-rail-quota-style"), "multi");
    assert.equal(
      doc.querySelectorAll("[data-rail-quota-item]").length,
      2,
      "全部圆环模式下应并排渲染全部 2 颗品牌圆环",
    );
    const claudeRing = doc.querySelector<HTMLButtonElement>('[data-rail-quota-item="plan:official:claude"]')!;
    assert.ok(claudeRing);
    assert.equal(claudeRing.getAttribute("data-rail-quota-tone"), "ok");
    assert.equal(claudeRing.textContent?.trim(), "", "全部圆环模式底栏不显示百分比文字");
    await act(async () => {
      claudeRing.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 150));
    });
    assert.equal(doc.querySelector('[role="dialog"][aria-label="Claude用量详情"]'), null, "设置菜单开着时悬停圆环不应抢弹详情卡");

    // 2) 点击单颗品牌圆环：触发 onOpenPopover 并打开该家详情卡；通过顶栏切换钮切到「极简单环」
    await act(async () => {
      claudeRing.click();
    });
    assert.equal(onOpenCalls, 1);
    await act(async () => {
      root.render(
        createElement(RailQuotaStrip, {
          collapsed: false,
          inline: true,
          suppressPopover: false,
          onOpenPopover: () => {
            onOpenCalls += 1;
          },
        }),
      );
    });
    const singleDetailDialog = doc.querySelector('[role="dialog"][aria-label="Claude用量详情"]');
    assert.ok(singleDetailDialog, "全部圆环模式下点击圆环应直接弹出对应厂商详情卡");
    const toggleBtn = singleDetailDialog.querySelector<HTMLButtonElement>('[data-rail-quota-style-toggle="1"]')!;
    assert.ok(toggleBtn, "详情卡顶栏应提供样式一键切换钮");
    await act(async () => {
      toggleBtn.click();
    });

    // 3) 已切至「极简单环」（single）：底栏只留 1 颗纯净空心哨兵环，点击弹出「各家用量总览」并支持手风琴展开
    assert.equal(strip.getAttribute("data-rail-quota-style"), "single");
    const hollowRings = doc.querySelectorAll<HTMLButtonElement>('[data-rail-quota-hollow="1"]');
    assert.equal(hollowRings.length, 1, "极简单环模式下只渲染 1 颗空心哨兵环");
    await act(async () => {
      hollowRings[0].click();
    });
    const overviewDialog = doc.querySelector('[role="dialog"][aria-label="各家用量总览"]');
    assert.ok(overviewDialog, "极简单环点击应弹出各家用量总览卡");
    assert.equal(overviewDialog.querySelectorAll("[data-rail-quota-overview-row]").length, 2, "总览卡列出全部 2 家");

    const firstRowBtn = overviewDialog.querySelector<HTMLButtonElement>('[data-rail-quota-overview-row="plan:official:claude"] button')!;
    await act(async () => {
      firstRowBtn.click();
    });
    assert.equal(firstRowBtn.getAttribute("aria-expanded"), "true");

    // 4) 设置菜单再次打开（suppressPopover 变 true）：已打开的总览卡立即收起
    await act(async () => {
      root.render(
        createElement(RailQuotaStrip, {
          collapsed: false,
          inline: true,
          suppressPopover: true,
        }),
      );
    });
    assert.equal(doc.querySelector('[role="dialog"][aria-label="各家用量总览"]'), null, "外部互斥打开时应立即收起总览卡");

    await act(async () => {
      root.unmount();
    });
  } finally {
    setBundledStyle("multi");
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
});

test("RailQuotaStrip UI：warn 档主余额保持 text-l1，仅刻度与剩余百分比使用 warn 语义色；danger 档主余额标红", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  const { createElement, act, createRoot, RailQuotaStrip, setRailQuotaStyle: setBundledStyle, useAppStore } = loadUiMod();
  const doc = dom.window.document;
  const root = createRoot(doc.getElementById("root")!);
  setBundledStyle("single");

  try {
    useAppStore.setState({
      profiles: [],
      gateways: [],
      agents: [],
      planQuotaRows: [],
      walletBalanceRows: [
        makeWallet({
          gatewayId: "gw-warn",
          gatewayName: "Zeta",
          source: "token",
          currency: "CNY",
          remaining: 342.02,
          used: 1318.18,
          total: 1660.2,
        }),
      ],
    });
    await act(async () => {
      root.render(createElement(RailQuotaStrip, { collapsed: false, inline: true }));
    });
    const hollowBtn = doc.querySelector<HTMLButtonElement>('[data-rail-quota-hollow="1"]')!;
    assert.ok(hollowBtn);
    await act(async () => {
      hollowBtn.click();
    });
    const warnDialog = doc.querySelector('[role="dialog"][aria-label="Zeta用量详情"]')!;
    assert.ok(warnDialog);
    const warnAmount = [...warnDialog.querySelectorAll("span")].find((el) => el.textContent === "¥342.02")!;
    assert.ok(warnAmount.className.includes("text-l1"), "warn 档主余额应保持 text-l1");
    assert.ok(!warnAmount.className.includes("text-warn-text") && !warnAmount.className.includes("text-caution-text"));
    const warnPct = [...warnDialog.querySelectorAll("span")].find((el) => el.textContent === "剩余 21%")!;
    assert.ok(warnPct.className.includes("text-warn-text"), "warn 档剩余百分比应使用 text-warn-text");
    assert.ok(warnDialog.querySelector(".bg-warn-meter"), "warn 档刻度条应使用 bg-warn-meter");

    await act(async () => {
      useAppStore.setState({
        walletBalanceRows: [
          makeWallet({
            gatewayId: "gw-warn",
            gatewayName: "Zeta",
            source: "token",
            currency: "CNY",
            remaining: 100,
            used: 1560.2,
            total: 1660.2,
          }),
        ],
      });
    });
    const dangerAmount = [...warnDialog.querySelectorAll("span")].find((el) => el.textContent === "¥100.00")!;
    assert.ok(dangerAmount.className.includes("text-err-text"), "danger 档主余额应使用 text-err-text");

    await act(async () => {
      root.unmount();
    });
  } finally {
    setBundledStyle("multi");
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
});
