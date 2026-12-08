import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

// 长对话左缘刻度轨与单卡预览 UI 行为测试（components/ChatOutlineButton.tsx）：
// 覆盖不足 4 轮隐藏、当前阅读刻度高亮随 activeIndex 移动、聚焦/悬停仅显示当前格单卡（含提问、AI 回复摘要、轮次与时间）、点击直达并收起。
const bundle = await build({
  stdin: {
    contents: `export { act, createElement } from 'react';
      export { createRoot } from 'react-dom/client';
      export { default as ChatOutlineButton } from './src/components/ChatOutlineButton';
      export { extractChatOutline } from './src/chat-outline';`,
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

const require = createRequire(import.meta.url);
const mod = { exports: {} as Record<string, unknown> };
new Function("exports", "require", "module", bundle.outputFiles[0]!.text)(mod.exports, require, mod);
const { act, createElement, createRoot, ChatOutlineButton, extractChatOutline } = mod.exports as {
  act: (fn: () => void | Promise<void>) => Promise<void>;
  createElement: typeof import("react").createElement;
  createRoot: typeof import("react-dom/client").createRoot;
  ChatOutlineButton: typeof import("../src/components/ChatOutlineButton").default;
  extractChatOutline: typeof import("../src/chat-outline").extractChatOutline;
};

function installDom() {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost/",
  });
  const w = dom.window as unknown as Record<string, unknown>;
  const keys = ["window", "document", "HTMLElement", "Node", "Event", "MouseEvent", "KeyboardEvent", "FocusEvent"];
  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) {
    prev.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: w[k] });
  }
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  return {
    dom,
    cleanup() {
      for (const [k, d] of prev) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete (globalThis as unknown as Record<string, unknown>)[k];
      }
      dom.window.close();
    },
  };
}

test("ChatOutlineButton renders on left rail, tracks active turn, previews single card on focus, and jumps on click", async () => {
  const { dom, cleanup } = installDom();
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    const items = extractChatOutline([
      { role: "user", timestamp: "2026-12-04T14:01:00", usage: null, blocks: [{ kind: "text", text: "第一轮提问" }] },
      { role: "assistant", timestamp: null, usage: null, blocks: [{ kind: "text", text: "第一轮 AI 答复内容" }] },
      { role: "user", timestamp: "2026-12-04T14:02:00", usage: null, blocks: [{ kind: "text", text: "第二轮提问" }] },
      { role: "assistant", timestamp: null, usage: null, blocks: [{ kind: "text", text: "第二轮 AI 答复内容" }] },
      { role: "user", timestamp: "2026-12-04T14:03:00", usage: null, blocks: [{ kind: "text", text: "第三轮提问" }] },
      { role: "assistant", timestamp: null, usage: null, blocks: [{ kind: "text", text: "第三轮 AI 答复内容" }] },
      { role: "user", timestamp: "2026-12-04T14:04:00", usage: null, blocks: [{ kind: "text", text: "第四轮提问" }] },
      { role: "assistant", timestamp: null, usage: null, blocks: [{ kind: "text", text: "第四轮 AI 答复内容" }] },
    ]);

    const jumped: number[] = [];

    // 初始 activeIndex = 2（第 2 轮），平时不弹出预览卡
    await act(async () => {
      root.render(
        createElement(ChatOutlineButton, {
          items,
          activeIndex: 2,
          viewportHeight: 680,
          onJump: (idx: number) => jumped.push(idx),
        }),
      );
    });

    const trigger = host.querySelector("[data-testid='chat-outline-trigger']") as HTMLElement | null;
    assert.ok(trigger, "刻度轨应渲染");
    assert.equal(host.querySelector("[data-testid='chat-outline-preview']"), null, "平时不应自动弹预览卡");

    const tickButtons = Array.from(host.querySelectorAll<HTMLButtonElement>("button[data-outline-turn]"));
    assert.equal(tickButtons.length, 4);
    assert.equal(tickButtons[1]!.dataset.outlineActive, "1", "第 2 轮刻度应高亮");
    assert.equal(tickButtons[0]!.dataset.outlineActive, undefined);

    // 滚动切到第 4 轮（activeIndex = 6）时，高亮刻度跟着移动且不弹预览卡
    await act(async () => {
      root.render(
        createElement(ChatOutlineButton, {
          items,
          activeIndex: 6,
          viewportHeight: 680,
          onJump: (idx: number) => jumped.push(idx),
        }),
      );
    });
    assert.equal(tickButtons[3]!.dataset.outlineActive, "1", "滚动后第 4 轮刻度应高亮");
    assert.equal(tickButtons[1]!.dataset.outlineActive, undefined);
    assert.equal(host.querySelector("[data-testid='chat-outline-preview']"), null);

    // 聚焦第 3 轮刻度：仅显示第 3 轮单卡预览（含提问、AI 回复摘要、第 3 / 4 轮与时间）
    await act(async () => {
      tickButtons[2]!.focus();
    });
    const card = host.querySelector("[data-testid='chat-outline-preview']") as HTMLElement | null;
    assert.ok(card, "聚焦刻度后应显示单卡预览");
    const text = card.textContent ?? "";
    assert.ok(text.includes("第三轮提问"));
    assert.ok(text.includes("第三轮 AI 答复内容"));
    assert.ok(text.includes("第 3 / 4 轮"));
    assert.ok(text.includes("2026年12月4日 14:03"));
    assert.ok(!text.includes("第一轮提问"), "单卡不得混入其他轮次");

    // 点击第 3 轮刻度：触发跳转（messageIndex = 4）并自动收起单卡
    await act(async () => {
      tickButtons[2]!.click();
    });
    assert.deepEqual(jumped, [4]);
    assert.equal(host.querySelector("[data-testid='chat-outline-preview']"), null);
  } finally {
    await act(async () => root.unmount());
    cleanup();
  }
});
