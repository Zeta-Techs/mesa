import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import {
  chatGreeting,
  resolveChatCwd,
  starterContextFor,
} from "../src/chat-empty-start.ts";

test("~ 与空目录展开成家目录", () => {
  assert.equal(resolveChatCwd("~", "/Users/u"), "/Users/u");
  assert.equal(resolveChatCwd("", "/Users/u"), "/Users/u");
  assert.equal(resolveChatCwd("~/x", "/Users/u/"), "/Users/u/x");
  assert.equal(resolveChatCwd("/proj/a", "/Users/u"), "/proj/a");
});

test("目录类型识别：登记项目按工作方式，家目录 / 随手聊 / 未登记归 general", () => {
  const projects = [
    { path: "/proj/r", workMode: "research" },
    { path: "/proj/c", workMode: "coding" },
  ];
  assert.equal(starterContextFor("/proj/r", projects), "research");
  assert.equal(starterContextFor("/proj/c/", projects), "coding");
  assert.equal(starterContextFor("/Users/u", projects), "general");
  assert.equal(starterContextFor("/Users/u/ccode/scratch", projects), "general");
});

test("问候按时段", () => {
  assert.equal(chatGreeting(8), "早上好");
  assert.equal(chatGreeting(12), "中午好");
  assert.equal(chatGreeting(15), "下午好");
  assert.equal(chatGreeting(20), "晚上好");
  assert.equal(chatGreeting(2), "夜深了");
});

const uiBundle = await build({
  stdin: {
    contents: `
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';
      export { default as ChatEmptyStart } from './src/components/ChatEmptyStart';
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
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
});

function loadUiMod() {
  const req = createRequire(import.meta.url);
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", uiBundle.outputFiles[0].text)(req, mod, mod.exports);
  return mod.exports;
}

test("ChatEmptyStart UI：新会话下方彻底干净不渲染起手胶囊，仅恢复占位标签保留接回提示", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  const { createElement, act, createRoot, ChatEmptyStart } = loadUiMod();
  const rootEl = dom.window.document.getElementById("root")!;
  const root = createRoot(rootEl);

  try {
    // 1) 普通新会话：整排起手提示 / 接着做 / 请几家研讨都不再出现
    await act(async () => {
      root.render(
        createElement(ChatEmptyStart, {
          cwd: "/proj/r",
          homeDir: "/Users/u",
          onPickPrompt: () => {},
          onPickProject: () => {},
          onConsult: () => {},
        }),
      );
    });
    assert.equal(rootEl.textContent?.trim(), "", "新会话输入框下方不应渲染任何标签");
    assert.equal(rootEl.querySelectorAll("button").length, 0);

    // 2) 恢复占位标签：仍展示「这段对话还没接回 · 接着聊 · 看离开时的画面」
    let restored = 0;
    let shown = 0;
    await act(async () => {
      root.render(
        createElement(ChatEmptyStart, {
          cwd: "/proj/r",
          homeDir: "/Users/u",
          resumeSessionId: "s-1",
          onRestore: () => {
            restored += 1;
          },
          onShowScreen: () => {
            shown += 1;
          },
        }),
      );
    });
    assert.match(rootEl.textContent ?? "", /这段对话还没接回/);
    const buttons = Array.from(rootEl.querySelectorAll("button"));
    assert.deepEqual(
      buttons.map((b) => b.textContent?.trim()),
      ["接着聊", "看离开时的画面"],
    );
    await act(async () => {
      buttons[0].click();
      buttons[1].click();
    });
    assert.equal(restored, 1);
    assert.equal(shown, 1);

    await act(async () => {
      root.unmount();
    });
  } finally {
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
});
