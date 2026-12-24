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
      export { default as RightPaneTabBar } from './src/components/RightPaneTabBar';
      export { default as RightPaneFileBar, formatPreviewBreadcrumb } from './src/components/RightPaneFileBar';
      export { default as RightPaneOverview } from './src/components/RightPaneOverview';
      export { OverviewInspectorDrawer } from './src/components/RightPaneOverviewPane';
      export { default as OverviewQuickModalHost } from './src/components/OverviewQuickModals';
      export { default as RightPaneLauncher } from './src/components/RightPaneLauncher';
      export { default as RightPanePreview } from './src/components/RightPanePreview';
      export { default as RightPaneTasks } from './src/components/RightPaneTasks';
      export { default as GitPanel } from './src/components/GitPanel';
    `,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom/client", "react/jsx-runtime"],
  loader: { ".css": "empty", ".png": "dataurl", ".svg": "empty" },
  plugins: [
    { name: "conversation-stub", setup(b) {
      b.onResolve({ filter: /\/ConversationView$/ }, (args) => ({ path: args.path, namespace: "conv" }));
      b.onLoad({ filter: /.*/, namespace: "conv" }, () => ({ contents: `export default ({ messages }) => messages.flatMap((m) => m.blocks.map((x) => x.text)).join(" ");`, loader: "js" }));
    } },
    {
      name: "svg-raw-stub",
      setup(b) {
        b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: "svg-raw" }));
        b.onLoad({ filter: /.*/, namespace: "svg-raw" }, () => ({
          contents: `export default "<svg></svg>";`,
          loader: "js",
        }));
      },
    },
  ],
});

function loadExports() {
  const req = createRequire(import.meta.url);
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(req, mod, mod.exports);
  return mod.exports;
}

function setupDom(invokeHandler?: (cmd: string, args: Record<string, unknown>) => Promise<unknown>) {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    localStorage: dom.window.localStorage,
    requestAnimationFrame: (fn: FrameRequestCallback) => setTimeout(() => fn(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  let cb = 1;
  Object.assign(dom.window, {
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
    __TAURI_INTERNALS__: {
      transformCallback: () => cb++,
      invoke: async (cmd: string, args: Record<string, unknown> = {}) =>
        invokeHandler ? invokeHandler(cmd, args) : null,
    },
  });
  return {
    dom,
    cleanup() {
      dom.window.close();
      for (const [key, desc] of restore) {
        if (desc) Object.defineProperty(globalThis, key, desc);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

const SAMPLE_SUMMARY = {
  isGitRepo: true,
  gitFileCount: 3,
  gitAdd: 42,
  gitDel: 7,
  touchedFileCount: 2,
  openFileName: "notes.md",
  openFileCount: 2,
  openFileDirty: false,
  previewPort: 5173,
  asideCount: 1,
  asideBusy: false,
  bgRunCount: 1,
  bgPortCount: 1,
};

test("RightPaneTabBar：按需标签 + 分组添加菜单展示实况数字，空态展示新建工作视图", async () => {
  const env = setupDom();
  const { createElement: h, act, createRoot, RightPaneTabBar } = loadExports();
  const root = createRoot(env.dom.window.document.getElementById("root")!);
  const events: string[] = [];

  try {
    await act(async () => {
      root.render(
        h(RightPaneTabBar, {
          tabs: ["git", "files"],
          active: "git",
          expanded: false,
          summary: SAMPLE_SUMMARY,
          onSelectTab: (id: string) => events.push(`select:${id}`),
          onCloseTab: (id: string) => events.push(`close:${id}`),
          onAddModule: (id: string) => events.push(`add:${id}`),
          onToggleExpand: () => events.push("expand"),
          onClosePane: () => events.push("collapse"),
        }),
      );
    });

    const doc = env.dom.window.document;
    // 文件标签保持精炼模块名「文件」，长文件名收进 tooltip，不挤裁相邻标签
    const filesTab = Array.from(doc.querySelectorAll('[role="tab"]')).find((el) =>
      el.textContent?.includes("文件"),
    );
    assert.ok(filesTab, "文件模块标签应展示简洁「文件」而非长文件名");
    assert.ok(!filesTab.textContent?.includes("notes.md"), "长文件名不应直接撑宽顶栏标签");

    // 打开「+」分组菜单（经 portal 挂到 body 并按视口右缘钳制）
    const addBtn = doc.querySelector('button[aria-label="添加右侧面板"]') as HTMLButtonElement;
    assert.ok(addBtn);
    await act(async () => {
      addBtn.click();
    });
    const menu = doc.querySelector('[role="menu"]') as HTMLElement | null;
    assert.ok(menu, "点击 + 应弹出分组添加菜单");
    assert.equal(menu.parentElement, doc.body, "+ 菜单应经 portal 挂入 document.body 避免被容器裁切");
    assert.ok(menu.textContent?.includes("+42") && menu.textContent?.includes("−7"));
    assert.ok(menu.textContent?.includes(":5173"));
    assert.ok(menu.textContent?.includes("侧边对话") && menu.textContent?.includes("后台任务"));
    assert.ok(menu.textContent?.includes("定时任务"), "+ 菜单应包含定时任务模块入口");

    // 点击「本地预览」触发 onAddModule("preview")
    const previewItem = Array.from(menu.querySelectorAll('button[role="menuitem"]')).find((el) =>
      el.textContent?.includes("本地预览"),
    ) as HTMLButtonElement | undefined;
    assert.ok(previewItem);
    await act(async () => {
      previewItem.click();
    });
    assert.deepEqual(events, ["add:preview"]);

    // 全部关完后顶栏安静展示「新建工作视图」
    await act(async () => {
      root.render(
        h(RightPaneTabBar, {
          tabs: [],
          active: "empty",
          expanded: false,
          summary: SAMPLE_SUMMARY,
          onSelectTab: () => {},
          onCloseTab: () => {},
          onAddModule: () => {},
          onToggleExpand: () => {},
          onClosePane: () => {},
        }),
      );
    });
    assert.ok(doc.body.textContent?.includes("新建工作视图"));
  } finally {
    await act(async () => root.unmount());
    env.cleanup();
  }
});

test("RightPaneOverview 与 RightPaneLauncher：去噪极简列表、随手聊隐藏 Git、Git 浮层内轻提交与 :5173 直达预览", async () => {
  const calls: { cmd: string; args: Record<string, unknown> }[] = [];
  const env = setupDom(async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "search_files") {
      return [{ path: "/repo/src/app.ts", name: "app.ts", rel: "src/app.ts", isDir: false }];
    }
    if (cmd === "git_commit") {
      return { hash: "abcdef1234567", pushed: false, pushOutput: "" };
    }
    return null;
  });
  const { createElement: h, act, createRoot, RightPaneOverview, RightPaneLauncher } = loadExports();
  const root = createRoot(env.dom.window.document.getElementById("root")!);
  const picked: string[] = [];

  try {
    const doc = env.dom.window.document;
    // 1a. 随手聊空闲态：不显示任何空态废话（非 Git / 浏览目录 / 本地 HTML / Ctrl+`），且隐藏 Git 区
    await act(async () => {
      root.render(
        h(RightPaneOverview, {
          open: true,
          anchorRect: { right: 800, bottom: 44 },
          summary: {
            ...SAMPLE_SUMMARY,
            isGitRepo: false,
            gitFileCount: 0,
            gitAdd: 0,
            gitDel: 0,
            touchedFileCount: 0,
            previewPort: null,
            asideCount: 0,
            bgRunCount: 0,
            bgPortCount: 0,
          },
          git: {
            cwd: "/scratch",
            isScratch: true,
            summary: { isRepo: false, branch: "", ahead: 0, behind: 0, add: 0, del: 0, inWorkspace: false, files: [] },
            agentBusy: false,
            onRefreshGit: () => {},
          },
          onSelect: (id: string) => picked.push(`overview:${id}`),
          onClose: () => picked.push("overview:close"),
        }),
      );
    });
    const idleText = doc.body.textContent ?? "";
    assert.ok(!idleText.includes("非 Git"), "空闲态不应显示「非 Git」占位字");
    assert.ok(!idleText.includes("浏览目录"), "空闲态不应显示「浏览目录」占位字");
    assert.ok(!idleText.includes("本地 HTML"), "空闲态不应显示「本地 HTML」占位字");
    assert.ok(!idleText.includes("初始化 Git"), "随手聊目录不应显示 Git 初始化入口");
    assert.ok(!idleText.includes("定时任务"), "随手聊目录不应显示项目定时任务区块");

    // 1b. Git 仓库有改动 + 项目定时任务：展示真实数据（+42 −7、:5173、分支 main、定时任务列表与右栏直达）
    let refreshed = 0;
    await act(async () => {
      root.render(
        h(RightPaneOverview, {
          open: true,
          anchorRect: { right: 800, bottom: 44 },
          summary: {
            ...SAMPLE_SUMMARY,
            scheduleCount: 1,
            activeScheduleCount: 1,
            scheduleNextLabel: "下次 明天 09:00",
          },
          schedules: {
            items: [
              {
                id: "sch-1",
                name: "文献雷达",
                projectRoot: "/repo",
                enabled: true,
                frequency: "daily",
                weekday: null,
                intervalHours: null,
                hour: 9,
                minute: 0,
                nextRunAt: null,
                history: [],
              },
            ],
          },
          git: {
            cwd: "/repo",
            isScratch: false,
            summary: {
              isRepo: true,
              branch: "main",
              ahead: 1,
              behind: 0,
              add: 42,
              del: 7,
              inWorkspace: false,
              files: [{ path: "src/a.ts", status: "M", additions: 42, deletions: 7 }],
            },
            agentBusy: false,
            onRefreshGit: () => {
              refreshed += 1;
            },
          },
          onSelect: (id: string) => picked.push(`overview:${id}`),
          onClose: () => picked.push("overview:close"),
        }),
      );
    });
    assert.ok(doc.body.textContent?.includes("+42"));
    assert.ok(doc.body.textContent?.includes(":5173"));
    assert.ok(doc.body.textContent?.includes("main"));
    assert.ok(doc.body.textContent?.includes("定时任务"), "项目工作概览应展示本项目定时任务小节");
    assert.ok(doc.body.textContent?.includes("文献雷达"), "项目工作概览应展示具体定时任务名称");
    const schedDetailBtn = Array.from(doc.querySelectorAll('button[role="menuitem"]')).find((el) =>
      el.textContent?.includes("文献雷达"),
    ) as HTMLButtonElement | undefined;
    assert.ok(schedDetailBtn);
    await act(async () => {
      schedDetailBtn.click();
    });
    assert.ok(picked.includes("overview:schedules"), "点击概览里的定时任务应直达右栏 schedules 模块");

    // 1c. 浮窗贴齐触发按钮右缘（右栏打开时不飞去盖住右栏）+ 纯实况同源（无静态空白工具钮与「固定到右栏」）+ 本轮改动文件直达
    const openedFiles: string[] = [];
    await act(async () => {
      root.render(
        h(RightPaneOverview, {
          open: true,
          anchorRect: { right: 560, bottom: 44 },
          cwdLabel: "随手聊",
          summary: {
            ...SAMPLE_SUMMARY,
            isGitRepo: false,
            gitFileCount: 0,
            gitAdd: 0,
            gitDel: 0,
            touchedFileCount: 1,
            openFileDirty: false,
            previewPort: null,
            asideCount: 0,
            asideBusy: false,
            bgRunCount: 0,
            bgPortCount: 0,
          },
          touchedFiles: [{ path: "/scratch/calc.ts", name: "calc.ts", rel: "calc.ts" }],
          onOpenFile: (absPath: string) => openedFiles.push(absPath),
          onSelect: (id: string) => picked.push(`popover:${id}`),
          onClose: () => {},
        }),
      );
    });
    const popoverEl = doc.querySelector('[data-testid="right-pane-overview-popover"]') as HTMLElement | null;
    assert.ok(popoverEl, "浮窗形态应渲染 right-pane-overview-popover");
    const popLeft = Number.parseFloat(popoverEl.style.left);
    assert.ok(
      Number.isFinite(popLeft) && popLeft >= 240 && popLeft <= 300,
      `浮窗应贴齐触发按钮 right=560 展开（实际 left=${popoverEl.style.left}），绝不飞到窗口最右侧`,
    );
    assert.equal(doc.querySelector('[data-testid="overview-dock-to-pane"]'), null, "不再展示冗余的「固定到右栏」按钮");
    assert.ok(popoverEl.textContent?.includes("本轮 1 文件") && popoverEl.textContent?.includes("calc.ts"));
    assert.ok(
      !popoverEl.textContent?.includes("本地预览") && !popoverEl.textContent?.includes("侧边对话"),
      "无活跃端口或侧边对话时，概览浮窗不应堆砌静态空白工具入口",
    );
    const touchedBtn = Array.from(popoverEl.querySelectorAll('button[role="menuitem"]')).find((el) =>
      el.textContent?.includes("calc.ts"),
    ) as HTMLButtonElement | undefined;
    assert.ok(touchedBtn);
    await act(async () => {
      touchedBtn.click();
    });
    assert.deepEqual(openedFiles, ["/scratch/calc.ts"]);

    await act(async () => {
      root.render(
        h(RightPaneOverview, {
          variant: "pane",
          open: true,
          cwdLabel: "mesa",
          summary: SAMPLE_SUMMARY,
          onSelect: (id: string) => picked.push(`pane:${id}`),
          onClose: () => {},
        }),
      );
    });
    const paneRegion = doc.querySelector('[data-testid="right-pane-overview-tools"]') as HTMLElement | null;
    assert.ok(paneRegion, "variant=pane 应直接在右栏容器内嵌渲染而无需 anchorRect");
    assert.equal(paneRegion.closest("#root") !== null, true, "pane 形态应留在右栏容器而非 portal 到 body");

    // 1d. 独立无标签窄概览侧栏（OverviewInspectorDrawer）：与任务工作栏分离，无标签条，展示环境/项目与定时/更改与工作区
    const { OverviewInspectorDrawer } = loadExports();
    let drawerClosed = 0;
    await act(async () => {
      root.render(
        h(OverviewInspectorDrawer, {
          open: true,
          projectRoot: "/repo",
          cwdLabel: "mesa",
          summary: { ...SAMPLE_SUMMARY, scheduleCount: 1, activeScheduleCount: 1 },
          git: {
            cwd: "/repo",
            isScratch: false,
            summary: { isRepo: true, branch: "main", ahead: 1, behind: 0, add: 42, del: 7, inWorkspace: false, files: [{ path: "src/a.ts", status: "M", additions: 42, deletions: 7 }] },
            agentBusy: false,
            onRefreshGit: () => {},
          },
          work: null,
          schedules: {
            items: [{ id: "sch-1", name: "文献雷达", projectRoot: "/repo", enabled: true, frequency: "daily", weekday: null, intervalHours: null, hour: 9, minute: 0, nextRunAt: null, history: [] }],
          },
          onSelectModule: (id: string) => picked.push(`drawer:${id}`),
          onCloseDrawer: () => {
            drawerClosed += 1;
          },
        }),
      );
    });
    const drawer = doc.querySelector('[data-testid="overview-inspector-drawer"]') as HTMLElement | null;
    assert.ok(drawer, "应渲染独立无标签窄概览侧栏");
    assert.equal(drawer.querySelector('[role="tablist"]'), null, "独立概览侧栏不应带有任务栏标签条");
    assert.ok(drawer.textContent?.includes("环境") && drawer.textContent?.includes("main"));
    assert.ok(
      drawer.textContent?.includes("指令") &&
        drawer.textContent?.includes("记忆") &&
        drawer.textContent?.includes("手机远程") &&
        drawer.textContent?.includes("连接器"),
    );
    assert.ok(drawer.textContent?.includes("文献雷达"));
    const fullOvBtn = doc.querySelector('[data-testid="inspector-open-full-overview"]') as HTMLButtonElement | null;
    assert.ok(fullOvBtn);
    await act(async () => {
      fullOvBtn.click();
    });
    assert.equal(drawerClosed, 1, "从轻侧栏切入任务工作栏模块时应自动收起轻侧栏");
    assert.ok(picked.includes("drawer:overview"));

    // 重新挂回 Git 浮层验证轻提交框
    await act(async () => {
      root.render(
        h(RightPaneOverview, {
          open: true,
          anchorRect: { right: 800, bottom: 44 },
          summary: SAMPLE_SUMMARY,
          git: {
            cwd: "/repo",
            isScratch: false,
            summary: {
              isRepo: true,
              branch: "main",
              ahead: 1,
              behind: 0,
              add: 42,
              del: 7,
              inWorkspace: false,
              files: [{ path: "src/a.ts", status: "M", additions: 42, deletions: 7 }],
            },
            agentBusy: false,
            onRefreshGit: () => {
              refreshed += 1;
            },
          },
          onSelect: (id: string) => picked.push(`overview:${id}`),
          onClose: () => picked.push("overview:close"),
        }),
      );
    });

    // 点击「提交…」展开浮层内轻提交框并执行提交
    const openCommitBtn = Array.from(doc.querySelectorAll("button")).find((el) =>
      el.textContent?.includes("提交…"),
    ) as HTMLButtonElement | undefined;
    assert.ok(openCommitBtn, "Git 有改动时应提供「提交…」轻操作");
    await act(async () => {
      openCommitBtn.click();
    });
    const commitInput = doc.querySelector('input[aria-label="提交说明"]') as HTMLInputElement | null;
    assert.ok(commitInput, "点击「提交…」应在浮层内展开轻提交输入框");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(env.dom.window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(commitInput, "feat: refine overview");
      commitInput.dispatchEvent(new env.dom.window.Event("input", { bubbles: true }));
    });
    const submitBtn = Array.from(doc.querySelectorAll("button")).find(
      (el) => el.textContent?.trim() === "提交",
    ) as HTMLButtonElement | undefined;
    assert.ok(submitBtn);
    await act(async () => {
      submitBtn.click();
    });
    assert.ok(
      calls.some((c) => c.cmd === "git_commit" && c.args.message === "feat: refine overview" && c.args.push === false),
      "轻提交框应直接调用 git_commit",
    );
    assert.equal(refreshed, 1);

    // 2. 空态启动页：输入 :5173 回车直达本地预览 + 点最近修改文件芯片
    const urls: string[] = [];
    const files: string[] = [];
    await act(async () => {
      root.render(
        h(RightPaneLauncher, {
          cwd: "/repo",
          cwdLabel: "my-paper",
          summary: SAMPLE_SUMMARY,
          touchedFiles: [{ path: "/repo/README.md", rel: "README.md", name: "README.md" }],
          onOpenModule: (id: string) => picked.push(`launch:${id}`),
          onOpenFile: (abs: string) => files.push(abs),
          onOpenUrl: (u: string) => urls.push(u),
        }),
      );
    });

    const input = doc.querySelector('input[aria-label="搜索文件或输入本地地址"]') as HTMLInputElement;
    assert.ok(input);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(env.dom.window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, ":5173");
      input.dispatchEvent(new env.dom.window.Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new env.dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    assert.deepEqual(urls, ["http://localhost:5173"]);

    // 点本轮修改文件芯片
    const chip = Array.from(doc.querySelectorAll("button")).find((el) =>
      el.textContent?.includes("README.md"),
    ) as HTMLButtonElement | undefined;
    assert.ok(chip);
    await act(async () => {
      chip.click();
    });
    assert.deepEqual(files, ["/repo/README.md"]);
  } finally {
    await act(async () => root.unmount());
    env.cleanup();
  }
});

