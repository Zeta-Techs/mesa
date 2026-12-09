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
      export { default as MultipartyRosterBar } from './src/components/MultipartyRosterBar';
      export { default as MultipartyTurnPlanBar } from './src/components/MultipartyTurnPlanBar';
      export { default as MultipartyMemberPicker } from './src/components/MultipartyMemberPicker';
      export { useAppStore } from './src/store';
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
      name: "multiparty-ui-stubs",
      setup(b) {
        b.onResolve({ filter: /\?(worker|url)$/ }, () => ({
          path: "asset-stub",
          namespace: "stub",
        }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: "export default '';",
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

async function withDom(
  invokeImpl: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>,
  run: (ctx: { doc: Document; rootEl: HTMLElement; mod: Record<string, any> }) => Promise<void>,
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
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  Object.assign(dom.window, {
    __TAURI_INTERNALS__: {
      invoke: invokeImpl,
    },
  });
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

test("MultipartyRosterBar 在单聊（0 成员）时不占任何 DOM，有成员时支持点名、移除与拉人", async () => {
  await withDom(
    async () => [],
    async ({ doc, rootEl, mod }) => {
      const { createElement, act, createRoot, MultipartyRosterBar } = mod;
      const root = createRoot(rootEl);

      // 0 成员：完全不渲染
      await act(async () => {
        root.render(
          createElement(MultipartyRosterBar, {
            members: [],
            busyMemberIds: new Set(),
            hasSessionId: true,
            onMention: () => {},
            onRemove: () => {},
            onInvite: () => {},
          }),
        );
      });
      assert.equal(doc.querySelector("[data-multiparty-roster]"), null);

      // 挂载 2 位成员（含 1 位带已有会话标）
      const mentioned: string[] = [];
      const removed: string[] = [];
      let invited = 0;
      await act(async () => {
        root.render(
          createElement(MultipartyRosterBar, {
            members: [
              { id: "m1", name: "Claude", agent: "claude-code", profileId: "p1", model: "claude-sonnet-4" },
              {
                id: "m2",
                name: "GPT",
                agent: "direct",
                profileId: "gw:g1",
                model: "gpt-5.4",
                sourceSession: { agent: "codex", sessionId: "s9", filePath: "/tmp/s9.jsonl", title: "历史分析" },
              },
            ],
            busyMemberIds: new Set(["m1"]),
            hasSessionId: true,
            onMention: (m: { name: string }) => mentioned.push(m.name),
            onRemove: (id: string) => removed.push(id),
            onInvite: () => {
              invited += 1;
            },
          }),
        );
      });

      const bar = doc.querySelector("[data-multiparty-roster]")!;
      assert.ok(bar);
      assert.ok(bar.textContent?.includes("@Claude"));
      assert.ok(bar.textContent?.includes("@GPT"));
      assert.ok(bar.textContent?.includes("已有会话"));

      // 点击成员触发 @ 点名
      const gptPill = bar.querySelector("[data-multiparty-member='m2'] button") as HTMLButtonElement;
      await act(async () => {
        gptPill.click();
      });
      assert.deepEqual(mentioned, ["GPT"]);

      // 忙碌中的 m1 移除钮禁用，空闲的 m2 可移除
      const rmBusy = bar.querySelector("button[aria-label='移除成员 Claude']") as HTMLButtonElement;
      const rmIdle = bar.querySelector("button[aria-label='移除成员 GPT']") as HTMLButtonElement;
      assert.equal(rmBusy.disabled, true);
      assert.equal(rmIdle.disabled, false);
      await act(async () => {
        rmIdle.click();
      });
      assert.deepEqual(removed, ["m2"]);

      // 点击 + 拉人
      const addBtn = bar.querySelector("[data-multiparty-invite='1']") as HTMLButtonElement;
      await act(async () => {
        addBtn.click();
      });
      assert.equal(invited, 1);

      await act(async () => root.unmount());
    },
  );
});

test("MultipartyTurnPlanBar 先显示计划条与停止按钮，完成后显示回复气泡与引用路径核验", async () => {
  await withDom(
    async () => [],
    async ({ doc, rootEl, mod }) => {
      const { createElement, act, createRoot, MultipartyTurnPlanBar } = mod;
      const root = createRoot(rootEl);
      const cancelled: string[] = [];
      const opened: Array<{ path: string; root: string }> = [];

      await act(async () => {
        root.render(
          createElement(MultipartyTurnPlanBar, {
            cwd: "/proj/demo",
            onCancelTurn: (id: string) => cancelled.push(id),
            onOpenFile: (f: { path: string; root: string }) => opened.push(f),
            turns: [
              {
                turnId: "t1",
                question: "@Claude 看下架构",
                createdAt: "2026-12-09T03:00:00Z",
                targetNames: ["Claude"],
                running: false,
                replies: [
                  {
                    id: "r1",
                    turnId: "t1",
                    role: "member_reply",
                    memberId: "m1",
                    memberName: "Claude",
                    memberModel: "claude-sonnet-4",
                    targetNames: [],
                    text: "结论：核心逻辑在 src/multiparty.ts 里。",
                    refs: [{ raw: "src/multiparty.ts", path: "src/multiparty.ts", loc: "", state: "ok" }],
                    status: "ok",
                    how: "direct",
                    durationMs: 1200,
                    injectedToHost: false,
                    createdAt: "2026-12-09T03:00:02Z",
                  },
                ],
              },
              {
                turnId: "t2",
                question: "@Claude @GPT 对比一下",
                createdAt: "2026-12-09T03:01:00Z",
                targetNames: ["Claude", "GPT"],
                targets: [
                  { id: "m1", name: "Claude", agent: "claude-code", model: "claude-sonnet-4" },
                  { id: "m2", name: "GPT", agent: "direct", model: "gpt-5.4" },
                ],
                liveStreams: { m2: { text: "正在比对两套方案", step: "读 multiparty.rs" } },
                replies: [],
                running: true,
              },
            ],
          }),
        );
      });

      const plans = doc.querySelectorAll("[data-multiparty-plan]");
      assert.equal(plans.length, 2);
      assert.ok(plans[0].textContent?.includes("下句发主对话时自动带入"));
      assert.ok(plans[1].textContent?.includes("本轮将问 Claude · GPT（共 2 位，每人 ≤1 轮 · 只读）"));

      // 点击已核验的文件引用芯片
      const refBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("src/multiparty.ts"),
      )!;
      await act(async () => {
        refBtn.click();
      });
      assert.deepEqual(opened, [{ path: "src/multiparty.ts", root: "/proj/demo", line: null }]);

      // 点击停止本轮
      const stopBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("停止本轮"),
      )!;
      await act(async () => {
        stopBtn.click();
      });
      assert.deepEqual(cancelled, ["t2"]);

      await act(async () => root.unmount());
    },
  );
});

test("MultipartyMemberPicker 禁用官方 agy 并明示原因，允许合法直连成员与已有会话拉入", async () => {
  const eligibility = [
    {
      id: "gw:g1",
      kind: "gateway",
      agent: "direct",
      name: "直连网关",
      eligible: true,
      mode: "direct",
    },
    {
      id: "p-agy",
      kind: "profile",
      agent: "agy",
      name: "Antigravity 官方账号",
      eligible: false,
      reason: "官方登录的 Antigravity CLI 暂无法保证物理只读，不可作为说话成员",
    },
  ];
  await withDom(
    async (cmd) => {
      if (cmd === "multiparty_speaking_eligibility") return eligibility;
      return [];
    },
    async ({ doc, rootEl, mod }) => {
      const { createElement, act, createRoot, MultipartyMemberPicker, useAppStore } = mod;
      useAppStore.setState({
        gateways: [{ id: "g1", name: "直连网关", noAuth: false, keyHint: null, slots: {}, headerEnv: {}, models: [{ id: "gpt-5.4", source: "manual", status: "available" }], catalogFetchedAt: null, catalogFromSlot: null, lastProbe: [] }],
        profiles: [],
        sessions: [
          {
            agent: "claude-code",
            sessionId: "s-prev",
            filePath: "/tmp/prev.jsonl",
            projectPath: "/proj/demo",
            updatedAt: "2026-12-09T02:00:00Z",
            customTitle: "前期调研",
            archived: false,
          },
        ],
      });

      const root = createRoot(rootEl);
      const added: any[] = [];
      let closed = 0;

      await act(async () => {
        root.render(
          createElement(MultipartyMemberPicker, {
            open: true,
            cwd: "/proj/demo",
            existingMembers: [],
            onClose: () => {
              closed += 1;
            },
            onAddMember: async (m: any) => {
              added.push(m);
              return null;
            },
          }),
        );
      });

      // 官方 agy 被置灰并显示物理只读拦截理由
      const blocked = doc.querySelector("[data-blocked-conn='p-agy']")!;
      assert.ok(blocked);
      assert.equal(blocked.getAttribute("aria-disabled"), "true");
      assert.ok(blocked.textContent?.includes("无法保证物理只读"));

      // 合法直连网关可选，切到「拉进已有会话」选历史会话并拉入
      const sessionTab = Array.from(doc.querySelectorAll("button[role='tab']")).find((b) =>
        b.textContent?.includes("拉进已有会话"),
      ) as HTMLButtonElement;
      await act(async () => {
        sessionTab.click();
      });
      assert.ok(doc.body.textContent?.includes("绝不改写原会话文件"));

      const sessBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("前期调研"),
      ) as HTMLButtonElement;
      await act(async () => {
        sessBtn.click();
      });

      const confirmBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("拉入本对话"),
      ) as HTMLButtonElement;
      await act(async () => {
        confirmBtn.click();
      });

      assert.equal(added.length, 1);
      assert.equal(added[0].profileId, "gw:g1");
      assert.equal(added[0].sourceSession.sessionId, "s-prev");
      assert.equal(closed, 1);

      await act(async () => root.unmount());
    },
  );
});
