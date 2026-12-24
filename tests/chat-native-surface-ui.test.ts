import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import type { ChatChannelSnapshot } from "../src/chat-channel.ts";

// 聊天层原生模式真 ChatSurface 组件验收测试（JSDOM + esbuild 桩）：
// 覆盖 Claude 原生审批 / 提问表单 / 计划卡（含帮我批准热切 & 输入框打回修改）/ 权限热切与重开 / 流式 Markdown；
// Kimi ACP 三档热切 / 生成中禁插话 / 停止按钮提示；Codex 原生生成中插话。

const TAURI_STUB = `
  export async function invoke(cmd, args) {
    if (typeof globalThis.__nativeInvoke === "function") {
      const hit = await globalThis.__nativeInvoke(cmd, args);
      if (hit !== undefined) return hit;
    }
    return cmd === "home_dir" ? "/Users/u" : /exist|list|files|refs|paths|search/i.test(cmd) ? [] : null;
  }
  export function convertFileSrc(s) { return s; }
  export async function openPath() {}
  export async function openUrl() {}
  export async function listen() { return () => {}; }
  export function getCurrentWindow() { return { listen: async () => () => {}, onFocusChanged: async () => () => {} }; }
  export function getCurrentWebview() { return { onDragDropEvent: async () => () => {} }; }
  export function getCurrentWebviewWindow() { return { listen: async () => () => {}, onDragDropEvent: async () => () => {}, onFocusChanged: async () => () => {}, label: "main" }; }
  export class Channel { constructor() { this.onmessage = () => {}; } }
  export async function readText() { return ""; }
  export async function writeText() {}
  export async function open() { return null; }
  export async function save() { return null; }
  export async function message() {}
  export async function ask() { return false; }
  export async function confirm() { return false; }
  export function getVersion() { return Promise.resolve("0"); }
  export const platform = () => "macos";
  export async function revealItemInDir() {}
  export async function check() { return null; }
  export async function isPermissionGranted() { return true; }
  export async function requestPermission() { return "granted"; }
`;

const bundled = await build({
  stdin: {
    contents: `
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';
      export { default as ChatSurface } from './src/components/ChatSurface';
      export { useAppStore } from './src/store';
    `,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  logLevel: "silent",
  plugins: [
    {
      name: "native-surface-stub",
      setup(b) {
        b.onResolve({ filter: /\?url$/ }, (a) => ({ path: a.path, namespace: "urlstub" }));
        b.onLoad({ filter: /.*/, namespace: "urlstub" }, () => ({ loader: "js", contents: "export default ''" }));
        b.onResolve({ filter: /\.svg\?raw$/ }, (a) => ({ path: a.path, namespace: "svgraw" }));
        b.onLoad({ filter: /.*/, namespace: "svgraw" }, () => ({ loader: "js", contents: `export default "<svg></svg>"` }));
        b.onResolve({ filter: /\/ConfirmDialog$/ }, (a) => ({ path: a.path, namespace: "confirmstub" }));
        b.onLoad({ filter: /.*/, namespace: "confirmstub" }, () => ({
          loader: "js",
          contents: `
            export const confirmDialog = async (...args) => {
              globalThis.__nativeConfirm.calls.push(args);
              return globalThis.__nativeConfirm.answer;
            };
            export const alertDialog = async () => {};
          `,
        }));
        b.onResolve({ filter: /^@tauri-apps\// }, (a) => ({ path: a.path, namespace: "tauri" }));
        b.onLoad({ filter: /.*/, namespace: "tauri" }, () => ({ loader: "js", contents: TAURI_STUB }));
      },
    },
  ],
});

const req = createRequire(import.meta.url);
const bundleCode = bundled.outputFiles[0].text;

function mountDom() {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const w = dom.window;
  const g = globalThis as Record<string, unknown>;
  const saved: Array<[string, PropertyDescriptor | undefined]> = [];
  const bindings: Record<string, unknown> = {
    window: w,
    document: w.document,
    navigator: w.navigator,
    HTMLElement: w.HTMLElement,
    HTMLButtonElement: w.HTMLButtonElement,
    HTMLTextAreaElement: w.HTMLTextAreaElement,
    HTMLInputElement: w.HTMLInputElement,
    Node: w.Node,
    Element: w.Element,
    DOMParser: w.DOMParser,
    MutationObserver: w.MutationObserver,
    Event: w.Event,
    KeyboardEvent: w.KeyboardEvent,
    MouseEvent: w.MouseEvent,
    CustomEvent: w.CustomEvent,
    localStorage: w.localStorage,
    sessionStorage: w.sessionStorage,
    getComputedStyle: w.getComputedStyle.bind(w),
    requestAnimationFrame: w.requestAnimationFrame.bind(w),
    cancelAnimationFrame: w.cancelAnimationFrame.bind(w),
    IS_REACT_ACT_ENVIRONMENT: true,
    __nativeConfirm: { calls: [] as unknown[], answer: true },
  };
  for (const [k, v] of Object.entries(bindings)) {
    saved.push([k, Object.getOwnPropertyDescriptor(g, k)]);
    Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
  }
  const Noop = class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  };
  (w as any).ResizeObserver = g.ResizeObserver = Noop;
  (w as any).IntersectionObserver = g.IntersectionObserver = Noop;
  (w as any).matchMedia = g.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  });
  w.Element.prototype.scrollTo = () => {};
  w.HTMLElement.prototype.scrollIntoView = () => {};

  const errors: string[] = [];
  const origErr = console.error;
  console.error = (...a: unknown[]) => {
    const s = a.map((x) => (x instanceof Error ? x.stack ?? x.message : String(x))).join(" ");
    if (!/act\(|not wrapped/.test(s)) errors.push(s);
  };

  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundleCode)(req, mod, mod.exports);
  const { createElement, act, createRoot, ChatSurface, useAppStore } = mod.exports;

  const rootEl = w.document.getElementById("root")!;
  const root = createRoot(rootEl);
  return {
    w,
    rootEl,
    root,
    createElement,
    act,
    ChatSurface,
    useAppStore,
    errors,
    confirmHost: g.__nativeConfirm as { calls: unknown[]; answer: boolean },
    async cleanup() {
      await act(async () => root.unmount());
      console.error = origErr;
      for (const [k, desc] of saved) {
        if (desc) Object.defineProperty(g, k, desc);
        else delete g[k];
      }
      dom.window.close();
    },
  };
}

function baseChannel(patch: Partial<ChatChannelSnapshot> = {}): ChatChannelSnapshot {
  return {
    tabId: "t1",
    agent: "claude-code",
    kind: "claude-native",
    connection: "connected",
    sessionId: "s-native-1",
    transcriptPath: "/tmp/s-native-1.jsonl",
    sessionSeq: 1,
    sessionSource: null,
    turn: { seq: 1, status: "running", stopReason: null, startedAt: 1, endedAt: null },
    approval: null,
    liveText: null,
    notice: null,
    activity: null,
    thinking: null,
    thinkingLive: null,
    backgroundStarted: 0,
    canSend: true,
    ...patch,
  };
}

function baseLaunchPick(agentId: string, permissionModes: string[]) {
  return {
    editable: false,
    resumeSessionId: null,
    agentId,
    profileId: "p-gateway",
    model: "claude-sonnet-4-5",
    profiles: [{ id: "p-gateway", label: "中转网关" }],
    models: ["claude-sonnet-4-5"],
    effort: "",
    effortLevels: [],
    permission: "write_tree" as const,
    permissionMode: "ask" as const,
    permissionModes,
    readonlySupported: true,
    permissionNote: null,
    observedTier: null,
    autoNote: null,
  };
}

function baseProps(overrides: Record<string, unknown> = {}) {
  return {
    messages: [
      {
        role: "user",
        blocks: [{ kind: "text", text: "帮我检查一下这个脚本", toolName: null }],
        timestamp: "2026-11-26T08:00:00Z",
        usage: null,
        id: "u1",
      },
    ],
    state: "linked",
    syncState: "watching",
    loading: false,
    active: true,
    agentId: "claude-code",
    cwd: "/tmp/work",
    running: true,
    canResume: false,
    attention: "working",
    readOnly: false,
    readonlySupported: true,
    skills: [],
    mcps: [],
    onSend: async () => null,
    onAllowWrite: () => {},
    onOpenTerminal: () => {},
    onInterrupt: () => {},
    onApprovalKey: () => {},
    hooksEnabled: false,
    ptyQuiet: false,
    nativeOn: true,
    onNativeToggle: () => {},
    tabId: "t1",
    sessionId: "s-native-1",
    hasStatusBar: false,
    ...overrides,
  };
}

function setTextareaValue(w: any, ta: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value")!.set!;
  setter.call(ta, value);
  ta.dispatchEvent(new w.Event("input", { bubbles: true }));
}

function pressEnter(w: any, el: HTMLElement) {
  el.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
}

function findButton(rootEl: HTMLElement, textIncludes: string): HTMLButtonElement | null {
  return (
    Array.from(rootEl.querySelectorAll("button")).find((b) => (b.textContent ?? "").includes(textIncludes)) ?? null
  );
}

test("Claude 原生模式：流式 Markdown + 审批卡（允许 / 本会话都允许 / 拒绝）+ 绝不出终端等你卡", async () => {
  const env = mountDom();
  const { createElement, act, ChatSurface } = env;
  try {
    const replies: Array<{ rid: string; dec: string; answers?: unknown; msg?: string }> = [];
    const onChannelReply = async (rid: string, dec: string, answers?: unknown, msg?: string) => {
      replies.push({ rid, dec, answers, msg });
      return true;
    };

    // 1. 流式 Markdown + 实时思考
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            channel: baseChannel({
              liveText: "## 检查结论\n\n已确认 **原生通道** 正常",
              thinkingLive: "先核对审批参数与权限档…",
            }),
            liveReply: ["## 检查结论", "", "已确认 **原生通道** 正常"],
            liveReplySource: "markdown",
            ptyQuiet: true,
            onChannelReply,
          }),
        ),
      );
    });
    assert.ok(env.rootEl.querySelector("h2")?.textContent?.includes("检查结论"), "原生模式应按 Markdown 渲染标题");
    assert.ok(env.rootEl.querySelector("strong")?.textContent?.includes("原生通道"), "原生模式应按 Markdown 渲染粗体");
    assert.equal(env.rootEl.textContent?.includes("终端在等你"), false, "原生模式下即使 ptyQuiet 也不应弹终端等你卡");

    // 2. 原生审批卡：命令原文 + 允许 / 本会话都允许 / 拒绝
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            attention: "confirm",
            channel: baseChannel({
              turn: { seq: 1, status: "awaiting_approval", stopReason: null, startedAt: 1, endedAt: null },
              approval: {
                requestId: "req-bash-1",
                replyable: true,
                toolName: "Bash",
                kind: "execute",
                command: "echo mesa-ok > /tmp/probe.txt",
                path: null,
                oldText: null,
                newText: null,
                diff: null,
                detail: "写入探针文件",
                alwaysLabel: "本会话都允许",
              },
            }),
            onTogglePeek: () => {},
            onChannelReply,
          }),
        ),
      );
    });
    assert.ok(env.rootEl.textContent?.includes("echo mesa-ok > /tmp/probe.txt"), "审批卡应显示命令原文");
    assert.equal(findButton(env.rootEl, "露出终端"), null, "纯协议原生审批卡不应再显示「露出终端」");
    assert.equal(findButton(env.rootEl, "打开终端"), null, "纯协议原生审批卡不应再显示「打开终端」");
    assert.equal(
      env.rootEl.textContent?.includes("终端里也在等这一问"),
      false,
      "纯协议原生审批卡不应再误报「终端里也在等这一问」",
    );
    assert.equal(findButton(env.rootEl, "查看日志"), null, "纯协议原生审批卡右上角不再给「查看日志」（2026-11-29）");
    const allowBtn = findButton(env.rootEl, "允许");
    const alwaysBtn = findButton(env.rootEl, "本会话都允许");
    const denyBtn = findButton(env.rootEl, "拒绝");
    assert.ok(allowBtn && alwaysBtn && denyBtn, "审批卡应渲染允许 / 本会话都允许 / 拒绝三个按钮");

    assert.match(alwaysBtn.title, /这段对话里同类操作不再问你/, "本会话都允许写明范围");
    assert.match(denyBtn.title, /直接在下面的输入框里写/, "原生 Claude 的拒绝能带话");

    await act(async () => alwaysBtn.click());
    // 点过就锁住、底栏换成回执（2026-11-29）：不能再连点同一问
    assert.ok(env.rootEl.textContent?.includes("已允许，这段对话里同类操作不再问"), "点过之后留一行回执");
    assert.equal(findButton(env.rootEl, "拒绝"), null, "点过之后按钮收起");
    assert.deepEqual(
      replies.map((r) => [r.rid, r.dec]),
      [["req-bash-1", "allow_always"]],
    );

    // 3. 下一问是删文件：卡上写风险、不给「本会话都允许」；输入框里写的话 = 带着这句拒绝，不走 onSend
    const sent: string[] = [];
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            attention: "confirm",
            channel: baseChannel({
              turn: { seq: 1, status: "awaiting_approval", stopReason: null, startedAt: 1, endedAt: null },
              approval: {
                requestId: "req-bash-2",
                replyable: true,
                toolName: "Bash",
                kind: "execute",
                command: "rm -rf /tmp/work/data",
                path: null,
                oldText: null,
                newText: null,
                diff: null,
                detail: "清理数据目录",
                alwaysLabel: "本会话都允许",
              },
            }),
            onSend: async (t: string) => {
              sent.push(t);
              return null;
            },
            onChannelReply,
          }),
        ),
      );
    });
    assert.ok(env.rootEl.textContent?.includes("会删除文件，删掉后不能撤销"), "删文件的命令写明风险");
    assert.equal(findButton(env.rootEl, "本会话都允许"), null, "有风险的命令不给本会话都允许");
    const ta = env.rootEl.querySelector("textarea") as HTMLTextAreaElement;
    assert.match(ta.placeholder, /不同意就直接写想让它怎么做/);
    await act(async () => setTextareaValue(env.w, ta, "先把 data 挪到 backup 再删"));
    await act(async () => pressEnter(env.w, ta));
    assert.deepEqual(sent, [], "写的话交给审批，不当新消息");
    assert.deepEqual(replies.at(-1), { rid: "req-bash-2", dec: "deny", answers: undefined, msg: "先把 data 挪到 backup 再删" });
    assert.deepEqual(env.errors, []);
  } finally {
    await env.cleanup();
  }
});