test("GitPanel：Diff 行级批注可汇总发回主对话，非 Git 目录展示本轮修改文件并支持一键初始化 Git", async () => {
  const calls: { cmd: string; args: Record<string, unknown> }[] = [];
  let isRepo = true;
  const env = setupDom(async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "git_status") {
      return isRepo
        ? {
            isRepo: true,
            branch: "main",
            ahead: 0,
            behind: 0,
            files: [{ path: "src/a.ts", status: "M", additions: 2, deletions: 1 }],
            totalAdd: 2,
            totalDel: 1,
          }
        : { isRepo: false, branch: "", ahead: 0, behind: 0, files: [], totalAdd: 0, totalDel: 0 };
    }
    if (cmd === "workspace_diff") return { inWorkspace: false, baseBranch: "", mergeBase: "", files: [], totalAdd: 0, totalDel: 0 };
    if (cmd === "git_file_hunks") {
      return {
        staged: false,
        hunks: [
          {
            index: 0,
            header: "@@ -1,2 +1,3 @@",
            patch: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,3 @@\n a\n-b\n+b2\n+c\n",
          },
        ],
      };
    }
    if (cmd === "ensure_git_repo") {
      isRepo = true;
      return { initialized: true };
    }
    return null;
  });
  const { createElement: h, act, createRoot, GitPanel } = loadExports();
  const root = createRoot(env.dom.window.document.getElementById("root")!);
  const sentToChat: string[] = [];

  try {
    // 1. Git 仓库里展开 diff，给某行加批注并点击「发回主对话修改」
    await act(async () => {
      root.render(
        h(GitPanel, {
          cwd: "/repo",
          visible: true,
          onTotals: () => {},
          onInsertToChat: (text: string) => sentToChat.push(text),
        }),
      );
    });
    const doc = env.dom.window.document;
    const expandBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.getAttribute("title")?.includes("src/a.ts 的差异"),
    ) as HTMLButtonElement;
    assert.ok(expandBtn);
    await act(async () => {
      expandBtn.click();
    });

    const addCommentBtn = doc.querySelector('button[aria-label^="在第"][aria-label$="行添加批注"]') as HTMLButtonElement;
    assert.ok(addCommentBtn, "Diff 行应提供添加批注按钮");
    await act(async () => {
      addCommentBtn.click();
    });

    const noteInput = doc.querySelector('input[aria-label$="行修改批注"]') as HTMLInputElement;
    assert.ok(noteInput);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(env.dom.window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(noteInput, "这里改为 const 常量");
      noteInput.dispatchEvent(new env.dom.window.Event("input", { bubbles: true }));
    });
    await act(async () => {
      noteInput.dispatchEvent(new env.dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    const sendBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("发回主对话修改"),
    ) as HTMLButtonElement;
    assert.ok(sendBtn, "添加批注后应显示发回主对话按钮");
    await act(async () => {
      sendBtn.click();
    });
    assert.equal(sentToChat.length, 1);
    assert.ok(sentToChat[0].includes("src/a.ts"));
    assert.ok(sentToChat[0].includes("这里改为 const 常量"));

    // 2. 非 Git 目录展示本次对话改动的文件 + 一键初始化 Git
    isRepo = false;
    await act(async () => {
      root.render(
        h(GitPanel, {
          cwd: "/scratch",
          visible: true,
          onTotals: () => {},
          recentTouchedFiles: [{ path: "/scratch/notes.md", rel: "notes.md", name: "notes.md" }],
        }),
      );
    });
    assert.ok(doc.body.textContent?.includes("非 Git 目录"));
    assert.ok(doc.body.textContent?.includes("notes.md"));
    const initBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("初始化 Git"),
    ) as HTMLButtonElement;
    assert.ok(initBtn);
    await act(async () => {
      initBtn.click();
    });
    assert.ok(calls.some((c) => c.cmd === "ensure_git_repo" && c.args.path === "/scratch"));
  } finally {
    await act(async () => root.unmount());
    env.cleanup();
  }
});

