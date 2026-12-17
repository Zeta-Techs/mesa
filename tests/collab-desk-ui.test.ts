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
      export { default as CollabDeskBar } from './src/components/CollabDeskBar';
      export { default as CollabDeskPaneHead, CollabDeskSlimStrip } from './src/components/CollabDeskPaneHead';
      export { default as CollabDeskLauncher, executeDeskLaunch } from './src/components/CollabDeskLauncher';
      export { default as CollabDeskSummaryModal } from './src/components/CollabDeskSummaryModal';
      export { default as GitWorktreeMergeBar } from './src/components/GitWorktreeMergeBar';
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
      name: "collab-desk-ui-stubs",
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

test("CollabDeskBar 在单栏时零渲染，多栏时支持先放行/自动、往来记录与一键上限、真加一栏、暂停与更多设置", async () => {
  await withDom(async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, CollabDeskBar } = mod;
    const root = createRoot(rootEl);

    await act(async () => {
      root.render(
        createElement(CollabDeskBar, {
          paneCount: 1,
          mode: "confirm",
          allowAllCommand: false,
          paused: false,
          roundCount: 0,
          maxRounds: 20,
          pendingCount: 0,
          activeDeliveries: [],
          onModeChange: () => {},
          onToggleAllowAll: () => {},
          onChangeMaxRounds: () => {},
          onTogglePause: () => {},
          onAddPane: () => {},
          onOpenLauncher: () => {},
          onExitDesk: () => {},
        }),
      );
    });
    assert.equal(doc.querySelector("[data-collab-desk-bar]"), null);

    const modes: string[] = [];
    let allowToggle = 0;
    const caps: number[] = [];
    let pauseCalls = 0;
    let addPaneCalls = 0;
    const focused: string[] = [];
    await act(async () => {
      root.render(
        createElement(CollabDeskBar, {
          paneCount: 3,
          mode: "confirm",
          allowAllCommand: false,
          paused: false,
          roundCount: 2,
          maxRounds: 20,
          pendingCount: 0,
          activeDeliveries: [
            {
              deliveryId: "d1",
              fromTabId: "t1",
              fromAlias: "Agy",
              targetTabId: "t3",
              targetAlias: "Codex",
              roundNumber: 2,
              maxRounds: 20,
              startedAt: Date.now(),
              baselineMsgCount: 0,
              seenWorking: true,
            },
          ],
          history: [
            {
              deliveryId: "h1",
              deskId: "desk-1",
              roundNumber: 1,
              fromTabId: "t1",
              fromAlias: "Agy",
              targetTabId: "t2",
              targetAlias: "Claude",
              status: "completed",
              messagePreview: "请审阅接口设计",
              replyPreview: "发现一处并发边界",
              changedFiles: " M src-tauri/src/desk_broker.rs",
              elapsedMs: 4200,
              finishedAt: Date.now(),
            },
          ],
          onModeChange: (m: string) => modes.push(m),
          onToggleAllowAll: () => (allowToggle += 1),
          onChangeMaxRounds: (cap: number) => caps.push(cap),
          onTogglePause: () => (pauseCalls += 1),
          onFocusPane: (tid: string) => focused.push(tid),
          onAddPane: () => (addPaneCalls += 1),
          onOpenLauncher: () => {},
          onExitDesk: () => {},
        }),
      );
    });

    const bar = doc.querySelector("[data-collab-desk-bar]")!;
    assert.ok(bar.textContent?.includes("协作桌 · 3 栏"));
    assert.ok(bar.textContent?.includes("Agy → Codex · 第 2 次"));
    assert.ok(bar.textContent?.includes("跨栏 2/20 次"));

    // 点击跨栏次数胶囊打开「跨栏往来记录」浮层，切换上限到「不限」并聚焦目标栏
    await act(async () => {
      (doc.querySelector("[data-desk-rounds='1']") as HTMLButtonElement).click();
    });
    const pop = doc.querySelector("[data-desk-history-popover='1']")!;
    assert.ok(pop, "应展开跨栏往来记录浮层");
    assert.ok(pop.textContent?.includes("请审阅接口设计"));
    assert.ok(pop.textContent?.includes("发现一处并发边界"));
    assert.ok(pop.textContent?.includes("desk_broker.rs"));
    await act(async () => {
      (doc.querySelector("[data-desk-cap-opt='999']") as HTMLButtonElement).click();
      Array.from(pop.querySelectorAll("button"))
        .find((b) => b.textContent?.trim() === "Claude")!
        .click();
    });
    assert.deepEqual(caps, [999]);
    assert.deepEqual(focused, ["t2"]);

    await act(async () => {
      (doc.querySelector("[data-desk-mode='auto']") as HTMLButtonElement).click();
      (doc.querySelector("[data-desk-pause='1']") as HTMLButtonElement).click();
      (doc.querySelector("[data-desk-add-pane='1']") as HTMLButtonElement).click();
      (doc.querySelector("[data-desk-more='1']") as HTMLButtonElement).click();
    });
    await act(async () => {
      (doc.querySelector("[data-desk-allow-all='1']") as HTMLButtonElement).click();
    });
    assert.deepEqual(modes, ["auto"]);
    assert.equal(allowToggle, 1);
    assert.equal(pauseCalls, 1);
    assert.equal(addPaneCalls, 1);

    await act(async () => root.unmount());
  });
});

