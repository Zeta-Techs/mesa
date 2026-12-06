import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const bundle = await build({
  stdin: {
    contents: `
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';
      export { default as DelegationSettings } from './src/components/DelegationSettings';
    `,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  plugins: [
    {
      name: "delegation-ui-stubs",
      setup(b) {
        b.onResolve({ filter: /^@tauri-apps\// }, (args) => ({
          path: args.path,
          namespace: "stub",
        }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `export const invoke = (...a) => globalThis.__MOCK_INVOKE__(...a);`,
          loader: "js",
        }));
      },
    },
  ],
});

const req = createRequire(import.meta.url);
const mod = { exports: {} as Record<string, unknown> };
new Function("require", "exports", "module", bundle.outputFiles[0].text)(req, mod.exports, mod);
const { createElement, act, createRoot, DelegationSettings } = mod.exports as {
  createElement: typeof import("react").createElement;
  act: typeof import("react").act;
  createRoot: typeof import("react-dom/client").createRoot;
  DelegationSettings: (props: { projectRoot: string }) => unknown;
};

test("DelegationSettings renders legacy activate CTA, locks ALWAYS_ASK, and toggles pause", async () => {
  const dom = new JSDOM(`<!doctype html><html><body><div id="root"></div></body></html>`, {
    url: "http://localhost:17576",
  });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as unknown as { window: unknown }).window = dom.window;
  (globalThis as unknown as { document: unknown }).document = dom.window.document;

  const calls: { cmd: string; args: Record<string, unknown> }[] = [];
  let state = {
    configured: false,
    paused: false,
    autoAllowed: [] as string[],
    dismissedPromotions: [] as string[],
    cleanApprovals: {} as Record<string, string[]>,
  };

  (globalThis as unknown as { __MOCK_INVOKE__: unknown }).__MOCK_INVOKE__ = async (
    cmd: string,
    args: Record<string, unknown>,
  ) => {
    calls.push({ cmd, args });
    if (cmd === "delegation_read") return state;
    if (cmd === "delegation_activate_recommended") {
      state = {
        ...state,
        configured: true,
        paused: false,
        autoAllowed: ["search_lit", "read_notes", "downstream_followup"],
      };
      return state;
    }
    if (cmd === "delegation_toggle_paused") {
      state = { ...state, paused: Boolean(args.paused) };
      return state;
    }
    return state;
  };

  try {
    const container = dom.window.document.getElementById("root")!;
    const root = createRoot(container);

    await act(async () => {
      root.render(createElement(DelegationSettings as never, { projectRoot: "/tmp/demo" }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const text = container.textContent ?? "";
    assert.match(text, /负责人授权清单/);
    assert.match(text, /未开启 · 当前全部手动/);
    assert.match(text, /按推荐开启/);
    assert.match(text, /重跑实验/);
    assert.match(text, /改研究设计/);
    assert.equal(
      dom.window.document.getElementById("deleg-rerun_experiment"),
      null,
      "重跑实验绝不能提供放开复选框",
    );
    assert.equal(
      dom.window.document.getElementById("deleg-change_design"),
      null,
      "改研究设计绝不能提供放开复选框",
    );

    const activateBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("按推荐开启"),
    );
    assert.ok(activateBtn, "应有按推荐开启按钮");
    await act(async () => {
      activateBtn!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.ok(calls.some((c) => c.cmd === "delegation_activate_recommended"));
    assert.match(container.textContent ?? "", /暂停自动/);

    const pauseBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("暂停自动"),
    );
    assert.ok(pauseBtn, "开启后应显示暂停自动按钮");
    await act(async () => {
      pauseBtn!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.ok(calls.some((c) => c.cmd === "delegation_toggle_paused" && c.args.paused === true));
    assert.match(container.textContent ?? "", /已暂停自动/);

    await act(async () => {
      root.unmount();
    });
  } finally {
    dom.window.close();
    (globalThis as unknown as { window: unknown }).window = prevWindow;
    (globalThis as unknown as { document: unknown }).document = prevDocument;
  }
});

test("DelegationSettings collapsible mode starts as 1-line summary bar and expands on click", async () => {
  const dom = new JSDOM(`<!doctype html><html><body><div id="root"></div></body></html>`, {
    url: "http://localhost:17576",
  });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as unknown as { window: unknown }).window = dom.window;
  (globalThis as unknown as { document: unknown }).document = dom.window.document;

  (globalThis as unknown as { __MOCK_INVOKE__: unknown }).__MOCK_INVOKE__ = async (cmd: string) => {
    if (cmd === "delegation_read") {
      return {
        configured: true,
        paused: false,
        autoAllowed: ["search_lit", "read_notes", "downstream_followup"],
        dismissedPromotions: [],
        cleanApprovals: {},
      };
    }
    return null;
  };

  try {
    const container = dom.window.document.getElementById("root")!;
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(DelegationSettings as never, { projectRoot: "/tmp/demo", collapsible: true }),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const collapsed = container.textContent ?? "";
    assert.match(collapsed, /负责人授权清单/);
    assert.match(collapsed, /已开启 · 3 项自动/);
    assert.match(collapsed, /暂停自动/);
    assert.match(collapsed, /展开调整/);
    assert.doesNotMatch(collapsed, /重跑实验/, "折叠态不铺开完整规则网格");

    const toggleBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("展开调整"),
    )!;
    await act(async () => {
      toggleBtn.click();
    });
    const expanded = container.textContent ?? "";
    assert.match(expanded, /重跑实验/);
    assert.match(expanded, /收起/);

    await act(async () => {
      root.unmount();
    });
  } finally {
    dom.window.close();
    (globalThis as unknown as { window: unknown }).window = prevWindow;
    (globalThis as unknown as { document: unknown }).document = prevDocument;
  }
});