test("RightPaneOverview 与 RightPaneTasks：按需展示子 Agent 与对话后台任务，点条目或查看全部直达并展开详情", async () => {
  const env = setupDom();
  const { createElement: h, act, createRoot, RightPaneOverview, RightPaneTasks } = loadExports();
  const root = createRoot(env.dom.window.document.getElementById("root")!);
  const opened: Array<{ filter?: string; itemId?: string }> = [];

  const subagents = [
    {
      id: "sa-1",
      title: "macOS Rust Backend & Protocol Auditor",
      detail: "research",
      status: "completed",
      output: "Rust 后端核查完成，无遗留告警",
      childStepCount: 0,
    },
    {
      id: "sa-2",
      title: "macOS Shortcuts & Paths Auditor",
      detail: "research",
      status: "running",
      output: null,
      childStepCount: 2,
    },
    {
      id: "sa-3",
      title: "macOS UI & WKWebView Auditor",
      detail: "Explore",
      status: "completed",
      output: "UI 审查通过",
      childStepCount: 0,
    },
  ];
  const sessionTasks = [
    {
      id: "bg-1",
      title: "Restart Mesa Dev hot-reload window on 17575",
      detail: "npm run tauri:dev",
      status: "running",
      isDaemon: true,
      output: "VITE ready on 17575",
    },
  ];

  try {
    const doc = env.dom.window.document;
    // 1. 概览浮层展示子 Agent (3) 与后台任务 (1) + 查看全部
    await act(async () => {
      root.render(
        h(RightPaneOverview, {
          open: true,
          anchorRect: { right: 900, bottom: 44 },
          summary: {
            ...SAMPLE_SUMMARY,
            bgRunCount: 0,
            bgPortCount: 0,
            subagentCount: 3,
            activeSubagentCount: 1,
            sessionBgTaskCount: 1,
            activeSessionBgTaskCount: 1,
          },
          work: {
            subagents,
            backgroundTasks: sessionTasks,
            runs: [],
            ports: [],
            onOpenTasks: (opts: { filter?: string; itemId?: string }) => opened.push(opts),
          },
          onSelect: () => {},
          onClose: () => {},
        }),
      );
    });
    const ovText = doc.body.textContent ?? "";
    assert.ok(ovText.includes("子 Agent"), "概览应显示子 Agent 小节");
    assert.ok(ovText.includes("macOS Rust Backend & Protocol Auditor"));
    assert.ok(ovText.includes("2 步"), "运行中的子 Agent 应显示子步骤数");
    assert.ok(ovText.includes("后台任务") && ovText.includes("Restart Mesa Dev hot-reload window on 17575"));
    assert.ok(ovText.includes("查看全部"), "后台任务底部应提供「查看全部」入口");

    // 点击子 Agent 条目直达子 Agent 筛选并定位 itemId
    const saBtn = Array.from(doc.querySelectorAll('button[role="menuitem"]')).find((el) =>
      el.textContent?.includes("macOS Rust Backend & Protocol Auditor"),
    ) as HTMLButtonElement;
    assert.ok(saBtn);
    await act(async () => {
      saBtn.click();
    });
    assert.deepEqual(opened[0], { filter: "subagents", itemId: "sa-1" });

    // 点击「查看全部」打开完整后台任务面板
    const seeAllBtn = Array.from(doc.querySelectorAll('button[role="menuitem"]')).find(
      (el) => el.textContent?.trim() === "查看全部",
    ) as HTMLButtonElement;
    assert.ok(seeAllBtn);
    await act(async () => {
      seeAllBtn.click();
    });
    assert.deepEqual(opened[1], { filter: "all" });

    // 2. 右侧 RightPaneTasks 接收 focusRequest 后自动切到子 Agent 筛选并展开对应结果输出
    await act(async () => {
      root.render(
        h(RightPaneTasks, {
          subagents,
          sessionTasks,
          runs: [],
          ports: [],
          loading: false,
          error: null,
          focusRequest: { filter: "subagents", itemId: "sa-1", seq: 1 },
          onRefresh: () => {},
          onOpenPreviewUrl: () => {},
        }),
      );
    });
    assert.ok(doc.body.textContent?.includes("Rust 后端核查完成，无遗留告警"), "定位项的结果应自动展开");
    assert.ok(!doc.body.textContent?.includes("Restart Mesa Dev hot-reload window on 17575"), "切到子 Agent 筛选时应隐藏后台任务");

    // 切到「任务」筛选并展开后台命令输出
    const tasksTab = Array.from(doc.querySelectorAll('button[role="tab"]')).find((el) =>
      el.textContent?.includes("任务"),
    ) as HTMLButtonElement;
    assert.ok(tasksTab);
    await act(async () => {
      tasksTab.click();
    });
    assert.ok(doc.body.textContent?.includes("Restart Mesa Dev hot-reload window on 17575"));
    const bgRow = Array.from(doc.querySelectorAll("button")).find((el) =>
      el.textContent?.includes("Restart Mesa Dev hot-reload window on 17575"),
    ) as HTMLButtonElement;
    await act(async () => {
      bgRow.click();
    });
    assert.ok(doc.body.textContent?.includes("VITE ready on 17575"), "点击后台任务行应展开输出尾段");
  } finally {
    await act(async () => root.unmount());
    env.cleanup();
  }
});