test("CollabDeskPaneHead 支持切换指挥皇冠、展示跨栏待放行横幅并触发放行/拒绝", async () => {
  await withDom(async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, CollabDeskPaneHead } = mod;
    const root = createRoot(rootEl);
    let crownClicks = 0;
    let branchClicks = 0;
    const approved: string[] = [];
    const rejected: string[] = [];

    await act(async () => {
      root.render(
        createElement(CollabDeskPaneHead, {
          tabId: "t3",
          paneIndex: 2,
          focused: true,
          alias: "Codex",
          canCommand: false,
          allowAllCommand: false,
          branch: "desk/codex",
          busy: false,
          awaitingConfirm: false,
          allTabs: [
            { id: "t1", title: "Agy" },
            { id: "t2", title: "Claude" },
            { id: "t3", title: "Codex" },
          ],
          usedTabIds: new Set(["t1", "t2", "t3"]),
          peers: [
            { tabId: "t1", alias: "Agy" },
            { tabId: "t2", alias: "Claude" },
          ],
          hasLatestReply: true,
          pendingDelivery: {
            deliveryId: "del-9",
            deskId: "d1",
            fromTabId: "t1",
            fromAlias: "Agy",
            targetTabId: "t3",
            targetAlias: "Codex",
            message: "按商定方案修改 desk_broker.rs 并跑完单测",
            roundNumber: 2,
            maxRounds: 6,
            wait: true,
          },
          onSelectTab: () => {},
          onRenameAlias: () => {},
          onToggleCommand: () => (crownClicks += 1),
          onManualForward: () => {},
          onApproveDelivery: (id: string) => approved.push(id),
          onRejectDelivery: (id: string) => rejected.push(id),
          onInspectBranch: () => (branchClicks += 1),
          onClosePane: () => {},
        }),
      );
    });

    const banner = doc.querySelector("[data-desk-pending-banner='del-9']")!;
    assert.ok(banner.textContent?.includes("来自「Agy」的跨栏指令"));
    assert.ok(banner.textContent?.includes("按商定方案修改 desk_broker.rs"));

    await act(async () => {
      (doc.querySelector("[data-desk-crown='t3']") as HTMLButtonElement).click();
      (doc.querySelector("[data-desk-branch='t3']") as HTMLButtonElement).click();
      (doc.querySelector("[data-desk-approve='del-9']") as HTMLButtonElement).click();
      (doc.querySelector("[data-desk-reject='del-9']") as HTMLButtonElement).click();
    });

    assert.equal(crownClicks, 1);
    assert.equal(branchClicks, 1);
    assert.deepEqual(approved, ["del-9"]);
    assert.deepEqual(rejected, ["del-9"]);

    await act(async () => root.unmount());
  });
});

test("CollabDeskBar 等审批直跳胶囊优先显示，CollabDeskPaneHead 静默 90s 弹出急救条并支持停轮与换模型重跑", async () => {
  await withDom(async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, CollabDeskBar, CollabDeskPaneHead } = mod;
    const root = createRoot(rootEl);
    const jumped: string[] = [];
    await act(async () => {
      root.render(
        createElement(CollabDeskBar, {
          paneCount: 3,
          mode: "auto",
          allowAllCommand: false,
          paused: false,
          roundCount: 3,
          maxRounds: 20,
          pendingCount: 0,
          awaitingPanes: [{ tabId: "t2", alias: "Claude" }],
          activeDeliveries: [],
          onModeChange: () => {},
          onToggleAllowAll: () => {},
          onChangeMaxRounds: () => {},
          onTogglePause: () => {},
          onFocusPane: (tid: string) => jumped.push(tid),
          onAddPane: () => {},
          onOpenLauncher: () => {},
          onExitDesk: () => {},
        }),
      );
    });
    const jumpBtn = doc.querySelector("[data-desk-awaiting-jump='t2']") as HTMLButtonElement;
    assert.ok(jumpBtn, "应亮出 Claude 等你批准一键跳转胶囊");
    await act(async () => jumpBtn.click());
    assert.deepEqual(jumped, ["t2"]);

    let stops = 0;
    const retriedModels: string[] = [];
    await act(async () => {
      root.render(
        createElement(CollabDeskPaneHead, {
          tabId: "t2",
          paneIndex: 1,
          focused: false,
          alias: "Claude",
          canCommand: false,
          allowAllCommand: false,
          busy: true,
          awaitingConfirm: false,
          busyElapsedMs: 110_000,
          stalledMs: 95_000,
          currentModel: "glm-5.4",
          availableModels: ["glm-5.4", "claude-sonnet-4-6"],
          allTabs: [{ id: "t2", title: "Claude" }],
          usedTabIds: new Set(["t2"]),
          peers: [{ tabId: "t1", alias: "Agy" }],
          hasLatestReply: false,
          pendingDelivery: null,
          onSelectTab: () => {},
          onRenameAlias: () => {},
          onToggleCommand: () => {},
          onManualForward: () => {},
          onApproveDelivery: () => {},
          onRejectDelivery: () => {},
          onInterruptPane: () => (stops += 1),
          onSwitchModelRetry: (m: string) => retriedModels.push(m),
          onClosePane: () => {},
        }),
      );
    });
    const stallBar = doc.querySelector("[data-desk-stall-bar='t2']")!;
    assert.ok(stallBar, "静默超 90s 应亮出急救条");
    assert.ok(stallBar.textContent?.includes("1m 35s"));
    await act(async () => {
      (doc.querySelector("[data-desk-stall-stop='t2']") as HTMLButtonElement).click();
      (doc.querySelector("[data-desk-stall-retry='t2']") as HTMLButtonElement).click();
    });
    await act(async () => {
      Array.from(stallBar.querySelectorAll("button"))
        .find((b) => b.textContent?.includes("claude-sonnet-4-6"))!
        .click();
    });
    assert.equal(stops, 1);
    assert.deepEqual(retriedModels, ["claude-sonnet-4-6"]);

    await act(async () => root.unmount());
  });
});

