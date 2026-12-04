import assert from "node:assert/strict";
import test from "node:test";
import {
  getWalletBudgetsSnapshot,
  normalizeWalletBudgets,
  parseWalletBudgetInput,
  resolveWalletMeter,
  setWalletBudget,
  subscribeWalletBudgets,
  WALLET_BUDGETS_KEY,
  walletBudgetKey,
} from "../src/wallet-budget.ts";

test("walletBudgetKey 与 parseWalletBudgetInput：规范化账户键并清洗用户输入", () => {
  assert.equal(
    walletBudgetKey({ origin: "https://API.ZetaTechs.com/", account: " Alice " }),
    "https://api.zetatechs.com|alice",
  );
  assert.equal(walletBudgetKey({ origin: "https://a.example.com", account: null }), "https://a.example.com|");

  assert.equal(parseWalletBudgetInput("5000"), 5000);
  assert.equal(parseWalletBudgetInput(" ¥5,000.5 "), 5000.5);
  assert.equal(parseWalletBudgetInput("$100"), 100);
  assert.equal(parseWalletBudgetInput(""), null);
  assert.equal(parseWalletBudgetInput("0"), null);
  assert.equal(parseWalletBudgetInput("-20"), null);
  assert.equal(parseWalletBudgetInput("abc"), null);

  assert.deepEqual(normalizeWalletBudgets({ a: 2000, b: -1, c: "bad", d: 12.345 }), {
    a: 2000,
    d: 12.35,
  });
});

test("resolveWalletMeter：默认预付钱包走纯余额三色状态不造假百分比，自设满额后按比例算分档，限额密钥走真实上限", () => {
  // 默认预付账户钱包（未设满额）：不造百分比，按绝对余额判充裕/偏低/告急
  const rich = resolveWalletMeter({
    row: { source: "wallet", unlimited: false, currency: "CNY", remaining: 4920 },
    budget: null,
    ringUsedPct: null,
  });
  assert.deepEqual(rich, {
    mode: "balance",
    remainPct: null,
    tone: "ok",
    budget: null,
    statusWord: "充裕",
  });

  const warn = resolveWalletMeter({
    row: { source: "wallet", unlimited: false, currency: "CNY", remaining: 35 },
    budget: null,
    ringUsedPct: null,
  });
  assert.equal(warn.mode, "balance");
  assert.equal(warn.tone, "warn");
  if (warn.mode === "balance") assert.equal(warn.statusWord, "偏低");

  const danger = resolveWalletMeter({
    row: { source: "wallet", unlimited: false, currency: "USD", remaining: 1.5 },
    budget: null,
    ringUsedPct: null,
  });
  assert.equal(danger.mode, "balance");
  assert.equal(danger.tone, "danger");
  if (danger.mode === "balance") assert.equal(danger.statusWord, "告急");

  // 用户自设参考满额 ¥5000：余额 ÷ 满额，<=20% 黄，<=5% 红
  const budgetedOk = resolveWalletMeter({
    row: { source: "wallet", unlimited: false, currency: "CNY", remaining: 4900 },
    budget: 5000,
    ringUsedPct: null,
  });
  assert.deepEqual(budgetedOk, { mode: "budget", remainPct: 98, tone: "ok", budget: 5000 });

  const budgetedWarn = resolveWalletMeter({
    row: { source: "wallet", unlimited: false, currency: "CNY", remaining: 800 },
    budget: 5000,
    ringUsedPct: null,
  });
  assert.deepEqual(budgetedWarn, { mode: "budget", remainPct: 16, tone: "warn", budget: 5000 });

  const budgetedDanger = resolveWalletMeter({
    row: { source: "wallet", unlimited: false, currency: "CNY", remaining: 200 },
    budget: 5000,
    ringUsedPct: null,
  });
  assert.deepEqual(budgetedDanger, { mode: "budget", remainPct: 4, tone: "danger", budget: 5000 });

  // 单把限额密钥：忽略预算，始终按网关真实上限画比例（沿用 quotaBarLevel 分档）
  const capped = resolveWalletMeter({
    row: { source: "token", unlimited: false, currency: "USD", remaining: 30 },
    budget: 5000,
    ringUsedPct: 70,
  });
  assert.deepEqual(capped, { mode: "ratio", remainPct: 30, tone: "warn", budget: null });

  const cappedOk = resolveWalletMeter({
    row: { source: "token", unlimited: false, currency: "USD", remaining: 60 },
    budget: 5000,
    ringUsedPct: 40,
  });
  assert.deepEqual(cappedOk, { mode: "ratio", remainPct: 60, tone: "ok", budget: null });

  // 不限额
  const unl = resolveWalletMeter({
    row: { source: "token", unlimited: true, currency: "USD", remaining: null },
    budget: null,
    ringUsedPct: null,
  });
  assert.deepEqual(unl, { mode: "unlimited", remainPct: 100, tone: "ok", budget: null });
});

test("本地存储同步快照：按钱包账户保存、修改、清空参考满额并触发订阅", () => {
  const bag = new Map<string, string>();
  const prevStorage = globalThis.localStorage;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => bag.get(k) ?? null,
      setItem: (k: string, v: string) => {
        bag.set(k, v);
      },
      removeItem: (k: string) => {
        bag.delete(k);
      },
    },
  });
  try {
    let calls = 0;
    const unsub = subscribeWalletBudgets(() => {
      calls += 1;
    });
    setWalletBudget("https://api.zetatechs.com|alice", 5000);
    assert.deepEqual(getWalletBudgetsSnapshot(), { "https://api.zetatechs.com|alice": 5000 });
    assert.ok(bag.get(WALLET_BUDGETS_KEY)?.includes("5000"));

    setWalletBudget("https://api.zetatechs.com|alice", null);
    assert.deepEqual(getWalletBudgetsSnapshot(), {});
    assert.equal(bag.has(WALLET_BUDGETS_KEY), false);
    assert.equal(calls, 2);
    unsub();
  } finally {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: prevStorage,
    });
  }
});