test("Claude 原生模式：AskUserQuestion 提问表单支持点选与底部输入框直接打字回复（不误走 onSend）", async () => {
  const env = mountDom();
  const { createElement, act, ChatSurface } = env;
  try {
    const replies: Array<{ rid: string; dec: string; answers?: Record<string, string> }> = [];
    const sent: string[] = [];
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            attention: "confirm",
            channel: baseChannel({
              turn: { seq: 1, status: "awaiting_approval", stopReason: null, startedAt: 1, endedAt: null },
              approval: {
                requestId: "req-ask-1",
                replyable: true,
                toolName: "AskUserQuestion",
                kind: "other",
                command: null,
                path: null,
                oldText: null,
                newText: null,
                diff: null,
                detail: null,
                alwaysLabel: null,
                questions: [
                  {
                    question: "输出格式选哪种？",
                    header: "格式",
                    multiSelect: false,
                    options: [
                      { label: "Markdown 报告", description: "适合直接阅读" },
                      { label: "JSON 数据", description: "适合脚本继续处理" },
                    ],
                  },
                ],
              },
            }),
            onSend: async (t: string) => {
              sent.push(t);
              return null;
            },
            onChannelReply: async (rid: string, dec: string, answers?: Record<string, string>) => {
              replies.push({ rid, dec, answers });
              return true;
            },
          }),
        ),
      );
    });
    assert.ok(env.rootEl.textContent?.includes("输出格式选哪种？"), "应渲染原生提问标题");
    assert.ok(env.rootEl.textContent?.includes("Markdown 报告"), "应渲染原生提问选项");

    // 在底部输入框直接打字回答：应直接提交给原生提问卡而不是走 onSend
    const ta = env.rootEl.querySelector("textarea") as HTMLTextAreaElement;
    assert.ok(ta, "应存在底部输入框");
    await act(async () => {
      setTextareaValue(env.w, ta, "两份都给我");
    });
    await act(async () => {
      pressEnter(env.w, ta);
    });
    assert.equal(sent.length, 0, "原生提问激活时底部输入框不应误走 onSend");
    assert.deepEqual(replies, [
      { rid: "req-ask-1", dec: "allow", answers: { "输出格式选哪种？": "两份都给我" } },
    ]);
    // 只打一个序号 = 选第几项（卡上每项行尾标了序号，2026-11-29）
    await act(async () => {
      setTextareaValue(env.w, ta, "2");
    });
    await act(async () => {
      pressEnter(env.w, ta);
    });
    assert.equal(sent.length, 0);
    assert.deepEqual(replies.at(-1), { rid: "req-ask-1", dec: "allow", answers: { "输出格式选哪种？": "JSON 数据" } });
    assert.deepEqual(env.errors, []);
  } finally {
    await env.cleanup();
  }
});

test("Claude 原生模式：ExitPlanMode 方案卡支持「帮我批准热切」「每次问我」以及底部输入框提修改意见", async () => {
  const env = mountDom();
  const { createElement, act, ChatSurface } = env;
  try {
    const replies: Array<{ rid: string; dec: string; msg?: string }> = [];
    const inlineSwitched: string[] = [];
    const planLeft: Array<string | null> = [];
    const sent: string[] = [];

    const planChannel = baseChannel({
      turn: { seq: 1, status: "awaiting_approval", stopReason: null, startedAt: 1, endedAt: null },
      approval: {
        requestId: "req-plan-1",
        replyable: true,
        toolName: "ExitPlanMode",
        kind: "other",
        command: null,
        path: "/tmp/work/plan.md",
        oldText: null,
        newText: null,
        diff: null,
        detail: null,
        alwaysLabel: null,
        plan: "1. 更新解析逻辑\n2. 补齐单元测试",
      },
    });

    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            attention: "confirm",
            channel: planChannel,
            onSend: async (t: string) => {
              sent.push(t);
              return null;
            },
            onChannelReply: async (rid: string, dec: string, _a?: unknown, msg?: string) => {
              replies.push({ rid, dec, msg });
              return true;
            },
            onInlinePermission: (tier: string) => inlineSwitched.push(tier),
            onPlanLeft: (tier: string | null) => planLeft.push(tier),
          }),
        ),
      );
    });

    assert.ok(env.rootEl.textContent?.includes("方案写好了，要按它开工吗？"));
    const goAutoBtn = findButton(env.rootEl, "按方案开工（帮我批准）");
    const goAskBtn = findButton(env.rootEl, "按方案开工（每次问我）");
    assert.ok(goAutoBtn && goAskBtn, "原生方案卡应同时提供「帮我批准」与「每次问我」开工按钮");

    // 1. 点「按方案开工（帮我批准）」：先放行 ExitPlanMode，随后同步热切 auto 并通知离开计划模式
    await act(async () => {
      goAutoBtn.click();
      await Promise.resolve();
    });
    assert.deepEqual(replies[0], { rid: "req-plan-1", dec: "allow", msg: undefined });
    assert.deepEqual(planLeft, ["auto"]);
    assert.deepEqual(inlineSwitched, ["auto"]);

    // 点过就锁住、留一行回执（2026-11-29）：同一张方案卡不能再点另一种开工
    assert.ok(env.rootEl.textContent?.includes("已开工，日常操作自动放行"), "开工后留回执");
    assert.equal(findButton(env.rootEl, "按方案开工（每次问我）")?.disabled, true, "点过之后其余开工项停用");

    // 2. 下一份方案（新的请求 id）点「按方案开工（每次问我）」：只放行并通知 ask（Claude 批准后本身就回 default，不额外发切 auto）
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            attention: "confirm",
            channel: { ...planChannel, approval: { ...planChannel.approval!, requestId: "req-plan-2" } },
            onSend: async (t: string) => {
              sent.push(t);
              return null;
            },
            onChannelReply: async (rid: string, dec: string, _a?: unknown, msg?: string) => {
              replies.push({ rid, dec, msg });
              return true;
            },
            onInlinePermission: (tier: string) => inlineSwitched.push(tier),
            onPlanLeft: (tier: string | null) => planLeft.push(tier),
          }),
        ),
      );
    });
    await act(async () => {
      findButton(env.rootEl, "按方案开工（每次问我）")!.click();
      await Promise.resolve();
    });
    assert.deepEqual(replies[1], { rid: "req-plan-2", dec: "allow", msg: undefined });
    assert.deepEqual(planLeft, ["auto", "ask"]);
    assert.deepEqual(inlineSwitched, ["auto"]);

    // 3. 在底部输入框直接提修改意见：拦截走 onRevise（带意见 deny），不误走 onSend
    const ta = env.rootEl.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      setTextareaValue(env.w, ta, "把第二步拆成两个测试");
    });
    await act(async () => {
      pressEnter(env.w, ta);
    });
    assert.equal(sent.length, 0, "原生方案卡激活时底部输入框不应误走 onSend");
    assert.deepEqual(replies[2], { rid: "req-plan-2", dec: "deny", msg: "把第二步拆成两个测试" });
    assert.deepEqual(env.errors, []);
  } finally {
    await env.cleanup();
  }
});