test("CollabDeskPaneHead 放大钮与 CollabDeskSlimStrip 44px 状态竖条支持秒切焦点与恢复平铺", async () => {
  await withDom(async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, CollabDeskPaneHead, CollabDeskSlimStrip } = mod;
    const root = createRoot(rootEl);
    let zoomToggles = 0;
    let stripFocus = 0;
    let stripRestore = 0;

    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(CollabDeskPaneHead, {
            tabId: "t1",
            paneIndex: 0,
            focused: true,
            alias: "Agy",
            canCommand: true,
            allowAllCommand: false,
            busy: false,
            awaitingConfirm: false,
            zoomed: true,
            allTabs: [{ id: "t1", title: "Agy" }],
            usedTabIds: new Set(["t1"]),
            peers: [],
            hasLatestReply: false,
            pendingDelivery: null,
            onSelectTab: () => {},
            onRenameAlias: () => {},
            onToggleCommand: () => {},
            onToggleZoom: () => (zoomToggles += 1),
            onManualForward: () => {},
            onApproveDelivery: () => {},
            onRejectDelivery: () => {},
            onClosePane: () => {},
          }),
          createElement(CollabDeskSlimStrip, {
            tabId: "t2",
            alias: "Claude",
            canCommand: false,
            busy: true,
            awaitingConfirm: true,
            stalled: false,
            hasPendingDelivery: false,
            onFocusZoom: () => (stripFocus += 1),
            onRestoreGrid: () => (stripRestore += 1),
          }),
        ),
      );
    });

    await act(async () => {
      (doc.querySelector("[data-desk-zoom='t1']") as HTMLButtonElement).click();
      const strip = doc.querySelector("[data-desk-slim-strip='t2']")!;
      assert.ok(strip.textContent?.includes("Claude"));
      assert.ok(strip.textContent?.includes("批"));
      (strip.querySelector("button") as HTMLButtonElement).click();
      (doc.querySelector("[data-desk-restore-grid='t2']") as HTMLButtonElement).click();
    });
    assert.equal(zoomToggles, 1);
    assert.equal(stripFocus, 1);
    assert.equal(stripRestore, 1);

    await act(async () => root.unmount());
  });
});

test("CollabDeskPaneHead 展示 +add -del 与 :port 徽章，GitWorktreeMergeBar 渲染合回主分支入口", async () => {
  await withDom(async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, CollabDeskPaneHead, GitWorktreeMergeBar } = mod;
    const root = createRoot(rootEl);
    const openedUrls: string[] = [];

    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(CollabDeskPaneHead, {
            tabId: "t3",
            paneIndex: 2,
            focused: true,
            alias: "Codex",
            canCommand: false,
            allowAllCommand: false,
            branch: "desk/codex-01",
            gitStat: { add: 42, del: 11 },
            listeningPort: { port: 5173, url: "http://127.0.0.1:5173", label: "Vite" },
            busy: false,
            awaitingConfirm: false,
            allTabs: [{ id: "t3", title: "Codex" }],
            usedTabIds: new Set(["t3"]),
            peers: [],
            hasLatestReply: false,
            pendingDelivery: null,
            onSelectTab: () => {},
            onRenameAlias: () => {},
            onToggleCommand: () => {},
            onManualForward: () => {},
            onApproveDelivery: () => {},
            onRejectDelivery: () => {},
            onOpenPort: (u: string) => openedUrls.push(u),
            onClosePane: () => {},
          }),
          createElement(GitWorktreeMergeBar, {
            target: {
              repoPath: "/repo",
              worktreePath: "/repo-wt/codex",
              branch: "desk/codex-01",
              baseBranch: "main",
              head: "abc1234",
              dirty: false,
            },
            onInsertToChat: () => {},
          }),
        ),
      );
    });

    const stat = doc.querySelector("[data-desk-git-stat='t3']")!;
    assert.ok(stat.textContent?.includes("+42"));
    assert.ok(stat.textContent?.includes("-11"));
    const portBtn = doc.querySelector("[data-desk-port='5173']") as HTMLButtonElement;
    assert.ok(portBtn);
    await act(async () => portBtn.click());
    assert.deepEqual(openedUrls, ["http://127.0.0.1:5173"]);

    const mergeBar = doc.querySelector("[data-git-worktree-bar='1']")!;
    assert.ok(mergeBar.textContent?.includes("desk/codex-01"));
    assert.ok(doc.querySelector("[data-git-merge-base='1']")?.textContent?.includes("合回 main"));

    await act(async () => root.unmount());
  });
});

