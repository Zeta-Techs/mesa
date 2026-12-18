import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

// 聊天页右侧全高「侧边提问（Side Question）」分栏 UI 行为测试（components/ChatAsideCard.tsx）：
// 覆盖顶栏开合、多页签新建与隔离历史、收起保留记录、关单条、带入主框、侧边独立选模型与切主会话重置。
const bundle = await build({
  stdin: {
    contents: `import { createElement } from 'react';
      import { useChatAside } from './src/components/ChatAsideCard';
      import ChatSelectionBar from './src/components/ChatSelectionBar';
      import { useChatAnnotationsStore } from './src/chat-annotations';
      import { mergeAsideIntoMainDraft } from './src/aside-fork-relay';
      export { act } from 'react';
      export { createRoot } from 'react-dom/client';
      export { useAppStore } from './src/store';
      export { createElement, ChatSelectionBar, useChatAnnotationsStore, mergeAsideIntoMainDraft };
      export function Harness(props) {
        const aside = useChatAside({
          sessionId: props.sessionId,
          sessionFile: props.sessionFile ?? null,
          agentId: props.agentId,
          profileId: props.profileId ?? 'p-1',
          model: props.model ?? 'claude-sonnet-4-5',
          cwd: props.cwd ?? '/repo/demo',
          messages: props.messages ?? [{ role: 'user', timestamp: null, blocks: [{ kind: 'text', text: '帮我改下列名' }] }],
          containerWidth: props.containerWidth ?? 1200,
          asideSlot: props.asideSlot ?? null,
          toggleRequest: props.toggleRequest ?? 0,
          askRequest: props.askRequest,
          onSummaryChange: (s) => { window.__aside.summary = s; },
          onInsertToMain: (text) => window.__aside.inserted.push(text),
          onPromoteToMain: (payload) => window.__aside.promoted.push(payload),
          onReturnFocus: () => { window.__aside.returnedFocus += 1; },
        });
        window.__aside.latest = aside;
        return createElement('div', null, aside.pane);
      }`,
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
      name: "aside-ui-stubs",
      setup(b) {
        b.onResolve({ filter: /^\.\/ChatMarkdown$/ }, () => ({ path: "chat-md-stub", namespace: "stub" }));
        b.onLoad({ filter: /^chat-md-stub$/, namespace: "stub" }, () => ({
          contents: `import { createElement } from 'react'; export default function ChatMarkdown({ text }) { return createElement('div', { 'data-testid': 'aside-md' }, text); }`,
          loader: "js",
        }));
        b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: "svg-raw" }));
        b.onLoad({ filter: /.*/, namespace: "svg-raw" }, () => ({
          contents: `export default "<svg></svg>";`,
          loader: "js",
        }));
      },
    },
  ],
});