test("原生模式权限热切与回合中发话：Claude 原地切 ask/auto、full 走重开；Kimi 三档原地热切且回合中走 Mesa 排队", async () => {
  const env = mountDom();
  const { createElement, act, ChatSurface } = env;
  try {
    const inlineCalls: string[] = [];
    let restarts = 0;
    const picked: Array<[string, string | null | undefined]> = [];

    // —— Claude 原生：ask/auto 热切，full 走重开 ——
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            attention: "done",
            channel: baseChannel({
              turn: { seq: 1, status: "completed", stopReason: "end_turn", startedAt: 1, endedAt: 2 },
            }),
            launchPick: baseLaunchPick("claude-code", ["ask", "auto", "full"]),
            onPickLaunch: {
              agent: () => {},
              profile: () => {},
              model: () => {},
              effort: () => {},
              permission: (p: string, m?: string | null) => picked.push([p, m]),
            },
            onInlinePermission: (t: string) => inlineCalls.push(`claude:${t}`),
            onRestartPermission: () => {
              restarts += 1;
            },
          }),
        ),
      );
    });
    const claudePermBtn = findButton(env.rootEl, "请求批准");
    assert.ok(claudePermBtn, "底部应显示当前权限芯片「请求批准」");
    await act(async () => claudePermBtn.click());
    const autoItem = findButton(env.rootEl, "帮我批准");
    assert.ok(autoItem, "权限菜单应列出「帮我批准」");
    await act(async () => autoItem.click());
    assert.deepEqual(inlineCalls, ["claude:auto"], "Claude 原生切「帮我批准」应原地热切不重开");
    assert.equal(restarts, 0);

    // 再点「完全访问」：应弹确认框并走重开
    await act(async () => claudePermBtn.click());
    const fullItem = findButton(env.rootEl, "完全访问");
    assert.ok(fullItem, "权限菜单应列出「完全访问」");
    await act(async () => fullItem.click());
    assert.equal(env.confirmHost.calls.length, 1, "Claude 切「完全访问」应先弹风险确认");
    assert.equal(restarts, 1, "Claude 原生切「完全访问」应走重开接回");

    // —— Kimi ACP：三档原地热切（含完全访问）+ 生成中可排队发话（走 Mesa 队列，不给终端 Ctrl+S 按钮） ——
    const sentKimi: string[] = [];
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "kimi",
            attention: "working",
            channel: baseChannel({
              agent: "kimi",
              kind: "acp",
              turn: { seq: 2, status: "running", stopReason: null, startedAt: 10, endedAt: null },
            }),
            launchPick: baseLaunchPick("kimi", ["ask", "auto", "full"]),
            onSend: async (t: string) => {
              sentKimi.push(t);
              return null;
            },
            onPickLaunch: {
              agent: () => {},
              profile: () => {},
              model: () => {},
              effort: () => {},
              permission: (p: string, m?: string | null) => picked.push([p, m]),
            },
            onInlinePermission: (t: string) => inlineCalls.push(`kimi:${t}`),
            onRestartPermission: () => {
              restarts += 1;
            },
          }),
        ),
      );
    });
    // Kimi ACP 生成中：占位字与发送区标明「排队」，回车直接送进 Mesa 队列（交 onSend），不出终端模式「插进这一轮」按钮
    const ta = env.rootEl.querySelector("textarea") as HTMLTextAreaElement;
    assert.ok(
      ta.placeholder.includes("继续输入加入队列，本轮结束后发送"),
      `Kimi ACP 生成中占位字应提示继续输入加入队列，实际：${ta.placeholder}`,
    );
    await act(async () => {
      setTextareaValue(env.w, ta, "顺手再查一下");
    });
    assert.ok(env.rootEl.textContent?.includes("排队"), "Kimi ACP 生成中发送区应显示「排队」");
    assert.equal(findButton(env.rootEl, "插进这一轮"), null, "Kimi ACP 不应出现终端模式的 Ctrl+S 插进这一轮按钮");
    await act(async () => {
      pressEnter(env.w, ta);
    });
    assert.deepEqual(sentKimi, ["顺手再查一下"], "Kimi ACP 生成中回车应送入 Mesa 排队发送链路");

    // Kimi 原生三档原地热切：连「完全访问」也直接热切、不触发重启
    const kimiPermBtn = findButton(env.rootEl, "请求批准");
    assert.ok(kimiPermBtn);
    await act(async () => kimiPermBtn.click());
    const kimiFull = findButton(env.rootEl, "完全访问");
    assert.ok(kimiFull);
    await act(async () => kimiFull.click());
    assert.ok(inlineCalls.includes("kimi:full"), "Kimi ACP 切「完全访问」应经 session/set_mode 原地热切");
    assert.equal(restarts, 1, "Kimi ACP 切完全访问不应触发重启");

    // —— Codex 原生：生成中支持直接插话，不给终端 Esc 立即发送按钮 ——
    const sentCodex: string[] = [];
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "codex",
            attention: "working",
            channel: baseChannel({
              agent: "codex",
              kind: "codex",
              turn: { seq: 3, status: "running", stopReason: null, startedAt: 20, endedAt: null },
            }),
            onSend: async (t: string) => {
              sentCodex.push(t);
              return null;
            },
          }),
        ),
      );
    });
    const codexTa = env.rootEl.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      setTextareaValue(env.w, codexTa, "顺便把边界条件补上");
    });
    assert.ok(env.rootEl.textContent?.includes("排队"), "Codex 原生生成中应走 Mesa 排队并显示「排队」");
    assert.equal(findButton(env.rootEl, "立即发送"), null, "Codex 原生不应出现终端 Esc 立即发送按钮");
    await act(async () => {
      pressEnter(env.w, codexTa);
    });
    assert.deepEqual(sentCodex, ["顺便把边界条件补上"], "Codex 原生生成中回车应走 onSend 入队");

    // —— Grok 原生（ACP）：虽然终端模式下 escInterruptSafe=false，但原生走 session/cancel 应正常渲染停止按钮 ——
    let grokStopped = 0;
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "grok",
            attention: "working",
            channel: baseChannel({
              agent: "grok",
              kind: "acp",
              turn: { seq: 4, status: "running", stopReason: null, startedAt: 30, endedAt: null },
            }),
            onInterrupt: () => {
              grokStopped += 1;
            },
          }),
        ),
      );
    });
    const grokStopBtn = Array.from(env.rootEl.querySelectorAll("button")).find((b) =>
      (b.getAttribute("title") ?? "").includes("经官方协议请求停止"),
    );
    assert.ok(grokStopBtn, "Grok 原生模式应显示走官方协议的停止按钮");
    await act(async () => grokStopBtn.click());
    assert.equal(grokStopped, 1);

    // —— Codex 实时思考流：长段多句原始推理经 thinkingLive 完整展示，不被 48 字状态行截断，正文到来后平滑让位 ——
    const longThought =
      "The user wants a long explanation. First I will outline the background and constraints in detail, then compare two concrete approaches before writing the final answer.";
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "codex",
            attention: "working",
            channel: baseChannel({
              agent: "codex",
              kind: "codex",
              turn: { seq: 5, status: "running", stopReason: null, startedAt: 40, endedAt: null },
              thinking: longThought,
              thinkingLive: longThought,
              liveText: null,
            }),
            liveReply: null,
            liveReplySource: null,
          }),
        ),
      );
    });
    assert.ok(
      env.rootEl.textContent?.includes("compare two concrete approaches before writing the final answer."),
      "Codex 思考流应完整渲染超过 48 字与多句的思考原文，不应截断在首句",
    );
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "codex",
            attention: "working",
            channel: baseChannel({
              agent: "codex",
              kind: "codex",
              turn: { seq: 5, status: "running", stopReason: null, startedAt: 40, endedAt: null },
              thinking: null,
              thinkingLive: null,
              liveText: "下面直接给出完整说明。",
            }),
            liveReply: ["下面直接给出完整说明。"],
            liveReplySource: "markdown",
          }),
        ),
      );
    });
    assert.ok(env.rootEl.textContent?.includes("下面直接给出完整说明。"), "正文开始后应立即切到流式回复");
    assert.ok(!env.rootEl.textContent?.includes("compare two concrete approaches"), "正文开始后思考预览应让位");
    assert.deepEqual(env.errors, []);
  } finally {
    await env.cleanup();
  }
});

