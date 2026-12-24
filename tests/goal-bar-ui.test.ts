import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { isChannelCommand } from "../src/chat-channel.ts";

// 输入框上方的目标条（Codex、Qwen Code）。esbuild 内联打包 + JSDOM，口径同 context-ring-ui
const bundle = await build({
  stdin: {
    contents: `export {createElement, act} from 'react'; export {createRoot} from 'react-dom/client';
      export {default as GoalBar} from './src/components/GoalBar';`,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
});

test("/goal、/review 只在 Codex 原生通道里走通道，别的话照常排队", () => {
  assert.equal(isChannelCommand("/goal 把测试修绿", "codex"), true);
  assert.equal(isChannelCommand("/review", "codex"), true);
  assert.equal(isChannelCommand("/goals", "codex"), false);
  assert.equal(isChannelCommand("说说 /goal 怎么用", "codex"), false);
  assert.equal(isChannelCommand("/goal 把测试修绿", "acp"), false);
});

test("目标条：写明状态和用量，进行中能暂停、停下的能继续，做完的只能清除；没有目标不占地方", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const calls: Array<[string, unknown]> = [];
  let fail = false;
  Object.assign(dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: unknown) => {
        calls.push([cmd, args]);
        if (fail) throw "它没有照做";
      },
    },
  });
  const compiled = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), compiled, compiled.exports);
  const { createElement: h, act, createRoot, GoalBar } = compiled.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  const show = (goal: unknown) =>
    act(async () => root.render(h(GoalBar, { channel: { tabId: "t1", connection: "connected", extras: { goal } } })));
  const buttons = () => Array.from(host.querySelectorAll("button")).map((b) => b.textContent);
  const click = (label: string) =>
    act(async () => Array.from(host.querySelectorAll("button")).find((b) => b.textContent === label)!.click());
  try {
    await show(undefined);
    assert.equal(host.textContent, "");
    const goal = { objective: "把测试修绿", status: "active", tokensUsed: 120_000, tokenBudget: 500_000, seconds: 3900 };
    await show(goal);
    for (const part of ["把测试修绿", "进行中", "12 万 / 50 万 token", "1 小时 5 分"]) assert.ok(host.textContent!.includes(part), part);
    assert.deepEqual(buttons(), ["暂停", "清除"]);
    await click("暂停");
    assert.deepEqual(calls.at(-1), ["chat_channel_goal", { tabId: "t1", action: "pause" }]);
    await show({ ...goal, status: "paused" });
    assert.deepEqual(buttons(), ["继续", "清除"]);
    fail = true;
    await click("继续");
    assert.match(host.querySelector('[role="alert"]')!.textContent!, /它没有照做/);
    await show({ ...goal, status: "complete" });
    assert.deepEqual(buttons(), ["清除"]);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, d] of restore) {
      if (d) Object.defineProperty(globalThis, key, d);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});