test("CollabDeskLauncher 预填 3 栏经典桌并能直接提交开桌计划", async () => {
  await withDom(async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, CollabDeskLauncher, useAppStore } = mod;
    useAppStore.setState({
      profiles: [
        { id: "p-agy", agent: "agy", name: "Antigravity 官方", models: ["gemini-3-pro"], slotMissing: false },
        { id: "p-cl", agent: "claude-code", name: "Claude 官方", models: ["claude-opus-4"], slotMissing: false },
        { id: "p-cx", agent: "codex", name: "Codex 官方", models: ["gpt-5.4"], slotMissing: false },
      ],
    });

    const root = createRoot(rootEl);
    const launched: any[] = [];
    let closed = 0;

    await act(async () => {
      root.render(
        createElement(CollabDeskLauncher, {
          open: true,
          defaultCwd: "/proj/mesa",
          openTabs: [
            { id: "t1", title: "对话 1", agentId: "agy" },
            { id: "t2", title: "对话 2", agentId: "claude-code" },
          ],
          currentPaneIds: ["t1"],
          initialMode: "confirm",
          initialAllowAll: false,
          onClose: () => (closed += 1),
          onLaunch: async (plan: any) => {
            launched.push(plan);
          },
        }),
      );
    });

    assert.equal(doc.querySelectorAll("[data-desk-slot]").length, 3);
    await act(async () => {
      (doc.querySelector("[data-desk-launch-submit='1']") as HTMLButtonElement).click();
    });

    assert.equal(launched.length, 1);
    assert.equal(launched[0].kind, "slots");
    assert.equal(launched[0].slots.length, 3);
    assert.equal(launched[0].slots[0].alias, "Agy");
    assert.equal(launched[0].slots[0].canCommand, true);
    assert.equal(launched[0].slots[2].isolateWorktree, true);
    assert.equal(closed, 1);

    await act(async () => root.unmount());
  });
});

test("CollabDeskLauncher 支持切换到「攻关编队」摆出代码攻关 4 栏并提交开桌计划", async () => {
  await withDom(async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, CollabDeskLauncher, useAppStore } = mod;
    useAppStore.setState({
      profiles: [
        { id: "p-agy", agent: "agy", name: "Antigravity 官方", models: ["gemini-3-pro"], slotMissing: false },
        { id: "p-cl", agent: "claude-code", name: "Claude 官方", models: ["claude-opus-4"], slotMissing: false },
        { id: "p-cx", agent: "codex", name: "Codex 官方", models: ["gpt-5.4"], slotMissing: false },
      ],
    });
    const root = createRoot(rootEl);
    const launched: any[] = [];
    await act(async () => {
      root.render(
        createElement(CollabDeskLauncher, {
          open: true,
          defaultCwd: "/proj/mesa",
          openTabs: [],
          currentPaneIds: [],
          initialMode: "confirm",
          initialAllowAll: false,
          onClose: () => {},
          onLaunch: async (plan: any) => {
            launched.push(plan);
          },
        }),
      );
    });

    await act(async () => {
      (doc.querySelector("[data-desk-tab='tactical']") as HTMLButtonElement).click();
    });

    // 代码攻关 4 栏自动映射出 4 栏岗位并带上职责说明
    const slotCards = doc.querySelectorAll("[data-desk-slot]");
    assert.equal(slotCards.length, 4);
    const aliasInputs = Array.from(
      doc.querySelectorAll("[data-desk-slot] input[type='text']:not([list])"),
    ) as HTMLInputElement[];
    assert.deepEqual(
      aliasInputs.map((i) => i.value),
      ["架构统筹", "全栈开发", "代码审查", "测试把关"],
    );
    assert.ok(doc.body.textContent?.includes("岗位职责："));

    await act(async () => {
      (doc.querySelector("[data-desk-launch-submit='1']") as HTMLButtonElement).click();
    });
    assert.equal(launched.length, 1);
    assert.equal(launched[0].slots.length, 4);
    assert.equal(launched[0].slots[0].alias, "架构统筹");
    assert.equal(launched[0].slots[1].isolateWorktree, true);

    await act(async () => root.unmount());
  });
});