test("全八家原生通道综合验收：长思考不截断、中文路径审批拒/允、回合中插话矩阵、Kimi 斜杠命令灰字保留", async () => {
  const env = mountDom();
  const { createElement, act, ChatSurface } = env;
  try {
    // 1. 全八家（三家双客户端 + 五家纯协议原生）均按多句长 thinkingLive 完整渲染（超 48 字不截断）并在正文到来后让位
    const channels: Array<[string, "codex" | "qwen" | "opencode" | "claude-native" | "acp"]> = [
      ["codex", "codex"],
      ["qwen", "qwen"],
      ["opencode", "opencode"],
      ["claude-code", "claude-native"],
      ["kimi", "acp"],
      ["gemini", "acp"],
      ["codebuddy", "acp"],
      ["grok", "acp"],
    ];
    let seq = 10;
    for (const [agent, kind] of channels) {
      seq += 1;
      const chunk1 = `第一句先核对 ${agent} 场景。接下来对比 Python、Rust、TypeScript 在桌面工具开发里的打包体积与并发表现，`;
      const chunk2 = `${chunk1}最后检查 Windows 中文路径归一化并收尾——尾段校验标记_${agent}。`;
      await act(async () => {
        env.root.render(
          createElement(
            ChatSurface,
            baseProps({
              agentId: agent,
              attention: "working",
              channel: baseChannel({
                agent,
                kind,
                turn: { seq, status: "running", stopReason: null, startedAt: seq * 10, endedAt: null },
                thinking: chunk1,
                thinkingLive: chunk1,
                liveText: null,
              }),
              liveReply: null,
              liveReplySource: null,
            }),
          ),
        );
      });
      await act(async () => {
        env.root.render(
          createElement(
            ChatSurface,
            baseProps({
              agentId: agent,
              attention: "working",
              channel: baseChannel({
                agent,
                kind,
                turn: { seq, status: "running", stopReason: null, startedAt: seq * 10, endedAt: null },
                thinking: chunk2,
                thinkingLive: chunk2,
                liveText: null,
              }),
              liveReply: null,
              liveReplySource: null,
            }),
          ),
        );
      });
      // useRevealedText 对增量追加按 REVEAL_HORIZON_MS(220ms) 匀速放字，等待匀速动画放完
      const marker = `尾段校验标记_${agent}`;
      for (let i = 0; i < 25 && !env.rootEl.textContent?.includes(marker); i++) {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 40));
        });
      }
      assert.ok(
        env.rootEl.textContent?.includes(marker),
        `${agent}(${kind}) 实时思考流应完整输出超 48 字尾段`,
      );
      await act(async () => {
        env.root.render(
          createElement(
            ChatSurface,
            baseProps({
              agentId: agent,
              attention: "working",
              channel: baseChannel({
                agent,
                kind,
                turn: { seq, status: "running", stopReason: null, startedAt: seq * 10, endedAt: null },
                thinking: null,
                thinkingLive: null,
                liveText: `正文已开始_${agent}`,
              }),
              liveReply: [`正文已开始_${agent}`],
              liveReplySource: "markdown",
            }),
          ),
        );
      });
      assert.ok(env.rootEl.textContent?.includes(`正文已开始_${agent}`), `${agent} 正文应立即接管预览`);
      assert.ok(!env.rootEl.textContent?.includes(`尾段校验标记_${agent}`), `${agent} 正文开始后思考预览应让位`);
    }

    // 2. Windows 中文路径审批卡：命令原文清晰、无 \\?\、点击「拒绝」与「允许」均经 onChannelReply 精准回传
    const replies: Array<{ rid: string; dec: string }> = [];
    const winCmd = 'echo 原生测试 > "C:\\测试目录\\原生测试_中文.txt"';
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "gemini",
            attention: "confirm",
            cwd: "C:\\测试目录",
            channel: baseChannel({
              agent: "gemini",
              kind: "acp",
              turn: { seq: 30, status: "awaiting_approval", stopReason: null, startedAt: 300, endedAt: null },
              approval: {
                requestId: "req-win-zh",
                callId: "call-win-zh",
                kind: "execute",
                toolName: "run_shell_command",
                replyable: true,
                command: winCmd,
                path: null,
                oldText: null,
                newText: null,
                diff: null,
                detail: "写入中文测试文件",
                alwaysLabel: "本会话都允许",
              },
            }),
            onChannelReply: async (rid: string, dec: string) => {
              replies.push({ rid, dec });
              return true;
            },
          }),
        ),
      );
    });
    assert.ok(env.rootEl.textContent?.includes("原生测试_中文.txt"), "审批卡应无乱码展示 Windows 中文文件名");
    assert.ok(!env.rootEl.textContent?.includes("\\\\?\\"), "审批卡不应泄漏 Windows verbatim 前缀");
    const buttons = Array.from(env.rootEl.querySelectorAll("button"));
    const denyBtn = buttons.find((b) => b.textContent?.trim() === "拒绝");
    const allowBtn = buttons.find((b) => b.textContent?.trim().startsWith("允许"));
    const alwaysBtn = buttons.find((b) => b.textContent?.trim() === "本会话都允许");
    assert.ok(denyBtn && allowBtn && alwaysBtn, "ACP 审批卡应提供拒绝、允许与本会话都允许按钮");
    await act(async () => denyBtn.click());
    assert.deepEqual(replies, [{ rid: "req-win-zh", dec: "deny" }]);
    assert.ok(env.rootEl.textContent?.includes("已拒绝，它会换个办法"), "点过之后留回执、按钮锁住");
    // 下一问（新的请求 id）照常能点允许 / 本会话都允许
    for (const [i, label, dec] of [[2, "允许", "allow"], [3, "本会话都允许", "allow_always"]] as const) {
      await act(async () => {
        env.root.render(
          createElement(
            ChatSurface,
            baseProps({
              agentId: "gemini",
              attention: "confirm",
              cwd: "C:\\测试目录",
              channel: baseChannel({
                agent: "gemini",
                kind: "acp",
                turn: { seq: 30 + i, status: "awaiting_approval", stopReason: null, startedAt: 300, endedAt: null },
                approval: {
                  requestId: `req-win-zh-${i}`,
                  kind: "execute",
                  toolName: "run_shell_command",
                  replyable: true,
                  command: winCmd,
                  path: null,
                  oldText: null,
                  newText: null,
                  diff: null,
                  detail: "写入中文测试文件",
                  alwaysLabel: "本会话都允许",
                },
              }),
              onChannelReply: async (rid: string, d: string) => {
                replies.push({ rid, dec: d });
                return true;
              },
            }),
          ),
        );
      });
      const btn = Array.from(env.rootEl.querySelectorAll("button")).find((b) =>
        label === "允许" ? b.textContent?.trim().startsWith("允许") : b.textContent?.trim() === label,
      );
      assert.ok(btn, `第 ${i} 问有「${label}」`);
      await act(async () => btn!.click());
      assert.deepEqual(replies.at(-1), { rid: `req-win-zh-${i}`, dec });
    }

    // 3. 回合中插话矩阵：Qwen / OpenCode 双客户端原生可发；Gemini / CodeBuddy / Grok ACP 提示等本轮结束且回车不误发
    for (const dual of ["qwen", "opencode"] as const) {
      const sent: string[] = [];
      await act(async () => {
        env.root.render(
          createElement(
            ChatSurface,
            baseProps({
              agentId: dual,
              attention: "working",
              channel: baseChannel({
                agent: dual,
                kind: dual,
                turn: { seq: 40, status: "running", stopReason: null, startedAt: 400, endedAt: null },
              }),
              onSend: async (t: string) => {
                sent.push(t);
                return null;
              },
            }),
          ),
        );
      });
      const ta = env.rootEl.querySelector("textarea") as HTMLTextAreaElement;
      await act(async () => setTextareaValue(env.w, ta, `补充一句_${dual}`));
      await act(async () => pressEnter(env.w, ta));
      assert.deepEqual(sent, [`补充一句_${dual}`], `${dual} 原生回合中应支持经通道发送插话`);
    }
    for (const acpAgent of ["gemini", "codebuddy", "grok", "qwen"] as const) {
      const sent: string[] = [];
      await act(async () => {
        env.root.render(
          createElement(
            ChatSurface,
            baseProps({
              agentId: acpAgent,
              attention: "working",
              channel: baseChannel({
                agent: acpAgent,
                kind: "acp",
                turn: { seq: 50, status: "running", stopReason: null, startedAt: 500, endedAt: null },
              }),
              onSend: async (t: string) => {
                sent.push(t);
                return null;
              },
            }),
          ),
        );
      });
      const ta = env.rootEl.querySelector("textarea") as HTMLTextAreaElement;
      await act(async () => setTextareaValue(env.w, ta, `排队_${acpAgent}`));
      assert.ok(env.rootEl.textContent?.includes("排队"), `${acpAgent} ACP 回合中应提示排队发送`);
      await act(async () => pressEnter(env.w, ta));
      assert.deepEqual(sent, [`排队_${acpAgent}`], `${acpAgent} ACP 回合中回车应进入 Mesa 排队队列`);
    }

    // 4. Kimi ACP 斜杠命令结果（/usage、/help）以 command_output 留在对话流中不消失
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "kimi",
            attention: "done",
            messages: [
              {
                role: "user",
                blocks: [{ kind: "command_output", text: "/usage\n本月已用 12%", toolName: null }],
                timestamp: "2026-11-27T04:50:00Z",
                usage: null,
              },
            ],
            channel: baseChannel({
              agent: "kimi",
              kind: "acp",
              turn: { seq: 60, status: "completed", stopReason: "end_turn", startedAt: 600, endedAt: 601 },
            }),
          }),
        ),
      );
    });
    assert.ok(env.rootEl.textContent?.includes("/usage"), "Kimi 原生 /usage 命令记录应保留在对话里");
    assert.ok(env.rootEl.textContent?.includes("本月已用 12%"), "Kimi 原生 /usage 结果内容应可见");

    // 5. 实时思考视窗限高渐隐与展开/收起：短思考不出冗余按钮；超过 6 行出顶渐隐与「展开」，点开去限高、点「收起」恢复
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "codex",
            attention: "working",
            channel: baseChannel({
              agent: "codex",
              kind: "codex",
              turn: { seq: 70, status: "running", stopReason: null, startedAt: 700, endedAt: null },
              thinkingLive: "短思考，只有两行。\n不需要展开按钮。",
            }),
            liveReply: null,
            liveReplySource: null,
          }),
        ),
      );
    });
    assert.ok(env.rootEl.querySelector(".ccode-thinking-window"), "实时思考预览默认使用限高视窗");
    assert.equal(env.rootEl.querySelector(".ccode-thinking-window-fade"), null, "短思考不加顶部渐隐");
    assert.equal(findButton(env.rootEl, "展开"), null, "短思考不显示多余的展开按钮");

    const multiLineThought = Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 行思考内容：对比方案并检查边界条件。`).join("\n");
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "codex",
            attention: "working",
            channel: baseChannel({
              agent: "codex",
              kind: "codex",
              turn: { seq: 71, status: "running", stopReason: null, startedAt: 710, endedAt: null },
              thinkingLive: multiLineThought,
            }),
            liveReply: null,
            liveReplySource: null,
          }),
        ),
      );
    });
    assert.ok(env.rootEl.querySelector(".ccode-thinking-window-fade"), "超过 6 行的长思考应加顶部渐隐");
    const expandBtn = findButton(env.rootEl, "展开");
    assert.ok(expandBtn, "超过 6 行的长思考应提供「展开」按钮");
    assert.equal(expandBtn.getAttribute("aria-expanded"), "false");
    await act(async () => expandBtn.click());
    assert.equal(env.rootEl.querySelector(".ccode-thinking-window"), null, "点击展开后应取消限高显示完整思考");
    assert.equal(env.rootEl.querySelector(".ccode-thinking-window-fade"), null, "点击展开后应去掉顶部渐隐");
    const collapseBtn = findButton(env.rootEl, "收起");
    assert.ok(collapseBtn, "展开态应提供「收起」按钮");
    assert.equal(collapseBtn.getAttribute("aria-expanded"), "true");
    await act(async () => collapseBtn.click());
    assert.ok(env.rootEl.querySelector(".ccode-thinking-window-fade"), "点击收起后应回到限高渐隐视窗");
    assert.deepEqual(env.errors, []);
  } finally {
    await env.cleanup();
  }
});

test("信任目录卡（2026-11-29）：标题是一句问话，路径另起一行缩写；主目录写成风险行", async () => {
  const env = mountDom();
  const { createElement, act, ChatSurface } = env;
  try {
    const answers: boolean[] = [];
    const trust = (path: string) => ({
      path,
      options: ["Yes, proceed", "No, exit"],
      selected: 0,
      yesIndex: 0,
      noIndex: 1,
    });
    const render = (path: string) =>
      act(async () => {
        env.root.render(
          createElement(
            ChatSurface,
            baseProps({
              attention: "confirm",
              channel: null,
              trustPrompt: trust(path),
              onAnswerTrust: (yes: boolean) => answers.push(yes),
            }),
          ),
        );
      });
    await render("/Users/u/projects/thesis");
    const text = env.rootEl.textContent ?? "";
    assert.ok(text.includes("信任这个目录吗？"), "标题是问话");
    assert.ok(text.includes("~/projects/thesis"), "路径缩写成 ~/…");
    assert.ok(!text.includes("（/Users/u/projects/thesis）"), "路径不再塞进标题括号");
    assert.equal(env.rootEl.querySelector('[aria-label="风险提示"]'), null, "普通项目目录不出风险行");
    await act(async () => findButton(env.rootEl, "信任此目录")!.click());
    assert.deepEqual(answers, [true]);

    await render("/Users/u");
    assert.ok(env.rootEl.querySelector('[aria-label="风险提示"]')?.textContent?.includes("这是你的主目录"), "主目录写成风险行");
    assert.deepEqual(env.errors, []);
  } finally {
    await env.cleanup();
  }
});

test("原生流式渲染加固：审批弹出保留前置说明、不误杀重复短回复、Codex 思考小标题去裸星号", async () => {
  const env = mountDom();
  const { createElement, act, ChatSurface } = env;
  try {
    // 1. 模型先流式输出说明，紧接着请求工具审批：审批卡弹出期间，未落盘的前置说明必须保留在上方不消失
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            attention: "confirm",
            channel: baseChannel({
              turn: { seq: 1, status: "awaiting_approval", stopReason: null, startedAt: 1, endedAt: null },
              liveText: "我先运行测试脚本确认当前报错原因：",
              approval: {
                requestId: "req-keep-pretext",
                replyable: true,
                toolName: "Bash",
                kind: "execute",
                command: "npm test",
                path: null,
                oldText: null,
                newText: null,
                diff: null,
                detail: null,
                alwaysLabel: "本会话都允许",
              },
            }),
            liveReply: ["我先运行测试脚本确认当前报错原因："],
            liveReplySource: "markdown",
          }),
        ),
      );
    });
    assert.ok(
      env.rootEl.textContent?.includes("我先运行测试脚本确认当前报错原因："),
      "原生审批弹出期间，审批前流式输出的正文说明不应消失",
    );
    assert.ok(env.rootEl.textContent?.includes("npm test"), "审批卡应同屏显示");
    assert.equal(env.rootEl.querySelector(".ccode-live-caret"), null, "等待审批时不亮闪烁光标");

    // 2. 新一轮开头恰好是上一轮长回复里的短句（如「好的」）：原生通道不误走 sameAsPrevReply 拦截
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            attention: "working",
            messages: [
              { role: "user", blocks: [{ kind: "text", text: "第一问", toolName: null }], timestamp: null, usage: null, id: "u1" },
              { role: "assistant", blocks: [{ kind: "text", text: "好的，我来帮你检查一下全部配置文件。", toolName: null }], timestamp: null, usage: null, id: "a1" },
              { role: "user", blocks: [{ kind: "text", text: "第二问", toolName: null }], timestamp: null, usage: null, id: "u2" },
            ],
            channel: baseChannel({
              turn: { seq: 2, status: "running", stopReason: null, startedAt: 10, endedAt: null },
              liveText: "好的",
            }),
            liveReply: ["好的"],
            liveReplySource: "markdown",
          }),
        ),
      );
    });
    assert.ok(env.rootEl.querySelector(".ccode-live-md")?.textContent?.includes("好的"), "原生模式短回复不应被上一轮子串拦截");

    // 3. Codex 思考摘要里的 **小标题** 渲染为粗体，不露出裸星号
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "codex",
            attention: "working",
            channel: baseChannel({
              agent: "codex",
              kind: "codex",
              turn: { seq: 3, status: "running", stopReason: null, startedAt: 20, endedAt: null },
              thinking: "**梳理渲染链路**\n先检查流式组件。",
              thinkingLive: "**梳理渲染链路**\n先检查流式组件。",
              liveText: null,
            }),
            liveReply: null,
            liveReplySource: null,
          }),
        ),
      );
    });
    assert.equal(env.rootEl.querySelector(".ccode-thinking-window strong")?.textContent, "梳理渲染链路");
    assert.equal(env.rootEl.querySelector(".ccode-thinking-window")?.textContent?.includes("**"), false);
    assert.deepEqual(env.errors, []);
  } finally {
    await env.cleanup();
  }
});

test("原生 ACP Mesa 发送队列气泡：画在实时回复下方，支持队首立即发送、原地编辑保留附件、撤回与暂停态", async () => {
  const env = mountDom();
  const { createElement, act, ChatSurface } = env;
  try {
    const calls: string[] = [];
    const actions = {
      withdraw: (id: string) => calls.push(`withdraw:${id}`),
      startEdit: (id: string) => calls.push(`startEdit:${id}`),
      cancelEdit: () => calls.push("cancelEdit"),
      commitEdit: (id: string, text: string) => calls.push(`commitEdit:${id}:${text}`),
      sendNow: (id: string) => calls.push(`sendNow:${id}`),
    };
    const runningChannel = baseChannel({
      agent: "kimi",
      kind: "acp",
      turn: { seq: 1, status: "running", stopReason: null, startedAt: 100, endedAt: null },
      liveText: "正在分析你的代码…",
    });

    // 1. 回合进行中两条排队：画在实时流式回复下方；仅第 1 条有「立即发送」，两条均有「编辑 / 撤回」
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "kimi",
            attention: "working",
            channel: runningChannel,
            liveReply: ["正在分析你的代码…"],
            liveReplySource: "markdown",
            acpQueue: {
              items: [
                { id: "q1", text: "顺便检查边界条件\n/tmp/chart.png", createdAt: 101 },
                { id: "q2", text: "最后补单测", createdAt: 102 },
              ],
              paused: false,
              sendingNowId: null,
              editingId: null,
            },
            acpQueueActions: actions,
          }),
        ),
      );
    });
    const liveEl = env.rootEl.querySelector(".ccode-live-md");
    const queueEl = env.rootEl.querySelector("[data-acp-queue='1']") as HTMLElement;
    const composerBox = env.rootEl.querySelector(".ccode-composer-box");
    assert.ok(liveEl && queueEl && composerBox, "流式回复、停靠待发队列卡与输入框均应渲染");
    assert.ok(
      Boolean(liveEl.compareDocumentPosition(queueEl) & env.w.Node.DOCUMENT_POSITION_FOLLOWING),
      "待发队列卡必须位于当前轮实时回复下方",
    );
    assert.ok(
      Boolean(queueEl.compareDocumentPosition(composerBox) & env.w.Node.DOCUMENT_POSITION_FOLLOWING),
      "待发队列卡应停靠在输入框正上方",
    );
    assert.ok(queueEl.textContent?.includes("待发队列"));
    assert.ok(queueEl.textContent?.includes("本轮结束后发送"));
    const row1 = env.rootEl.querySelector("[data-acp-queued-item='q1']") as HTMLElement;
    const row2 = env.rootEl.querySelector("[data-acp-queued-item='q2']") as HTMLElement;
    const byAria = (el: HTMLElement, label: string) =>
      el.querySelector<HTMLButtonElement>(`button[aria-label='${label}']`);
    assert.ok(byAria(row1, "立即发送"), "第 1 条待发行应给「立即发送」图标按钮");
    assert.ok(byAria(row2, "立即发送"), "第 2 条待发行同样应给「立即发送」图标按钮");
    await act(async () => byAria(row1, "立即发送")!.click());
    await act(async () => byAria(row1, "编辑")!.click());
    await act(async () => byAria(row2, "撤回")!.click());
    assert.deepEqual(calls, ["sendNow:q1", "startEdit:q1", "withdraw:q2"]);

    // 2. 原地编辑态：只改人话正文、自动保留图片附件原路径，Enter 提交
    calls.length = 0;
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "kimi",
            attention: "working",
            channel: runningChannel,
            acpQueue: {
              items: [
                { id: "q1", text: "顺便检查边界条件\n/tmp/chart.png", createdAt: 101 },
                { id: "q2", text: "最后补单测", createdAt: 102 },
              ],
              paused: false,
              sendingNowId: null,
              editingId: "q1",
            },
            acpQueueActions: actions,
          }),
        ),
      );
    });
    const editor = env.rootEl.querySelector("[data-acp-queued-editor='q1']") as HTMLElement;
    assert.ok(editor, "应展开队列内原地编辑器");
    assert.ok(editor.textContent?.includes("chart.png"), "编辑器应展示保留的附件芯片");
    const editTa = editor.querySelector("textarea") as HTMLTextAreaElement;
    assert.equal(editTa.value, "顺便检查边界条件", "编辑器文本框不应暴露图片原始路径");
    await act(async () => setTextareaValue(env.w, editTa, "重点检查空输入边界"));
    await act(async () => pressEnter(env.w, editTa));
    assert.deepEqual(calls, ["commitEdit:q1:重点检查空输入边界\n/tmp/chart.png"]);

    // 3. 正在「立即发送」等待打断态：显示「正在停下这一轮，马上发送」，仍保留「撤回」图标可中止插队
    calls.length = 0;
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "kimi",
            attention: "working",
            channel: runningChannel,
            acpQueue: {
              items: [{ id: "q1", text: "马上处理", createdAt: 101 }],
              paused: false,
              sendingNowId: "q1",
              editingId: null,
            },
            acpQueueActions: actions,
          }),
        ),
      );
    });
    const cancellingQueue = env.rootEl.querySelector("[data-acp-queue='1']") as HTMLElement;
    const cancellingRow = env.rootEl.querySelector("[data-acp-queued-item='q1']") as HTMLElement;
    assert.ok(cancellingQueue.textContent?.includes("正在停下这一轮，马上发送"));
    assert.equal(byAria(cancellingRow, "立即发送"), null);
    assert.equal(byAria(cancellingRow, "编辑"), null);
    assert.ok(byAria(cancellingRow, "撤回"), "等待取消期间仍应允许撤回中止插队");

    // 4. 暂停态（普通停止 / 回合失败后）：写「已暂停排队」，操作切为「发送」图标
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "kimi",
            attention: "done",
            channel: baseChannel({
              agent: "kimi",
              kind: "acp",
              turn: { seq: 1, status: "cancelled", stopReason: "cancelled", startedAt: 100, endedAt: 200 },
            }),
            acpQueue: {
              items: [{ id: "q1", text: "等我确认再发", createdAt: 101 }],
              paused: true,
              sendingNowId: null,
              editingId: null,
            },
            acpQueueActions: actions,
          }),
        ),
      );
    });
    const pausedQueue = env.rootEl.querySelector("[data-acp-queue='1']") as HTMLElement;
    const pausedRow = env.rootEl.querySelector("[data-acp-queued-item='q1']") as HTMLElement;
    assert.ok(pausedQueue.textContent?.includes("已暂停排队"));
    assert.ok(byAria(pausedRow, "发送"), "暂停态应显示「发送」图标按钮");
    assert.ok(byAria(pausedRow, "编辑"));
    assert.ok(byAria(pausedRow, "撤回"));

    // 5. 发送中（busy = true）输入框保持可用且不失焦，发完一条可连续输入下一条
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "kimi",
            attention: "working",
            busy: true,
            channel: runningChannel,
            acpQueue: { items: [], paused: false, sendingNowId: null, editingId: null },
            acpQueueActions: actions,
          }),
        ),
      );
    });
    const composerTa = env.rootEl.querySelector(".ccode-composer-text") as HTMLTextAreaElement;
    assert.ok(composerTa, "应渲染主输入框");
    assert.equal(composerTa.disabled, false, "busy 期间不得禁用输入框，避免浏览器强制失焦");

    // 5. 编辑队首期间上一轮已自然结束（未暂停）：保存按钮显示「保存并发送」
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "kimi",
            attention: "done",
            channel: baseChannel({
              agent: "kimi",
              kind: "acp",
              turn: { seq: 1, status: "completed", stopReason: "end_turn", startedAt: 100, endedAt: 200 },
            }),
            acpQueue: {
              items: [{ id: "q1", text: "正在改这句话", createdAt: 101 }],
              paused: false,
              sendingNowId: null,
              editingId: "q1",
            },
            acpQueueActions: actions,
          }),
        ),
      );
    });
    const idleEditor = env.rootEl.querySelector("[data-acp-queued-editor='q1']") as HTMLElement;
    assert.ok(findButton(idleEditor, "保存并发送"), "编辑期间当前轮已结束时主按钮应显示「保存并发送」");
    assert.deepEqual(env.errors, []);
  } finally {
    await env.cleanup();
  }
});

test("原生 ACP / Claude 动态斜杠命令与实时计划卡渲染", async () => {
  const env = mountDom();
  const { createElement, act, ChatSurface } = env;
  try {
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "grok",
            attention: "working",
            channel: baseChannel({
              agent: "grok",
              kind: "acp",
              turn: { seq: 1, status: "running", stopReason: null, startedAt: 100, endedAt: null },
              plan: [
                { text: "扫描测试目录", status: "completed" },
                { text: "核对原生协议字段", status: "in_progress" },
              ],
              commands: [
                { name: "my-workflow", description: "执行自定义工作流" },
                { name: "help", description: "CLI help" },
              ],
              usage: { used: 32000, size: 128000 },
            }),
          }),
        ),
      );
    });
    const planWrap = env.rootEl.querySelector("[data-live-channel-plan='1']") as HTMLElement | null;
    assert.ok(planWrap, "活跃回合收到 ACP plan 后应实时渲染计划卡");
    assert.ok(planWrap.textContent?.includes("计划 · 1/2 已完成"));
    assert.ok(planWrap.textContent?.includes("核对原生协议字段"));

    // 在输入框敲 /my 弹出动态命令菜单
    const ta = env.rootEl.querySelector("textarea") as HTMLTextAreaElement;
    assert.ok(ta);
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(ta, "/my");
      ta.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    assert.ok(env.rootEl.textContent?.includes("/my-workflow"), "斜杠菜单应展示 CLI 动态上报的自定义命令");
    assert.ok(env.rootEl.textContent?.includes("执行自定义工作流"));
    assert.deepEqual(env.errors, []);
  } finally {
    await env.cleanup();
  }
});

test("原生活跃回合实时工具时间线：展开流式输出与行内 diff、折叠子 Agent 进展并自动去重已落盘步骤", async () => {
  const env = mountDom();
  const { createElement, act, ChatSurface } = env;
  try {
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "claude-code",
            attention: "working",
            messages: [
              { role: "user", blocks: [{ kind: "text", text: "帮我改代码并跑测试", toolName: null }], timestamp: null, usage: null },
              { role: "assistant", blocks: [{ kind: "tool_use", text: '{"file_path":"a.ts"}', toolName: "Read", callId: "persisted-1" }], timestamp: null, usage: null },
            ],
            channel: baseChannel({
              agent: "claude-code",
              kind: "claude-native",
              turn: { seq: 2, status: "running", stopReason: null, startedAt: 200, endedAt: null },
              liveTools: [
                // 已落盘且已完成的普通步骤：应自动让位不重复画
                { callId: "persisted-1", name: "Read", input: '{"file_path":"a.ts"}', status: "completed", startedAt: 201, endedAt: 202 },
                // 带有 ACP/原生实时 diff 的工具步骤：展开可见红绿差异行
                {
                  callId: "edit-1",
                  name: "Edit",
                  input: '{"file_path":"src/demo.ts"}',
                  status: "completed",
                  diff: { path: "src/demo.ts", oldText: "const x = 1;", newText: "const x = 2;" },
                  startedAt: 203,
                  endedAt: 204,
                },
                // 正在跑的子任务父工具 + 两个子 Agent 工具步骤
                { callId: "agent-1", name: "Agent", input: '{"description":"检查测试"}', status: "running", startedAt: 205 },
                { callId: "sub-1", parentId: "agent-1", name: "Bash", input: '{"command":"npm test"}', status: "running", outputTail: "running tests...", startedAt: 206 },
              ],
            }),
          }),
        ),
      );
    });
    const timeline = env.rootEl.querySelector("[data-live-turn-timeline='1']") as HTMLElement | null;
    assert.ok(timeline, "活跃回合应渲染实时工具时间线");
    assert.equal(timeline.querySelector("[data-live-tool='persisted-1']"), null, "已落盘普通步骤不应重复画");
    const editRow = timeline.querySelector("[data-live-tool='edit-1']") as HTMLElement | null;
    assert.ok(editRow, "带实时 diff 的步骤应展示");
    assert.ok(timeline.querySelector("[data-live-subagent='agent-1']")?.textContent?.includes("子任务进展 · 1 步（1 进行中）"));

    // 点击编辑行展开实时 diff
    const editBtn = editRow!.querySelector("button") as HTMLButtonElement;
    await act(async () => {
      editBtn.click();
    });
    const detail = timeline.querySelector("[data-live-tool-detail='edit-1']") as HTMLElement | null;
    assert.ok(detail, "点击后应展开实时 diff 详情");
    assert.ok(detail.textContent?.includes("const x = 2;"));
    // 视觉统一：去掉外层圆角框头栏「实时步骤」，全屏仅留一处 M▁ 领衔正在跑的顶层步骤
    assert.equal(timeline.textContent?.includes("实时步骤"), false, "实时工具应与过程行统一为平铺样式，不再套独立卡片头");
    assert.equal(env.rootEl.querySelectorAll(".ccode-status-mark").length, 1, "全屏应仅保留一处 M▁ 主角光标");

    // 模拟 edit-1 落盘并结束本轮：用户刚才手动点开过 edit-1，落盘移交且收尾后应保持展开不强收
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "claude-code",
            attention: "done",
            messages: [
              { role: "user", blocks: [{ kind: "text", text: "帮我改代码并跑测试", toolName: null }], timestamp: null, usage: null },
              {
                role: "assistant",
                blocks: [
                  { kind: "tool_use", text: '{"file_path":"a.ts"}', toolName: "Read", callId: "persisted-1" },
                  { kind: "tool_use", text: '{"file_path":"src/demo.ts","old_string":"const x = 1;","new_string":"const x = 2;"}', toolName: "Edit", callId: "edit-1" },
                ],
                timestamp: "2026-12-11T05:00:00Z",
                usage: null,
              },
              {
                role: "user",
                blocks: [
                  { kind: "tool_result", text: "ok", toolName: null, callId: "persisted-1" },
                  { kind: "tool_result", text: "ok", toolName: null, callId: "edit-1" },
                ],
                timestamp: "2026-12-11T05:00:02Z",
                usage: null,
              },
              {
                role: "assistant",
                blocks: [{ kind: "text", text: "已经改好并通过测试。", toolName: null }],
                timestamp: "2026-12-11T05:00:05Z",
                usage: null,
              },
            ],
            channel: baseChannel({
              agent: "claude-code",
              kind: "claude-native",
              turn: { seq: 2, status: "completed", stopReason: "end_turn", startedAt: 200, endedAt: 500 },
              liveTools: [],
            }),
          }),
        ),
      );
    });
    const turnToggle = Array.from(env.rootEl.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("已工作"),
    );
    assert.ok(turnToggle, "回合结束后应展示「已工作」汇总头");
    assert.equal(turnToggle!.getAttribute("aria-expanded"), "true", "用户手动展开过实时工具详情的轮次，结束时应保留展开不强收");
    assert.ok(env.rootEl.textContent?.includes("const x = 2;"), "已展开的工具差异应无缝继承到落盘过程行");
    assert.deepEqual(env.errors, []);
  } finally {
    await env.cleanup();
  }
});

test("过程详细程度「简洁」：进行中不列步骤、不铺思考，由状态行说正在做什么；换回常规立刻列出", async () => {
  const env = mountDom();
  const { createElement, act, ChatSurface, useAppStore } = env;
  const before = useAppStore.getState().settings;
  const running = { callId: "run-1", name: "Bash", input: '{"command":"npm test"}', status: "running", startedAt: 201 };
  const show = (extra: Record<string, unknown>, channel: Record<string, unknown>) =>
    act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "claude-code",
            attention: "working",
            messages: [
              { role: "user", blocks: [{ kind: "text", text: "跑一下测试", toolName: null }], timestamp: null, usage: null },
              { role: "assistant", blocks: [{ kind: "tool_use", text: '{"file_path":"a.ts"}', toolName: "Read", callId: "r1" }], timestamp: null, usage: null },
              { role: "user", blocks: [{ kind: "tool_result", text: "ok", toolName: null, callId: "r1" }], timestamp: null, usage: null },
            ],
            ...extra,
            channel: baseChannel({
              agent: "claude-code",
              kind: "claude-native",
              turn: { seq: 2, status: "running", stopReason: null, startedAt: 200, endedAt: null },
              ...channel,
            }),
          }),
        ),
      );
    });
  const marks = () => env.rootEl.querySelectorAll(".ccode-status-mark").length;
  try {
    await act(async () => useAppStore.setState({ settings: { ...before, chatProcess: "brief" } }));
    // AI 说了半句就去跑工具：那句话还没落盘，状态行照样在
    await show(
      { liveReply: ["我先跑一遍测试。"], liveReplySource: "markdown" },
      { activity: running, liveTools: [running] },
    );
    assert.equal(env.rootEl.querySelector("[data-live-turn-timeline='1']"), null);
    assert.match(env.rootEl.textContent ?? "", /我先跑一遍测试。/);
    assert.match(env.rootEl.textContent ?? "", /运行\s*npm test/);
    assert.doesNotMatch(env.rootEl.textContent ?? "", /a\.ts/, "读过的文件不列");
    assert.equal(marks(), 1, "只留状态行那一处 M▁");

    await show({}, { thinkingLive: "先看失败的那条用例", liveTools: [] });
    assert.equal(env.rootEl.querySelector("[data-live-thinking='1']"), null);
    // 状态字至少停 STATUS_MIN_DWELL_MS 才换，等它换过来
    for (let i = 0; i < 100 && !/思考中/.test(env.rootEl.textContent ?? ""); i++) {
      await act(async () => new Promise((r) => setTimeout(r, 50)));
    }
    assert.match(env.rootEl.textContent ?? "", /思考中/);

    await act(async () => useAppStore.setState({ settings: { ...before, chatProcess: "normal" } }));
    await show({}, { activity: running, liveTools: [running] });
    assert.ok(env.rootEl.querySelector("[data-live-turn-timeline='1']"));
    assert.match(env.rootEl.textContent ?? "", /a\.ts/);
    assert.deepEqual(env.errors, []);
  } finally {
    await act(async () => useAppStore.setState({ settings: before }));
    await env.cleanup();
  }
});

test("原生通道工具调用后二次思考不被未落盘前置说明遮挡", async () => {
  const env = mountDom();
  const { createElement, act, ChatSurface } = env;
  try {
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "claude-code",
            attention: "working",
            messages: [
              { role: "user", blocks: [{ kind: "text", text: "帮我查一下两个模块", toolName: null }], timestamp: null, usage: null },
            ],
            liveReply: ["我先看一下这两个文件。"],
            liveReplySource: "markdown",
            channel: baseChannel({
              agent: "claude-code",
              kind: "claude-native",
              turn: { seq: 3, status: "running", stopReason: null, startedAt: 300, endedAt: null },
              thinkingLive: "已经读完第一个文件，接下来分析第二个文件的调用关系。",
            }),
          }),
        ),
      );
    });
    const text = env.rootEl.textContent ?? "";
    assert.ok(text.includes("我先看一下这两个文件"), "前置说明正文应保留展示");
    const thinkingEl = env.rootEl.querySelector("[data-live-thinking='1']") as HTMLElement | null;
    assert.ok(thinkingEl, "原生通道二次思考不应被前置未落盘正文吞掉");
    assert.ok(thinkingEl.textContent?.includes("已经读完第一个文件"));
    assert.deepEqual(env.errors, []);
  } finally {
    await env.cleanup();
  }
});

test("每轮改动摘要卡（Turn Diff Card）行内批注带入输入框，以及 ACP 计划模式无重启按方案开工", async () => {
  const env = mountDom();
  const { createElement, act, ChatSurface } = env;
  try {
    const inlinePerms: string[] = [];
    const planLeft: Array<string | null> = [];
    const sent: string[] = [];
    await act(async () => {
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            agentId: "kimi",
            attention: "done",
            cwd: "/repo",
            launchPick: {
              agentId: "kimi",
              profileId: "p1",
              profiles: [{ value: "p1", label: "Kimi" }],
              models: ["kimi-k2.5"],
              model: "kimi-k2.5",
              effortLevels: [],
              effort: "",
              permission: "discuss",
              permissionMode: "ask",
              permissionModes: ["ask", "auto", "full"],
              readonlySupported: true,
              editable: true,
            },
            channel: baseChannel({
              agent: "kimi",
              kind: "acp",
              turn: { seq: 1, status: "completed", stopReason: "end_turn", startedAt: 100, endedAt: 200 },
            }),
            messages: [
              { role: "user", blocks: [{ kind: "text", text: "出方案并改一下 demo.ts", toolName: null }], timestamp: null, usage: null },
              {
                role: "assistant",
                blocks: [
                  {
                    kind: "tool_use",
                    callId: "ed-1",
                    toolName: "Edit",
                    text: JSON.stringify({ file_path: "/repo/src/demo.ts", old_string: "const a = 1;", new_string: "const a = 2;" }),
                  },
                  { kind: "tool_result", callId: "ed-1", toolName: null, text: "ok" },
                  { kind: "text", text: "方案如下：第一步修改 demo.ts。", toolName: null },
                ],
                timestamp: null,
                usage: null,
              },
            ],
            onInlinePermission: (tier: string) => inlinePerms.push(tier),
            onPlanLeft: (tier: string | null) => planLeft.push(tier),
            onSend: async (text: string) => {
              sent.push(text);
              return null;
            },
          }),
        ),
      );
    });

    // 1. Turn Diff Card 默认收起为通栏细卡并直接提供右侧「审阅」入口，展开后可对差异行写批注并带入输入框
    const card = env.rootEl.querySelector("[data-turn-diff-card='1']") as HTMLElement | null;
    assert.ok(card, "完成修改文件的回合应渲染每轮改动摘要卡");
    assert.ok(card.className.includes("w-full"), "本轮改动卡折叠态也应与对话列等宽（w-full）");
    assert.ok(card.textContent?.includes("本轮改动 · 1 个文件"));
    assert.ok(findButton(card, "审阅"), "折叠态右侧也应常驻一键审阅入口");
    await act(async () => {
      (card.querySelector("button") as HTMLButtonElement).click();
    });
    assert.ok(findButton(card, "审阅"), "展开后顶栏右侧继续保留一键审阅入口");
    const fileRow = card.querySelector("[data-turn-diff-file='demo.ts']") as HTMLElement | null;
    assert.ok(fileRow);
    assert.ok(fileRow.querySelector("[data-file-symbol='ts']"), "TS 文件应渲染专业 TS 矢量图标");
    const fileToggle = fileRow.querySelector("button[data-row-toggle='1']") as HTMLButtonElement | null;
    assert.ok(fileToggle, "文件行应提供整行展开开关");
    assert.equal(fileToggle.getAttribute("aria-expanded"), "false");
    assert.ok(fileRow.querySelector("button[aria-label='在改动里对比 demo.ts']"), "文件行应提供右侧对比入口");
    await act(async () => {
      fileToggle.click();
    });
    assert.equal(fileToggle.getAttribute("aria-expanded"), "true");
    const hunk = card.querySelector("[data-turn-diff-hunk='demo.ts']") as HTMLElement | null;
    assert.ok(hunk?.querySelector(".bg-diff-add-bg .text-l2"), "行内差异正文应走中性阅读色 text-l2 而非整行染绿");
    const annotateBtn = card.querySelector("button[aria-label^='批注第']") as HTMLButtonElement | null;
    assert.ok(annotateBtn, "差异行应提供行内批注入口");
    await act(async () => {
      annotateBtn.click();
    });
    const input = card.querySelector("input[aria-label='输入行内批注']") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(input, "改成 const a = 3");
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () => {
      findButton(card, "添加批注")!.click();
    });
    assert.ok(card.querySelector("[data-turn-diff-annotations='1']")?.textContent?.includes("待回传批注（1）"));
    await act(async () => {
      findButton(card, "带入输入框")!.click();
    });
    const composer = env.rootEl.querySelector("textarea") as HTMLTextAreaElement;
    assert.ok(composer.value.includes("demo.ts") && composer.value.includes("改成 const a = 3"), "批注应结构化带入主输入框");

    // 2. ACP 计划模式方案就绪条：点击「按方案开工（帮我批准）」原地热切权限并发送开工句
    const planBar = env.rootEl.querySelector("[data-acp-plan-bar='1']") as HTMLElement | null;
    assert.ok(planBar, "ACP 只讨论模式答完后应展示无重启按方案开工栏");
    await act(async () => {
      findButton(planBar, "按方案开工（帮我批准）")!.click();
    });
    assert.deepEqual(inlinePerms, ["auto"]);
    assert.deepEqual(planLeft, ["auto"]);
    assert.ok(sent.some((s) => s.includes("按上面的方案开始实施")));
    assert.deepEqual(env.errors, []);
  } finally {
    await env.cleanup();
  }
});

test("按对话持久化草稿、ACP 排队快捷键闭环（↑ 编辑最新 / Ctrl+Enter 立即发送）与附件体积展示", async () => {
  const env = mountDom();
  const { createElement, act, ChatSurface } = env;
  const g = globalThis as Record<string, unknown>;
  try {
    g.__nativeInvoke = async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "file_stamp" && args?.path === "/repo/docs/spec.pdf") {
        return { size: 2_621_440, modifiedMs: 1_700_000_000_000 };
      }
      return undefined;
    };

    const startedEdits: string[] = [];
    const triggeredSendNow: string[] = [];
    const immediateSent: string[] = [];
    const normalSent: string[] = [];

    const acpQueue = {
      items: [
        { id: "q1", text: "第一条排队消息", createdAt: 1 },
        { id: "q2", text: "第二条排队消息", createdAt: 2 },
      ],
      editingId: null,
      paused: false,
      sendingNowId: null,
    };
    const acpQueueActions = {
      withdraw: () => {},
      startEdit: (id: string) => startedEdits.push(id),
      cancelEdit: () => {},
      commitEdit: () => {},
      sendNow: (id: string) => triggeredSendNow.push(id),
      sendImmediate: async (text: string) => {
        immediateSent.push(text);
        return null;
      },
    };

    const renderSession = async (opts: {
      sessionId: string;
      attention?: "done" | "working" | "confirm" | null;
      externalInsert?: { text: string; send: boolean; token: number } | null;
      seedPaths?: boolean;
    }) => {
      await act(async () => {
        env.root.render(
          createElement(
            ChatSurface,
            baseProps({
              agentId: "kimi",
              sessionId: opts.sessionId,
              tabId: `tab-${opts.sessionId}`,
              cwd: "/repo",
              attention: opts.attention ?? "working",
              channel: baseChannel({
                agent: "kimi",
                kind: "acp",
                turn:
                  (opts.attention ?? "working") === "working"
                    ? { seq: 1, status: "running", stopReason: null, startedAt: 100, endedAt: null }
                    : { seq: 1, status: "completed", stopReason: "end_turn", startedAt: 100, endedAt: 200 },
              }),
              acpQueue,
              acpQueueActions,
              externalInsert: opts.externalInsert ?? null,
              onSend: async (text: string) => {
                normalSent.push(text);
                return null;
              },
            }),
          ),
        );
      });
    };

    // 1. 回合进行中空输入框：按 ↑ 优先进入最新一条 ACP 排队消息编辑，按 Ctrl+Enter 触发队首立即发送
    await renderSession({ sessionId: "sess-a", attention: "working" });
    const ta = env.rootEl.querySelector("textarea") as HTMLTextAreaElement;
    assert.ok(ta.placeholder.includes("立即发送"), "ACP 生成中占位字应提示立即发送快捷键");
    await act(async () => {
      ta.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    });
    assert.deepEqual(startedEdits, ["q2"], "空框按 ↑ 应编辑最新一条待发消息");

    await act(async () => {
      ta.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    assert.deepEqual(triggeredSendNow, ["q1"], "空框按 Ctrl+Enter 应触发队首立即发送");

    // 2. 输入草稿后切到会话 B 再切回会话 A：草稿按对话独立保留与还原
    await act(async () => {
      setTextareaValue(env.w, ta, "会话A未发草稿");
    });
    await renderSession({ sessionId: "sess-b", attention: "working" });
    assert.equal((env.rootEl.querySelector("textarea") as HTMLTextAreaElement).value, "", "切到会话 B 应清空框并读取 B 的草稿");
    await act(async () => {
      setTextareaValue(env.w, env.rootEl.querySelector("textarea") as HTMLTextAreaElement, "会话B草稿");
    });
    await renderSession({ sessionId: "sess-a", attention: "working" });
    assert.equal((env.rootEl.querySelector("textarea") as HTMLTextAreaElement).value, "会话A未发草稿", "切回会话 A 应还原未发草稿");

    // 3. 有内容时按 Ctrl+Enter：走 sendImmediate 立即发送并清除会话 A 草稿
    await act(async () => {
      const box = env.rootEl.querySelector("textarea") as HTMLTextAreaElement;
      box.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    assert.deepEqual(immediateSent, ["会话A未发草稿"]);
    assert.equal((env.rootEl.querySelector("textarea") as HTMLTextAreaElement).value, "");
    // 再次切走并切回 A：确认草稿已被清除
    await renderSession({ sessionId: "sess-b", attention: "working" });
    assert.equal((env.rootEl.querySelector("textarea") as HTMLTextAreaElement).value, "会话B草稿");
    await renderSession({ sessionId: "sess-a", attention: "working" });
    assert.equal((env.rootEl.querySelector("textarea") as HTMLTextAreaElement).value, "");

    // 4. 附件卡显示经 file_stamp 返回的体积标签（2.5 MB）
    window.localStorage.setItem(
      "mesa.composer.drafts.v1",
      JSON.stringify({
        "session:sess-c": { text: "帮我看这份文档", paths: ["/repo/docs/spec.pdf"], updatedAt: Date.now() },
      }),
    );
    await renderSession({ sessionId: "sess-c", attention: "done" });
    for (let i = 0; i < 10 && !env.rootEl.querySelector("[data-attachment-size='1']"); i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
    }
    const sizeEl = env.rootEl.querySelector("[data-attachment-size='1']") as HTMLElement | null;
    assert.ok(sizeEl, "附件卡应渲染体积标签");
    assert.ok(sizeEl.textContent?.includes("2.5 MB"), `应显示 2.5 MB，实际：${sizeEl.textContent}`);
    assert.deepEqual(env.errors, []);
  } finally {
    delete g.__nativeInvoke;
    await env.cleanup();
  }
});

test("回合工作区检查点（Checkpoint / Rewind）：用户气泡回退按钮、差异预览弹窗、确认恢复并带回输入框", async () => {
  const env = mountDom();
  const { createElement, act, ChatSurface } = env;
  try {
    const previewCalls: string[] = [];
    const restoreCalls: string[] = [];
    const cp0 = {
      id: "cp-1",
      sessionKey: "session:s-cp",
      turnIndex: 0,
      label: "重构 parser.ts 并补测试",
      cwd: "/repo",
      kind: "git",
      createdAtMs: 1000,
      fileCount: 4,
    };

    const renderCp = async (attention: "done" | "working") => {
      await act(async () => {
        env.root.render(
          createElement(
            ChatSurface,
            baseProps({
              agentId: "kimi",
              sessionId: "s-cp",
              cwd: "/repo",
              attention,
              channel: baseChannel({
                agent: "kimi",
                kind: "acp",
                turn:
                  attention === "working"
                    ? { seq: 1, status: "running", stopReason: null, startedAt: 100, endedAt: null }
                    : { seq: 1, status: "completed", stopReason: "end_turn", startedAt: 100, endedAt: 200 },
              }),
              messages: [
                {
                  role: "user",
                  blocks: [{ kind: "text", text: "重构 parser.ts 并补测试", toolName: null }],
                  timestamp: null,
                  usage: null,
                },
                {
                  role: "assistant",
                  blocks: [{ kind: "text", text: "已修改 parser.ts。", toolName: null }],
                  timestamp: null,
                  usage: null,
                },
              ],
              checkpoints: [cp0],
              onPreviewCheckpoint: async (cp: typeof cp0) => {
                previewCalls.push(cp.id);
                return {
                  id: cp.id,
                  cwd: cp.cwd,
                  kind: "git",
                  files: [
                    { path: "src/parser.ts", action: "restore" },
                    { path: "src/legacy.ts", action: "create" },
                    { path: "src/extra.ts", action: "delete" },
                  ],
                  unchangedCount: 2,
                };
              },
              onRestoreCheckpoint: async (cp: typeof cp0) => {
                restoreCalls.push(cp.id);
                return { restored: 2, deleted: 1 };
              },
            }),
          ),
        );
      });
    };

    // 1. 生成中打开回退弹窗：展示差异文件清单，但禁止点击确认回退按钮
    await renderCp("working");
    const rewindBtnWhileBusy = env.rootEl.querySelector("button[aria-label='回退到此步']") as HTMLButtonElement | null;
    assert.ok(rewindBtnWhileBusy, "有匹配检查点的用户气泡应渲染回退到此步按钮");
    await act(async () => {
      rewindBtnWhileBusy.click();
    });
    const busyDialog = env.rootEl.querySelector("[data-checkpoint-dialog='1']") as HTMLElement | null;
    assert.ok(busyDialog, "点击回退按钮应弹出差异预览确认框");
    assert.ok(busyDialog.textContent?.includes("仅恢复工作区文件，不改写各家 CLI 的原始对话记录"));
    assert.ok(busyDialog.textContent?.includes("先停止当前回合"));
    const busyConfirm = findButton(busyDialog, "确认回退文件")!;
    assert.equal(busyConfirm.disabled, true, "生成中不应允许直接回退工作区文件");
    await act(async () => {
      findButton(busyDialog, "取消")!.click();
    });

    // 2. 空闲态打开回退弹窗并确认：展示三种文件动作徽标，执行恢复，把原提问带回输入框并显示回执
    await renderCp("done");
    const rewindBtn = env.rootEl.querySelector("button[aria-label='回退到此步']") as HTMLButtonElement;
    await act(async () => {
      rewindBtn.click();
    });
    const dialog = env.rootEl.querySelector("[data-checkpoint-dialog='1']") as HTMLElement;
    assert.ok(dialog);
    assert.ok(dialog.querySelector("[data-checkpoint-file='src/parser.ts']")?.textContent?.includes("恢复修改"));
    assert.ok(dialog.querySelector("[data-checkpoint-file='src/legacy.ts']")?.textContent?.includes("找回已删"));
    assert.ok(dialog.querySelector("[data-checkpoint-file='src/extra.ts']")?.textContent?.includes("删除新增"));

    const confirmBtn = findButton(dialog, "确认回退文件")!;
    assert.equal(confirmBtn.disabled, false);
    await act(async () => {
      confirmBtn.click();
    });
    assert.deepEqual(previewCalls, ["cp-1", "cp-1"]);
    assert.deepEqual(restoreCalls, ["cp-1"]);
    assert.equal(env.rootEl.querySelector("[data-checkpoint-dialog='1']"), null, "确认回退后应关闭弹窗");
    assert.equal(
      (env.rootEl.querySelector("textarea") as HTMLTextAreaElement).value,
      "重构 parser.ts 并补测试",
      "默认勾选时应同时把该轮提问放回输入框修改",
    );
    assert.ok(
      env.rootEl.textContent?.includes("已恢复 2 个文件，删除 1 个新增文件"),
      "输入框上方应展示回退结果提示",
    );
    assert.deepEqual(env.errors, []);
  } finally {
    await env.cleanup();
  }
});

test("Codex 先出方案收尾方案卡：支持逐段批注改方案、等待权限热切后再开工，中断回合不误弹", async () => {
  const env = mountDom();
  const { createElement, act, ChatSurface } = env;
  try {
    const events: string[] = [];
    const sent: string[] = [];
    const planLeft: Array<string | null> = [];
    let allowSwitch = true;

    const planReply = [
      "下面给出完整设计方案：",
      "**一、目录结构**",
      "```text",
      "# 模块入口",
      "src/index.ts",
      "```",
      "**二、数据格式**",
      "采用单文件 JSON 存储。",
    ].join("\n");

    const renderCodex = async (turnStatus: "completed" | "cancelled") => {
      await act(async () => {
        env.root.render(
          createElement(
            ChatSurface,
            baseProps({
              agentId: "codex",
              attention: "done",
              readOnly: false,
              launchPick: {
                agentId: "codex",
                profileId: "p1",
                profiles: [{ value: "p1", label: "Codex" }],
                models: ["glm-5.3-flash"],
                model: "glm-5.3-flash",
                effortLevels: [],
                effort: "",
                permission: "discuss",
                permissionMode: "ask",
                permissionModes: ["ask", "auto", "full"],
                readonlySupported: true,
                editable: true,
              },
              channel: baseChannel({
                agent: "codex",
                kind: "codex",
                canSend: true,
                turn: {
                  seq: 1,
                  status: turnStatus,
                  stopReason: turnStatus === "completed" ? "end_turn" : "cancelled",
                  startedAt: 100,
                  endedAt: 200,
                },
              }),
              messages: [
                { role: "user", blocks: [{ kind: "text", text: "帮我设计目录结构和数据格式", toolName: null }], timestamp: null, usage: null },
                { role: "assistant", blocks: [{ kind: "text", text: planReply, toolName: null }], timestamp: null, usage: null },
              ],
              onInlinePermission: async (tier: string) => {
                events.push(`switch:${tier}`);
                await Promise.resolve();
                return allowSwitch;
              },
              onPlanLeft: (tier: string | null) => {
                events.push(`left:${tier}`);
                planLeft.push(tier);
              },
              onSend: async (text: string) => {
                events.push(`send:${text.slice(0, 8)}`);
                sent.push(text);
                return null;
              },
            }),
          ),
        );
      });
    };

    // 1. 中断回合不误弹方案卡
    await renderCodex("cancelled");
    assert.equal(env.rootEl.querySelector("[data-acp-plan-bar='1']"), null, "中断回合不应弹方案卡");

    // 2. 正常答完后展示 Codex 方案卡，支持逐段批注打包改方案
    await renderCodex("completed");
    const card = env.rootEl.querySelector("[data-acp-plan-bar='1']") as HTMLElement | null;
    assert.ok(card, "Codex 先出方案答完后应展示方案卡");
    assert.ok(card.textContent?.includes("Codex 写好了方案"));
    await act(async () => {
      findButton(card, "逐段批注")!.click();
    });
    const list = card.querySelector("[data-plan-annotate-list='1']") as HTMLElement | null;
    assert.ok(list && list.textContent?.includes("一、目录结构") && list.textContent?.includes("二、数据格式"));
    await act(async () => {
      const annotateBtns = Array.from(list!.querySelectorAll("button")).filter((b) => b.textContent?.trim() === "批注");
      annotateBtns[1]!.click();
    });
    const input = card.querySelector("input[aria-label^='批注方案：']") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(input, "补充字段版本号");
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () => {
      findButton(card, "添加")!.click();
    });
    await act(async () => {
      findButton(card, "按批注改方案")!.click();
    });
    assert.ok(sent[0]?.includes("方案 · 一、目录结构") && sent[0]?.includes("补充字段版本号"));
    assert.deepEqual(planLeft, [], "按批注改方案不应切出先出方案");

    // 3. 权限热切失败时不误发开工句；成功时先等热切完成再发开工句
    allowSwitch = false;
    await act(async () => {
      findButton(card, "按方案开工（帮我批准）")!.click();
    });
    assert.deepEqual(planLeft, [], "热切失败时不应离开先出方案");
    assert.equal(sent.length, 1);

    allowSwitch = true;
    events.length = 0;
    await act(async () => {
      findButton(card, "按方案开工（帮我批准）")!.click();
    });
    assert.deepEqual(events, ["switch:auto", "left:auto", "send:按上面的方案开始"]);
    assert.deepEqual(env.errors, []);
  } finally {
    await env.cleanup();
  }
});

