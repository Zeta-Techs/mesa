import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import {
  deriveProjectSubsessions,
  deriveRevisitChoiceCopy,
} from "../src/main-chat-subsessions.ts";
import type { RunOverviewInput } from "../src/run-overview.ts";
import type { WorkspaceDto } from "../src/types.ts";

function makeWs(overrides: Partial<WorkspaceDto> & { name: string; worktreePath: string; repoPath: string }): WorkspaceDto {
  return {
    id: `ws-${overrides.name}`,
    branch: `mesa/${overrides.name}`,
    status: "active",
    createdAt: "2026-12-21T08:00:00Z",
    mergedAt: null,
    ...overrides,
  };
}

test("deriveProjectSubsessions：按等你处理 → 进行中 → 其余排序，排除主对话/终端/已合入工作区", () => {
  const projectRoot = "C:\\Projects\\HER";
  const workspaces: WorkspaceDto[] = [
    makeWs({ name: "lit-search", repoPath: projectRoot, worktreePath: "C:\\Projects\\HER\\.ccode\\ws\\lit-search" }),
    makeWs({ name: "lit-notes", repoPath: projectRoot, worktreePath: "C:\\Projects\\HER\\.ccode\\ws\\lit-notes" }),
    makeWs({
      name: "done-outline",
      repoPath: projectRoot,
      worktreePath: "C:\\Projects\\HER\\.ccode\\ws\\done-outline",
      mergedAt: "2026-12-21T09:00:00Z",
    }),
    makeWs({ name: "other-proj", repoPath: "C:\\Projects\\Other", worktreePath: "C:\\Projects\\Other\\.ccode\\ws\\x" }),
  ];

  const liveTabs: RunOverviewInput[] = [
    {
      tabId: "tab-main",
      title: "主对话",
      cwd: projectRoot,
      reuseKey: "project-main:c:/projects/her",
      running: true,
      attention: "working",
    },
    {
      tabId: "tab-notes",
      title: "文献精读",
      cwd: "C:\\Projects\\HER\\.ccode\\ws\\lit-notes",
      running: true,
      attention: "confirm",
    },
    {
      tabId: "tab-child",
      title: "补充公式核对",
      cwd: projectRoot,
      running: true,
      attention: "working",
    },
    {
      tabId: "tab-shell",
      title: "终端",
      cwd: projectRoot,
      running: true,
      shell: true,
    },
  ];

  const items = deriveProjectSubsessions({
    projectRoot,
    mainTabId: "tab-main",
    liveTabs,
    workspaces,
    isWindows: true,
  });

  assert.deepEqual(
    items.map((i) => [i.title, i.status, i.statusLabel, i.canReview]),
    [
      ["文献精读", "awaiting", "等你确认", true],
      ["补充公式核对", "working", "进行中", false],
      ["lit-search", "idle", "未保存进项目 · 可查看", true],
    ],
  );
});