test("RightPanePreview：一键「验收」未配浏览器 MCP 时引导开启 Playwright，已配时直接填入带视口的验收指令", async () => {
  const env = setupDom(async (cmd) => {
    if (cmd === "search_files") return [];
    return null;
  });
  const { createElement: h, act, createRoot, RightPanePreview } = loadExports();
  const root = createRoot(env.dom.window.document.getElementById("root")!);
  const sent: string[] = [];
  let openedSetup = 0;

  try {
    const doc = env.dom.window.document;
    // 1. 未启用浏览器 MCP：点击「验收」弹出温和引导条并可一键跳 MCP 预设
    await act(async () => {
      root.render(
        h(RightPanePreview, {
          cwd: "/repo",
          visible: true,
          ports: [{ port: 5173, pid: 100, process: "vite", cwd: "/repo", ownerKind: "project", ownerLabel: "本项目" }],
          initialUrl: null,
          hasBrowserMcp: false,
          onConsumeInitialUrl: () => {},
          onSendToChat: (text: string) => sent.push(text),
          onOpenBrowserMcpSetup: () => {
            openedSetup += 1;
          },
        }),
      );
    });
    const verifyBtn = doc.querySelector('button[aria-label="让 AI 浏览器验收此页"]') as HTMLButtonElement | null;
    assert.ok(verifyBtn, "本地预览顶栏应显示「验收」按钮");
    await act(async () => {
      verifyBtn.click();
    });
    assert.ok(doc.body.textContent?.includes("尚未启用浏览器验收工具"));
    const setupBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("去开启 Playwright"),
    ) as HTMLButtonElement;
    assert.ok(setupBtn);
    await act(async () => {
      setupBtn.click();
    });
    assert.equal(openedSetup, 1);

    // 2. 已启用浏览器 MCP：点击「验收」直接向主输入框填入带地址与 web-verify 的验收提示
    await act(async () => {
      root.render(
        h(RightPanePreview, {
          cwd: "/repo",
          visible: true,
          ports: [{ port: 5173, pid: 100, process: "vite", cwd: "/repo", ownerKind: "project", ownerLabel: "本项目" }],
          initialUrl: null,
          hasBrowserMcp: true,
          onConsumeInitialUrl: () => {},
          onSendToChat: (text: string) => sent.push(text),
          onOpenBrowserMcpSetup: () => {
            openedSetup += 1;
          },
        }),
      );
    });
    const verifyBtn2 = doc.querySelector('button[aria-label="让 AI 浏览器验收此页"]') as HTMLButtonElement;
    await act(async () => {
      verifyBtn2.click();
    });
    assert.equal(sent.length, 1);
    assert.ok(sent[0].includes("http://localhost:5173") && sent[0].includes("web-verify"));
  } finally {
    await act(async () => root.unmount());
    env.cleanup();
  }
});