test("R04 V04A/V04B：方案批注与修改意见仅在真实送达确认后清空，失败/连点/切请求迟到回执不丢草稿不伪造送达", async () => {
  const env = mountDom();
  const { createElement, act, ChatSurface } = env;
  try {
    let pendingResolvers: Array<(ok: boolean) => void> = [];
    const calls: Array<{ rid: string; dec: string; msg?: string }> = [];
    const onChannelReply = (rid: string, dec: string, _answers?: Record<string, string>, msg?: string) =>
      new Promise<boolean>((resolve) => {
        calls.push({ rid, dec, msg });
        pendingResolvers.push(resolve);
      });

    const renderPlan = async (requestId: string) => {
      await act(async () => {
        env.root.render(
          createElement(
            ChatSurface,
            baseProps({
              attention: "confirm",
              channel: baseChannel({
                turn: { seq: 1, status: "awaiting_approval", stopReason: null, startedAt: 1, endedAt: null },
                approval: {
                  requestId,
                  replyable: true,
                  toolName: "ExitPlanMode",
                  kind: "plan",
                  command: null,
                  path: "docs/plan.md",
                  oldText: null,
                  newText: null,
                  diff: null,
                  plan: "## 一、检索策略\n先查 PubMed。\n\n## 二、筛选标准\n纳入 RCT。",
                  detail: "方案确认",
                  alwaysLabel: null,
                },
              }),
              onChannelReply,
            }),
          ),
        );
      });
    };

    await renderPlan("plan-req-1");
    await act(async () => {
      findButton(env.rootEl, "逐段批注")!.click();
    });
    const list = env.rootEl.querySelector("[data-plan-annotate-list='1']") as HTMLElement;
    const annotateBtns = Array.from(list.querySelectorAll("button")).filter((b) => b.textContent?.trim() === "批注");
    await act(async () => annotateBtns[0]!.click());

    const secInput = env.rootEl.querySelector("input[aria-label^='批注方案：']") as HTMLInputElement;
    const inputSetter = Object.getOwnPropertyDescriptor(env.w.HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      inputSetter?.call(secInput, "补充 Embase 检索词");
      secInput.dispatchEvent(new env.w.Event("input", { bubbles: true }));
    });
    await act(async () => findButton(env.rootEl, "添加")!.click());
    assert.ok(env.rootEl.textContent?.includes("已添加 1 条方案批注"));

    // 1. 点击发送后处于 sending：连点第二次不重复投递，且批注尚未清空
    const submitBtn = findButton(env.rootEl, "按批注改方案")!;
    await act(async () => {
      submitBtn.click();
      submitBtn.click();
    });
    assert.equal(calls.length, 1, "发送中重复点击不得重复投递");
    assert.ok(env.rootEl.textContent?.includes("正在送达…"));
    assert.ok(env.rootEl.textContent?.includes("补充 Embase 检索词"), "收到真实确认前不得清空批注");

    // 2. 投递失败（返回 false）：原批注完整保留且不伪造回执
    await act(async () => pendingResolvers.shift()!(false));
    assert.equal(env.rootEl.textContent?.includes("已把意见交回去"), false);
    assert.ok(env.rootEl.textContent?.includes("补充 Embase 检索词"), "投递失败后必须保留原批注");
    assert.ok(env.rootEl.querySelector("[role='alert']")?.textContent?.includes("未能送达"));

    // 3. 再次点击发送，期间原请求失效变成 plan-req-2：旧请求迟到 true 回执不得清空草稿、不得伪造送达、不得自动重发
    await act(async () => findButton(env.rootEl, "按批注改方案")!.click());
    assert.equal(calls.length, 2);
    await renderPlan("plan-req-2");
    assert.equal(calls.length, 2, "请求变化后不得自动重发");
    await act(async () => pendingResolvers.shift()!(true));
    assert.equal(env.rootEl.textContent?.includes("已把意见交回去"), false, "旧请求迟到确认不得在当前请求伪造送达");
    assert.ok(env.rootEl.textContent?.includes("补充 Embase 检索词"), "旧请求迟到确认不得清空当前保留批注");
    assert.ok(env.rootEl.querySelector("[role='alert']")?.textContent?.includes("原请求已变化"));

    // 4. 用户核对新请求后手动提交并收到真实确认 true：清空批注并展示单条回执
    await act(async () => findButton(env.rootEl, "按批注改方案")!.click());
    assert.equal(calls.length, 3);
    assert.equal(calls[2]?.rid, "plan-req-2");
    await act(async () => pendingResolvers.shift()!(true));
    assert.ok(env.rootEl.textContent?.includes("已把意见交回去，它在改方案"));
    assert.equal(env.rootEl.textContent?.includes("补充 Embase 检索词"), false, "真实确认送达后清空批注");
    assert.deepEqual(env.errors, []);
  } finally {
    await env.cleanup();
  }
});

