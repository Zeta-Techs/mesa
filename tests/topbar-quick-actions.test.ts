import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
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

test("顶栏快捷操作规范化：缺省与损坏数据回默认 2 项，显式空数组保留极简，去重且滤掉未知项", () => {
  assert.deepEqual(normalizeTopbarQuickActions(undefined), DEFAULT_TOPBAR_QUICK_ACTIONS);
  assert.deepEqual(normalizeTopbarQuickActions(null), DEFAULT_TOPBAR_QUICK_ACTIONS);
  assert.deepEqual(normalizeTopbarQuickActions("bad"), DEFAULT_TOPBAR_QUICK_ACTIONS);
  assert.deepEqual(normalizeTopbarQuickActions([]), []);
  assert.deepEqual(
    normalizeTopbarQuickActions(["theme", "themes", "phone", "bogus", "theme", "chrome"]),
    ["theme", "themes", "phone", "chrome"],
  );
});

test("开关与排序：关闭移除、开启追加到末尾，左右移动越界不变", () => {
  const afterAdd = toggleTopbarQuickAction(DEFAULT_TOPBAR_QUICK_ACTIONS, "theme");
  assert.deepEqual(afterAdd, ["phone", "palette", "theme"]);

  const afterRemove = toggleTopbarQuickAction(afterAdd, "palette");
  assert.deepEqual(afterRemove, ["phone", "theme"]);

  assert.deepEqual(moveTopbarQuickAction(afterRemove, "theme", -1), [
    "theme",
    "phone",
  ]);
  assert.deepEqual(moveTopbarQuickAction(afterRemove, "phone", -1), afterRemove);
  assert.deepEqual(moveTopbarQuickAction(afterRemove, "theme", 1), afterRemove);

  assert.equal(isDefaultTopbarQuickActions(DEFAULT_TOPBAR_QUICK_ACTIONS), true);
  assert.equal(isDefaultTopbarQuickActions(["palette", "phone"]), false);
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

const uiBundle = await build({
  stdin: {
    contents: `
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';
      export { default as TopbarQuickActions, topbarQuickActionIcon } from './src/components/TopbarQuickActions';
      export { setTopbarQuickActions, resetTopbarQuickActions } from './src/topbar-quick-actions';
      export { useAppStore } from './src/store';
      export { subscribeToasts } from './src/toast';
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
  loader: { ".css": "text", ".png": "dataurl", ".svg": "empty" },
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  plugins: [
    {
      name: "raw-css",
      setup(b) {
        b.onResolve({ filter: /\.css\?raw$/ }, (args) => ({
          path: args.path.replace(/\?raw$/, ""),
          namespace: "raw-css-stub",
        }));
        b.onLoad({ filter: /.*/, namespace: "raw-css-stub" }, () => ({
          contents: "export default '';",
          loader: "js",
        }));
      },
    },
  ],
});

function loadUiMod() {
  const req = createRequire(import.meta.url);
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", uiBundle.outputFiles[0].text)(req, mod, mod.exports);
  return mod.exports;
}

test("命令面板图标：Mac 用 ⌘，其他平台不用 ⌘", () => {
  const { topbarQuickActionIcon } = loadUiMod();
  const icon = (isMac: boolean) =>
    topbarQuickActionIcon("palette", { light: false, chromeHidden: false, isMac }).displayName;
  assert.equal(icon(true), "Command");
  assert.equal(icon(false), "SquareSlash");
});

test("TopbarQuickActions UI：「切换主题」弹层列出 14 套内置主题与我的配色，点击即时生效且不弹多余通知", async () => {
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
  dom.window.matchMedia = (() => ({
    matches: true,
    media: "(prefers-color-scheme: dark)",
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof dom.window.matchMedia;

  const {
    createElement,
    act,
    createRoot,
    TopbarQuickActions,
    setTopbarQuickActions,
    resetTopbarQuickActions,
    useAppStore,
    subscribeToasts,
  } = loadUiMod();

  const patches: Array<Record<string, unknown>> = [];
  const emittedToasts: string[] = [];
  const offToast = subscribeToasts((n: { message: string }) => emittedToasts.push(n.message));

  useAppStore.setState({
    settings: {
      theme: "neutral",
      themeFollowSystem: true,
      customThemes: [
        { id: "c1", name: "青瓷", rail: "#1f2937", canvas: "#111827", accent: "#38bdf8" },
      ],
      customThemeCardId: "",
    },
    updateSettings: async (patch: Record<string, unknown>) => {
      patches.push(patch);
      useAppStore.setState((s: { settings: Record<string, unknown> }) => ({
        settings: { ...s.settings, ...patch },
      }));
    },
  });

  setTopbarQuickActions(["theme", "themes"]);

  const doc = dom.window.document;
  const rootEl = doc.getElementById("root")!;
  const root = createRoot(rootEl);

  try {
    await act(async () => {
      root.render(
        createElement(TopbarQuickActions, {
          paletteComboLabel: "⌘K",
          assistantComboLabel: "⌘J",
          hideChromeComboLabel: "",
          onOpenPalette: () => {},
          onOpenSettingsAppearance: () => {},
        }),
      );
    });

    const btn = doc.querySelector<HTMLButtonElement>('[data-topbar-action="themes"]');
    assert.ok(btn, "开启后顶栏应出现「切换主题」纯图标按钮");
    await act(async () => {
      btn.click();
    });

    const dialog = doc.querySelector<HTMLElement>('[role="dialog"][aria-label="切换主题"]');
    assert.ok(dialog, "点开应弹出主题选择浮层");
    assert.equal(dialog.querySelectorAll("[data-theme-option]").length, 14, "应列出全部 14 套内置主题");
    assert.ok(dialog.querySelector('[data-custom-theme-option="c1"]'), "应列出「我的配色」色卡");

    // 1) 在「跟随系统（深色）」状态下直接点选浅色主题：切过去并自动关掉跟随系统，弹层不关闭方便继续试色
    const lightOpt = dialog.querySelector<HTMLButtonElement>('[data-theme-option="terracotta-light"]')!;
    await act(async () => {
      lightOpt.click();
    });
    assert.deepEqual(patches[0], {
      theme: "terracotta-light",
      customThemeCardId: "",
      themeFollowSystem: false,
    });
    assert.ok(doc.querySelector('[role="dialog"][aria-label="切换主题"]'), "选完主题保持弹层打开以便连续试色");

    // 2) 点选自定义色卡「青瓷」
    const customOpt = doc.querySelector<HTMLButtonElement>('[data-custom-theme-option="c1"]')!;
    await act(async () => {
      customOpt.click();
    });
    assert.equal(patches[1]?.customThemeCardId, "c1");
    assert.equal(useAppStore.getState().settings.themeFollowSystem, false, "上一步已退出跟随，选色卡不会重新打开它");

    // 3) 按 Esc 关闭浮层，全程零多余 toast
    await act(async () => {
      doc.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(doc.querySelector('[role="dialog"][aria-label="切换主题"]'), null);
    assert.deepEqual(emittedToasts, [], "切换主题不应弹多余右下角提示");

    await act(async () => {
      root.unmount();
    });
  } finally {
    offToast();
    resetTopbarQuickActions();
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
});