test("CollabDeskBar 展示中途提问直跳胶囊，CollabDeskPaneHead 支持用户直接答复或转交指挥栏", async () => {
  await withDom(async ({ doc, rootEl, mod }) => {
    const win = doc.defaultView!;
    const { createElement, act, createRoot, CollabDeskBar, CollabDeskPaneHead } = mod;
    const root = createRoot(rootEl);
    const jumped: string[] = [];
    const answered: Array<{ id: string; text: string }> = [];
    const forwarded: string[] = [];
    const sampleQuestion = {
      questionId: "q-9f8e7d",
      deskId: "d1",
      fromTabId: "t3",
      fromAlias: "Codex",
      targetTabId: "t1",
      targetAlias: "Agy",
      question: "接口超时设 10s 还是 30s？",
      forwarded: false,
      roundNumber: 2,
      maxRounds: 20,
    };

    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(CollabDeskBar, {
            paneCount: 3,
            mode: "confirm",
            allowAllCommand: false,
            paused: false,
            roundCount: 2,
            maxRounds: 20,
            pendingCount: 0,
            openQuestions: [sampleQuestion],
            activeDeliveries: [],
            onModeChange: () => {},
            onToggleAllowAll: () => {},
            onChangeMaxRounds: () => {},
            onTogglePause: () => {},
            onFocusPane: (tid: string) => jumped.push(tid),
            onAddPane: () => {},
            onOpenLauncher: () => {},
            onExitDesk: () => {},
          }),
          createElement(CollabDeskPaneHead, {
            tabId: "t1",
            paneIndex: 0,
            focused: true,
            alias: "Agy",
            canCommand: true,
            allowAllCommand: false,
            busy: false,
            awaitingConfirm: false,
            allTabs: [{ id: "t1", title: "Agy" }],
            usedTabIds: new Set(["t1"]),
            peers: [{ tabId: "t3", alias: "Codex" }],
            hasLatestReply: false,
            pendingDelivery: null,
            pendingQuestion: sampleQuestion,
            onSelectTab: () => {},
            onRenameAlias: () => {},
            onToggleCommand: () => {},
            onManualForward: () => {},
            onApproveDelivery: () => {},
            onRejectDelivery: () => {},
            onAnswerQuestion: (id: string, text: string) => answered.push({ id, text }),
            onForwardQuestionToAgent: (q: { questionId: string }) => forwarded.push(q.questionId),
            onClosePane: () => {},
          }),
        ),
      );
    });

    const jumpBtn = doc.querySelector("[data-desk-question-jump='q-9f8e7d']") as HTMLButtonElement;
    assert.ok(jumpBtn?.textContent?.includes("Codex 提问待答"));
    const banner = doc.querySelector("[data-desk-question-banner='q-9f8e7d']")!;
    assert.ok(banner.textContent?.includes("来自「Codex」的中途提问"));

    await act(async () => {
      jumpBtn.click();
      (doc.querySelector("[data-desk-question-forward='q-9f8e7d']") as HTMLButtonElement).click();
    });
    assert.deepEqual(jumped, ["t1"]);
    assert.deepEqual(forwarded, ["q-9f8e7d"]);

    const input = banner.querySelector("input[type='text']") as HTMLInputElement;
    const valueSetter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      valueSetter?.call(input, "统一用 30 秒");
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
    });
    await act(async () => {
      (doc.querySelector("[data-desk-answer-submit='q-9f8e7d']") as HTMLButtonElement).click();
    });
    assert.deepEqual(answered, [{ id: "q-9f8e7d", text: "统一用 30 秒" }]);

    await act(async () => root.unmount());
  });
});

test("CollabDeskBar 展示上次中断派活单合并恢复条并支持重新派发或忽略清理", async () => {
  await withDom(async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, CollabDeskBar } = mod;
    const root = createRoot(rootEl);
    let resumed = 0;
    let dismissed = 0;

    await act(async () => {
      root.render(
        createElement(CollabDeskBar, {
          paneCount: 3,
          mode: "confirm",
          allowAllCommand: false,
          paused: false,
          roundCount: 0,
          maxRounds: 20,
          pendingCount: 0,
          interruptedDeliveries: [
            {
              id: "desk-old-1",
              deskId: "d0",
              fromTabId: "t1",
              fromAlias: "Agy",
              targetTabId: "t3",
              targetAlias: "Codex",
              targetAgent: "codex",
              targetCwd: "/tmp/proj",
              message: "继续跑完测试",
              approved: true,
              roundNumber: 1,
              maxRounds: 20,
              savedAt: "2026-12-09T09:00:00Z",
            },
          ],
          activeDeliveries: [],
          onModeChange: () => {},
          onToggleAllowAll: () => {},
          onChangeMaxRounds: () => {},
          onTogglePause: () => {},
          onResumeInterrupted: () => (resumed += 1),
          onDismissInterrupted: () => (dismissed += 1),
          onOpenLauncher: () => {},
          onExitDesk: () => {},
        }),
      );
    });

    const banner = doc.querySelector("[data-desk-interrupted-banner='1']")!;
    assert.ok(banner.textContent?.includes("上次关闭前有"));
    assert.ok(banner.textContent?.includes("Agy → Codex"));

    await act(async () => {
      (doc.querySelector("[data-desk-resume-interrupted='1']") as HTMLButtonElement).click();
      (doc.querySelector("[data-desk-dismiss-interrupted='1']") as HTMLButtonElement).click();
    });
    assert.equal(resumed, 1);
    assert.equal(dismissed, 1);

    await act(async () => root.unmount());
  });
});