test("RightPaneTabBar 单文件模块标签升格 + RightPaneFileBar 路径面包屑与操作条", async () => {
  const env = setupDom();
  const { createElement: h, act, createRoot, RightPaneTabBar, RightPaneFileBar, formatPreviewBreadcrumb } =
    loadExports();
  const root = createRoot(env.dom.window.document.getElementById("root")!);
  const events: string[] = [];

  try {
    // 1. 路径面包屑：随手聊目录写「随手聊」，嵌套目录显示相对目录与文件名
    assert.deepEqual(
      formatPreviewBreadcrumb("/Users/u/ccode/scratch/puppy-fishing.jpg", "/Users/u/ccode/scratch"),
      { prefix: "随手聊", name: "puppy-fishing.jpg" },
    );
    assert.deepEqual(
      formatPreviewBreadcrumb("/repo/figures/ch1/fig1.png", "/repo"),
      { prefix: "repo / figures / ch1", name: "fig1.png" },
    );

    // 2. 仅打开「文件」模块且有已打开文件时，顶栏直接升格为文件标签并保留 + 与新窗口入口
    await act(async () => {
      root.render(
        h(RightPaneTabBar, {
          tabs: ["files"],
          active: "files",
          expanded: false,
          integrated: true,
          widthPx: 520,
          summary: SAMPLE_SUMMARY,
          promotedFiles: [
            { path: "/repo/a.html", name: "a.html" },
            { path: "/repo/puppy-fishing.jpg", name: "puppy-fishing.jpg" },
          ],
          activeFilePath: "/repo/puppy-fishing.jpg",
          onSelectFile: (item: { name: string }) => events.push(`file:${item.name}`),
          onCloseFile: (p: string) => events.push(`closeFile:${p}`),
          onPopOutFile: () => events.push("popout"),
          onSelectTab: () => {},
          onCloseTab: () => {},
          onAddModule: (id: string) => events.push(`add:${id}`),
          onToggleExpand: () => events.push("expand"),
          onClosePane: () => events.push("collapse"),
        }),
      );
    });
    const doc = env.dom.window.document;
    const tabs = Array.from(doc.querySelectorAll('[role="tab"]'));
    assert.equal(tabs.length, 2, "仅开文件模块时直接展示已打开文件标签");
    assert.ok(tabs[0].textContent?.includes("a.html"));
    assert.ok(tabs[1].textContent?.includes("puppy-fishing.jpg"));
    assert.ok(doc.querySelector('button[aria-label="在新窗口打开"]'), "升格文件顶栏保留新窗口打开按钮");
    assert.ok(doc.querySelector('button[aria-label="添加右侧面板"]'), "升格后仍保留 + 添加模块按钮");

    const closeFileBtn = doc.querySelector('button[aria-label="关闭 puppy-fishing.jpg"]') as HTMLButtonElement;
    assert.ok(closeFileBtn, "激活文件标签应有可点关闭键");
    assert.ok(closeFileBtn.className.includes("size-6"), "文件标签关闭键命中区应扩至 24px（size-6）");
    assert.ok(!closeFileBtn.className.includes("text-l4"), "激活关闭键不应退化为低对比度 text-l4");
    await act(async () => {
      (doc.querySelector('button[aria-label="在新窗口打开"]') as HTMLButtonElement).click();
      closeFileBtn.click();
    });
    assert.deepEqual(events, ["popout", "closeFile:/repo/puppy-fishing.jpg"]);

    // 3. 统一第 2 层文件上下文条（图片模式）：面包屑 + 画笔/裁剪 + 出图改图 + 外部打开 + 文件树开关
    events.length = 0;
    await act(async () => {
      root.render(
        h(RightPaneFileBar, {
          path: "/Users/u/ccode/scratch/puppy-fishing.jpg",
          root: "/Users/u/ccode/scratch",
          isImage: true,
          inlineAnnotating: true,
          onEditImageInChat: (mode?: string) => events.push(`edit:${mode ?? "default"}`),
          onOpenExternal: () => events.push("external"),
          moreOpen: false,
          onToggleMore: () => events.push("more"),
          treeVisible: true,
          onToggleTree: () => events.push("toggleTree"),
        }),
      );
    });
    assert.ok(doc.body.textContent?.includes("随手聊"));
    assert.ok(doc.body.textContent?.includes("puppy-fishing.jpg"));
    await act(async () => {
      (doc.querySelector('button[aria-label="画笔 / 裁剪"]') as HTMLButtonElement).click();
      (doc.querySelector('button[aria-label="出图改图"]') as HTMLButtonElement).click();
      (doc.querySelector('button[aria-label="用系统默认应用打开"]') as HTMLButtonElement).click();
      (doc.querySelector('button[aria-label="收起文件树"]') as HTMLButtonElement).click();
    });
    assert.deepEqual(events, ["edit:annotate", "edit:edit", "external", "toggleTree"]);
  } finally {
    await act(async () => root.unmount());
    env.cleanup();
  }
});

