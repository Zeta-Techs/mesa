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
        RoleRosterBar,
        SpecialistActivityStrip,
        isWritableExpert,
        useRoleTeamState,
      } from './src/components/RoleTeamWidgets';
      export { isExpertTaskPendingConfirm } from './src/p5-group';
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
      name: "role-team-ui-stubs",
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
      invoke: async () => [],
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

test("RoleRosterBar displays role bots with readonly/work tags and triggers @mention on click", async () => {
  await withDom(async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, RoleRosterBar } = mod;
    const root = createRoot(rootEl);
    const mentioned: string[] = [];

    await act(async () => {
      root.render(
        createElement(RoleRosterBar, {
          project: { path: "/proj/dev", name: "Demo", workMode: "coding" },
          experts: [
            {
              id: "architect-advisor",
              name: "架构师",
              role: "advisor",
              permission: "discuss",
              summary: "把关架构",
              boundary: "只读",
              deliver: "",
              scopeDirs: [],
              instructions: "只读",
              builtin: true,
            },
            {
              id: "fullstack-dev",
              name: "全栈开发",
              role: "specialist",
              permission: "work",
              summary: "实现代码",
              boundary: "独立分支",
              deliver: "",
              scopeDirs: [],
              instructions: "开发",
              builtin: true,
            },
          ],
          specialistTasks: [
            {
              id: "sp-1",
              at: "2026-12-08T10:00:00Z",
              ownerSlot: "expert:fullstack-dev",
              ownerName: "全栈开发",
              title: "补齐登录校验",
              instructions: "实现登录校验与单测",
              status: "active",
              goalTaskId: "branch:/proj/dev-wt",
              goalStatus: "branch",
            },
          ],
          onMentionExpert: (id: string) => mentioned.push(id),
          onExpertsChanged: () => {},
        }),
      );
    });

    const text = doc.body.textContent ?? "";
    assert.ok(text.includes("架构师"));
    assert.ok(text.includes("只读"));
    assert.ok(text.includes("全栈开发"));
    assert.ok(text.includes("动手"));
    assert.ok(text.includes("添加专家"));
    assert.ok(doc.querySelector('[aria-label="干活中"]'));

    const devBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("全栈开发"),
    )!;
    await act(async () => devBtn.click());
    assert.deepEqual(mentioned, ["fullstack-dev"]);

    await act(async () => root.unmount());
  });
});

test("SpecialistActivityStrip supports both isolated goal review and coding branch parallel lanes", async () => {
  await withDom(async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, SpecialistActivityStrip } = mod;
    const root = createRoot(rootEl);
    const reviewed: string[] = [];
    const openedBranches: string[] = [];
    const diffBranches: string[] = [];
    const doneIds: string[] = [];

    await act(async () => {
      root.render(
        createElement(SpecialistActivityStrip, {
          tasks: [
            {
              id: "sp-office",
              at: "2026-12-08T10:00:00Z",
              ownerSlot: "expert:research-analyst",
              ownerName: "资料调研",
              title: "竞品定价对比",
              instructions: "整理竞品定价",
              status: "active",
              goalTaskId: "task-99",
              goalStatus: "pending_review",
            },
            {
              id: "sp-code",
              at: "2026-12-08T10:01:00Z",
              ownerSlot: "expert:fullstack-dev",
              ownerName: "全栈开发",
              title: "实现导出接口",
              instructions: "实现 CSV 导出",
              status: "active",
              goalTaskId: "branch:/tmp/wt-export",
              goalStatus: "branch",
            },
          ],
          busyTaskId: null,
          onReviewGoal: (id: string) => reviewed.push(id),
          onOpenBranch: (wt: string) => openedBranches.push(wt),
          onOpenBranchChanges: (wt: string) => diffBranches.push(wt),
          onRetry: () => {},
          onStop: () => {},
          onMarkDone: (t: any) => doneIds.push(t.id),
        }),
      );
    });

    const text = doc.body.textContent ?? "";
    assert.ok(text.includes("岗位专家并行实况"));
    assert.ok(text.includes("2 路进行中"));
    assert.ok(text.includes("已交差 · 待验收"));
    assert.ok(text.includes("独立分支施工中"));

    const reviewBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("去验收写回"),
    )!;
    await act(async () => reviewBtn.click());
    assert.deepEqual(reviewed, ["task-99"]);

    const branchBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("进分支"),
    )!;
    await act(async () => branchBtn.click());
    assert.deepEqual(openedBranches, ["/tmp/wt-export"]);

    const diffBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("看改动"),
    )!;
    await act(async () => diffBtn.click());
    assert.deepEqual(diffBranches, ["/tmp/wt-export"]);

    const doneBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("标记完结"),
    )!;
    await act(async () => doneBtn.click());
    assert.deepEqual(doneIds, ["sp-code"]);

    await act(async () => root.unmount());
  });
});

test("useRoleTeamState keeps assistant#work auto-launch (§26.4) but holds run_own(expert) for human confirm", async () => {
  await withDom(async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, useRoleTeamState, SpecialistActivityStrip, isExpertTaskPendingConfirm } = mod;
    const claimedIds: string[] = [];
    const tasks = [
      {
        id: "sp-expert-unconfirmed",
        at: "2026-12-09T02:00:00Z",
        ownerSlot: "expert:fullstack-dev",
        ownerName: "全栈开发",
        title: "开分支补齐导出",
        instructions: "在新分支实现 CSV 导出",
        status: "active",
        goalTaskId: null,
        launchClaimedAt: null,
        launchError: null,
      },
      {
        id: "sp-assistant-own",
        at: "2026-12-09T02:00:01Z",
        ownerSlot: "assistant#work",
        ownerName: "项目助手",
        title: "整理交付清单",
        instructions: "整理清单写入隔离副本",
        status: "active",
        goalTaskId: null,
        launchClaimedAt: null,
        launchError: null,
      },
    ];
    assert.equal(isExpertTaskPendingConfirm(tasks[0]), true);
    assert.equal(isExpertTaskPendingConfirm(tasks[1]), false);

    (globalThis.window as any).__TAURI_INTERNALS__ = {
      invoke: async (cmd: string, args: Record<string, unknown>) => {
        if (cmd === "experts_list") return [];
        if (cmd === "specialist_task_list") return tasks;
        if (cmd === "specialist_task_claim_launch") {
          claimedIds.push(String(args.taskId));
          return null;
        }
        return [];
      },
    };

    const approved: string[] = [];
    function Harness() {
      const state = useRoleTeamState({
        project: { path: "/proj/dev", name: "Demo", workMode: "coding" },
        visible: false,
      });
      return createElement(SpecialistActivityStrip, {
        tasks: state.specialistTasks,
        busyTaskId: state.busyTaskId,
        onApprove: (t: any) => approved.push(t.id),
        onRetry: () => {},
        onStop: () => {},
        onMarkDone: () => {},
      });
    }

    const root = createRoot(rootEl);
    await act(async () => {
      root.render(createElement(Harness));
      await new Promise((r) => setTimeout(r, 30));
    });

    // §26.4 assistant#work 仍自动认领；expert:* 绝不自动认领
    assert.deepEqual(claimedIds, ["sp-assistant-own"]);
    const text = doc.body.textContent ?? "";
    assert.ok(text.includes("待你确认开工"));
    assert.ok(text.includes("确认开工"));

    const approveBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("确认开工"),
    )!;
    await act(async () => approveBtn.click());
    assert.deepEqual(approved, ["sp-expert-unconfirmed"]);

    await act(async () => root.unmount());
  });
});
