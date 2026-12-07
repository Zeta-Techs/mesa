import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

// 项目群 P0 核心 UI 组件（方案 A）JSDOM 行为测试：
// 覆盖 GroupActionLine（无时间戳不补造、胶囊可点）、GroupThreadCard（三行结构与含合轮花费）、
// GroupThreadPage（全页至多 1 枚主 CTA「去评审」、负责人气泡配对 Mesa 核对、文件在右栏打开）、
// GroupOverviewPane（空态一句、要你角标、排着原因、右栏文件切换）。
const bundle = await build({
  stdin: {
    contents: `
      export { createElement } from 'react';
      export { act } from 'react';
      export { createRoot } from 'react-dom/client';
      export { default as GroupActionLine } from './src/components/GroupActionLine';
      export { default as GroupThreadCard } from './src/components/GroupThreadCard';
      export { default as GroupThreadPage } from './src/components/GroupThreadPage';
      export { default as GroupOverviewPane } from './src/components/GroupOverviewPane';
      export { default as GroupWelcomeCard } from './src/components/GroupWelcomeCard';
      export { default as GoalsOverviewPane } from './src/components/GoalsOverviewPane';
      export { goalsOverview } from './src/goals-team';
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
  define: { "import.meta.env": "{}" },
  loader: { ".css": "empty", ".png": "dataurl", ".svg": "empty" },
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  plugins: [
    {
      name: "project-group-ui-stubs",
      setup(b) {
        b.onResolve({ filter: /^\.\/ProjectFilePreview$/ }, () => ({
          path: "file-preview-stub",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^file-preview-stub$/, namespace: "stub" }, () => ({
          contents: `import { createElement } from 'react'; export default function ProjectFilePreview({ path }) { return createElement('div', { 'data-testid': 'file-preview' }, path); }`,
          loader: "js",
        }));
        b.onResolve({ filter: /^\.\/ConfirmDialog$/ }, () => ({
          path: "confirm-stub",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^confirm-stub$/, namespace: "stub" }, () => ({
          contents: `export async function confirmDialog() { return true; }`,
          loader: "js",
        }));
        b.onResolve({ filter: /^\.\/AgentIcon$/ }, () => ({
          path: "agent-icon-stub",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^agent-icon-stub$/, namespace: "stub" }, () => ({
          contents: `import { createElement } from 'react'; export default function AgentIcon({ agent, label }) { return createElement('span', { 'data-agent-icon': agent }, label.slice(0, 1)); }`,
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
  run: (ctx: {
    doc: Document;
    rootEl: HTMLElement;
    mod: Record<string, any>;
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
      transformCallback: () => 1,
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

test("GroupActionLine omits missing timestamps and dispatches file/review chip clicks", async () => {
  await withDom(async () => null, async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, GroupActionLine } = mod;
    const openedFiles: string[] = [];
    const openedReviews: string[] = [];
    const root = createRoot(rootEl);

    await act(async () => {
      root.render(
        createElement(GroupActionLine, {
          item: {
            id: "a1",
            kind: "mesa_check",
            at: null,
            actor: "mesa",
            actorName: "Mesa 核对",
            verb: "等你审",
            text: "「检索」核验 6 条全部通过",
            checksPassed: 6,
            checksBlocked: 0,
            checksNeedsHuman: 0,
            chips: [
              { label: "去评审 · 检索", kind: "review", target: "ws-search" },
              { label: "included.md", kind: "file", target: "papers/included.md" },
            ],
          },
          handlers: {
            onOpenFile: (p: string) => openedFiles.push(p),
            onOpenReview: (id: string) => openedReviews.push(id),
          },
        }),
      );
    });

    assert.ok(doc.body.textContent?.includes("◇"));
    assert.ok(doc.body.textContent?.includes("核验 6 条全部通过"));
    const buttons = Array.from(doc.querySelectorAll("button"));
    assert.equal(buttons.length, 2);
    await act(async () => {
      buttons[0].click();
      buttons[1].click();
    });
    assert.deepEqual(openedReviews, ["ws-search"]);
    assert.deepEqual(openedFiles, ["papers/included.md"]);

    await act(async () => {
      root.unmount();
    });
  });
});

test("GroupThreadCard renders 3 compact rows with mixed-round cost and handles open/dismiss", async () => {
  await withDom(async () => null, async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, GroupThreadCard } = mod;
    const opened: string[] = [];
    const dismissed: string[] = [];
    const root = createRoot(rootEl);

    await act(async () => {
      root.render(
        createElement(GroupThreadCard, {
          thread: {
            id: "rw-43",
            source: "rework",
            sourceLabel: "补料单",
            title: "为 4.3 节补充临床对照研究",
            reason: "只有 2 篇",
            initiator: "初稿",
            authBasis: "你确认发出",
            status: "review",
            statusLabel: "等你审",
            createdAt: "2026-12-01T14:00:00+08:00",
            updatedAt: "2026-12-01T15:00:00+08:00",
            costUsd: 0.42,
            mixedRound: true,
            closed: false,
            canStop: true,
            steps: [
              {
                stepN: 1,
                stepName: "文献检索与筛选",
                shortName: "检索",
                avatar: "检",
                status: "done",
                statusLabel: "已保存",
                checksPassed: 6,
                checksBlocked: 0,
                checksNeedsHuman: 0,
                savedPaths: ["papers/included.md"],
              },
              {
                stepN: 2,
                stepName: "文献精读与笔记",
                shortName: "精读",
                avatar: "精",
                workspaceId: "ws-notes",
                status: "review",
                statusLabel: "等你审",
                checksPassed: 4,
                checksBlocked: 0,
                checksNeedsHuman: 1,
                savedPaths: [],
              },
            ],
            latestAction: {
              id: "la1",
              kind: "mesa_check",
              at: "2026-12-01T15:00:00+08:00",
              actor: "mesa",
              actorName: "Mesa 核对",
              verb: "等你审",
              text: "「精读」核验 通过 4 / 待判断 1",
              chips: [],
            },
          },
          onOpen: (id: string) => opened.push(id),
          onDismiss: (id: string) => dismissed.push(id),
        }),
      );
    });

    const text = doc.body.textContent ?? "";
    assert.ok(text.includes("为 4.3 节补充临床对照研究"));
    assert.ok(text.includes("补料单"));
    assert.ok(text.includes("$0.42 · 含合轮"));
    assert.ok(text.includes("检索"));
    assert.ok(text.includes("精读"));
    assert.ok(text.includes("Mesa 核对"));

    const titleBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("为 4.3 节补充临床对照研究"),
    );
    const closeBtn = doc.querySelector('button[aria-label*="收起线程"]') as HTMLButtonElement | null;
    await act(async () => {
      titleBtn?.click();
      closeBtn?.click();
    });
    assert.deepEqual(opened, ["rw-43"]);
    assert.deepEqual(dismissed, ["rw-43"]);

    await act(async () => {
      root.unmount();
    });
  });
});

test("GroupThreadPage shows single primary review CTA, pairs owner bubble + Mesa check, and previews files in right pane", async () => {
  const detail = {
    summary: {
      id: "rw-43",
      source: "rework",
      sourceLabel: "补料单",
      title: "为 4.3 节补文献",
      reason: "4.3 节太薄",
      initiator: "初稿",
      authBasis: "你确认发出",
      status: "review",
      statusLabel: "等你审",
      createdAt: "2026-12-01T14:00:00+08:00",
      updatedAt: "2026-12-01T14:35:00+08:00",
      costUsd: 0.35,
      mixedRound: false,
      closed: false,
      canStop: true,
      steps: [
        {
          stepN: 1,
          stepName: "文献检索与筛选",
          shortName: "检索",
          avatar: "检",
          workspaceId: "ws-search",
          status: "review",
          statusLabel: "等你审",
          checksPassed: 6,
          checksBlocked: 0,
          checksNeedsHuman: 0,
          savedPaths: [],
        },
        {
          stepN: 2,
          stepName: "文献精读与笔记",
          shortName: "精读",
          avatar: "精",
          status: "queued",
          statusLabel: "排着",
          queueReason: "等「检索」保存",
          checksPassed: 0,
          checksBlocked: 0,
          checksNeedsHuman: 0,
          savedPaths: [],
        },
      ],
    },
    topics: ["4.3 节补充 2019 年后随机对照研究"],
    clues: "RCT, microbiota",
    scale: 5,
    reads: [],
    relatedFiles: [".ccode/rework/rw-43.json", "papers/included.md"],
    durationLabel: "35 分钟",
    timeline: [
      {
        id: "t-reply",
        kind: "owner_reply",
        at: "2026-12-01T14:30:00+08:00",
        actor: "owner",
        actorName: "检索",
        actorAvatar: "检",
        modelLabel: "Claude Code",
        text: "已补检并纳入 5 篇 2019 年后的 RCT 文献。",
        chips: [],
      },
      {
        id: "t-check",
        kind: "mesa_check",
        at: "2026-12-01T14:31:00+08:00",
        actor: "mesa",
        actorName: "Mesa 核对",
        verb: "等你审",
        text: "「检索」核验 6 条全部通过；等你审",
        checksPassed: 6,
        checksBlocked: 0,
        checksNeedsHuman: 0,
        chips: [{ label: "included.md", kind: "file", target: "papers/included.md" }],
      },
    ],
  };

  let closedCalls = 0;
  await withDom(
    async (cmd) => {
      if (cmd === "project_group_thread") return detail;
      if (cmd === "project_group_close") {
        closedCalls += 1;
        return null;
      }
      return null;
    },
    async ({ doc, rootEl, mod }) => {
      const { createElement, act, createRoot, GroupThreadPage } = mod;
      const reviews: string[] = [];
      let closedCount = 0;
      const root = createRoot(rootEl);

      await act(async () => {
        root.render(
          createElement(GroupThreadPage, {
            projectRoot: "/repo/review",
            threadId: "rw-43",
            refreshToken: 0,
            onBack: () => {},
            onOpenReview: (id: string) => reviews.push(id),
            onOpenStep: () => {},
            onAskAssistant: () => {},
            onClosed: () => {
              closedCount += 1;
            },
          }),
        );
      });

      // 全页只有 1 枚主 CTA「去评审」
      const reviewBtns = Array.from(doc.querySelectorAll("button")).filter(
        (b) => b.textContent?.trim() === "去评审",
      );
      assert.equal(reviewBtns.length, 1);

      // 负责人气泡与 Mesa 核对并排
      assert.ok(doc.querySelector("[data-owner-reply]")?.textContent?.includes("纳入 5 篇"));
      assert.ok(doc.querySelector('[data-group-action-line="mesa_check"]')?.textContent?.includes("核验 6 条全部通过"));

      // 点文件胶囊直接在右栏打开文件预览
      const fileBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("papers/included.md"),
      );
      await act(async () => {
        fileBtn?.click();
      });
      assert.equal(doc.querySelector('[data-testid="file-preview"]')?.textContent, "/repo/review/papers/included.md");

      // 点「去评审」和「停掉这件事」
      const stopBtn = Array.from(doc.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "停掉这件事",
      );
      await act(async () => {
        reviewBtns[0].click();
        stopBtn?.click();
      });
      assert.deepEqual(reviews, ["ws-search"]);
      assert.equal(closedCalls, 1);
      assert.equal(closedCount, 1);

      await act(async () => {
        root.unmount();
      });
    },
  );
});

test("GroupOverviewPane renders quiet empty state, queued reasons, and switches to file tab in same pane", async () => {
  await withDom(async () => null, async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, GroupOverviewPane } = mod;
    const root = createRoot(rootEl);

    const overview = {
      projectRoot: "/repo/review",
      projectName: "英文综述",
      hasPipeline: true,
      isLegacyProject: false,
      welcomeDismissed: true,
      settings: [],
      members: [],
      activeThreads: [
        {
          id: "rw-1",
          source: "rework",
          sourceLabel: "补料单",
          title: "补文献",
          reason: "太薄",
          initiator: "初稿",
          authBasis: "你确认发出",
          status: "active",
          statusLabel: "在办",
          steps: [
            {
              stepN: 2,
              stepName: "文献精读与笔记",
              shortName: "精读",
              avatar: "精",
              status: "queued",
              statusLabel: "排着",
              queueReason: "精读有没保存的产出",
              checksPassed: 0,
              checksBlocked: 0,
              checksNeedsHuman: 0,
              savedPaths: [],
            },
          ],
          mixedRound: false,
          closed: false,
          canStop: true,
        },
      ],
      archivedThreads: [],
      todos: [],
      pendingResumes: [],
      activeCount: 1,
      todoCount: 0,
    };

    await act(async () => {
      root.render(
        createElement(GroupOverviewPane, {
          overview,
          activeTab: "overview",
          previewRelPath: null,
          onSelectTab: () => {},
          onCloseFileTab: () => {},
          onCollapse: () => {},
          onTodoAction: () => {},
          onOpenThread: () => {},
          onOpenStep: () => {},
        }),
      );
    });

    assert.ok(doc.body.textContent?.includes("现在没有要你做的"));
    assert.ok(doc.body.textContent?.includes("排着：精读有没保存的产出"));
    assert.ok(!doc.body.textContent?.includes("段对话"), "今天没用过不画用量行");

    await act(async () => {
      root.render(
        createElement(GroupOverviewPane, {
          overview,
          activeTab: "overview",
          previewRelPath: null,
          onSelectTab: () => {},
          onCloseFileTab: () => {},
          onCollapse: () => {},
          onTodoAction: () => {},
          onOpenThread: () => {},
          onOpenStep: () => {},
          todayUsage: { sessions: 6, costUsd: 1.2, partial: false, subscription: false },
        }),
      );
    });
    assert.ok(doc.body.textContent?.includes("今天 6 段对话 · 约 $1.20"), "概况末尾写今天的用量");

    await act(async () => {
      root.render(
        createElement(GroupOverviewPane, {
          overview,
          activeTab: "file",
          previewRelPath: "papers/included.md",
          onSelectTab: () => {},
          onCloseFileTab: () => {},
          onCollapse: () => {},
          onTodoAction: () => {},
          onOpenThread: () => {},
          onOpenStep: () => {},
        }),
      );
    });

    assert.equal(doc.querySelector('[data-testid="file-preview"]')?.textContent, "/repo/review/papers/included.md");

    await act(async () => {
      root.unmount();
    });
  });
});

test("GoalsOverviewPane：与项目群同一外壳，要你里点去验收 / 看看，做完多了给「看全部」", async () => {
  await withDom(async () => null, async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, GoalsOverviewPane, goalsOverview } = mod;
    const root = createRoot(rootEl);
    const goal = (id: string, status: string, name: string, updatedAt = "2026-12-03T10:00:00Z") => ({
      id,
      name,
      description: "",
      status,
      updatedAt,
    });
    const picked: string[] = [];
    const overview = goalsOverview(
      [
        goal("r", "pending_review", "问卷汇总"),
        goal("x", "failed", "周报"),
        goal("w", "running", "整理参考文献"),
        ...Array.from({ length: 6 }, (_, i) => goal(`d${i}`, "completed", `旧目标${i}`, `2026-12-0${i + 1}T00:00:00Z`)),
      ],
      5,
    );

    await act(async () => {
      root.render(
        createElement(GoalsOverviewPane, {
          projectRoot: "/repo/office",
          overview,
          todayUsage: { sessions: 3, costUsd: 0.4, partial: false, subscription: false },
          onCollapse: () => {},
          onNeedYou: (item: { id: string; action: string }) => picked.push(`${item.action}:${item.id}`),
          onOpenGoal: (id: string) => picked.push(`open:${id}`),
          onOpenAll: () => picked.push("all"),
        }),
      );
    });

    const text = doc.body.textContent ?? "";
    assert.ok(text.includes("要你 · 2"));
    assert.ok(text.includes("在做 · 1"));
    assert.ok(text.includes("做完 · 6"));
    assert.ok(text.includes("今天 3 段对话 · 约 $0.40"));
    const tab = doc.querySelector('[role="tab"]');
    assert.ok(tab?.textContent?.includes("2"), "概况旁挂要你条数");

    const buttons = Array.from(doc.querySelectorAll("button"));
    await act(async () => {
      buttons.find((b) => b.textContent === "去验收")?.click();
      buttons.find((b) => b.textContent === "看看")?.click();
      buttons.find((b) => b.textContent?.trim() === "看全部")?.click();
    });
    assert.deepEqual(picked, ["review:r", "open:x", "all"]);

    await act(async () => {
      root.unmount();
    });
  });
});

test("GroupWelcomeCard：三步开工向导支持展示并切换默认模型、展开全部设定与一键去第 1 步开工", async () => {
  const calls: Array<{ cmd: string; args: any }> = [];
  await withDom(
    async (cmd, args) => {
      calls.push({ cmd, args });
      return null;
    },
    async ({ doc, rootEl, mod }) => {
      const { createElement, act, createRoot, GroupWelcomeCard, useAppStore } = mod;
      useAppStore.setState({
        profiles: [
          { id: "p-glm", agent: "claude-code", name: "GLM", models: ["glm-5.3", "glm-5.2"] },
          { id: "p-codex", agent: "codex", name: "OpenAI", models: ["gpt-5.4"] },
        ],
        settings: { hiddenProfiles: [] },
      });

      const root = createRoot(rootEl);
      let membersTabClicks = 0;
      let startFirstClicks = 0;
      let refreshCount = 0;
      const projectUpdates: any[] = [];

      const overview = {
        projectRoot: "/repo/boride",
        projectName: "硼化物综述析氢",
        hasPipeline: true,
        isLegacyProject: false,
        welcomeDismissed: false,
        settings: [
          "去向：（投期刊 / 毕业论文一章 / 课程作业）",
          "综述角度：（领域全景 / 聚焦某个子问题）",
          "读者与文风：（偏同行专家 / 跨领域与入门读者）",
          "目标篇幅：（按期刊要求 / 约 4000 词）",
          "综述深度：（标准档 / 严格检索档）",
        ],
        members: [
          {
            id: "m1",
            stepIndex: 0,
            stepN: 1,
            name: "文献检索与筛选",
            shortName: "检索",
            avatar: "检",
            workspaceName: "lit-search",
            stepKind: "lit",
            kindGroup: "lit",
            state: "idle",
            stateLabel: "待开始",
            saved: false,
            archived: false,
            checksPassed: 0,
            checksBlocked: 0,
            checksNeedsHuman: 0,
            helpOpen: 0,
            humanDone: 0,
            humanTotal: 0,
            connectionLabel: "Claude Code · glm-5.3",
            expectedArtifacts: [],
            hasUncommitted: false,
            ahead: 0,
          },
        ],
        activeThreads: [],
        archivedThreads: [],
        todos: [],
        pendingResumes: [],
        activeCount: 0,
        todoCount: 0,
      };

      const project = {
        path: "/repo/boride",
        name: "硼化物综述析氢",
        workMode: "research",
        defaultAgent: "claude-code",
        defaultProfiles: { "claude-code": "p-glm" },
        defaultModels: { "claude-code": "glm-5.3" },
        taskBindings: {},
      };

      await act(async () => {
        root.render(
          createElement(GroupWelcomeCard, {
            overview,
            project,
            onProjectChanged: (next: any) => projectUpdates.push(next),
            onOpenMembersTab: () => {
              membersTabClicks += 1;
            },
            onStartFirstStep: () => {
              startFirstClicks += 1;
            },
            onDismiss: () => {},
            onSettingsUpdated: () => {
              refreshCount += 1;
            },
          }),
        );
      });

      const text = doc.body.textContent ?? "";
      assert.ok(text.includes("确认成员用的模型"));
      assert.ok(text.includes("Claude Code"));
      assert.ok(text.includes("GLM / glm-5.3"));
      assert.ok(text.includes("全部成员跟随项目默认"));
      assert.ok(text.includes("已定 0/5"));
      assert.ok(text.includes("展开其余 1 项"));
      assert.ok(!text.includes("综述深度"), "默认收起第 5 项设定");
      assert.ok(text.includes("进第 1 步「检索」商量 / 开工"));

      // 展开全部设定
      await act(async () => {
        Array.from(doc.querySelectorAll("button"))
          .find((b) => b.textContent?.includes("展开其余 1 项"))
          ?.click();
      });
      assert.ok(doc.body.textContent?.includes("综述深度"));

      // 打开「换模型」并切到同家另一模型
      await act(async () => {
        Array.from(doc.querySelectorAll("button"))
          .find((b) => b.textContent?.includes("换模型"))
          ?.click();
      });
      await act(async () => {
        Array.from(doc.querySelectorAll('[role="option"]'))
          .find((b) => b.textContent?.includes("glm-5.2"))
          ?.click();
      });
      assert.ok(
        calls.some(
          (c) =>
            c.cmd === "set_project_default_profile" &&
            c.args?.agent === "claude-code" &&
            c.args?.profileId === "p-glm" &&
            c.args?.model === "glm-5.2",
        ),
      );
      assert.equal(projectUpdates.at(-1)?.defaultModels?.["claude-code"], "glm-5.2");

      // 快捷切换默认 Agent 到 Codex
      await act(async () => {
        Array.from(doc.querySelectorAll("button"))
          .find((b) => b.textContent?.includes("Codex"))
          ?.click();
      });
      assert.ok(
        calls.some(
          (c) => c.cmd === "set_project_default_agent" && c.args?.agent === "codex",
        ),
      );
      assert.equal(projectUpdates.at(-1)?.defaultAgent, "codex");
      assert.equal(refreshCount, 2);

      // 点击「逐位配模型」和「进第 1 步「检索」商量 / 开工」
      await act(async () => {
        Array.from(doc.querySelectorAll("button"))
          .find((b) => b.textContent?.includes("逐位配模型"))
          ?.click();
        Array.from(doc.querySelectorAll("button"))
          .find((b) => b.textContent?.includes("进第 1 步「检索」商量 / 开工"))
          ?.click();
      });
      assert.equal(membersTabClicks, 1);
      assert.equal(startFirstClicks, 1);

      await act(async () => {
        root.unmount();
      });
    },
  );
});

test("GroupOverviewPane：全新未开工项目在右栏展示成员与模型清单，可直达成员开工或跳成员页调模型", async () => {
  await withDom(async () => null, async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, GroupOverviewPane } = mod;
    const root = createRoot(rootEl);
    const openedSteps: number[] = [];
    let openedMembers = 0;

    const freshOverview = {
      projectRoot: "/repo/boride",
      projectName: "硼化物综述析氢",
      hasPipeline: true,
      isLegacyProject: false,
      welcomeDismissed: false,
      settings: [],
      members: [
        {
          id: "m1",
          stepIndex: 0,
          stepN: 1,
          name: "文献检索与筛选",
          shortName: "检索",
          avatar: "检",
          workspaceName: "lit-search",
          stepKind: "lit",
          kindGroup: "lit",
          state: "idle",
          stateLabel: "待开始",
          saved: false,
          archived: false,
          checksPassed: 0,
          checksBlocked: 0,
          checksNeedsHuman: 0,
          helpOpen: 0,
          humanDone: 0,
          humanTotal: 0,
          connectionLabel: "Claude Code · glm-5.3",
          expectedArtifacts: [],
          hasUncommitted: false,
          ahead: 0,
        },
        {
          id: "m2",
          stepIndex: 1,
          stepN: 2,
          name: "文献精读与笔记",
          shortName: "精读",
          avatar: "精",
          workspaceName: "lit-notes",
          stepKind: "lit",
          kindGroup: "lit",
          state: "idle",
          stateLabel: "待开始",
          saved: false,
          archived: false,
          checksPassed: 0,
          checksBlocked: 0,
          checksNeedsHuman: 0,
          helpOpen: 0,
          humanDone: 0,
          humanTotal: 0,
          connectionLabel: null,
          expectedArtifacts: [],
          hasUncommitted: false,
          ahead: 0,
        },
      ],
      activeThreads: [],
      archivedThreads: [],
      todos: [],
      pendingResumes: [],
      activeCount: 0,
      todoCount: 0,
    };

    await act(async () => {
      root.render(
        createElement(GroupOverviewPane, {
          overview: freshOverview,
          activeTab: "overview",
          previewRelPath: null,
          onSelectTab: () => {},
          onCloseFileTab: () => {},
          onCollapse: () => {},
          onTodoAction: () => {},
          onOpenThread: () => {},
          onOpenStep: (idx: number) => openedSteps.push(idx),
          onOpenMembersTab: () => {
            openedMembers += 1;
          },
        }),
      );
    });

    const text = doc.body.textContent ?? "";
    assert.ok(text.includes("成员与模型 · 2"));
    assert.ok(text.includes("文献检索与筛选"));
    assert.ok(text.includes("Claude Code · glm-5.3"));
    assert.ok(text.includes("未指定模型"));

    await act(async () => {
      Array.from(doc.querySelectorAll("button"))
        .find((b) => b.textContent === "调模型")
        ?.click();
      Array.from(doc.querySelectorAll("button"))
        .find((b) => b.textContent?.includes("文献精读与笔记"))
        ?.click();
    });
    assert.equal(openedMembers, 1);
    assert.deepEqual(openedSteps, [1]);

    await act(async () => {
      root.unmount();
    });
  });
});
