import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

// P1w 核心 UI 组件 JSDOM 行为测试：
// 1. ExpertTeamsPage：6 套内置专家团、首次使用引导仅在 0 项目时出现、
//    点击卡片切右栏详情（成员边界「不做什么」+ 审稿人只读行，且不提前写 P2「默认能自己办的事」）、
//    「不套研究流程」三张小卡、一键「用这个模板开项目」落盘调用链。
// 2. InboxPopover（P1w 升级）：按项目分组、行内「允许一次 / 拒绝」、键盘 J/K/A/R/E/Escape 操作。
const bundle = await build({
  stdin: {
    contents: `
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';
      export { default as ExpertTeamsPage } from './src/pages/ExpertTeamsPage';
      export { default as InboxPopover } from './src/components/InboxPopover';
      export { buildDecisionQueue, groupQueueRowsByProject } from './src/workbench-queue';
      export { useAppStore } from './src/store';
      export { consumeMainChatPrefill } from './src/main-chat-prefill';
      export { consumeIndependentReviewSeed } from './src/independent-review-seed';
      export { getToolLibrarySharedFilter } from './src/tool-library';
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
      name: "p1w-ui-stubs",
      setup(b) {
        b.onResolve({ filter: /^@tauri-apps\/plugin-dialog$/ }, () => ({
          path: "dialog-stub",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^dialog-stub$/, namespace: "stub" }, () => ({
          contents: `export async function open() { return null; }`,
          loader: "js",
        }));
        b.onResolve({ filter: /^\.\.\/components\/MyPacksSection$/ }, () => ({
          path: "my-packs-stub",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^my-packs-stub$/, namespace: "stub" }, () => ({
          contents: `import { createElement } from 'react'; export default function MyPacksSection() { return createElement('div', { 'data-testid': 'my-packs-stub' }, '我的任务占位'); }`,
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
  run: (ctx: { doc: Document; rootEl: HTMLElement; mod: Record<string, any>; win: any }) => Promise<void>,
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
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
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
    await run({ doc: dom.window.document, rootEl, mod, win: dom.window });
  } finally {
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
}

async function flush(act: (fn: () => Promise<void> | void) => Promise<void>) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

test("ExpertTeamsPage：0 项目显首次引导、展示内置专家团与右栏成员边界、无 P2 越界文案", async () => {
  const calls: Array<{ cmd: string; args: any }> = [];
  await withDom(
    async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "list_projects") return [];
      if (cmd === "list_task_packs") return [];
      if (cmd === "home_dir") return "/Users/tester";
      if (cmd === "default_project_parent") return "/Users/tester/Projects";
      if (cmd === "fs_create_dir") return `${args.root}/${args.name}`;
      if (cmd === "register_project") return { path: args.path, name: args.name, workMode: "research" };
      if (cmd === "read_project_config") {
        return { config: { workMode: "research", resources: [], steps: [], settings: [] }, warnings: [] };
      }
      if (cmd === "discover_resources") return [];
      return null;
    },
    async ({ doc, rootEl, mod }) => {
      const { createElement, act, createRoot, ExpertTeamsPage, useAppStore } = mod;
      useAppStore.getState().setProjectPaths([]);
      const root = createRoot(rootEl);

      await act(async () => {
        root.render(createElement(ExpertTeamsPage));
      });
      await flush(act);

      // 首次使用引导仅在 0 项目时出现，顶栏筛选胶囊使用 28px 舒适命中区
      assert.ok(doc.querySelector('[aria-label="首次使用引导"]'), "0 项目时应展示首次引导");
      const allFilterBtn = doc.querySelector<HTMLButtonElement>('[data-testid="expert-team-filter-all"]');
      assert.ok(allFilterBtn && allFilterBtn.className.includes("h-7"), "分类筛选按钮命中区应为 h-7（28px）");

      // 展示内置专家团（编程与日常工作不再套假「团」概念，不放在专家团页底下）
      const bodyText = rootEl.textContent ?? "";
      assert.match(bodyText, /英文综述/);
      assert.match(bodyText, /科研论文/);
      assert.ok(!bodyText.includes("编程团"), "专家团页不再展示假「编程团」卡");
      assert.ok(!bodyText.includes("办公团"), "专家团页不再展示假「办公团」卡");
      assert.equal(doc.querySelector('section[aria-label="不套研究流程"]'), null);

      // 右栏「模板详情」含三栏统计、成员接力线（带职责概括）、只读审稿人、边界说明与底部主操作栏
      const detail = doc.querySelector('aside[aria-label*="模板详情"]');
      assert.ok(detail, "应展示右栏专家模板详情");
      const detailText = detail!.textContent ?? "";
      assert.match(detailText, /英文综述/);
      assert.match(detailText, /不做什么：/);
      assert.match(detailText, /审稿人（只读）/);
      assert.match(detailText, /默认能自己办的事/);
      assert.match(detailText, /用这个模板开项目/);
      assert.match(detailText, /用到已有项目/);
      assert.match(detailText, /另存为我的版本/);
      assert.equal(detail!.querySelector('button[aria-label*="收起"]'), null, "右栏常驻不放收起关闭钮");
      // 2026-12-04 方向 A：左栏双列紧凑团卡去掉重复按钮，用轻箭头接力链展示分工；主操作统一收口在右栏底部
      const cards = Array.from(doc.querySelectorAll("[data-team-card]"));
      assert.ok(cards.length >= 6);
      assert.ok(cards.every((c) => !(c.textContent ?? "").includes("用这个模板开项目")), "左栏团卡不重复堆叠开项目按钮");
      assert.ok(cards.every((c) => !(c.textContent ?? "").includes("用到已有项目")), "左栏团卡不重复堆叠请进按钮");
      assert.match(cards[0].textContent ?? "", /从检索到定稿，交一篇英文综述/);
      assert.match(cards[0].textContent ?? "", /检索→精读→大纲→初稿→定稿/);
      assert.ok(!(cards[0].textContent ?? "").includes("要你动手"), "人数与要你动手几件只在详情写一次");
      assert.match(cards[0].textContent ?? "", /已实测/);
      assert.ok(cards.every((c) => !(c.textContent ?? "").includes("未实测")), "卡片只标走完过的");
      const submissionCard = doc.querySelector('[data-team-card="builtin:submission-rebuttal"]');
      assert.ok(submissionCard && !(submissionCard.textContent ?? "").includes("已实测"), "投稿与返修还没用真实审稿意见走完");
      assert.match(detailText, /5 步，每步一位负责人 · 要你动手 \d+ 件/);
      assert.ok(!/互不越界|专家团|这个团|我的团/.test(bodyText), "页面统一叫模板");
      assert.equal(detailText.split("不做什么").length - 1, 1, "「不做什么」只写一次");
      assert.match(detailText, /制定检索与纳排标准/, "成员接力行默认露出简明职责");
      assert.ok(!detailText.includes("技能：lit-search"), "成员细节默认收着");
      const firstMember = detail!.querySelector<HTMLButtonElement>('ol button[aria-expanded="false"]');
      await act(async () => firstMember!.click());
      assert.match(doc.querySelector('aside[aria-label*="模板详情"]')!.textContent ?? "", /技能：lit-search/);

      // 点击「科研论文」卡片，右栏档案应切换
      const researchCard = doc.querySelector<HTMLElement>('[data-team-card="builtin:research-paper"]');
      assert.ok(researchCard, "应有科研论文专家团卡片");
      await act(async () => {
        researchCard!.click();
      });
      await flush(act);
      const researchDetail = doc.querySelector('aside[aria-label*="模板详情"]');
      assert.match(researchDetail?.getAttribute("aria-label") ?? "", /科研论文/);

      // 在右栏底部点「用这个模板开项目」：打开同一个新建项目弹框，预选研究流程团与当前选中这一套
      const openBtn = Array.from(researchDetail!.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("用这个模板开项目"),
      );
      assert.ok(openBtn, "右栏底栏应有「用这个模板开项目」按钮");
      await act(async () => {
        openBtn!.click();
      });
      await flush(act);
      const req = mod.useAppStore.getState().newProjectOpenReq;
      assert.equal(req?.workMode, "research");
      assert.equal(req?.teamId, "builtin:research-paper");
      assert.equal(req?.submissionMode, "initial");

      // 选中「投稿与返修」，在右栏头部切换首投 / 返修及轮次
      const subCard = doc.querySelector<HTMLElement>('[data-team-card="builtin:submission-rebuttal"]');
      assert.ok(subCard, "应有投稿与返修卡片");
      await act(async () => {
        subCard!.click();
      });
      await flush(act);
      const subDetail = doc.querySelector('aside[aria-label*="模板详情"]')!;
      const revBtn = Array.from(subDetail.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "返修",
      );
      assert.ok(revBtn, "投稿与返修右栏头部应提供首投/返修切换");
      await act(async () => {
        revBtn!.click();
      });
      await flush(act);
      const incBtn = doc.querySelector<HTMLButtonElement>('aside[aria-label*="模板详情"] button[aria-label="增加轮次"]');
      assert.ok(incBtn, "切到返修后应露出轮次步进按钮");
      await act(async () => {
        incBtn!.click();
      });
      await flush(act);
      assert.match(doc.querySelector('aside[aria-label*="模板详情"]')!.textContent ?? "", /审稿意见回复（第2轮）/);

      // 选中岗位协作「软件研发」，右栏展示并行岗位分工（无串行科研规则串戏）并可预选 coding + role:software-dev 开项目
      assert.ok(doc.querySelector('section[aria-label="研究流程"]'), "分组标题应对齐为研究流程");
      assert.ok(doc.querySelector('section[aria-label="岗位协作"]'), "分组标题应对齐为岗位协作");
      const devCard = doc.querySelector<HTMLElement>('[data-team-card="role:software-dev"]');
      assert.ok(devCard, "应展示软件研发卡片");
      await act(async () => {
        devCard!.click();
      });
      await flush(act);
      const devDetail = doc.querySelector('aside[aria-label*="软件研发"]')!;
      assert.ok(devDetail, "右栏应切换到软件研发档案");
      assert.match(devDetail.textContent ?? "", /岗位分工/);
      assert.match(devDetail.textContent ?? "", /协作方式/);
      assert.match(devDetail.textContent ?? "", /团队共同边界/);
      assert.ok(!(devDetail.textContent ?? "").includes("补检、跟进与交前自查"), "岗位协作不串出科研补检规则");
      assert.match(devDetail.textContent ?? "", /全栈开发/);
      assert.match(devDetail.textContent ?? "", /动手/);
      assert.match(devDetail.textContent ?? "", /只读/);
      const devOpenBtn = Array.from(devDetail.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("用这个模板开项目"),
      )!;
      await act(async () => {
        devOpenBtn.click();
      });
      await flush(act);
      const devReq = mod.useAppStore.getState().newProjectOpenReq;
      assert.equal(devReq?.workMode, "coding");
      assert.equal(devReq?.teamId, "role:software-dev");

      await act(async () => {
        root.unmount();
      });
    },
  );
});

test("ExpertTeamsPage：已有项目时隐藏首次引导", async () => {
  await withDom(
    async (cmd) => {
      if (cmd === "list_projects") {
        return [
          {
            path: "/Users/tester/HER",
            name: "HER",
            workMode: "research",
            pinned: false,
            lastOpenedAt: "2026-12-02T00:00:00Z",
          },
        ];
      }
      if (cmd === "list_task_packs") return [];
      return null;
    },
    async ({ doc, rootEl, mod }) => {
      const { createElement, act, createRoot, ExpertTeamsPage, useAppStore } = mod;
      useAppStore.getState().setProjectPaths(["/Users/tester/HER"]);
      const root = createRoot(rootEl);

      await act(async () => {
        root.render(createElement(ExpertTeamsPage));
      });
      await flush(act);

      assert.equal(doc.querySelector('[aria-label="首次使用引导"]'), null, "已有项目不应再显示首次引导");

      await act(async () => {
        root.unmount();
      });
    },
  );
});

test("InboxPopover（P1w 拍板队列模式）：按项目分组、行内允许/拒绝、键盘 J/K/A/R/E/Esc", async () => {
  await withDom(async () => null, async ({ doc, rootEl, mod, win }) => {
    const {
      createElement,
      act,
      createRoot,
      InboxPopover,
      buildDecisionQueue,
      groupQueueRowsByProject,
    } = mod;

    const approvalItem = {
      key: "confirm:r1",
      dot: "bg-warn-text",
      text: "Claude 要运行命令",
      actionLabel: "去处理",
      action: { type: "run", runId: "r1", tabId: "t1" },
    };
    const noticeItem = {
      key: "lit:s1",
      dot: "bg-ok-text",
      text: "新命中 3 篇文献",
      actionLabel: "去看看",
      action: { type: "litWatch", projectRoot: "/p/her" },
    };

    const rows = buildDecisionQueue({
      inbox: [approvalItem, noticeItem],
      reviews: [],
      projectOf: (i: any) => (i.key === "confirm:r1" ? "电催化" : "HER 综述"),
      approvals: {
        "confirm:r1": {
          tabId: "t1",
          requestId: "req-1",
          title: "Claude 要运行一条命令",
          detail: "python analyze.py",
          allowLabel: "允许一次",
          denyLabel: "拒绝",
          agent: "Claude",
          conversationCwd: "/p/ecat",
          request: {
            requestId: "req-1",
            replyable: true,
            kind: "execute",
            command: "python analyze.py",
            path: null,
            oldText: null,
            newText: null,
            diff: null,
            detail: null,
            toolName: "Bash",
            alwaysLabel: null,
          },
        },
      },
      hidden: new Set(),
    });
    const groups = groupQueueRowsByProject(rows);

    const answered: Array<{ key: string; decision: string }> = [];
    const dismissed: string[] = [];
    let closed = 0;

    const root = createRoot(rootEl);
    await act(async () => {
      root.render(
        createElement(InboxPopover, {
          groups: [],
          totalCount: rows.length,
          bulkItems: [noticeItem],
          queueRows: rows,
          queueGroups: groups,
          onRunAction: () => {},
          onDismiss: () => {},
          onDismissBulk: () => {},
          onAnswerApproval: (row: any, decision: string) =>
            answered.push({ key: row.key, decision }),
          onDismissQueueRow: (row: any) => dismissed.push(row.key),
          onClose: () => {
            closed += 1;
          },
        }),
      );
    });

    const list = doc.querySelector('[aria-label="按项目分组的待处理事项"]');
    assert.ok(list, "应渲染按项目分组的待处理列表");
    assert.match(list!.textContent ?? "", /电催化/);
    assert.match(list!.textContent ?? "", /HER 综述/);

    // 行内按钮点击「允许一次」
    const allowBtn = Array.from(list!.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "允许一次",
    );
    assert.ok(allowBtn, "审批行应有行内「允许一次」按钮");
    await act(async () => {
      allowBtn!.click();
    });
    assert.deepEqual(answered, [{ key: "confirm:r1", decision: "allow" }]);

    // 键盘：R 拒绝当前审批行，J 下移到通知行，E 收起，Escape 关闭
    const region = doc.querySelector('[role="region"][aria-label="待处理列表"]')!;
    await act(async () => {
      region.dispatchEvent(new win.KeyboardEvent("keydown", { key: "r", bubbles: true }));
    });
    assert.deepEqual(answered, [
      { key: "confirm:r1", decision: "allow" },
      { key: "confirm:r1", decision: "deny" },
    ]);

    await act(async () => {
      region.dispatchEvent(new win.KeyboardEvent("keydown", { key: "j", bubbles: true }));
    });
    await act(async () => {
      region.dispatchEvent(new win.KeyboardEvent("keydown", { key: "e", bubbles: true }));
    });
    assert.deepEqual(dismissed, ["lit:s1"]);

    await act(async () => {
      region.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(closed, 1);

    await act(async () => {
      root.unmount();
    });
  });
});

test("R22（V22A / V22B）：按交付物检索与窄屏返回保留筛选、依赖缺项直达工具库，以及临时使用/保存岗位/变更研究流程三动作互不越界", async () => {
  const calls: Array<{ cmd: string; args: any }> = [];
  let projectsState: Array<Record<string, any>> = [
    {
      path: "/Users/tester/HER",
      name: "HER",
      workMode: "research",
      pinned: false,
      lastOpenedAt: "2026-12-10T00:00:00Z",
    },
  ];
  let expertsState: Array<Record<string, any>> = [
    {
      id: "research-analyst",
      name: "资料调研",
      role: "specialist",
      permission: "work",
      summary: "自定义保留的本地调研岗位",
      boundary: "只在隔离副本产出",
      deliver: "调研笔记",
      scopeDirs: [],
      instructions: "自定义指令",
    },
  ];

  await withDom(
    async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "list_projects") return projectsState;
      if (cmd === "list_dir") {
        const projectRoot = "/Users/tester/HER";
        if (args.path === projectRoot) return [
          { name: "outline.md", path: `${projectRoot}/outline.md`, isDir: false },
          { name: "notes", path: `${projectRoot}/notes`, isDir: true },
        ];
        if (args.path === `${projectRoot}/notes`) return [
          { name: "index.json", path: `${projectRoot}/notes/index.json`, isDir: false },
        ];
        return [];
      }
      if (cmd === "task_list") return [{ id: "review-01", kind: "free_research", name: "项目策划与交付", status: "running" }];
      if (cmd === "session_file_signature") return null;
      if (cmd === "list_task_packs") return [];
      if (cmd === "list_skills") return [{ id: "lit-search", name: "文献检索" }];
      if (cmd === "list_mcp_servers") return [];
      if (cmd === "experts_list") return expertsState;
      if (cmd === "experts_save") {
        expertsState = [...expertsState, args.draft];
        return args.draft;
      }
      if (cmd === "read_project_config") {
        return {
          config: {
            workMode: "research",
            topic: "HER 电催化综述",
            resources: [],
            steps: [{ name: "文献检索与筛选", brief: "检索", expectedArtifacts: ["papers/included.json"] }],
            settings: [],
          },
          warnings: [],
        };
      }
      if (cmd === "apply_pipeline_template") return { appended: (args.steps as unknown[]).length, skipped: [], renamed: [] };
      if (cmd === "set_work_mode") return null;
      return null;
    },
    async ({ doc, rootEl, mod, win }) => {
      const {
        createElement,
        act,
        createRoot,
        ExpertTeamsPage,
        useAppStore,
        consumeMainChatPrefill,
        consumeIndependentReviewSeed,
        getToolLibrarySharedFilter,
      } = mod;
      useAppStore.getState().setProjectPaths(["/Users/tester/HER"]);
      useAppStore.getState().setPage("teams");
      const root = createRoot(rootEl);

      await act(async () => {
        root.render(createElement(ExpertTeamsPage));
      });
      await flush(act);

      // 1. 依赖缺项提示与「查看所需工具」跳转
      const depEl = doc.querySelector('[data-testid="team-dependency-summary"]')!;
      assert.ok(depEl, "右栏应列出真实依赖与未配置缺项");
      assert.match(depEl.textContent ?? "", /未配置/);
      const toolsBtn = doc.querySelector<HTMLButtonElement>('[data-testid="team-open-required-tools"]')!;
      await act(async () => {
        toolsBtn.click();
      });
      assert.equal(useAppStore.getState().page, "skills");
      assert.equal(getToolLibrarySharedFilter().attentionOnly, true);
      useAppStore.getState().setPage("teams");

      // 2. 按交付物检索 + 窄屏进入详情再点「返回列表」保留搜索词与筛选态
      const builtinFilter = doc.querySelector<HTMLButtonElement>('[data-testid="expert-team-filter-builtin"]')!;
      await act(async () => {
        builtinFilter.click();
      });
      const searchInput = doc.querySelector<HTMLInputElement>('[data-testid="expert-team-search-input"]')!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!;
        setter.call(searchInput, "对比表");
        searchInput.dispatchEvent(new win.Event("input", { bubbles: true }));
        searchInput.dispatchEvent(new win.Event("change", { bubbles: true }));
      });
      await flush(act);

      const visibleCards = Array.from(doc.querySelectorAll<HTMLButtonElement>("[data-team-card]"));
      assert.equal(visibleCards.length, 1, "按交付物「对比表」检索应精准命中项目策划与交付");
      assert.equal(visibleCards[0].getAttribute("data-team-card"), "role:project-delivery");
      await act(async () => {
        visibleCards[0].click();
      });
      assert.equal(
        doc.querySelector("[data-narrow-pane]")?.getAttribute("data-narrow-pane"),
        "detail",
      );
      const backBtn = doc.querySelector<HTMLButtonElement>('[data-testid="expert-team-back-to-list"]')!;
      await act(async () => {
        backBtn.click();
      });
      assert.equal(
        doc.querySelector("[data-narrow-pane]")?.getAttribute("data-narrow-pane"),
        "list",
      );
      assert.equal(searchInput.value, "对比表", "窄屏返回列表后必须保留搜索词");
      assert.equal(builtinFilter.getAttribute("aria-pressed"), "true", "窄屏返回列表后必须保留分类筛选");

      // 3. V22A 动作一：「临时使用」两位核查 -> 项目岗位、流程、计划与项目类型零改动
      calls.length = 0;
      const tempBtn = doc.querySelector<HTMLButtonElement>('[data-testid="team-action-temporary-use"]')!;
      await act(async () => {
        tempBtn.click();
      });
      await flush(act);
      assert.ok(doc.querySelector('[data-testid="temporary-team-use-modal"]'));
      const temporary = doc.querySelector('[data-testid="temporary-team-use-modal"]')!;
      assert.match(temporary.textContent!, /建议从证据与大纲复核接续/);
      assert.match(temporary.textContent!, /outline\.md/);
      assert.match(temporary.textContent!, /notes\/index\.json/);
      assert.ok(temporary.querySelector('button[aria-label="续接已有任务"]'));
      assert.ok(temporary.querySelector('button[aria-label="另存为一次性核查"]'));
      const confirmTempBtn = doc.querySelector<HTMLButtonElement>('[data-testid="confirm-temporary-team-use"]')!;
      await act(async () => {
        confirmTempBtn.click();
      });
      await flush(act);
      for (const forbidden of [
        "experts_save",
        "apply_pipeline_template",
        "set_work_mode",
        "create_schedule",
        "update_schedule",
        "task_create",
      ]) {
        assert.equal(
          calls.filter((c) => c.cmd === forbidden).length,
          0,
          `临时使用不得触发 ${forbidden}`,
        );
      }
      assert.equal(consumeMainChatPrefill("/Users/tester/HER"), null, "独立会审的草稿只发往会审确认卡");
      const reviewSeed = consumeIndependentReviewSeed("/Users/tester/HER");
      assert.ok(reviewSeed && reviewSeed.question.includes("项目策划与交付"));
      assert.deepEqual(reviewSeed.sharedFiles, ["outline.md", "notes/index.json"]);
      useAppStore.getState().setPage("teams");
      await flush(act);

      await act(async () => doc.querySelector<HTMLButtonElement>('[data-testid="team-action-temporary-use"]')!.click());
      await flush(act);
      const sequential = doc.querySelector('[data-testid="temporary-team-use-modal"]')!;
      await act(async () => sequential.querySelector<HTMLInputElement>('[aria-label="在当前主对话顺序完成"]')!.click());
      assert.match(sequential.textContent!, /顺序自查（非独立盲审）/);
      await act(async () => sequential.querySelector<HTMLButtonElement>('[data-testid="confirm-temporary-team-use"]')!.click());
      await flush(act);
      assert.match(consumeMainChatPrefill("/Users/tester/HER") ?? "", /顺序自查（非独立盲审）/);
      assert.equal(consumeIndependentReviewSeed("/Users/tester/HER"), null);
      assert.equal(calls.filter((call) => ["task_create", "apply_pipeline_template", "experts_save", "set_work_mode"].includes(call.cmd)).length, 0);
      useAppStore.getState().setPage("teams");

      // 4. V22A 动作二：「保存到项目」 -> 仅写新岗位（保留已有同名自定义岗位），不改流程且不启动对话
      calls.length = 0;
      const saveRolesBtn = doc.querySelector<HTMLButtonElement>('[data-testid="team-action-save-roles"]')!;
      await act(async () => {
        saveRolesBtn.click();
      });
      await flush(act);
      assert.ok(doc.querySelector('[data-testid="save-roles-to-project-modal"]'));
      const confirmSaveBtn = doc.querySelector<HTMLButtonElement>('[data-testid="confirm-save-roles"]')!;
      await act(async () => {
        confirmSaveBtn.click();
      });
      await flush(act);
      const savedCalls = calls.filter((c) => c.cmd === "experts_save");
      assert.equal(savedCalls.length, 3, "4 位岗位中已有 1 位同名保留，仅新增其余 3 位");
      assert.equal(calls.filter((c) => c.cmd === "apply_pipeline_template").length, 0);
      assert.equal(calls.filter((c) => c.cmd === "set_work_mode").length, 0);
      assert.equal(useAppStore.getState().page, "teams", "保存岗位不得自动启动或切去对话页");
      // 关闭保存弹框
      const closeSaveBtn = Array.from(
        doc.querySelector('[data-testid="save-roles-to-project-modal"]')!.querySelectorAll("button"),
      ).find((b) => b.textContent?.trim() === "完成")!;
      await act(async () => {
        closeSaveBtn.click();
      });

      // 5. V22B 不支持场景：对无流程岗位团点「变更研究流程」 -> 显式标不支持且确认按钮禁用（0 副作用）
      calls.length = 0;
      const changeFlowBtn = doc.querySelector<HTMLButtonElement>('[data-testid="team-action-change-flow"]')!;
      await act(async () => {
        changeFlowBtn.click();
      });
      await flush(act);
      assert.ok(doc.querySelector('[data-testid="flow-compare-unsupported"]'));
      assert.equal(
        doc.querySelector<HTMLButtonElement>('[data-testid="confirm-change-research-flow"]')!.disabled,
        true,
      );
      await act(async () => {
        doc.querySelector<HTMLButtonElement>('[data-testid="cancel-change-research-flow"]')!.click();
      });
      assert.equal(
        calls.filter((c) =>
          ["apply_pipeline_template", "set_work_mode", "experts_save", "task_create"].includes(c.cmd),
        ).length,
        0,
      );

      // 6. V22B 独立模板比较与取消零副作用：清空搜索选「科研论文」点「变更研究流程」 -> 展示并排比较 -> 取消零写入
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!;
        setter.call(searchInput, "");
        searchInput.dispatchEvent(new win.Event("input", { bubbles: true }));
        searchInput.dispatchEvent(new win.Event("change", { bubbles: true }));
      });
      await flush(act);
      await act(async () => {
        doc.querySelector<HTMLButtonElement>('[data-team-card="builtin:research-paper"]')!.click();
      });
      await flush(act);
      calls.length = 0;
      await act(async () => {
        doc.querySelector<HTMLButtonElement>('[data-testid="team-action-change-flow"]')!.click();
      });
      await flush(act);
      const cmpGrid = doc.querySelector('[data-testid="flow-compare-grid"]')!;
      assert.ok(cmpGrid, "变更研究流程前必须展示旧新模板独立并排比较");
      assert.match(cmpGrid.textContent ?? "", /当前流程（1 步）/);
      assert.match(cmpGrid.textContent ?? "", /接上「科研论文」（8 步）/, "已有流程默认接在后面");
      assert.doesNotMatch(cmpGrid.textContent ?? "", /将被替换/);
      await act(async () => {
        doc.querySelector<HTMLButtonElement>('[data-flow-way="replace"]')!.click();
      });
      assert.match(cmpGrid.textContent ?? "", /新模板「科研论文」（8 步）/);
      await act(async () => {
        doc.querySelector<HTMLButtonElement>('[data-testid="cancel-change-research-flow"]')!.click();
      });
      assert.equal(
        calls.filter((c) =>
          ["apply_pipeline_template", "set_work_mode", "experts_save", "task_create"].includes(c.cmd),
        ).length,
        0,
        "取消比较不得产生新任务、隐式变更或成员堆积",
      );

      // 再打开直接确认：追加，不替换；撞名但交付不同的步骤改名
      await act(async () => {
        doc.querySelector<HTMLButtonElement>('[data-testid="team-action-change-flow"]')!.click();
      });
      await flush(act);
      const confirmAppend = doc.querySelector<HTMLButtonElement>('[data-testid="confirm-change-research-flow"]')!;
      assert.equal(confirmAppend.textContent, "接在后面");
      await act(async () => confirmAppend.click());
      await flush(act);
      const applied = calls.filter((c) => c.cmd === "apply_pipeline_template");
      assert.deepEqual(applied.map((c) => c.args.strategy), ["append"]);
      assert.equal((applied[0]!.args.steps as { name: string }[])[0]!.name, "文献检索与筛选（科研论文）");
      await act(async () => useAppStore.getState().setPage("teams"));
      await flush(act);

      // 7. V22B 空项目列表零副作用
      projectsState = [];
      calls.length = 0;
      await act(async () => {
        doc.querySelector<HTMLButtonElement>('[data-testid="team-action-change-flow"]')!.click();
      });
      await flush(act);
      assert.ok(doc.querySelector('[data-testid="flow-compare-unsupported"]'));
      assert.equal(
        doc.querySelector<HTMLButtonElement>('[data-testid="confirm-change-research-flow"]')!.disabled,
        true,
      );
      await act(async () => {
        doc.querySelector<HTMLButtonElement>('[data-testid="cancel-change-research-flow"]')!.click();
      });
      assert.equal(
        calls.filter((c) =>
          ["apply_pipeline_template", "set_work_mode", "experts_save", "task_create"].includes(c.cmd),
        ).length,
        0,
      );

      await act(async () => {
        root.unmount();
      });
    },
  );
});

test("模板库：展开一位成员能看到在当前项目里实际会用哪个 AI；没有项目时说明按项目设置走", async () => {
  const project = {
    path: "/p/demo", name: "演示课题", workMode: "research", defaultAgent: "codex",
    defaultProfiles: { codex: "c1" }, defaultPresets: { codex: { effort: "high", permissionTier: "ask" } },
  };
  await withDom(
    async (cmd) => (cmd === "list_projects" ? [project] : cmd === "list_task_packs" ? [] : null),
    async ({ doc, rootEl, mod }) => {
      const { createElement, act, createRoot, ExpertTeamsPage, useAppStore } = mod;
      useAppStore.setState({ profiles: [{ id: "c1", agent: "codex", name: "甲连接", models: ["m-1"] }], teamTargetProject: null, contextLabel: null });
      const root = createRoot(rootEl);
      await act(async () => root.render(createElement(ExpertTeamsPage)));
      await flush(act);
      await act(async () => doc.querySelector<HTMLButtonElement>('ol button[aria-expanded="false"]')!.click());
      assert.match(rootEl.textContent ?? "", /模板不指定，按项目的成员设置走/);
      await act(async () => useAppStore.setState({ teamTargetProject: { path: "/p/demo", name: "演示课题" } }));
      await flush(act);
      const line = doc.querySelector("[data-member-config]")?.textContent ?? "";
      assert.match(line, /在「演示课题」里会用：.*甲连接 · m-1（跟随项目默认）/);
      assert.match(line, /思考 high · 权限 请求批准/);
      await act(async () => root.unmount());
    },
  );
});