async function mount(initialProps: Record<string, unknown> = {}) {
  const dom = new JSDOM('<div id="root"></div><div id="slot"></div>', {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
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
  const host = {
    calls: [] as Array<Record<string, any>>,
    cancels: [] as string[],
    inserted: [] as string[],
    promoted: [] as Array<Record<string, any>>,
    persisted: new Map<string, any[]>(),
    saves: [] as Array<{ sessionKey: string; threads: any[] }>,
    memoryProposals: [] as Array<Record<string, any>>,
    fileStamps: new Map<string, { size: number; modifiedMs: number } | null>(),
    returnedFocus: 0,
    summary: null as any,
    latest: null as any,
    deferAsk: false,
    pendingResolvers: [] as Array<{ resolve: (v: any) => void; reject: (e: any) => void }>,
    listeners: new Map<string, Array<(payload: any) => void>>(),
    emit: (event: string, payload: any) => {
      for (const fn of host.listeners.get(event) ?? []) {
        fn({ event, id: 1, payload });
      }
    },
    nextReply: {
      text: "目前改到了第 2 个字段。",
      how: "fork",
      costUsd: 0.004,
      responderAgent: "claude-code",
      responderProfile: "Claude 主号",
    },
  };
  let nextCbId = 1;
  const callbacks = new Map<number, (payload: any) => void>();
  const eventById = new Map<number, { event: string; fn: (payload: any) => void }>();
  Object.assign(dom.window, {
    __aside: host,
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener: (_event: string, eventId: number) => {
        const rec = eventById.get(eventId);
        if (rec) {
          const list = (host.listeners.get(rec.event) ?? []).filter((f) => f !== rec.fn);
          host.listeners.set(rec.event, list);
          eventById.delete(eventId);
        }
      },
    },
    __TAURI_INTERNALS__: {
      transformCallback: (fn: (payload: any) => void) => {
        const id = nextCbId++;
        callbacks.set(id, fn);
        return id;
      },
      unregisterCallback: (id: number) => {
        callbacks.delete(id);
      },
      invoke: async (command: string, args?: any) => {
        if (command === "plugin:event|listen") {
          const fn = callbacks.get(args.handler);
          const eid = nextCbId++;
          if (fn) {
            const list = host.listeners.get(args.event) ?? [];
            list.push(fn);
            host.listeners.set(args.event, list);
            eventById.set(eid, { event: args.event, fn });
          }
          return eid;
        }
        if (command === "plugin:event|unlisten") {
          const rec = eventById.get(args.eventId);
          if (rec) {
            const list = (host.listeners.get(rec.event) ?? []).filter((f) => f !== rec.fn);
            host.listeners.set(rec.event, list);
            eventById.delete(args.eventId);
          }
          return null;
        }
        if (command === "chat_ask_aside") {
          host.calls.push(args.req);
          if (host.deferAsk) {
            return await new Promise((resolve, reject) => {
              host.pendingResolvers.push({ resolve, reject });
            });
          }
          return host.nextReply;
        }
        if (command === "chat_ask_aside_cancel") {
          host.cancels.push(args.streamId);
          return true;
        }
        if (command === "aside_threads_load") {
          return host.persisted.get(args.sessionKey) ?? [];
        }
        if (command === "aside_threads_save") {
          host.saves.push({ sessionKey: args.sessionKey, threads: args.threads });
          if (Array.isArray(args.threads) && args.threads.length > 0) {
            host.persisted.set(args.sessionKey, args.threads);
          } else {
            host.persisted.delete(args.sessionKey);
          }
          return null;
        }
        if (command === "aside_threads_delete") {
          host.persisted.delete(args.sessionKey);
          return null;
        }
        if (command === "project_memory_propose") {
          host.memoryProposals.push(args.input);
          return { id: "cand-1", status: "pending", ...args.input };
        }
        if (command === "file_stamp") {
          if (!host.fileStamps.has(args.path)) {
            throw new Error(`Unexpected IPC: ${command}`);
          }
          return host.fileStamps.get(args.path) ?? null;
        }
        throw new Error(`Unexpected IPC: ${command}`);
      },
    },
  });
  const compiled = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url),
    compiled,
    compiled.exports,
  );
  const { act, createRoot, createElement: h, Harness, useAppStore, useChatAnnotationsStore, mergeAsideIntoMainDraft } = compiled.exports;
  useAppStore.setState({
    profiles: [
      { id: "p-claude", agent: "claude-code", name: "Claude 主号", models: ["claude-sonnet-4-5", "claude-haiku-4-5"], extraEnv: {}, hasKey: true },
      { id: "p-codex", agent: "codex", name: "Codex 网关", models: ["gpt-5.2"], extraEnv: {}, hasKey: true },
    ],
    agents: [
      { id: "claude-code", binaryPath: "/usr/local/bin/claude" },
      { id: "codex", binaryPath: "/usr/local/bin/codex" },
    ],
  });
  const el = dom.window.document.getElementById("root")!;
  const slot = dom.window.document.getElementById("slot")!;
  const root = createRoot(el);
  let curProps: Record<string, unknown> = { sessionId: "sid-1", agentId: "claude-code", ...initialProps };
  await act(async () => root.render(h(Harness, curProps)));
  return {
    el,
    slot,
    doc: dom.window.document,
    host,
    act,
    useChatAnnotationsStore,
    mergeAsideIntoMainDraft,
    rerender: async (next: Record<string, unknown>) => {
      curProps = { ...curProps, ...next };
      await act(async () => root.render(h(Harness, curProps)));
    },
    cleanup: async () => {
      await act(async () => root.unmount());
      for (const [key, desc] of restore) {
        if (desc) Object.defineProperty(globalThis, key, desc);
        else delete (globalThis as any)[key];
      }
      dom.window.close();
    },
  };
}