test("子任务状态：没做完、没起来、停着的都不写成完成；多个标签取最要紧的一个", () => {
  const root = "/p";
  const wt = "/p/.ccode/ws/notes";
  const tab = (o: Partial<RunOverviewInput>): RunOverviewInput => ({
    tabId: "t", title: "精读", agentId: "", model: "", cwd: wt, running: true, shell: false, attention: null, ...o,
  });
  const one = (...tabs: Partial<RunOverviewInput>[]) => {
    const items = deriveProjectSubsessions({
      projectRoot: root,
      liveTabs: tabs.map((t, i) => tab({ tabId: `t${i}`, ...t })),
      workspaces: [makeWs({ name: "notes", repoPath: root, worktreePath: wt })],
    });
    assert.equal(items.length, 1);
    return [items[0].status, items[0].statusLabel, items[0].tabId];
  };
  const blocker = (kind: string) => ({ kind, text: `原因:${kind}`, phone: "notify" }) as RunOverviewInput["blocker"];

  assert.deepEqual(one({ attention: "confirm" }), ["awaiting", "等你确认", "t0"]);
  assert.deepEqual(one({ blocker: blocker("login") }), ["awaiting", "停在登录或密钥这一屏", "t0"]);
  assert.deepEqual(one({ attention: "working", blocker: blocker("stalled") }), ["awaiting", "十分钟没有输出，可能卡住了", "t0"]);
  assert.deepEqual(one({ running: false, blocker: blocker("launch_failed") }), ["awaiting", "没有启动成功", "t0"]);
  assert.deepEqual(one({ running: false, shell: true, blocker: blocker("launch_failed") }), ["awaiting", "没有启动成功", "t0"]);
  assert.deepEqual(one({ attention: "working" }), ["working", "进行中", "t0"]);
  assert.deepEqual(one({ attention: "done", queuedCount: 2, queuePaused: true }), ["awaiting", "已暂停 · 2 条待发", "t0"]);
  assert.deepEqual(one({ running: false, cutOff: true }), ["awaiting", "上次中断，未完成", "t0"]);
  assert.deepEqual(one({ attention: "done" }), ["answered", "本轮已答完", "t0"]);
  assert.deepEqual(one({ attention: "done", blocker: blocker("idle") }), ["answered", "本轮已答完", "t0"]);
  assert.deepEqual(one({ running: false, attention: "done" }), ["idle", "未保存进项目 · 可查看", "t0"]);
  assert.deepEqual(one(), ["idle", "未保存进项目 · 可查看", null]);

  assert.deepEqual(one({ running: false }, { attention: "working" }, { attention: "confirm" }), ["awaiting", "等你确认", "t2"]);
  assert.deepEqual(one({ running: false }, { attention: "working" }), ["working", "进行中", "t1"]);
});

test("父子项目分别登记时，父项目不列子项目的对话", () => {
  const tab = (tabId: string, cwd: string, reuseKey: string | null = null) =>
    ({ tabId, title: tabId, agentId: "", model: "", cwd, running: true, shell: false, attention: "working", reuseKey }) as RunOverviewInput;
  const liveTabs = [
    tab("parent-chat", "/p/sub"),
    tab("nested-main", "/p/nested", "project-main:/p/nested"),
    tab("nested-chat", "/p/nested/src"),
  ];
  const names = (projectRoot: string) =>
    deriveProjectSubsessions({ projectRoot, liveTabs, workspaces: [], projectPaths: ["/p", "/p/nested"] }).map((i) => i.tabId);
  assert.deepEqual(names("/p"), ["parent-chat"]);
  assert.deepEqual(names("/p/nested"), ["nested-chat"]);
});

test("deriveRevisitChoiceCopy：区分回访补充与返工，生成原对话继续与新开干净对话二选一文案", () => {
  const revisitActive = deriveRevisitChoiceCopy(
    { kind: "revisit", targetStepName: "文献检索", targetWorkspaceName: "lit-search" },
    true,
  );
  assert.equal(revisitActive.recommended, "continue");
  assert.equal(revisitActive.continueLabel, "在原「文献检索」对话继续");
  assert.equal(revisitActive.freshLabel, "新开干净对话");

  const reworkNoActive = deriveRevisitChoiceCopy(
    { kind: "propose_rework", targetStepName: "综述初稿", targetWorkspaceName: "draft" },
    false,
  );
  assert.equal(reworkNoActive.recommended, "fresh");
  assert.equal(reworkNoActive.freshLabel, "新开干净对话返工");
});