test("CollabDeskBar 展示单桌花费与预算读数并支持在往来记录浮层一键切换花费上限", async () => {
  await withDom(async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, CollabDeskBar } = mod;
    const root = createRoot(rootEl);
    const chosenBudgets: Array<number | null> = [];

    await act(async () => {
      root.render(
        createElement(CollabDeskBar, {
          paneCount: 3,
          mode: "auto",
          allowAllCommand: false,
          paused: false,
          roundCount: 4,
          maxRounds: 20,
          budgetUsd: 2,
          costUsd: 0.65,
          pendingCount: 0,
          activeDeliveries: [],
          onModeChange: () => {},
          onToggleAllowAll: () => {},
          onChangeMaxRounds: () => {},
          onChangeBudgetUsd: (v: number | null) => chosenBudgets.push(v),
          onTogglePause: () => {},
          onOpenLauncher: () => {},
          onExitDesk: () => {},
        }),
      );
    });

    const roundsBtn = doc.querySelector("[data-desk-rounds='1']") as HTMLButtonElement;
    assert.ok(roundsBtn.textContent?.includes("$0.65/$2"));

    await act(async () => {
      roundsBtn.click();
    });
    const opt5 = doc.querySelector("[data-desk-budget-opt='5']") as HTMLButtonElement;
    const opt0 = doc.querySelector("[data-desk-budget-opt='0']") as HTMLButtonElement;
    assert.ok(opt5 && opt0);

    await act(async () => {
      opt5.click();
      opt0.click();
    });
    assert.deepEqual(chosenBudgets, [5, null]);

    await act(async () => root.unmount());
  });
});

test("CollabDeskSummaryModal 支持编辑纪要、不保存直接退出与点保存落盘并退出", async () => {
  await withDom(async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, CollabDeskSummaryModal } = mod;
    const root = createRoot(rootEl);
    let skippedExit = 0;
    const savedCalls: Array<{ md: string; exit: boolean }> = [];

    await act(async () => {
      root.render(
        createElement(CollabDeskSummaryModal, {
          open: true,
          initialMarkdown: "# 多栏协作桌决策与验收纪要\n- 结论一",
          exitMode: true,
          onClose: () => {},
          onExitWithoutSave: () => (skippedExit += 1),
          onSave: (md: string, shouldExit: boolean) => savedCalls.push({ md, exit: shouldExit }),
        }),
      );
    });

    const ta = doc.querySelector("[data-desk-summary-textarea='1']") as HTMLTextAreaElement;
    assert.ok(ta.value.includes("多栏协作桌决策与验收纪要"));

    await act(async () => {
      (doc.querySelector("[data-desk-summary-skip-exit='1']") as HTMLButtonElement).click();
      (doc.querySelector("[data-desk-summary-save='1']") as HTMLButtonElement).click();
    });
    assert.equal(skippedExit, 1);
    assert.equal(savedCalls.length, 1);
    assert.equal(savedCalls[0].exit, true);

    await act(async () => root.unmount());
  });
});

test("两位盲审交卷后可揭晓对照，单模型提示始终可见", async () => {
  await withDom(async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, CollabDeskBar } = mod;
    const root = createRoot(rootEl);
    const entries = [
      { tabId: "a", alias: "评审 A", submitted: true, summary: "结论 A" },
      { tabId: "b", alias: "评审 B", submitted: false, summary: "结论 B" },
    ];
    let revealed = false;
    const render = () => root.render(createElement(CollabDeskBar, {
      paneCount: 3, mode: "confirm", allowAllCommand: false, paused: false,
      roundCount: 0, maxRounds: 20, pendingCount: 0, activeDeliveries: [],
      blindEntries: entries, blindRevealed: revealed, singleModelWarning: true,
      onRevealBlind: () => { revealed = true; render(); },
    }));
    await act(async () => render());
    const bar = doc.querySelector("[data-collab-desk-bar]")!;
    assert.match(bar.textContent ?? "", /单模型降级提醒/);
    assert.ok(Array.from(bar.querySelectorAll("button")).find((b) => b.textContent?.includes("盲审隔离中"))?.disabled);
    assert.ok(!bar.textContent?.includes("结论 A"));
    entries[1].submitted = true;
    await act(async () => render());
    await act(async () => Array.from(bar.querySelectorAll("button")).find((b) => b.textContent === "揭晓盲审结果")!.click());
    assert.match(bar.textContent ?? "", /结论 A.*结论 B/);
    await act(async () => root.unmount());
  });
});

