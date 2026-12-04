import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const bundle = await build({
  stdin: {
    contents: `
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';
      export { default as InboxPopover } from './src/components/InboxPopover';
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

function loadMod() {
  const req = createRequire(import.meta.url);
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(req, mod, mod.exports);
  return mod.exports;
}

async function withDom(run: (ctx: { doc: Document; rootEl: HTMLElement; mod: Record<string, any> }) => Promise<void>) {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const mod = loadMod();
  const rootEl = dom.window.document.getElementById("root")!;
  try {
    await run({ doc: dom.window.document, rootEl, mod });
  } finally {
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
}

test("InboxPopover：使用统一同心浮层壳、单条也常驻顶栏计数头并支持审批与批量已读", async () => {
  await withDom(async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, InboxPopover } = mod;
    const root = createRoot(rootEl);
    const answered: Array<{ key: string; decision: string }> = [];
    let bulkCount = 0;
    let closed = 0;

    const approvalItem = {
      key: "confirm:tab-1",
      dot: "bg-warn-text",
      text: "需要批准运行测试脚本",
      actionLabel: "去处理",
      action: { type: "terminal", tabId: "tab-1" },
    };
    const noticeItem = {
      key: "lit:s-1:1",
      dot: "bg-ok-text",
      text: "文献雷达发现 3 篇新论文",
      actionLabel: "去查看",
      action: { type: "profiles" },
    };
    const rows = [
      {
        kind: "inbox",
        key: approvalItem.key,
        project: "催化剂综述",
        tier: "blocking",
        dot: approvalItem.dot,
        text: approvalItem.text,
        dismissible: false,
        item: approvalItem,
        approval: {
          title: "允许运行 lit_records.py？",
          detail: "python3 scripts/lit_records.py validate",
          agent: "Codex",
          denyLabel: "拒绝",
        },
      },
      {
        kind: "inbox",
        key: noticeItem.key,
        project: "催化剂综述",
        tier: "notice",
        dot: noticeItem.dot,
        text: noticeItem.text,
        dismissible: true,
        item: noticeItem,
        approval: null,
      },
    ];
    const groups = [
      {
        project: "催化剂综述",
        tier: "blocking",
        rows,
      },
    ];

    await act(async () => {
      root.render(
        createElement(InboxPopover, {
          groups: [],
          totalCount: 2,
          bulkItems: [noticeItem],
          queueRows: rows,
          queueGroups: groups,
          onRunAction: () => {},
          onDismiss: () => {},
          onDismissBulk: (items: unknown[]) => {
            bulkCount = items.length;
          },
          onAnswerApproval: (row: { key: string }, decision: string) => {
            answered.push({ key: row.key, decision });
          },
          onClose: () => {
            closed += 1;
          },
        }),
      );
    });

    const region = doc.querySelector('[role="region"][aria-label="待处理列表"]');
    assert.ok(region, "缺少收件箱浮层容器");
    assert.match(region.className, /ccode-composer-popover/, "应采用统一浮层壳");
    assert.doesNotMatch(region.className, /ccode-menu-surface/, "不应残留旧半透菜单壳");
    assert.match(region.textContent ?? "", /待处理/);
    assert.match(region.textContent ?? "", /允许一次/);
    assert.match(region.textContent ?? "", /已读 1 条通知/);

    const allowBtn = Array.from(doc.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "允许一次",
    );
    assert.ok(allowBtn);
    await act(async () => {
      allowBtn.click();
    });
    assert.deepEqual(answered, [{ key: "confirm:tab-1", decision: "allow" }]);

    const bulkBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("已读 1 条通知"),
    );
    assert.ok(bulkBtn);
    await act(async () => {
      bulkBtn.click();
    });
    assert.equal(bulkCount, 1);

    await act(async () => {
      region.dispatchEvent(new doc.defaultView!.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(closed, 1);

    await act(async () => {
      root.unmount();
    });
  });
});