test("RightPaneOverview 与 OverviewQuickModalHost：Claude 三段式（环境/连接器/更改）与指令/记忆紧凑轻弹窗", async () => {
  const calls: { cmd: string; args: Record<string, unknown> }[] = [];
  let mobileEnabled = false;
  let projectMemEntries = [
    {
      meta: {
        id: "mem-1",
        createdAt: "2026-12-20T08:00:00Z",
        goalName: "综述",
        sourceVersion: null,
        state: "active",
        replaces: null,
        reason: "人工确认",
      },
      text: "纳入标准以 2020 年后同行评审期刊为主",
      stalePaths: [],
    },
  ];
  let profileInject = true;

  const env = setupDom(async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "list_mcp_servers") {
      return [
        {
          id: "mcp-1",
          name: "Claude Platform docs",
          kind: "remote",
          command: "",
          args: [],
          cwd: "",
          env: [],
          url: "https://docs.example.com/mcp",
          headers: [],
          apps: {},
          enabled: true,
          origin: "ccode",
        },
      ];
    }
    if (cmd === "mobile_workbench_status") {
      return {
        enabled: mobileEnabled,
        running: mobileEnabled,
        port: 17890,
        localUrl: null,
        tunnelMode: "cloudflare",
        tailscaleHttpsPort: 8443,
        customBaseUrl: "",
        publicUrl: null,
        devices: [],
        pairingUrl: null,
        pairingQrSvg: null,
        pairingLeftSecs: 0,
        cloudflare: { installed: false, running: false, url: null, lastError: null },
        tailscale: { installed: false, loggedIn: false, dnsName: null, serving: false, lastError: null },
        lastError: null,
      };
    }
    if (cmd === "mobile_workbench_set_config") {
      mobileEnabled = Boolean(args.enabled);
      return {
        enabled: mobileEnabled,
        running: mobileEnabled,
        port: 17890,
        localUrl: null,
        tunnelMode: "cloudflare",
        tailscaleHttpsPort: 8443,
        customBaseUrl: "",
        publicUrl: null,
        devices: [],
        pairingUrl: null,
        pairingQrSvg: null,
        pairingLeftSecs: 0,
        cloudflare: { installed: false, running: false, url: null, lastError: null },
        tailscale: { installed: false, loggedIn: false, dnsName: null, serving: false, lastError: null },
        lastError: null,
      };
    }
    if (cmd === "list_dir") {
      return [{ name: "AGENTS.md", path: "/repo/AGENTS.md", isDir: false }];
    }
    if (cmd === "read_file_preview") {
      return {
        text: "# AGENTS.md\n核心规范",
        truncated: false,
        revision: "rev-1",
        readOnlyReason: null,
        encoding: null,
      };
    }
    if (cmd === "save_file_preview") {
      return "rev-2";
    }
    if (cmd === "read_project_config") {
      return {
        version: "v1",
        warnings: [],
        config: {
          workMode: "research",
          settings: ["引用格式：APA"],
          rulesOwned: true,
          steps: [],
        },
      };
    }
    if (cmd === "write_project_config") {
      return null;
    }
    if (cmd === "get_agent_instructions") {
      return {
        personalDefault: "默认中文回复",
        personalUpdatedAt: 1,
        agents: {},
        connections: {},
      };
    }
    if (cmd === "save_personal_instruction") {
      return { personalDefault: args.body, personalUpdatedAt: 2, agents: {}, connections: {} };
    }
    if (cmd === "project_memory_read") {
      return { revision: "mrev-1", legacyText: "", entries: projectMemEntries, candidates: [] };
    }
    if (cmd === "project_memory_update") {
      if (args.action === "add") {
        projectMemEntries = [
          ...projectMemEntries,
          {
            meta: {
              id: "mem-2",
              createdAt: "2026-12-21T08:00:00Z",
              goalName: "",
              sourceVersion: null,
              state: "active",
              replaces: null,
              reason: String(args.reason ?? ""),
            },
            text: String(args.text ?? ""),
            stalePaths: [],
          },
        ];
      }
      return { revision: "mrev-2", legacyText: "", entries: projectMemEntries, candidates: [] };
    }
    if (cmd === "research_profile_read") {
      return {
        doc: {
          revision: "prev-1",
          legacyText: "",
          entries: [
            {
              meta: { id: "p-1", goalName: "写作偏好", state: "active", createdAt: "2026-12-01", reason: "" },
              text: "段落简洁克制",
            },
          ],
        },
        settings: { inject: profileInject },
        categories: ["研究方向", "常用方法", "数据处理习惯", "写作偏好", "导师意见", "放弃的方向", "其他"],
        context: "写作偏好：段落简洁克制",
      };
    }
    if (cmd === "research_profile_set_inject") {
      profileInject = Boolean(args.inject);
      return null;
    }
    return null;
  });

  const { createElement: h, act, createRoot, RightPaneOverview, OverviewQuickModalHost } = loadExports();
  const root = createRoot(env.dom.window.document.getElementById("root")!);

  try {
    const doc = env.dom.window.document;
    await act(async () => {
      root.render(
        h(
          "div",
          null,
          h(RightPaneOverview, {
            variant: "pane",
            open: true,
            projectRoot: "/repo",
            cwdLabel: "ccode",
            summary: SAMPLE_SUMMARY,
            git: {
              cwd: "/repo",
              isScratch: false,
              summary: {
                isRepo: true,
                branch: "main",
                ahead: 0,
                behind: 0,
                add: 42,
                del: 7,
                inWorkspace: false,
                files: [{ path: "src/a.ts", status: "M", additions: 42, deletions: 7 }],
              },
              agentBusy: false,
              onRefreshGit: () => {},
            },
            onSelect: () => {},
            onClose: () => {},
          }),
          h(OverviewQuickModalHost),
        ),
      );
    });
    // 等待异步 list_mcp_servers / mobile_workbench_status 回填
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    // 1. 连接器与手机远程开关就位
    assert.ok(doc.body.textContent?.includes("Claude Platform docs"), "连接器应展示已启用的 MCP 名称");
    assert.ok(doc.body.textContent?.includes("已连接 1 个"));
    const remoteSwitch = doc.querySelector('button[role="switch"][aria-label="手机远程开关"]') as HTMLButtonElement | null;
    assert.ok(remoteSwitch, "环境区应包含手机远程开关");
    assert.equal(remoteSwitch.getAttribute("aria-checked"), "false");
    await act(async () => {
      remoteSwitch.click();
    });
    assert.ok(
      calls.some((c) => c.cmd === "mobile_workbench_set_config" && c.args.enabled === true),
      "拨动手机远程开关应调用 mobile_workbench_set_config",
    );

    // 2. 点击「指令」原地打开紧凑居中弹窗（此项目的所有成员 AGENTS.md -> 保存 -> 个人指令 -> 保存）
    const openInstBtn = doc.querySelector('[data-testid="overview-open-instructions"]') as HTMLButtonElement | null;
    assert.ok(openInstBtn);
    await act(async () => {
      openInstBtn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    const instModal = doc.querySelector('[data-testid="overview-instructions-modal"]') as HTMLElement | null;
    assert.ok(instModal, "点击概览「指令」应弹出紧凑居中指令弹窗");
    assert.ok(instModal.textContent?.includes("ccode 的指令") && instModal.textContent?.includes("此项目的所有成员"));
    assert.ok(instModal.textContent?.includes("AGENTS.md"));
    const instTextarea = instModal.querySelector("textarea") as HTMLTextAreaElement;
    assert.equal(instTextarea.value, "# AGENTS.md\n核心规范");

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(env.dom.window.HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(instTextarea, "# AGENTS.md\n核心规范\n新增约定");
      instTextarea.dispatchEvent(new env.dom.window.Event("input", { bubbles: true }));
    });
    const saveInstBtn = Array.from(instModal.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "保存",
    ) as HTMLButtonElement;
    await act(async () => {
      saveInstBtn.click();
    });
    assert.ok(
      calls.some(
        (c) =>
          c.cmd === "save_file_preview" &&
          c.args.path === "/repo/AGENTS.md" &&
          c.args.expectedRevision === "rev-1",
      ),
      "保存团队共享指令应通过 save_file_preview 写回 AGENTS.md",
    );

    // 切到「个人指令 ›」并保存
    const personalBtn = instModal.querySelector('[data-testid="instructions-switch-personal"]') as HTMLButtonElement;
    assert.ok(personalBtn);
    await act(async () => {
      personalBtn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    const personalTa = instModal.querySelector("textarea") as HTMLTextAreaElement;
    assert.equal(personalTa.value, "默认中文回复");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(env.dom.window.HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(personalTa, "默认中文回复，先给结论");
      personalTa.dispatchEvent(new env.dom.window.Event("input", { bubbles: true }));
    });
    const savePersonalBtn = Array.from(instModal.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "保存",
    ) as HTMLButtonElement;
    await act(async () => {
      savePersonalBtn.click();
    });
    assert.ok(
      calls.some((c) => c.cmd === "save_personal_instruction" && c.args.body === "默认中文回复，先给结论"),
      "保存个人指令应调用 save_personal_instruction",
    );

    // 3. 点击「记忆」原地打开紧凑居中记忆弹窗（新增项目记忆 + 切到个人研究档案开关）
    const openMemBtn = doc.querySelector('[data-testid="overview-open-memory"]') as HTMLButtonElement | null;
    assert.ok(openMemBtn);
    await act(async () => {
      openMemBtn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    const memModal = doc.querySelector('[data-testid="overview-memory-modal"]') as HTMLElement | null;
    assert.ok(memModal, "点击概览「记忆」应弹出紧凑居中记忆弹窗");
    assert.ok(memModal.textContent?.includes("ccode 的记忆"));
    assert.ok(memModal.textContent?.includes("纳入标准以 2020 年后同行评审期刊为主"));

    const memInput = memModal.querySelector('input[aria-label="新增项目记忆"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(env.dom.window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(memInput, "图表统一用 300 DPI");
      memInput.dispatchEvent(new env.dom.window.Event("input", { bubbles: true }));
    });
    const addMemBtn = Array.from(memModal.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("记住"),
    ) as HTMLButtonElement;
    await act(async () => {
      addMemBtn.click();
    });
    assert.ok(
      calls.some((c) => c.cmd === "project_memory_update" && c.args.action === "add" && c.args.text === "图表统一用 300 DPI"),
      "新增项目记忆应调用 project_memory_update",
    );

    const profileTab = Array.from(memModal.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes("个人研究档案"),
    ) as HTMLButtonElement;
    assert.ok(profileTab);
    await act(async () => {
      profileTab.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.ok(memModal.textContent?.includes("段落简洁克制"));
    const injectToggle = memModal.querySelector('button[role="switch"][aria-label="附给 AI"]') as HTMLButtonElement;
    assert.ok(injectToggle);
    await act(async () => {
      injectToggle.click();
    });
    assert.ok(
      calls.some((c) => c.cmd === "research_profile_set_inject" && c.args.inject === false),
      "切换个人研究档案附带开关应调用 research_profile_set_inject",
    );
  } finally {
    await act(async () => root.unmount());
    env.cleanup();
  }
});
