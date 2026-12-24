import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { pickOption, readOptions } from "./select-menu.ts";

// 上下文卡：直接向 CLI 要到的分类、逐项明细、自动压缩阈值。esbuild 内联打包 + JSDOM，口径同 chat-composer-chips-ui
const bundle = await build({
  stdin: {
    contents: `export {createElement, act} from 'react'; export {createRoot} from 'react-dom/client';
      export {default as ContextRing} from './src/components/ContextRing';`,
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
  plugins: [
    {
      name: "ring-host",
      setup(b) {
        b.onResolve({ filter: /^\.\/ConfirmDialog$/ }, (a) => ({ path: a.path, namespace: "ring-stub" }));
        b.onLoad({ filter: /.*/, namespace: "ring-stub" }, () => ({
          contents: `export const confirmDialog = async (msg) => { window.__ring.confirms.push(msg); return window.__ring.answer; };`,
          loader: "js",
        }));
      },
    },
  ],
});

const LIVE = {
  window: 300_000,
  used: 60_000,
  untilCompact: 207_000,
  categories: [
    { key: "Messages", tokens: 45_000 },
    { key: "System tools", tokens: 15_000 },
  ],
  deferred: [{ key: "MCP tools", tokens: 372 }],
  details: [
    { key: "MCP tools (deferred)", items: [{ name: "beta", tokens: 189, source: "fake" }] },
    { key: "Skills", items: [{ name: "dataviz", tokens: 482, source: "built-in" }, { name: "loop", tokens: 87 }] },
  ],
};

async function mount(opts: { live?: unknown; state: Record<string, unknown> | null }) {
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
  const host = { confirms: [] as string[], answer: true, state: opts.state };
  Object.assign(dom.window, {
    __ring: host,
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: any) => {
        calls.push([cmd, args]);
        if (cmd === "chat_channel_context_usage") return opts.live ?? null;
        if (cmd === "auto_compact_state") return host.state;
        if (cmd === "auto_compact_set") {
          host.state = { ...host.state, value: args.value, trigger: args.value };
          return host.state;
        }
        throw new Error(`Unexpected IPC: ${cmd}`);
      },
    },
  });
  const compiled = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url),
    compiled,
    compiled.exports,
  );
  const { createElement: h, act, createRoot, ContextRing } = compiled.exports;
  const doc = dom.window.document;
  const root = createRoot(doc.getElementById("root")!);
  // 等到条件成立再往下走，不按固定时长赌取数回来的时机
  const until = async (ok: () => unknown, what: string) => {
    for (let i = 0; i < 200 && !ok(); i++) await act(async () => new Promise((r) => setTimeout(r, 5)));
    assert.ok(ok(), what);
  };
  return {
    act,
    calls,
    host,
    until,
    doc,
    render: (props: Record<string, unknown>) => act(async () => root.render(h(ContextRing, props))),
    ring: () => doc.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!,
    card: () => doc.querySelector<HTMLElement>('[role="dialog"]'),
    press: (el: Element | null | undefined, what: string) => {
      assert.ok(el, `缺少：${what}`);
      return act(async () => {
        el.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true }));
        (el as HTMLElement).click();
      });
    },
    key: (key: string) =>
      act(async () => void doc.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))),
    button: (text: string) => Array.from(doc.querySelectorAll("button")).find((b) => b.textContent?.includes(text)),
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

const STATE = {
  key: "claude-code/m",
  scope: "launch",
  unit: "tokens",
  value: null,
  min: 100_000,
  max: 1_000_000,
  trigger: null,
  defaultPercent: null,
  configPath: null,
};
const target = (over: Record<string, unknown> = {}) => ({
  tabId: "t1",
  profileId: "p1",
  model: "m",
  runKey: "pty-1",
  startedAt: 1,
  live: true,
  channel: { kind: "claude-native", connection: "connected", backgroundStarted: 0 },
  ...over,
});
const base = { used: 58_000, window: 1_000_000, ratio: 0.058, agentId: "claude-code", running: true, showPercent: true };

test("通道连着：分类、延迟加载与逐项明细直接用 CLI 报的，占比按它报的窗口算，不再起无头校准", async () => {
  const ui = await mount({ live: LIVE, state: STATE });
  try {
    await ui.render({ ...base, target: target(), breakdown: { agentId: "claude-code", profileId: "p1", cwd: "/w", model: "m", sessionId: "s" } });
    await ui.press(ui.ring(), "圆环");
    await ui.until(() => ui.card()?.textContent?.includes("内置工具") && ui.card()?.textContent?.includes("自动压缩阈值"), "卡片应显示实时分类与阈值");
    const text = ui.card()!.textContent!;
    assert.match(text, /60K \/ 300K/);
    assert.match(text, /20%/);
    assert.match(text, /MCP 工具（延迟加载）372不占用/);
    assert.equal(ui.calls.some(([c]) => c === "context_breakdown"), false);

    assert.equal(ui.card()!.querySelectorAll("li").length, 0, "明细默认收起");
    await ui.press(ui.button("技能2 项"), "技能明细");
    assert.deepEqual(Array.from(ui.card()!.querySelectorAll("li"), (li) => li.textContent), ["datavizbuilt-in482", "loop87"]);
    await ui.press(ui.button("技能2 项"), "技能明细");
    assert.equal(ui.card()!.querySelectorAll("li").length, 0);
  } finally {
    await ui.close();
  }
});

