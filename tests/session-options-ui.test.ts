import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { describeSessionOption } from "../src/session-options.ts";
import { pickOption, readOptions } from "./select-menu.ts";

// 模型菜单里「这段对话的选项」与「+」菜单里 MCP 的真实连接。esbuild 内联打包 + JSDOM，口径同 context-ring-ui
const bundle = await build({
  stdin: {
    contents: `export {createElement, act} from 'react'; export {createRoot} from 'react-dom/client';
      export {default as SessionOptions} from './src/components/SessionOptions';
      export {default as LiveMcpStatus} from './src/components/LiveMcpStatus';
      export {CliSetupDialogHost, openCliSetup} from './src/components/CliSetupDialog';`,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  loader: { ".css": "empty", ".png": "dataurl", ".svg": "empty" },
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
});

async function mount(invoke: (cmd: string, args: any) => unknown) {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const calls: Array<[string, any]> = [];
  Object.assign(dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: any) => {
        calls.push([cmd, args]);
        return invoke(cmd, args);
      },
    },
  });
  const compiled = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), compiled, compiled.exports);
  const { createElement: h, act, createRoot, SessionOptions, LiveMcpStatus, CliSetupDialogHost, openCliSetup } = compiled.exports;
  const doc = dom.window.document;
  const root = createRoot(doc.getElementById("root")!);
  return {
    act,
    calls,
    doc,
    options: (channel: unknown) => act(async () => root.render(h(SessionOptions, { channel }))),
    mcp: (tabId: string) => act(async () => root.render(h(LiveMcpStatus, { tabId }))),
    setup: async (agentId: string, cwd: string | null) => {
      await act(async () => root.render(h(CliSetupDialogHost)));
      await act(async () => openCliSetup(agentId, cwd));
    },
    named: (label: string) => doc.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`),
    close: async () => {
      await act(async () => root.unmount());
      dom.window.close();
      for (const [key, d] of restore) {
        if (d) Object.defineProperty(globalThis, key, d);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

const STYLE = {
  id: "output_style",
  name: "Output style",
  value: "default",
  choices: ["default", "Concise", "我自己写的"].map((v) => ({ value: v, name: v })),
};
const SANDBOX = {
  id: "sandbox",
  name: "Sandbox",
  value: "false",
  choices: [
    { value: "true", name: "Sandbox Environment" },
    { value: "false", name: "Local Environment" },
  ],
};

test("会话选项：认识的写中文，只有开关两档的画开关，不认识的照 CLI 原文", () => {
  const style = describeSessionOption(STYLE);
  assert.equal(style.label, "输出风格");
  assert.deepEqual(style.choices.map((c) => c.label), ["默认", "简洁", "我自己写的"]);
  assert.equal(style.toggle, null);
  assert.deepEqual(describeSessionOption(SANDBOX).toggle, { on: "true", off: "false" });
  const unknown = describeSessionOption({ id: "new_thing", name: "New thing", description: "Does it", value: "a", choices: [{ value: "a", name: "A" }, { value: "b", name: "B" }] });
  assert.deepEqual([unknown.label, unknown.hint, unknown.toggle], ["New thing", "Does it", null]);
});

test("这段对话的选项：选了就发给正在跑的 CLI，没改成功说明原因；没连上或没有选项时不显示", async () => {
  let fail = false;
  const view = await mount(() => {
    if (fail) throw "这个选项现在不能这样设";
    return null;
  });
  try {
    const channel = { tabId: "t1", connection: "connected", extras: { options: [STYLE, SANDBOX] } };
    await view.options(channel);
    const select = view.named("输出风格")!;
    assert.deepEqual((await readOptions(view.act, select)).map((o) => o.label), ["默认", "简洁", "我自己写的"]);
    await pickOption(view.act, select, "Concise");
    assert.deepEqual(view.calls.at(-1), ["chat_channel_set_option", { tabId: "t1", optionId: "output_style", value: "Concise" }]);
    fail = true;
    const toggle = view.named("在沙箱里跑命令")!;
    assert.equal(toggle.getAttribute("aria-checked"), "false");
    await view.act(async () => toggle.click());
    assert.deepEqual(view.calls.at(-1), ["chat_channel_set_option", { tabId: "t1", optionId: "sandbox", value: "true" }]);
    assert.match(view.doc.querySelector('[role="alert"]')!.textContent!, /没能改成功：这个选项现在不能这样设/);
    // 没改成功就保持原样，以 CLI 报的为准
    assert.equal(view.named("在沙箱里跑命令")!.getAttribute("aria-checked"), "false");
    await view.options({ ...channel, connection: "disconnected" });
    assert.equal(view.doc.querySelector("section"), null);
    await view.options({ ...channel, extras: {} });
    assert.equal(view.doc.querySelector("section"), null);
  } finally {
    await view.close();
  }
});

test("MCP 要登录的能当场登录：打开 CLI 给的网址，等它连上", async () => {
  const opened: string[] = [];
  const view = await mount((cmd, args) => {
    if (cmd === "chat_channel_mcp_status") return [{ name: "notion", status: "auth", canReconnect: false, canLogin: true }];
    if (cmd === "chat_channel_mcp_login") return args.name === "notion" ? "https://example.com/authorize" : null;
    if (cmd === "plugin:opener|open_url") return void opened.push(args.url);
    throw new Error(cmd);
  });
  try {
    await view.mcp("t1");
    assert.match(view.doc.body.textContent!, /notion要先登录/);
    await view.act(async () => view.named("登录 notion")!.click());
    assert.deepEqual(opened, ["https://example.com/authorize"]);
    assert.equal(view.named("登录 notion")!.textContent, "等你登录…");
  } finally {
    await view.close();
  }
});

test("MCP 真实连接：写明状态与工具数，没连上的能重连；这家问不到就不显示", async () => {
  const rows = [
    { name: "zotero", status: "connected", tools: ["search", "add"], canReconnect: false },
    { name: "origin", status: "failed", error: "找不到程序", canReconnect: true },
  ];
  const view = await mount((cmd, args) => {
    if (cmd === "chat_channel_mcp_status") return args.tabId === "none" ? null : rows;
    if (cmd === "chat_channel_mcp_reconnect") return [rows[0], { name: "origin", status: "connected", tools: ["plot"], canReconnect: false }];
    throw new Error(cmd);
  });
  try {
    await view.mcp("t1");
    assert.match(view.doc.body.textContent!, /zotero已连接 · 2 个工具origin没连上/);
    assert.equal(view.named("重连 zotero"), null);
    await view.act(async () => view.named("重连 origin")!.click());
    assert.deepEqual(view.calls.at(-1), ["chat_channel_mcp_reconnect", { tabId: "t1", name: "origin" }]);
    assert.match(view.doc.body.textContent!, /origin已连接 · 1 个工具/);
    assert.equal(view.named("重连 origin"), null);
    await view.mcp("none");
    assert.equal(view.doc.querySelector("li"), null);
  } finally {
    await view.close();
  }
});

test("插件、钩子与规则：分四块只读列出，关掉的、读不懂的都写明", async () => {
  const row = { detail: "", project: false, path: "/h/.claude/settings.json", enabled: true };
  const view = await mount((cmd) => {
    if (cmd !== "cli_setup_overview") throw new Error(cmd);
    return {
      items: [
        { ...row, kind: "plugin", name: "lsp@market", enabled: false },
        { ...row, kind: "rule", name: "deny", detail: "Read(.env)", project: true },
      ],
      unreadable: ["/p/.claude/settings.json"],
    };
  });
  try {
    await view.setup("claude-code", "/p");
    assert.deepEqual(view.calls[0], ["cli_setup_overview", { agent: "claude-code", cwd: "/p" }]);
    const text = view.doc.body.textContent!;
    for (const want of ["插件、钩子与规则 · Claude Code", "lsp@market已关闭", "拒绝Read(.env)项目", "没有设钩子", "读不懂这个文件"]) {
      assert.ok(text.includes(want), want);
    }
  } finally {
    await view.close();
  }
});
