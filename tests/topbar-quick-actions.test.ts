import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_TOPBAR_QUICK_ACTIONS,
  getTopbarQuickActionsSnapshot,
  isDefaultTopbarQuickActions,
  moveTopbarQuickAction,
  nextQuickThemeToggle,
  normalizeTopbarQuickActions,
  resetTopbarQuickActions,
  setTopbarQuickActions,
  subscribeTopbarQuickActions,
  toggleTopbarQuickAction,
  TOPBAR_QUICK_ACTIONS_KEY,
} from "../src/topbar-quick-actions.ts";

test("顶栏快捷操作规范化：缺省与损坏数据回默认 3 项，显式空数组保留极简，去重且滤掉未知项", () => {
  assert.deepEqual(normalizeTopbarQuickActions(undefined), DEFAULT_TOPBAR_QUICK_ACTIONS);
  assert.deepEqual(normalizeTopbarQuickActions(null), DEFAULT_TOPBAR_QUICK_ACTIONS);
  assert.deepEqual(normalizeTopbarQuickActions("bad"), DEFAULT_TOPBAR_QUICK_ACTIONS);
  assert.deepEqual(normalizeTopbarQuickActions([]), []);
  assert.deepEqual(
    normalizeTopbarQuickActions(["theme", "phone", "bogus", "theme", "chrome"]),
    ["theme", "phone", "chrome"],
  );
});

test("开关与排序：关闭移除、开启追加到末尾，左右移动越界不变", () => {
  const afterAdd = toggleTopbarQuickAction(DEFAULT_TOPBAR_QUICK_ACTIONS, "theme");
  assert.deepEqual(afterAdd, ["phone", "assistant", "palette", "theme"]);

  const afterRemove = toggleTopbarQuickAction(afterAdd, "palette");
  assert.deepEqual(afterRemove, ["phone", "assistant", "theme"]);

  assert.deepEqual(moveTopbarQuickAction(afterRemove, "theme", -1), [
    "phone",
    "theme",
    "assistant",
  ]);
  assert.deepEqual(moveTopbarQuickAction(afterRemove, "phone", -1), afterRemove);
  assert.deepEqual(moveTopbarQuickAction(afterRemove, "theme", 1), afterRemove);

  assert.equal(isDefaultTopbarQuickActions(DEFAULT_TOPBAR_QUICK_ACTIONS), true);
  assert.equal(isDefaultTopbarQuickActions(["assistant", "phone", "palette"]), false);
});

test("一键深浅切换：内置主题切同名深浅对，自定义主题回落默认灰蓝对", () => {
  assert.deepEqual(nextQuickThemeToggle("neutral"), {
    theme: "neutral-light",
    toLight: true,
    customFallback: false,
  });
  assert.deepEqual(nextQuickThemeToggle("neutral-light"), {
    theme: "neutral",
    toLight: false,
    customFallback: false,
  });
  assert.deepEqual(nextQuickThemeToggle("custom"), {
    theme: "neutral-light",
    toLight: true,
    customFallback: true,
  });
  assert.deepEqual(nextQuickThemeToggle("custom-light"), {
    theme: "neutral",
    toLight: false,
    customFallback: true,
  });
});

test("本地存储同步快照：写入、订阅通知、全关与恢复默认闭环", () => {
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
    let notified = 0;
    const unsub = subscribeTopbarQuickActions(() => {
      notified += 1;
    });

    resetTopbarQuickActions();
    assert.deepEqual(getTopbarQuickActionsSnapshot(), DEFAULT_TOPBAR_QUICK_ACTIONS);

    setTopbarQuickActions(["prompts", "phone"]);
    assert.deepEqual(getTopbarQuickActionsSnapshot(), ["prompts", "phone"]);
    assert.equal(bag.get(TOPBAR_QUICK_ACTIONS_KEY), JSON.stringify(["prompts", "phone"]));
    assert.ok(notified >= 2);

    setTopbarQuickActions([]);
    assert.deepEqual(getTopbarQuickActionsSnapshot(), []);

    resetTopbarQuickActions();
    assert.deepEqual(getTopbarQuickActionsSnapshot(), DEFAULT_TOPBAR_QUICK_ACTIONS);
    unsub();
  } finally {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: prevStorage,
    });
  }
});