const uiBundle = await build({
  stdin: {
    contents: `
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';
      export { default as MainChatSubsessionStrip, MainChatRevisitChoiceActions } from './src/components/MainChatSubsessionStrip';
      export { triggerMainChatFollowupCheck } from './src/components/MainChatReceiptCards';
      export { default as CollabMenuButton } from './src/components/CollabMenuButton';
      export { subscribeSplitWithSubsession } from './src/main-chat-subsessions';
      export { useAppStore } from './src/store';
      export { subscribeRightPaneModuleRequest } from './src/right-pane';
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
  external: ["react", "react-dom/client", "react/jsx-runtime"],
  loader: { ".css": "empty", ".png": "dataurl", ".svg": "empty" },
});

function loadExports() {
  const req = createRequire(import.meta.url);
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", uiBundle.outputFiles[0].text)(req, mod, mod.exports);
  return mod.exports;
}

test("MainChatSubsessionStrip 与 MainChatRevisitChoiceActions：实时展示子任务会话并一键切看/审阅与二选一触发", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  let cb = 1;
  let searchMergedAt: string | null = null;
  Object.assign(dom.window, {
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
    __TAURI_INTERNALS__: {
      transformCallback: () => cb++,
      invoke: async (cmd: string) => {
        if (cmd === "list_workspaces") {
          return [
            makeWs({ name: "lit-search", repoPath: "/proj/her", worktreePath: "/proj/her/.ccode/ws/lit-search", mergedAt: searchMergedAt }),
            makeWs({ name: "lit-notes", repoPath: "/proj/her", worktreePath: "/proj/her/.ccode/ws/lit-notes" }),
          ];
        }
        return null;
      },
    },
  });

  const {
    createElement: h,
    act,
    createRoot,
    MainChatSubsessionStrip,
    MainChatRevisitChoiceActions,
    CollabMenuButton,
    triggerMainChatFollowupCheck,
    subscribeSplitWithSubsession,
    useAppStore,
    subscribeRightPaneModuleRequest,
  } = loadExports();

  const paneEvents: string[] = [];
  const unsubPane = subscribeRightPaneModuleRequest((m: string) => paneEvents.push(m));
  const splitEvents: Array<{ anchorTabId: string; targetTabId: string }> = [];
  const unsubSplit = subscribeSplitWithSubsession((req: { anchorTabId: string; targetTabId: string }) =>
    splitEvents.push(req),
  );

  useAppStore.setState({
    focusTabReq: null,
    terminalRunInputs: [
      {
        tabId: "tab-main",
        title: "主对话",
        cwd: "/proj/her",
        reuseKey: "project-main:/proj/her",
        running: true,
      },
      {
        tabId: "tab-notes",
        title: "文献精读",
        cwd: "/proj/her/.ccode/ws/lit-notes",
        running: true,
        attention: "working",
      },
    ],
  });

  const root = createRoot(dom.window.document.getElementById("root")!);
  const doc = dom.window.document;

  try {
    await act(async () => {
      root.render(
        h(MainChatSubsessionStrip, {
          cwd: "/proj/her",
          tabId: "tab-main",
          reuseKey: "project-main:/proj/her",
          active: true,
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const strip = doc.querySelector('[data-testid="main-chat-subsession-strip"]');
    assert.ok(strip, "有活跃/待审阅子任务会话时应在主对话顶部渲染紧凑进度条");
    assert.ok(strip.textContent?.includes("文献精读") && strip.textContent?.includes("进行中"));
    assert.ok(strip.textContent?.includes("lit-search") && strip.textContent?.includes("未保存进项目 · 可查看"));

    assert.ok(!strip.textContent?.includes("待审阅"), "没有打开的标签不能算待审阅");
    assert.equal(strip.querySelector(".bg-ok-text, .text-ok-text"), null, "没保存进项目不标绿");
    assert.ok(strip.textContent?.includes("1 进行中") && !strip.textContent?.includes("等你处理"));

    // 点击「切去查看」聚焦文献精读标签
    const openNotesBtn = Array.from(strip.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("切去查看"),
    ) as HTMLButtonElement | undefined;
    assert.ok(openNotesBtn);
    await act(async () => {
      openNotesBtn.click();
    });
    assert.equal(useAppStore.getState().focusTabReq, "tab-notes");

    // 点击「并排」直接请求把当前主对话与文献精读排成多栏
    const splitNotesBtn = Array.from(strip.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("并排"),
    ) as HTMLButtonElement | undefined;
    assert.ok(splitNotesBtn, "子任务行应提供一键「并排」按钮");
    await act(async () => {
      splitNotesBtn.click();
    });
    assert.deepEqual(splitEvents, [{ anchorTabId: "tab-main", targetTabId: "tab-notes" }]);

    // 点击「去审阅」直接打开右栏科研签字台
    const reviewBtn = Array.from(strip.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("去审阅"),
    ) as HTMLButtonElement | undefined;
    assert.ok(reviewBtn);
    await act(async () => {
      reviewBtn.click();
    });
    assert.ok(paneEvents.includes("research"));

    // 保存进项目后（工作区保留、项目列表没变）跟着复核重读，不再写「未保存进项目」
    searchMergedAt = "2026-12-23T01:46:32Z";
    await act(async () => {
      await triggerMainChatFollowupCheck("/proj/her");
      await Promise.resolve();
    });
    assert.ok(!strip.textContent?.includes("lit-search"), "已保存的工作区应从子任务会话里去掉");
    assert.ok(strip.textContent?.includes("文献精读"));

    // 二选一确认按钮组：同时暴露原对话继续与新开干净对话
    const choices: string[] = [];
    await act(async () => {
      root.render(
        h(MainChatRevisitChoiceActions, {
          card: { kind: "revisit", targetStepName: "文献检索", targetWorkspaceName: "lit-search", requiresConfirmation: true },
          hasActiveConversation: true,
          busy: false,
          onChooseContinue: () => choices.push("continue"),
          onChooseFresh: () => choices.push("fresh"),
        }),
      );
    });
    const contBtn = doc.querySelector('[data-revisit-choice="continue"]') as HTMLButtonElement | null;
    const freshBtn = doc.querySelector('[data-revisit-choice="fresh"]') as HTMLButtonElement | null;
    assert.ok(contBtn && freshBtn, "回访卡应同时渲染「在原对话继续」与「新开干净对话」两个选项");
    await act(async () => {
      contBtn.click();
      freshBtn.click();
    });
    assert.deepEqual(choices, ["continue", "fresh"]);

    // 协作菜单：未开多栏且同项目有其他已开对话时提供一键并排；已开多栏时提供一键列表/多栏互切
    const menuEvents: string[] = [];
    await act(async () => {
      root.render(
        h(CollabMenuButton, {
          inCurrentScope: false,
          visiblePaneCount: 1,
          memberCount: 0,
          maxVisiblePanes: 3,
          quickSplitPeerCount: 2,
          onQuickSplitPeers: () => menuEvents.push("quick-split"),
          onOpenPrimaryAction: () => {},
          onOpenPresetsLauncher: () => {},
        }),
      );
    });
    await act(async () => {
      (doc.querySelector('[data-desk-open-btn="1"]') as HTMLButtonElement).click();
    });
    const quickSplitBtn = doc.querySelector('[data-collab-quick-split="1"]') as HTMLButtonElement | null;
    assert.ok(quickSplitBtn && quickSplitBtn.textContent?.includes("3 栏"));
    await act(async () => {
      quickSplitBtn.click();
    });
    assert.deepEqual(menuEvents, ["quick-split"]);

    await act(async () => {
      root.render(
        h(CollabMenuButton, {
          inCurrentScope: true,
          listMode: false,
          visiblePaneCount: 2,
          memberCount: 2,
          maxVisiblePanes: 3,
          onToggleViewMode: () => menuEvents.push("toggle-view"),
          onOpenPrimaryAction: () => {},
          onOpenPresetsLauncher: () => {},
        }),
      );
    });
    await act(async () => {
      (doc.querySelector('[data-desk-open-btn="1"]') as HTMLButtonElement).click();
    });
    const toggleViewBtn = doc.querySelector('[data-collab-toggle-view="1"]') as HTMLButtonElement | null;
    assert.ok(toggleViewBtn && toggleViewBtn.textContent?.includes("切到列表视图"));
    await act(async () => {
      toggleViewBtn.click();
    });
    assert.deepEqual(menuEvents, ["quick-split", "toggle-view"]);
  } finally {
    unsubPane();
    unsubSplit();
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});
