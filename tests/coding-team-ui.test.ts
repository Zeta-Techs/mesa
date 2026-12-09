import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

// 编程团二期 UI（docs/design-team-project-shell.md §4.2）：派活单在编程项目里是开工单（能改的新分支名、「开分支开工」、
// 分支名不对就拦下），派过以后按仓库实况露出看改动 / 合并到基准 / 开 PR / 接着做；右栏概况的「要你」三种按钮。
const bundle = await build({
  stdin: {
    contents: `
      export { createElement } from 'react';
      export { act } from 'react';
      export { createRoot } from 'react-dom/client';
      export { default as WorkOrderCard } from './src/components/WorkOrderCard';
      export { default as CodingOverviewPane } from './src/components/CodingOverviewPane';
      export { codingLaneItems, codingOverview } from './src/coding-team';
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
  plugins: [
    {
      name: "coding-team-ui-stubs",
      setup(b) {
        b.onResolve({ filter: /^\.\/ProjectFilePreview$/ }, () => ({ path: "file-preview-stub", namespace: "stub" }));
        b.onLoad({ filter: /^file-preview-stub$/, namespace: "stub" }, () => ({
          contents: `export default function ProjectFilePreview() { return null; }`,
          loader: "js",
        }));
        b.onResolve({ filter: /ConfirmDialog$/ }, () => ({ path: "confirm-stub", namespace: "stub" }));
        b.onLoad({ filter: /^confirm-stub$/, namespace: "stub" }, () => ({
          contents: `export async function confirmDialog() { return true; } export default function ConfirmDialogHost() { return null; }`,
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
  invokeImpl: (cmd: string, args?: any) => Promise<any>,
  run: (ctx: { doc: Document; win: Window; rootEl: HTMLElement; mod: Record<string, any> }) => Promise<void>,
) {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  Object.assign(dom.window, { __TAURI_INTERNALS__: { invoke: invokeImpl, transformCallback: () => 1 } });
  const mod = loadMod();
  const rootEl = dom.window.document.getElementById("root")!;
  try {
    await run({ doc: dom.window.document, win: dom.window as unknown as Window, rootEl, mod });
  } finally {
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
}

function setInput(win: Window, el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor((win as any).HTMLInputElement.prototype, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new (win as any).Event("input", { bubbles: true }));
}

const order = { target: "goal", step: null, title: "修 README 安装步骤", task: "把安装一节改成 npm ci", done: "命令能照着跑通" };

test("编程项目的派活单是开工单：新分支名按标题建议、能改，不合法时拦下，点「开分支开工」带着改过的分支名", async () => {
  await withDom(async () => [], async ({ doc, win, rootEl, mod }) => {
    const { createElement, act, createRoot, WorkOrderCard } = mod;
    const root = createRoot(rootEl);
    const sent: any[] = [];
    await act(async () => {
      root.render(
        createElement(WorkOrderCard, {
          order,
          record: null,
          projectPath: "/repo/app",
          workMode: "coding",
          onDispatch: async (o: any) => {
            sent.push(o);
          },
        }),
      );
    });
    const text = doc.body.textContent ?? "";
    assert.ok(text.includes("交给新分支（从基准开工作树，在那里开一段对话做）"));
    assert.ok(!text.includes("去项目页开分支"), "不再让人去项目页自己开分支");
    const input = doc.querySelector('input[aria-label="新分支名"]') as HTMLInputElement;
    assert.equal(input.value, "work/readme");
    const go = () => Array.from(doc.querySelectorAll("button")).find((b) => b.textContent?.includes("开分支开工")) as HTMLButtonElement;
    assert.equal(go().disabled, false);

    await act(async () => setInput(win, input, "fix readme"));
    assert.ok((doc.body.textContent ?? "").includes("分支名里不能有空格"));
    assert.equal(go().disabled, true);

    await act(async () => setInput(win, input, "fix/readme-install"));
    assert.equal(go().disabled, false);
    await act(async () => go().click());
    assert.equal(sent.length, 1);
    assert.equal(sent[0].branch, "fix/readme-install");
    assert.equal(sent[0].target, "goal");

    await act(async () => root.unmount());
  });
});

test("派过的开工单：分支有了新提交就露出看改动 / 合并到基准 / 开 PR / 接着做", async () => {
  const overview = {
    repoPath: "/repo/app",
    baseBranch: "main",
    isRepo: true,
    worktrees: [
      { path: "/repo/app", branch: "main", isPrimary: true, isBase: true, dirty: false, ahead: 0, behind: 0, unpushed: 0, hasUpstream: false, detached: false },
      { path: "/wt/readme", branch: "fix/readme-install", isPrimary: false, isBase: false, dirty: false, ahead: 2, behind: 0, unpushed: 2, hasUpstream: false, detached: false },
    ],
    branches: [],
    merging: false,
    mergingCwd: null,
    origin: null,
    remoteBranches: [],
  };
  await withDom(
    async (cmd) => (cmd === "coding_overview" ? overview : []),
    async ({ doc, rootEl, mod }) => {
      const { createElement, act, createRoot, WorkOrderCard } = mod;
      const root = createRoot(rootEl);
      const lane: string[] = [];
      await act(async () => {
        root.render(
          createElement(WorkOrderCard, {
            order,
            record: {
              at: new Date().toISOString(),
              target: "goal",
              step: null,
              title: order.title,
              mode: "branch",
              worktreePath: "/wt/readme",
              note: "已从 main 开分支 fix/readme-install",
              baseAhead: 0,
            },
            projectPath: "/repo/app",
            workMode: "coding",
            onDispatch: async () => {},
            onCodingLane: (_rec: unknown, action: string) => lane.push(action),
          }),
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
      const text = doc.body.textContent ?? "";
      assert.ok(text.includes("开了新分支，在它的工作树里开对话"));
      assert.ok(text.includes("做完这一轮：分支 fix/readme-install 比 main 多 2 个提交"), text);
      const buttons = Array.from(doc.querySelectorAll("button"));
      for (const label of ["看改动", "合并到基准", "开 PR", "接着做"]) {
        await act(async () => buttons.find((b) => b.textContent === label)?.click());
      }
      assert.deepEqual(lane, ["changes", "merge", "pr", "continue"]);
      assert.ok(!buttons.some((b) => b.textContent === "去验收"), "开工单不走目标验收");
      await act(async () => root.unmount());
    },
  );
});

test("编程概况：要你里合并冲突、等确认、看改动各一个按钮，在做 / 闲着的分支点了进对话", async () => {
  await withDom(async () => null, async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, CodingOverviewPane, codingLaneItems, codingOverview } = mod;
    const root = createRoot(rootEl);
    const t = (path: string, branch: string, ahead = 0) => ({ path, branch, isPrimary: false, dirty: false, ahead });
    const items = codingLaneItems(
      [t("/wt/a", "feat/a"), t("/wt/b", "feat/b"), t("/wt/c", "feat/c", 1), t("/wt/d", "feat/d")],
      "main",
      () => null,
      (p: string) => (p === "/wt/a" ? { attention: "working" } : p === "/wt/b" ? { attention: "confirm" } : null),
    );
    const picked: string[] = [];
    await act(async () => {
      root.render(
        createElement(CodingOverviewPane, {
          projectRoot: "/repo/app",
          baseBranch: "main",
          overview: codingOverview(items, { merging: true, base: "main" }),
          todayUsage: null,
          onCollapse: () => {},
          onNeedYou: (n: { action: string }) => picked.push(n.action),
          onOpenLane: (it: { branch: string }) => picked.push(`lane:${it.branch}`),
          onOpenAll: () => picked.push("all"),
        }),
      );
    });
    const text = doc.body.textContent ?? "";
    assert.ok(text.includes("要你 · 3"));
    assert.ok(text.includes("合并到 main 有冲突"));
    assert.ok(text.includes("在做 · 1"));
    assert.ok(text.includes("闲着 · 1"));
    const buttons = Array.from(doc.querySelectorAll("button"));
    await act(async () => {
      buttons.find((b) => b.textContent === "去处理")?.click();
      buttons.find((b) => b.textContent === "去看看")?.click();
      buttons.find((b) => b.textContent === "看改动")?.click();
      buttons.find((b) => b.textContent?.startsWith("feat/a"))?.click();
      buttons.find((b) => b.textContent?.includes("看全部分支与工作树"))?.click();
    });
    assert.deepEqual(picked, ["conflict", "enter", "changes", "lane:feat/a", "all"]);
    await act(async () => root.unmount());
  });
});

test("派活单进度轮询：进行中起 10s 轮询，进入已验收终态后立即注销定时器不再空跑", async () => {
  let taskStatus = "running";
  await withDom(
    async (cmd) => (cmd === "task_get" ? { id: "t-1", status: taskStatus, archivedAt: null } : []),
    async ({ doc, win, rootEl, mod }) => {
      const { createElement, act, createRoot, WorkOrderCard } = mod;
      const activeTimers = new Set<number>();
      let nextId = 500;
      const origSetInterval = win.setInterval.bind(win);
      const origClearInterval = win.clearInterval.bind(win);
      let latestTick: (() => void) | null = null;
      win.setInterval = (((fn: TimerHandler, ms?: number) => {
        if (ms === 10_000 && typeof fn === "function") {
          const id = ++nextId;
          activeTimers.add(id);
          latestTick = fn as () => void;
          return id;
        }
        return origSetInterval(fn, ms);
      }) as unknown) as typeof win.setInterval;
      win.clearInterval = (((id?: number) => {
        if (id !== undefined && activeTimers.delete(id)) return;
        origClearInterval(id);
      }) as unknown) as typeof win.clearInterval;

      const root = createRoot(rootEl);
      await act(async () => {
        root.render(
          createElement(WorkOrderCard, {
            order: { target: "goal", step: null, title: "整理表格", task: "汇总实验表", done: "输出 csv" },
            record: {
              at: new Date().toISOString(),
              target: "goal",
              step: null,
              title: "整理表格",
              mode: "goal",
              taskId: "t-1",
              note: "已记成目标",
            },
            projectPath: "/repo/research",
            workMode: "research",
            onDispatch: async () => {},
          }),
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
      assert.ok((doc.body.textContent ?? "").includes("现在：在做"));
      assert.equal(activeTimers.size, 1, "运行中应挂载 1 个 10s 轮询定时器");

      // 目标变为已验收终态后，触发一次轮询刷新，应自动清理 10s 定时器
      taskStatus = "completed";
      await act(async () => {
        latestTick?.();
        await new Promise((r) => setTimeout(r, 10));
      });
      assert.ok((doc.body.textContent ?? "").includes("已验收"));
      assert.equal(activeTimers.size, 0, "进入已验收终态后必须停掉 10s 定时器");

      await act(async () => root.unmount());
    },
  );
});