test("【R03 · V03A/V03B · M02】executeDeskLaunch 与 CollabDeskLauncher：独立目录成功绑定真实路径，失败或抛错时共享目录可写启动数为 0 并支持单席重试/改只读/明确确认共享", async () => {
  await withDom(async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, CollabDeskLauncher, executeDeskLaunch, useAppStore } = mod;
    useAppStore.setState({
      profiles: [
        { id: "p-claude", name: "Claude 4.6", agent: "claude", models: ["claude-4.6"], slotMissing: false },
        { id: "p-codex", name: "Codex", agent: "codex", models: ["gpt-5.3-codex"], slotMissing: false },
      ],
      agents: [
        { id: "claude", label: "Claude Code", binaryPath: "/bin/claude" },
        { id: "codex", label: "Codex", binaryPath: "/bin/codex" },
      ],
    });

    const addedTabs: Array<{ id: string; cwd?: string; permission?: string; title?: string }> = [];
    const toasts: Array<[string, string | undefined]> = [];
    const metaBatches: any[] = [];
    let worktreeBehavior: "fail_second" | "throw_second" | "all_ok" = "fail_second";
    let wtCallCount = 0;

    (window as any).__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === "list_projects" || cmd === "list_task_packs") return [];
      if (cmd === "coding_create_worktree") {
        wtCallCount += 1;
        if (worktreeBehavior === "fail_second" && wtCallCount === 2) {
          return { ok: false, message: "分支创建被锁占用" };
        }
        if (worktreeBehavior === "throw_second" && wtCallCount === 1) {
          throw new Error("磁盘权限不足");
        }
        return {
          ok: true,
          worktree: { path: `/tmp/wt-${wtCallCount}`, branch: args?.branch ?? `wt-${wtCallCount}` },
        };
      }
      return [];
    };

    const makeCtx = () => ({
      openTabs: [],
      addTab: (init: any) => {
        const id = `tab-${addedTabs.length + 1}`;
        addedTabs.push({ id, cwd: init.cwd, permission: init.permission, title: init.title });
        return id;
      },
      setActiveId: () => {},
      setExtraPaneIds: () => {},
      setFocusedPaneId: () => {},
      setChatSurfaceForTabs: () => {},
      applyPaneMetaBatch: (entries: any) => metaBatches.push(entries),
      toast: (msg: string, tone?: string) => toasts.push([msg, tone]),
    });

    // 1. 直接验证 executeDeskLaunch：席位 1 成功、席位 2 返回 ok=false + 席位 3 抛错时，共享目录 /repo 可写启动次数严格为 0
    const res1 = await executeDeskLaunch(
      {
        kind: "slots",
        cwd: "/repo/main",
        mode: "confirm",
        allowAllCommand: false,
        slots: [
          {
            id: "s1",
            roleLabel: "施工 A",
            alias: "施工甲",
            agentId: "claude",
            profileId: "p-claude",
            model: "claude-4.6",
            effort: null,
            permission: "auto",
            canCommand: true,
            isolateWorktree: true,
          },
          {
            id: "s2",
            roleLabel: "施工 B",
            alias: "施工乙",
            agentId: "codex",
            profileId: "p-codex",
            model: "gpt-5.3-codex",
            effort: null,
            permission: "auto",
            canCommand: false,
            isolateWorktree: true,
          },
        ],
      },
      makeCtx(),
    );

    assert.equal(res1.launched.length, 1, "仅成功创建独立目录的席位可启动");
    assert.equal(res1.launched[0].cwd, "/tmp/wt-1");
    assert.equal(res1.pausedSlots.length, 1, "独立目录失败的席位必须暂停");
    assert.equal(res1.pausedSlots[0].slot.id, "s2");
    assert.equal(
      addedTabs.filter((t) => t.cwd === "/repo/main" && t.permission === "write_tree").length,
      0,
      "共享目录可写启动次数必须为 0",
    );

    // 抛错分支同样不得降级共享可写
    worktreeBehavior = "throw_second";
    wtCallCount = 0;
    const beforeThrowCount = addedTabs.length;
    const resThrow = await executeDeskLaunch(
      {
        kind: "slots",
        cwd: "/repo/main",
        mode: "confirm",
        allowAllCommand: false,
        slots: [res1.pausedSlots[0].slot],
        alreadyLaunched: res1.launched,
      },
      makeCtx(),
    );
    assert.equal(addedTabs.length, beforeThrowCount, "抛错时不得调用 addTab");
    assert.equal(resThrow.pausedSlots.length, 1);

    // 2. 通过 CollabDeskLauncher UI 验证单席暂停面板、重试不重开已启动席、改只读与明确确认共享
    addedTabs.length = 0;
    metaBatches.length = 0;
    worktreeBehavior = "fail_second";
    wtCallCount = 0;
    let closed = 0;
    const root = createRoot(rootEl);

    await act(async () => {
      root.render(
        createElement(CollabDeskLauncher, {
          open: true,
          defaultCwd: "/repo/main",
          openTabs: [],
          currentPaneIds: [],
          initialMode: "confirm",
          initialAllowAll: false,
          onClose: () => {
            closed += 1;
          },
          onLaunch: (plan: any) => executeDeskLaunch(plan, makeCtx()),
        }),
      );
    });

    // 切到 2 栏桌并勾选两栏的「独立 Git 分支」
    const tab2 = Array.from(doc.querySelectorAll('[role="tab"]')).find((b) =>
      b.textContent?.includes("2 栏商讨桌"),
    ) as HTMLButtonElement;
    await act(async () => tab2.click());
    const isolateBoxes = Array.from(
      doc.querySelectorAll<HTMLInputElement>('[data-desk-slot] input[type="checkbox"]'),
    );
    assert.equal(isolateBoxes.length, 2);
    for (const box of isolateBoxes) {
      if (!box.checked) {
        await act(async () => box.click());
      }
    }

    // 点击「开启协作桌」：第 1 栏成功（/tmp/wt-1），第 2 栏失败暂停，弹窗保持打开
    await act(async () => {
      (doc.querySelector('[data-desk-launch-submit="1"]') as HTMLButtonElement).click();
    });
    assert.equal(closed, 0, "存在暂停席位时启动器不应直接关闭");
    assert.equal(addedTabs.length, 1, "只有第 1 栏启动了一次");
    assert.equal(addedTabs[0].cwd, "/tmp/wt-1");
    assert.equal(
      addedTabs.filter((t) => t.cwd === "/repo/main" && t.permission === "write_tree").length,
      0,
    );
    const pausedPanel = doc.querySelector('[data-desk-paused-panel="1"]');
    assert.ok(pausedPanel, "应展示单席暂停恢复面板");

    // 修复环境后点击「重试独立目录」：只启动之前暂停的第 2 栏（绑定 /tmp/wt-3），第 1 栏不重开！
    worktreeBehavior = "all_ok";
    await act(async () => {
      (doc.querySelector('[data-desk-paused-action="retry"]') as HTMLButtonElement).click();
    });
    assert.equal(addedTabs.length, 2, "重试只新增之前暂停的第 2 栏，不重开已启动的第 1 栏");
    assert.equal(addedTabs[0].cwd, "/tmp/wt-1");
    assert.equal(addedTabs[1].cwd, "/tmp/wt-3");
    assert.equal(closed, 1, "全部席位就绪后关闭弹层");
    assert.equal(metaBatches.at(-1)?.length, 2);

    // 再验「改为只读加入」：共享目录下权限降为 discuss，可写启动数仍为 0
    const readonlyRes = await executeDeskLaunch(
      {
        kind: "slots",
        cwd: "/repo/main",
        mode: "confirm",
        allowAllCommand: false,
        slots: [{ ...res1.pausedSlots[0].slot, isolateWorktree: false, permission: "discuss" }],
        alreadyLaunched: res1.launched,
      },
      makeCtx(),
    );
    assert.equal(readonlyRes.pausedSlots.length, 0);
    assert.equal(addedTabs.at(-1)?.cwd, "/repo/main");
    assert.equal(addedTabs.at(-1)?.permission, "discuss");
    assert.equal(
      addedTabs.filter((t) => t.cwd === "/repo/main" && t.permission === "write_tree").length,
      0,
      "改为只读加入后共享目录可写启动次数仍严格为 0",
    );

    // R24 / V24A：条件接力席位（deferredUntilAdoptionSlotIds）在首轮开桌时不启动新运行，只启动 A、B 两席等待人工采纳
    addedTabs.length = 0;
    const deferredRes = await executeDeskLaunch(
      {
        kind: "slots",
        cwd: "/repo/main",
        mode: "confirm",
        allowAllCommand: false,
        deferredUntilAdoptionSlotIds: ["slot-c"],
        slots: [
          {
            id: "slot-a",
            alias: "原文核查",
            roleLabel: "只读核查",
            agentId: "claude-code",
            profileId: "p1",
            model: "claude-sonnet-4",
            canCommand: true,
            permission: "discuss",
            isolateWorktree: false,
          },
          {
            id: "slot-b",
            alias: "统计复核",
            roleLabel: "只读核查",
            agentId: "codex",
            profileId: "p2",
            model: "gpt-5.4",
            canCommand: false,
            permission: "discuss",
            isolateWorktree: false,
          },
          {
            id: "slot-c",
            alias: "表格整理",
            roleLabel: "条件接力写入",
            agentId: "codex",
            profileId: "p2",
            model: "gpt-5.4",
            canCommand: false,
            permission: "ask",
            isolateWorktree: true,
          },
        ],
      },
      makeCtx(),
    );
    assert.equal(addedTabs.length, 2, "首轮仅启动 A、B 两席，条件接力席 C 启动数为 0");
    assert.equal(deferredRes.deferredSlots?.length, 1);
    assert.equal(deferredRes.deferredSlots?.[0]?.alias, "表格整理");

    await act(async () => root.unmount());
  });
});
