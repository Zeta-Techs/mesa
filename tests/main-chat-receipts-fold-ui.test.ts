import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { foldSettledReceipts, type MainChatReceiptDto, type MainChatReceiptKind } from "../src/main-chat-followup.ts";

const DRAFT = "/ws/demo/draft";

function receipt(seq: number, kind: MainChatReceiptKind, worktreePath: string | null = DRAFT): MainChatReceiptDto {
  return {
    seq, idempotencyKey: `k${seq}`, kind, taskLabel: "综述初稿", workspaceName: "draft", worktreePath,
    runId: null, sourceKind: "workspace", sourceRef: worktreePath, title: `「综述初稿」第${seq}条`,
    summary: `说明${seq}`, occurredAt: "2026-12-23T01:00:00Z", notifiedAt: null,
  };
}

const shape = (list: MainChatReceiptDto[]) =>
  foldSettledReceipts(list).map(({ entry, earlier }) => [entry.seq, earlier.map((r) => r.seq)]);

test("保存成功后收起同一工作区之前的回执，别的工作区和保存之后的不收", () => {
  assert.deepEqual(shape([receipt(1, "review_ready"), receipt(2, "adopt_failed")]), [[1, []], [2, []]], "没保存成功就不收");
  assert.deepEqual(
    shape([
      receipt(1, "review_ready"),
      receipt(2, "adopt_failed", "/ws/demo/outline"),
      receipt(3, "adopt_failed"),
      receipt(4, "adopted"),
      receipt(5, "review_ready"),
    ]),
    [[2, []], [4, [1, 3]], [5, []]],
  );
  assert.deepEqual(shape([receipt(1, "adopted"), receipt(2, "adopt_failed"), receipt(3, "adopted")]), [[3, [1, 2]]]);
});

test("还等你回答、状态未知、认不出工作区的回执不收", () => {
  assert.deepEqual(
    shape([receipt(1, "awaiting_answer"), receipt(2, "unknown_status"), receipt(3, "adopt_failed", null), receipt(4, "adopted")]),
    [[1, []], [2, []], [3, []], [4, []]],
  );
});

const bundle = await build({
  stdin: {
    contents: `
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';
      export { default as MainChatReceiptCards } from './src/components/MainChatReceiptCards';
    `,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
  define: { "import.meta.env.DEV": "false" },
  external: ["react", "react-dom/client", "react/jsx-runtime"],
  loader: { ".css": "empty", ".png": "dataurl", ".svg": "empty" },
});

test("界面：旧回执收成「之前 N 条」且不带按钮，关掉这张卡后不会又冒出来", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const entries = [receipt(1, "review_ready"), receipt(2, "adopt_failed"), receipt(3, "adopted")];
  let cb = 1;
  Object.assign(dom.window, {
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
    __TAURI_INTERNALS__: {
      transformCallback: () => cb++,
      invoke: async (cmd: string) => {
        if (cmd === "list_projects") return [{ path: "/proj/demo", name: "demo", workKind: "research", hasPipeline: true }];
        if (cmd === "list_main_chat_receipts") return { entries, latestSeq: 3, unnotifiedCount: 3, hasMore: false };
        return null;
      },
    },
  });
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const { createElement: h, act, createRoot, MainChatReceiptCards } = mod.exports;
  const doc = dom.window.document;
  const root = createRoot(doc.getElementById("root")!);
  try {
    await act(async () => {
      root.render(h(MainChatReceiptCards, { cwd: "/proj/demo", tabId: "t", reuseKey: "project-main:/proj/demo", active: true }));
    });
    for (let i = 0; i < 5; i += 1) await act(async () => { await new Promise<void>((r) => setImmediate(r)); });

    const cards = doc.querySelectorAll("[data-mesa-receipt-card]");
    assert.equal(cards.length, 1, doc.body.textContent ?? "");
    assert.equal(cards[0]!.getAttribute("data-receipt-kind"), "adopted");
    const earlier = cards[0]!.querySelector("details[data-receipt-earlier]") as HTMLDetailsElement;
    assert.equal(earlier.open, false);
    assert.equal(earlier.querySelector("summary")!.textContent, "之前 2 条");
    assert.match(earlier.textContent ?? "", /第1条.*说明1.*第2条.*说明2/);
    assert.equal(earlier.querySelector("button"), null, "已经了结的不再给「去审阅」");
    await act(async () => (doc.querySelector('[aria-label="关闭此条回执卡片"]') as HTMLButtonElement).click());
    assert.equal(doc.querySelector("[data-mesa-receipt-card]"), null);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});