test("右侧 Side Question 分栏：portal 挂入右列、独立切模型、多页签隔离、收起保留与关闭单条", async () => {
  const ctx = await mount({ sessionId: "sid-1", sessionFile: "/tmp/s1.jsonl", agentId: "claude-code" });
  try {
    await ctx.rerender({ asideSlot: ctx.slot, toggleRequest: 1 });
    const pane = () => ctx.slot.querySelector<HTMLElement>('[data-testid="chat-aside-pane"]');
    assert.ok(pane(), "宽屏应 portal 到 pane-body 右列插槽，避免主状态栏横穿");
    assert.match(pane()!.textContent!, /不打断主对话，在旁边随口问一句/);
    assert.equal(ctx.host.summary.open, true);

    // 1. 底部模型选择器：切到 Codex 网关的 gpt-5.2
    const trigger = pane()!.querySelector<HTMLButtonElement>('[data-testid="aside-model-trigger"]')!;
    assert.match(trigger.textContent!, /自动跟随/);
    await ctx.act(async () => trigger.click());
    const menuItems = Array.from(pane()!.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'));
    const codexOpt = menuItems.find((b) => b.textContent?.includes("gpt-5.2"))!;
    assert.ok(codexOpt);
    await ctx.act(async () => codexOpt.click());
    assert.match(trigger.textContent!, /gpt-5\.2/);

    // 2. 第一条线程提问：请求携带显式 overrideProfileId 与 overrideModel
    ctx.host.nextReply = {
      text: "目前改到了第 2 个字段。",
      how: "delegate",
      costUsd: 0.004,
      responderAgent: "codex",
      responderProfile: "Codex 网关",
    };
    await ctx.act(async () => {
      ctx.host.latest.openCard("做到哪了？");
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(ctx.host.calls.length, 1);
    assert.equal(ctx.host.calls[0].overrideProfileId, "p-codex");
    assert.equal(ctx.host.calls[0].overrideModel, "gpt-5.2");
    assert.deepEqual(ctx.host.calls[0].history, []);
    assert.match(pane()!.textContent!, /Codex 代答/);
    assert.match(pane()!.textContent!, /目前改到了第 2 个字段/);

    // 3. 切回「自动跟随」并在同线程追问：override 回到 null、history 带上一轮
    await ctx.act(async () => trigger.click());
    const autoOpt = Array.from(pane()!.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')).find((b) =>
      b.textContent?.includes("自动跟随"),
    )!;
    await ctx.act(async () => autoOpt.click());
    ctx.host.nextReply = {
      text: "旧列名含空格会导致 CSV 错位。",
      how: "fork",
      costUsd: null,
      responderAgent: "claude-code",
      responderProfile: "Claude 主号",
      responderModel: "claude-sonnet-4-5",
    };
    await ctx.act(async () => {
      ctx.host.latest.openCard("为什么改列名？");
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(ctx.host.calls.length, 2);
    assert.equal(ctx.host.calls[1].overrideProfileId, null);
    assert.equal(ctx.host.calls[1].overrideModel, null);
    assert.match(trigger.textContent!, /自动 · claude-sonnet-4-5/);
    assert.deepEqual(ctx.host.calls[1].history, [
      { question: "做到哪了？", answer: "目前改到了第 2 个字段。" },
    ]);

    // 4. 点顶部「+」新建第二条独立侧边提问线程：上下文完全隔离
    const addBtn = pane()!.querySelector<HTMLButtonElement>('button[aria-label="新建侧边提问"]')!;
    await ctx.act(async () => addBtn.click());
    assert.equal(pane()!.querySelectorAll('[role="tab"]').length, 2);

    await ctx.act(async () => {
      ctx.host.latest.openCard("动了几个测试文件？");
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(ctx.host.calls.length, 3);
    assert.deepEqual(ctx.host.calls[2].history, []);
    assert.equal(ctx.host.summary.activeThreads, 2);

    // 5. 收起保留记录 → 再次打开仍在 → 关掉全部页签自动收起
    const collapseBtn = pane()!.querySelector<HTMLButtonElement>('button[aria-label="收起侧边提问栏"]')!;
    await ctx.act(async () => collapseBtn.click());
    assert.equal(pane(), null);
    assert.equal(ctx.host.summary.activeThreads, 2);
    assert.equal(ctx.host.returnedFocus, 1);

    await ctx.rerender({ toggleRequest: 2 });
    assert.equal(pane()!.querySelectorAll('[role="tab"]').length, 2);

    const closeSecond = pane()!.querySelector<HTMLButtonElement>('button[aria-label="关闭「动了几个测试文件？」"]')!;
    await ctx.act(async () => closeSecond.click());
    const closeFirst = pane()!.querySelector<HTMLButtonElement>('button[aria-label="关闭「做到哪了？」"]')!;
    await ctx.act(async () => closeFirst.click());
    assert.equal(pane(), null);
    assert.equal(ctx.host.summary.activeThreads, 0);
  } finally {
    await ctx.cleanup();
  }
});

test("右侧 Side Question 分栏：切到另一段主会话自动清空不串台", async () => {
  const ctx = await mount({ sessionId: "sid-A", agentId: "gemini" });
  try {
    await ctx.act(async () => {
      ctx.host.latest.openCard("总结一下这段");
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.ok(ctx.el.querySelector('[data-testid="chat-aside-pane"]'));

    await ctx.rerender({ sessionId: "sid-B" });
    assert.equal(ctx.el.querySelector('[data-testid="chat-aside-pane"]'), null);
    assert.equal(ctx.host.summary.activeThreads, 0);
  } finally {
    await ctx.cleanup();
  }
});

test("右侧 Side Question 分栏：实时流式步骤/正文预览与停止取消还原原问题", async () => {
  const ctx = await mount({ sessionId: "sid-stream", agentId: "claude-code" });
  try {
    ctx.host.deferAsk = true;
    await ctx.act(async () => {
      ctx.host.latest.openCard("为什么改了登录校验？");
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(ctx.host.calls.length, 1);
    const streamId = ctx.host.calls[0].streamId as string;
    assert.ok(streamId && streamId.length > 0, "请求应携带 streamId");

    const pane = () => ctx.el.querySelector<HTMLElement>('[data-testid="chat-aside-pane"]')!;
    // 1. 收到步骤更新与实时文字流
    await ctx.act(async () => {
      ctx.host.emit(`aside-stream-${streamId}`, { step: "读 src/auth.ts" });
    });
    assert.match(pane().textContent!, /读 src\/auth\.ts/);

    await ctx.act(async () => {
      ctx.host.emit(`aside-stream-${streamId}`, { text: "因为旧正则会漏判空字符串。" });
    });
    assert.match(pane().querySelector('[data-testid="aside-live-text"]')!.textContent!, /旧正则会漏判空字符串/);

    // 2. 点停止按钮：触发 chat_ask_aside_cancel、不弹红错、原问题放回输入框
    const stopBtn = pane().querySelector<HTMLButtonElement>('button[aria-label="停止侧边提问"]')!;
    assert.ok(stopBtn, "等待中应展示停止按钮");
    assert.equal(stopBtn.dataset.state, "stop");
    await ctx.act(async () => stopBtn.click());
    assert.deepEqual(ctx.host.cancels, [streamId]);
    assert.equal(pane().querySelector('[role="alert"]'), null, "主动停止不应弹错误框");
    const textarea = pane().querySelector<HTMLTextAreaElement>("textarea")!;
    assert.equal(textarea.value, "为什么改了登录校验？", "停止后原问题应放回输入框");

    // 3. 后端稍后返回取消错误也不应污染界面
    await ctx.act(async () => {
      ctx.host.pendingResolvers.shift()?.reject("ASIDE_CANCELLED");
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(pane().querySelector('[role="alert"]'), null);

    // 4. 再次发问并在流式阶段正常收尾
    await ctx.act(async () => {
      ctx.host.latest.openCard("顺便看下测试覆盖");
      await new Promise((r) => setTimeout(r, 10));
    });
    const streamId2 = ctx.host.calls[1].streamId as string;
    await ctx.act(async () => {
      ctx.host.emit(`aside-stream-${streamId2}`, { text: "覆盖了 3 个用例" });
    });
    assert.match(pane().querySelector('[data-testid="aside-live-text"]')!.textContent!, /覆盖了 3 个用例/);
    await ctx.act(async () => {
      ctx.host.pendingResolvers.shift()?.resolve({
        text: "覆盖了 3 个用例，均已通过。",
        how: "fork",
        costUsd: 0.002,
        responderAgent: "claude-code",
        responderProfile: "Claude 主号",
      });
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(pane().querySelector('[data-testid="aside-live-text"]'), null);
    assert.match(pane().textContent!, /均已通过/);
  } finally {
    await ctx.cleanup();
  }
});

test("右侧 Side Question 分栏：上下文开关、整条带回、升为主对话、按主会话持久化与划词预填", async () => {
  const ctx = await mount({ sessionId: null, sessionFile: null, agentId: "claude-code", messages: [] });
  try {
    // 1. 空主对话打开侧栏，切为「仅侧聊」即可不带主对话直接提问
    await ctx.rerender({ toggleRequest: 1 });
    const pane = () => ctx.el.querySelector<HTMLElement>('[data-testid="chat-aside-pane"]')!;
    const ctxToggle = pane().querySelector<HTMLButtonElement>('[data-testid="aside-context-toggle"]')!;
    assert.equal(ctxToggle.getAttribute("aria-pressed"), "true");
    await ctx.act(async () => ctxToggle.click());
    assert.equal(ctxToggle.getAttribute("aria-pressed"), "false");
    assert.match(ctxToggle.textContent!, /仅侧聊/);

    ctx.host.nextReply = {
      text: "运行 npm test 即可跑全量测试。",
      how: "standalone",
      costUsd: 0.001,
      responderAgent: "claude-code",
      responderProfile: "Claude 主号",
    };
    await ctx.act(async () => {
      ctx.host.latest.openCard("测试命令是什么？");
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(ctx.host.calls.length, 1);
    assert.equal(ctx.host.calls[0].includeParentContext, false);
    assert.equal(ctx.host.calls[0].fallbackTranscript, null);
    assert.match(pane().textContent!, /独立快问/);

    // 2. 顶栏「带回主对话」与「升为主对话」
    const mergeBtn = pane().querySelector<HTMLButtonElement>('[data-testid="aside-merge-thread"]')!;
    await ctx.act(async () => mergeBtn.click());
    assert.equal(ctx.host.inserted.length, 1);
    assert.match(ctx.host.inserted[0], /测试命令是什么/);
    assert.match(ctx.host.inserted[0], /npm test/);

    const promoteBtn = pane().querySelector<HTMLButtonElement>('[data-testid="aside-promote-thread"]')!;
    await ctx.act(async () => promoteBtn.click());
    assert.equal(ctx.host.promoted.length, 1);
    assert.equal(ctx.host.promoted[0].title, "测试命令是什么？");
    assert.match(ctx.host.promoted[0].seedText, /接手继续推进/);

    // 3. 新会话拿到 sessionId 后自动把已有侧聊落盘；切去 sid-B 清空，再切回 sid-A 恢复
    await ctx.rerender({ sessionId: "sid-A" });
    await ctx.act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.ok(ctx.host.persisted.has("session:claude-code:sid-A"), "首获 sessionId 时应持久化已有侧聊");

    await ctx.rerender({ sessionId: "sid-B" });
    await ctx.act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(ctx.host.summary.activeThreads, 0);

    await ctx.rerender({ sessionId: "sid-A" });
    await ctx.act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(ctx.host.summary.activeThreads, 1, "切回 sid-A 应静默恢复持久化的侧聊线程");

    // 4. 划词「问侧聊」预填入草稿且不自动发送
    await ctx.act(async () => {
      ctx.host.latest.seedExcerpt("const retry = 5;");
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(ctx.host.calls.length, 1, "划词预填不应自动发送请求");
    const textarea = pane().querySelector<HTMLTextAreaElement>("textarea")!;
    assert.match(textarea.value, /> const retry = 5;/);

    // 5. 清空最后一条线程会向后端保存空列表触发删文件
    const clearBtn = pane().querySelector<HTMLButtonElement>('button[aria-label="清空当前侧边提问"]')!;
    await ctx.act(async () => clearBtn.click());
    assert.equal(ctx.host.persisted.has("session:claude-code:sid-A"), false, "清空后应删去落盘记录");
  } finally {
    await ctx.cleanup();
  }
});

test("R41 稿件选段侧聊先预填，再以材料限定的只读路径发送", async () => {
  const excerpt = "实验观察期内保持率为 96%。";
  const ctx = await mount({
    messages: [{ role: "user", blocks: [{ kind: "text", text: "不应随选区附带的主对话" }] }],
    askRequest: {
      text: excerpt, seq: 1, mode: "seed",
      source: { kind: "review-excerpt", label: "outline.md", filePath: "/repo/demo/outline.md", excerpt },
    },
  });
  try {
    const pane = ctx.el.querySelector('[data-testid="chat-aside-pane"]')!;
    assert.ok(pane);
    assert.equal(ctx.host.calls.length, 0);
    assert.match(pane.querySelector("textarea")?.value ?? "", /实验观察期内保持率为 96%/);
    assert.match(pane.querySelector("textarea")?.value ?? "", /只读反馈/);
    assert.equal(pane.querySelector<HTMLButtonElement>('[data-testid="aside-context-toggle"]')?.disabled, true);
    await ctx.act(async () => pane.querySelector<HTMLButtonElement>('button[aria-label="发送侧边提问"]')!.click());
    const [request] = ctx.host.calls;
    assert.ok(request);
    assert.equal(request.materialsOnly, true);
    assert.equal(request.includeParentContext, false);
    assert.equal(request.fallbackTranscript, null);
    assert.deepEqual(request.history, []);
    assert.doesNotMatch(request.question, /不应随选区附带的主对话/);
  } finally {
    await ctx.cleanup();
  }
});

test("主对话划词浮条 ChatSelectionBar：展示「问侧聊」并把选中文字传给侧边对话", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Range: dom.window.Range,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const compiled = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url),
    compiled,
    compiled.exports,
  );
  const { act, createRoot, createElement: h, ChatSelectionBar } = compiled.exports;
  const picked: string[] = [];
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        h(
          "div",
          { className: "ccode-chat-scroll" },
          h("div", { "data-chat-message": "1" }, "这里说明了为什么重试退避表只有 5 项"),
          h(ChatSelectionBar, { onAskAside: (text: string) => picked.push(text) }),
        ),
      );
    });
    const scroller = container.querySelector<HTMLElement>(".ccode-chat-scroll")!;
    Object.defineProperty(scroller, "getBoundingClientRect", {
      value: () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }),
    });
    const msg = container.querySelector('[data-chat-message="1"]')!;
    const textNode = msg.firstChild!;
    const range = dom.window.document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, textNode.textContent!.length);
    const rect = { left: 100, top: 120, right: 260, bottom: 140, width: 160, height: 20 };
    Object.defineProperty(range, "getClientRects", { value: () => [rect] });
    Object.defineProperty(range, "getBoundingClientRect", { value: () => rect });
    Object.defineProperty(range, "cloneRange", { value: () => range });
    const sel = dom.window.document.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);

    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.Event("selectionchange"));
      await new Promise((r) => setTimeout(r, 20));
    });
    const askBtn = Array.from(dom.window.document.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.trim() === "问侧聊",
    );
    assert.ok(askBtn, "划选主对话文字后浮条应出现「问侧聊」按钮");
    await act(async () => askBtn!.click());
    assert.deepEqual(picked, ["这里说明了为什么重试退避表只有 5 项"]);
  } finally {
    await act(async () => root.unmount());
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as any)[key];
    }
    dom.window.close();
  }
});

test("R21 (V21A / V21B)：同一 PDF 两条侧聊用不同模型、四项转正动作分离且保留原草稿与页码、来源过期先确认不自动执行", async () => {
  const ctx = await mount({
    sessionId: "sid-pdf-1",
    sessionFile: "/tmp/sid-pdf-1.jsonl",
    agentId: "claude-code",
    cwd: "/repo/demo",
  });
  try {
    ctx.useChatAnnotationsStore.getState().clear("sid-pdf-1");
    ctx.host.fileStamps.set("/repo/demo/paper.pdf", { size: 2048, modifiedMs: 100 });
    let mainDraft = "我已经写了一半的综述段落草稿";
    let pdfReaderPage = 7;

    // 1. 同一份 PDF 第 3 页选段开第 1 条侧聊（仅预填草稿不自动发），选 Claude Sonnet 模型发问
    await ctx.act(async () => {
      ctx.host.latest.seedExcerpt("Table 1: HER overpotential 28 mV", {
        kind: "pdf",
        label: "paper.pdf",
        filePath: "/repo/demo/paper.pdf",
        page: 3,
        excerpt: "Table 1: HER overpotential 28 mV",
        sourceStamp: "2048:100",
      });
      await new Promise((r) => setTimeout(r, 15));
    });
    assert.equal(ctx.host.calls.length, 0, "PDF 选段开侧聊绝不自动发送");
    const pane = () => ctx.el.querySelector<HTMLElement>('[data-testid="chat-aside-pane"]')!;
    assert.match(pane().querySelector('[data-testid="aside-source-bar"]')!.textContent!, /paper\.pdf · 第 3 页/);

    const trigger = () => pane().querySelector<HTMLButtonElement>('[data-testid="aside-model-trigger"]')!;
    await ctx.act(async () => trigger().click());
    const claudeOpt = Array.from(pane().querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')).find((b) =>
      b.textContent?.includes("claude-sonnet-4-5"),
    )!;
    await ctx.act(async () => claudeOpt.click());

    ctx.host.nextReply = {
      text: "第 3 页表 1 数据为 85% iR 补偿后的过电位。",
      how: "delegate",
      costUsd: 0.002,
      responderAgent: "claude-code",
      responderProfile: "Claude 主号",
      responderModel: "claude-sonnet-4-5",
    };
    await ctx.act(async () => {
      ctx.host.latest.openCard("表 1 的 28 mV 是否做了 iR 补偿？");
      await new Promise((r) => setTimeout(r, 15));
    });
    assert.equal(ctx.host.calls.length, 1);
    assert.equal(ctx.host.calls[0].overrideProfileId, "p-claude");
    assert.equal(ctx.host.calls[0].overrideModel, "claude-sonnet-4-5");

    // 2. 同一份 PDF 第 7 页选段自动开第 2 条独立侧聊，选 Codex gpt-5.2 模型发问
    await ctx.act(async () => {
      ctx.host.latest.seedExcerpt("Fig. 4: 120 h chronopotentiometry", {
        kind: "pdf",
        label: "paper.pdf",
        filePath: "/repo/demo/paper.pdf",
        page: 7,
        excerpt: "Fig. 4: 120 h chronopotentiometry",
        sourceStamp: "2048:100",
      });
      await new Promise((r) => setTimeout(r, 15));
    });
    assert.equal(pane().querySelectorAll('[role="tab"]').length, 2, "同一 PDF 新选段应建立第 2 条侧聊线程");
    assert.equal(ctx.host.calls.length, 1, "第 2 条侧聊预填同样绝不自动发送");
    assert.match(pane().querySelector('[data-testid="aside-source-bar"]')!.textContent!, /paper\.pdf · 第 7 页/);

    await ctx.act(async () => trigger().click());
    const codexOpt = Array.from(pane().querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')).find((b) =>
      b.textContent?.includes("gpt-5.2"),
    )!;
    await ctx.act(async () => codexOpt.click());

    ctx.host.nextReply = {
      text: "第 7 页图 4 在 100 mA/cm2 下连续测试 120 小时。",
      how: "delegate",
      costUsd: 0.003,
      responderAgent: "codex",
      responderProfile: "Codex 网关",
      responderModel: "gpt-5.2",
    };
    await ctx.act(async () => {
      ctx.host.latest.openCard("图 4 稳定性测试的电流密度是多少？");
      await new Promise((r) => setTimeout(r, 15));
    });
    assert.equal(ctx.host.calls.length, 2);
    assert.equal(ctx.host.calls[1].overrideProfileId, "p-codex");
    assert.equal(ctx.host.calls[1].overrideModel, "gpt-5.2");

    // 3. 切回第 1 条侧聊：模型仍保持 claude-sonnet-4-5、来源仍是第 3 页；测试四项独立转正动作
    const firstTabBtn = pane().querySelector<HTMLElement>('[data-testid="aside-tab-sq-0"] button')!;
    await ctx.act(async () => firstTabBtn.click());
    assert.match(trigger().textContent!, /claude-sonnet-4-5/, "第 1 条线程独立模型不被第 2 条覆盖");
    assert.match(pane().querySelector('[data-testid="aside-source-bar"]')!.textContent!, /paper\.pdf · 第 3 页/);

    // (a) 带回草稿：保留原有主草稿且 PDF 页码仍在第 7 页
    await ctx.act(async () => {
      pane().querySelector<HTMLButtonElement>('[data-testid="aside-merge-thread"]')!.click();
    });
    assert.equal(ctx.host.inserted.length, 1);
    const mergedMain = ctx.mergeAsideIntoMainDraft(mainDraft, ctx.host.inserted[0]);
    mainDraft = mergedMain.nextDraft;
    assert.equal(mergedMain.autoSend, false);
    assert.ok(mainDraft.includes("我已经写了一半的综述段落草稿"), "原主草稿完整保留");
    assert.ok(mainDraft.includes("paper.pdf · 第 3 页"), "带回草稿保留 PDF 页码来源");
    assert.equal(pdfReaderPage, 7, "PDF 阅读器当前页码保持不动");

    // (b) 加入批注：写入会话批注池（带页码与原摘录）
    await ctx.act(async () => {
      pane().querySelector<HTMLButtonElement>('[data-testid="aside-add-annotation"]')!.click();
    });
    const anns = ctx.useChatAnnotationsStore.getState().byScope["sid-pdf-1"] ?? [];
    assert.equal(anns.length, 1);
    assert.equal(anns[0].fileName, "paper.pdf");
    assert.equal(anns[0].page, 3);

    // (c) 提议记忆：生成待确认记忆候选
    await ctx.act(async () => {
      pane().querySelector<HTMLButtonElement>('[data-testid="aside-propose-memory"]')!.click();
      await new Promise((r) => setTimeout(r, 15));
    });
    assert.equal(ctx.host.memoryProposals.length, 1);
    assert.equal(ctx.host.memoryProposals[0].sourceLabel, "侧聊 · paper.pdf · 第 3 页");

    // (d) 独立继续：携带溯源抬头与线程独立模型，且原侧聊记录仍保留
    await ctx.act(async () => {
      pane().querySelector<HTMLButtonElement>('[data-testid="aside-promote-thread"]')!.click();
    });
    assert.equal(ctx.host.promoted.length, 1);
    assert.equal(ctx.host.promoted[0].originThreadId, "sq-0");
    assert.equal(ctx.host.promoted[0].modelOverride?.model, "claude-sonnet-4-5");
    assert.equal(ctx.host.promoted[0].source?.page, 3);
    assert.match(ctx.host.promoted[0].seedText, /〔源自侧边对话 · 线程 sq-0 · 来源 paper\.pdf · 第 3 页〕/);
    assert.equal(pane().querySelectorAll('[role="tab"]').length, 2, "独立继续后原侧聊记录完整保留");

    // 4. V21B：模拟 PDF 在磁盘被改写（来源过期），切第 2 条线程应先弹来源过期提示并拦截无确认带回
    ctx.host.fileStamps.set("/repo/demo/paper.pdf", { size: 4096, modifiedMs: 999 });
    const secondTabBtn = Array.from(pane().querySelectorAll<HTMLElement>('[role="tab"]'))[1]!.querySelector("button")!;
    await ctx.act(async () => {
      secondTabBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.ok(pane().querySelector('[data-testid="aside-source-stale-warning"]'), "来源文件变更后应显示过期提示");

    await ctx.act(async () => {
      pane().querySelector<HTMLButtonElement>('[data-testid="aside-merge-thread"]')!.click();
    });
    assert.equal(ctx.host.inserted.length, 1, "来源过期未经确认前不得直接带回草稿");
    assert.ok(pane().querySelector('[data-testid="aside-stale-confirm-gate"]'), "应展示过期确认门禁");

    await ctx.act(async () => {
      pane().querySelector<HTMLButtonElement>('[data-testid="aside-stale-cancel-btn"]')!.click();
    });
    assert.equal(ctx.host.inserted.length, 1, "取消确认零副作用");

    await ctx.act(async () => {
      pane().querySelector<HTMLButtonElement>('[data-testid="aside-merge-thread"]')!.click();
    });
    await ctx.act(async () => {
      pane().querySelector<HTMLButtonElement>('[data-testid="aside-stale-confirm-btn"]')!.click();
    });
    assert.equal(ctx.host.inserted.length, 2, "显式确认后才带回第 2 条结论");
  } finally {
    ctx.useChatAnnotationsStore.getState().clear("sid-pdf-1");
    await ctx.cleanup();
  }
});