test("改阈值：菜单点选与 Esc 都不收卡片；改完提示重开，重开走接回原对话，生成中不让点", async () => {
  const ui = await mount({ live: LIVE, state: STATE });
  try {
    const relaunches: unknown[] = [];
    const props = { ...base, target: target(), onRelaunch: (p: unknown) => relaunches.push(p) };
    await ui.render(props);
    await ui.press(ui.ring(), "圆环");
    const select = () => ui.card()?.querySelector('button[aria-haspopup="listbox"]') ?? null;
    await ui.until(() => select()?.textContent?.includes("267K"), "自动那一项写出 CLI 报的压缩点");
    assert.equal((await readOptions(ui.act, select()!))[0].label, "自动（267K，推荐）");

    await ui.press(select(), "下拉框");
    await ui.key("Escape");
    assert.ok(ui.card(), "菜单开着时 Esc 只收菜单");

    await ui.press(select(), "下拉框");
    const option = ui.doc.querySelector('[role="listbox"]:not(.ccode-exiting) [role="option"][value="200000"]');
    await ui.press(option, "200K 选项");
    await ui.until(() => ui.card()?.textContent?.includes("重开这段对话后生效"), "改完应提示重开");
    assert.deepEqual(ui.calls.find(([c]) => c === "auto_compact_set")?.[1], { profileId: "p1", model: "m", value: 200_000 });
    assert.equal(ui.host.confirms.length, 0, "只管 Mesa 自己的不用确认");

    await ui.render({ ...props, busy: true });
    assert.equal(ui.button("现在重开")!.disabled, true);
    await ui.render(props);
    await ui.press(ui.button("现在重开"), "现在重开");
    assert.deepEqual(relaunches, [{}]);
    assert.equal(ui.card(), null);

    // 重开后是新的一次运行：提示消失
    await ui.render({ ...props, target: target({ runKey: "pty-2", startedAt: Date.now() + 60_000 }) });
    await ui.press(ui.ring(), "圆环");
    await ui.until(() => select(), "卡片重新打开");
    assert.doesNotMatch(ui.card()!.textContent!, /重开这段对话后生效/);

    await ui.key("Escape");
    assert.equal(ui.card(), null, "没有菜单时 Esc 收卡片");
  } finally {
    await ui.close();
  }
});

test("只认自己配置文件的家：写明写到哪，确认了才写，取消就不动；有后台任务时重开前提醒", async () => {
  const ui = await mount({
    state: { ...STATE, key: "C:/u/.grok/config.toml", scope: "cli", unit: "percent", min: 20, max: 95, defaultPercent: 85, configPath: "~/.grok/config.toml" },
  });
  try {
    const relaunches: unknown[] = [];
    await ui.render({
      ...base,
      agentId: "grok",
      window: 200_000,
      ratio: 0.29,
      target: target({ live: false, channel: { kind: "acp", connection: "connected", backgroundStarted: 2 } }),
      onRelaunch: (p: unknown) => relaunches.push(p),
    });
    await ui.press(ui.ring(), "圆环");
    const select = () => ui.card()?.querySelector('button[aria-haspopup="listbox"]') ?? null;
    await ui.until(() => select(), "应有阈值下拉框");
    assert.match(ui.card()!.textContent!, /写进 ~\/\.grok\/config\.toml，对它的所有对话生效/);

    ui.host.answer = false;
    await pickOption(ui.act, select()!, "70");
    assert.match(ui.host.confirms[0], /~\/\.grok\/config\.toml.*所有对话/s);
    assert.equal(ui.calls.some(([c]) => c === "auto_compact_set"), false);

    ui.host.answer = true;
    await pickOption(ui.act, select()!, "70");
    await ui.until(() => ui.button("现在重开"), "写完提示重开");
    ui.host.answer = false;
    await ui.press(ui.button("现在重开"), "现在重开");
    assert.match(ui.host.confirms.at(-1)!, /2 个后台任务/);
    assert.equal(relaunches.length, 0);
  } finally {
    await ui.close();
  }
});

test("这家不能设阈值、也问不到分类：没有下拉框，卡片照旧", async () => {
  const ui = await mount({ state: null });
  try {
    await ui.render({ ...base, agentId: "cursor", window: 200_000, ratio: 0.29, target: target({ live: false }) });
    await ui.press(ui.ring(), "圆环");
    await ui.until(() => ui.calls.some(([c]) => c === "auto_compact_state"), "会问一次");
    assert.equal(ui.card()!.querySelector('button[aria-haspopup="listbox"]'), null);
    assert.match(ui.card()!.textContent!, /58K \/ 200K/);
  } finally {
    await ui.close();
  }
});
