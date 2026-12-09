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
      export {
        useOwnerDmInflight,
        startOwnerDmAsk,
        cancelOwnerDmAsk,
      } from './src/owner-dm-inflight';
    `,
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
      name: "owner-dm-inflight-stubs",
      setup(b) {
        b.onResolve({ filter: /^@tauri-apps\/plugin-dialog$/ }, () => ({
          path: "dialog-stub",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^dialog-stub$/, namespace: "stub" }, () => ({
          contents: `export async function open() { return null; }`,
          loader: "js",
        }));
      },
    },
  ],
});

function loadMod() {
  const req = createRequire(import.meta.url);
  const mod = { exports: {} as Record<string, any> };
  const fn = new Function("require", "module", "exports", bundle.outputFiles[0].text);
  fn(req, mod, mod.exports);
  return mod.exports;
}

async function withEnv(
  invokeImpl: (cmd: string, args?: any) => Promise<any>,
  run: (ctx: {
    doc: Document;
    rootEl: HTMLElement;
    mod: Record<string, any>;
    emit: (event: string, payload: unknown) => void;
    activeListenerCount: (event?: string) => number;
  }) => Promise<void>,
) {
  const dom = new JSDOM('<div id="root"></div>', {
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
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  let nextCbId = 1;
  const listeners = new Map<string, Map<number, (payload: any) => void>>();
  const eventById = new Map<number, string>();

  Object.assign(dom.window, {
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener: (event: string, eventId: number) => {
        const ev = eventById.get(eventId) ?? event;
        listeners.get(ev)?.delete(eventId);
        eventById.delete(eventId);
      },
    },
    __TAURI_INTERNALS__: {
      transformCallback: (fn: (payload: any) => void) => {
        const id = nextCbId++;
        (dom.window as any).__cbs = (dom.window as any).__cbs ?? new Map();
        (dom.window as any).__cbs.set(id, fn);
        return id;
      },
      unregisterCallback: (id: number) => {
        (dom.window as any).__cbs?.delete(id);
      },
      invoke: async (cmd: string, args?: any) => {
        if (cmd === "plugin:event|listen") {
          const id = nextCbId++;
          const cb = (dom.window as any).__cbs?.get(args.handler);
          if (cb) {
            if (!listeners.has(args.event)) listeners.set(args.event, new Map());
            listeners.get(args.event)!.set(id, cb);
            eventById.set(id, args.event);
          }
          return id;
        }
        if (cmd === "plugin:event|unlisten") {
          const ev = eventById.get(args.eventId) ?? args.event;
          listeners.get(ev)?.delete(args.eventId);
          eventById.delete(args.eventId);
          return null;
        }
        return invokeImpl(cmd, args);
      },
    },
  });

  try {
    const mod = loadMod();
    await run({
      doc: dom.window.document,
      rootEl: dom.window.document.getElementById("root")!,
      mod,
      emit: (event, payload) => {
        for (const fn of listeners.get(event)?.values() ?? []) {
          fn({ event, id: 0, payload });
        }
      },
      activeListenerCount: (event) => {
        if (event) return listeners.get(event)?.size ?? 0;
        let total = 0;
        for (const m of listeners.values()) total += m.size;
        return total;
      },
    });
  } finally {
    dom.window.close();
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as any)[key];
    }
  }
}

test("切成员不串屏、卸载后仍完整写盘问答与草稿、取消无监听残留", async () => {
  let resolveChat!: (res: any) => void;
  let capturedStreamId = "";
  const appended: Array<{ stepName: string; entry: any }> = [];
  const writtenDrafts: Array<{ stepName: string; content: string }> = [];
  const cancelledIds: string[] = [];

  await withEnv(
    async (cmd, args) => {
      if (cmd === "owner_dm_chat") {
        capturedStreamId = args.req.streamId;
        return new Promise((resolve) => {
          resolveChat = resolve;
        });
      }
      if (cmd === "owner_dm_append") {
        appended.push({ stepName: args.stepName, entry: args.entry });
        return { id: `e-${appended.length}`, ...args.entry };
      }
      if (cmd === "read_task_draft") {
        return { relPath: ".ccode/drafts/lit-search.md", text: "# 任务书", revision: "r1" };
      }
      if (cmd === "write_task_draft") {
        writtenDrafts.push({ stepName: args.stepName, content: args.content });
        return { relPath: ".ccode/drafts/lit-search.md", revision: "r2" };
      }
      if (cmd === "owner_dm_cancel") {
        cancelledIds.push(args.streamId);
        return true;
      }
      return null;
    },
    async ({ rootEl, mod, emit, activeListenerCount }) => {
      const { createElement, act, createRoot, useOwnerDmInflight, startOwnerDmAsk, cancelOwnerDmAsk } = mod;

      function Probe({ stepName }: { stepName: string }) {
        const snap = useOwnerDmInflight("/tmp/proj-a", stepName);
        return createElement(
          "div",
          {
            "data-active": snap.active ? "1" : "0",
            "data-text": snap.active?.streamingText ?? "",
            "data-step": snap.active?.streamingStep ?? "",
            "data-ver": String(snap.completedVersion),
          },
          snap.active?.question ?? "",
        );
      }

      const root = createRoot(rootEl);
      await act(async () => {
        root.render(createElement(Probe, { stepName: "文献检索" }));
      });

      // 启动步骤 A 的只读问答
      let askPromise!: Promise<boolean>;
      await act(async () => {
        askPromise = startOwnerDmAsk({
          projectPath: "/tmp/proj-a",
          stepName: "文献检索",
          memberShortName: "检索",
          question: "补充 2025 年最新文献",
          targetShortName: "检索",
          targetName: "文献检索",
          isAdvisor: false,
          profileId: "p1",
          model: "glm-5",
          effort: null,
          fallbackAgent: "claude-code",
          fallbackDraft: "# 任务书",
          hasWorkspace: false,
        });
        await Promise.resolve();
      });

      assert.ok(capturedStreamId.startsWith("dm-"));
      assert.equal(activeListenerCount(`owner-dm-stream-${capturedStreamId}`), 1);

      // 推送流式增量，步骤 A 视图实时看到
      await act(async () => {
        emit(`owner-dm-stream-${capturedStreamId}`, { step: "检索项目文件…", delta: "好的，" });
        emit(`owner-dm-stream-${capturedStreamId}`, { delta: "先补 2025 年。" });
      });
      let el = rootEl.firstElementChild!;
      assert.equal(el.getAttribute("data-active"), "1");
      assert.equal(el.getAttribute("data-text"), "好的，先补 2025 年。");
      assert.equal(el.getAttribute("data-step"), "检索项目文件…");

      // 切到步骤 B：完全隔离，不串屏
      await act(async () => {
        root.render(createElement(Probe, { stepName: "文献精读" }));
      });
      el = rootEl.firstElementChild!;
      assert.equal(el.getAttribute("data-active"), "0");
      assert.equal(el.getAttribute("data-text"), "");

      // 切回步骤 A：立刻接回在途流式内容
      await act(async () => {
        root.render(createElement(Probe, { stepName: "文献检索" }));
      });
      el = rootEl.firstElementChild!;
      assert.equal(el.getAttribute("data-active"), "1");
      assert.equal(el.getAttribute("data-text"), "好的，先补 2025 年。");

      // 在回答返回前彻底卸载组件（模拟用户切回群聊或切换主页面）
      await act(async () => {
        root.unmount();
      });

      // 返回最终答案 + draftPlan：即便视图已卸载，仍完整落盘问答与草稿
      resolveChat({
        text: "已按要求补入 2025 年检索范围。",
        how: "direct",
        responderAgent: "direct-api",
        responderProfile: "GLM",
        responderModel: "glm-5",
        proposals: {
          draftPlan: {
            summary: "扩展检索年份至 2025",
            decisions: [{ q: "年份范围", answer: "2015–2025" }],
            additions: "- 覆盖 2025 年新发综述",
          },
        },
      });
      const ok = await askPromise;
      assert.equal(ok, true);
      assert.equal(activeListenerCount(), 0, "问答结束后流式监听应彻底释放");
      assert.equal(appended.length, 2, "应落盘 qa 条目与 draft_plan 卡片");
      assert.equal(appended[0].stepName, "文献检索");
      assert.equal(appended[0].entry.kind, "qa");
      assert.equal(appended[1].entry.kind, "draft_plan");
      assert.equal(writtenDrafts.length, 1, "草稿应已自动更新");
      assert.ok(writtenDrafts[0].content.includes("2025"));

      // 重新挂载步骤 A：completedVersion 已递增，active 为 0
      const root2 = createRoot(rootEl);
      await act(async () => {
        root2.render(createElement(Probe, { stepName: "文献检索" }));
      });
      el = rootEl.firstElementChild!;
      assert.equal(el.getAttribute("data-active"), "0");
      assert.equal(el.getAttribute("data-ver"), "1");

      // 再次发起并测试取消流程
      let rejectChat!: (err: Error) => void;
      const ask2 = startOwnerDmAsk({
        projectPath: "/tmp/proj-a",
        stepName: "文献精读",
        memberShortName: "精读",
        question: "先停一下这个问题",
        targetShortName: "精读",
        targetName: "文献精读",
        isAdvisor: false,
        profileId: "p1",
        model: "glm-5",
        effort: null,
        fallbackAgent: "claude-code",
        fallbackDraft: "",
        hasWorkspace: true,
      });
      // 给 owner_dm_chat 替换一个 reject 路径，验证 cancelOwnerDmAsk 返回原问题
      await Promise.resolve();
      const restoredQ = await cancelOwnerDmAsk("/tmp/proj-a", "文献精读");
      assert.equal(restoredQ, "先停一下这个问题");
      assert.equal(cancelledIds.length, 1);
      // 结束第二轮 pending promise，确保清理干净
      void rejectChat;
      resolveChat({ text: "ok", how: "direct" });
      await ask2;
      assert.equal(activeListenerCount(), 0);
      await act(async () => {
        root2.unmount();
      });
    },
  );
});