test("聊天层底部控件行与左侧设置/圆环操作坞基线对齐：常态与空态卡片贴底无多余下留白，纯居中空态不受影响", async () => {
  const env = mountDom();
  const { createElement, act, ChatSurface, useAppStore } = env;
  try {
    // 1. 活跃对话：输入框底留白 pb-1.5（6px）+ 控件行 h-8（32px），中心线 22px 与左侧 [data-rail-dock] 对齐
    await act(async () => {
      env.root.render(createElement(ChatSurface, baseProps()));
    });
    const activeComposer = env.rootEl.querySelector(".ccode-chat-composer") as HTMLElement;
    const activeFooter = env.rootEl.querySelector('[data-composer-footer="1"]') as HTMLElement;
    assert.ok(activeComposer && activeFooter);
    assert.match(activeComposer.className, /\bpb-1\.5\b/);
    assert.match(activeFooter.className, /\bh-8\b/);

    // 2. 空态展开概览卡：输入框下方的空态占位层仅 shrink-0、无多余 pb-2 留白
    await act(async () => {
      useAppStore.setState({ settings: { ...useAppStore.getState().settings, newChatOverview: true } });
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            messages: [],
            state: "idle",
            running: false,
            channel: null,
          }),
        ),
      );
    });
    const overviewComposer = env.rootEl.querySelector(".ccode-chat-composer") as HTMLElement;
    const overviewStartWrap = overviewComposer.nextElementSibling as HTMLElement;
    assert.ok(overviewStartWrap, "空态下应在输入框后保留占位包装以便平滑切出");
    assert.match(overviewStartWrap.className, /\bshrink-0\b/, "有卡片空态输入框必须贴底");
    assert.doesNotMatch(overviewStartWrap.className, /\bpb-2\b/, "无恢复提示时不得残留 pb-2 空留白把底栏顶高");

    // 3. 空态关闭概览卡且无科研/主对话卡片：恢复经典居中（flex-1）
    await act(async () => {
      useAppStore.setState({ settings: { ...useAppStore.getState().settings, newChatOverview: false } });
      env.root.render(
        createElement(
          ChatSurface,
          baseProps({
            messages: [],
            state: "idle",
            running: false,
            channel: null,
          }),
        ),
      );
    });
    const centeredComposer = env.rootEl.querySelector(".ccode-chat-composer") as HTMLElement;
    const centeredStartWrap = centeredComposer.nextElementSibling as HTMLElement;
    assert.ok(centeredStartWrap);
    assert.match(centeredStartWrap.className, /\bflex-1\b/, "无卡片经典空态保持垂直居中");
    assert.deepEqual(env.errors, []);
  } finally {
    await env.cleanup();
  }
});
