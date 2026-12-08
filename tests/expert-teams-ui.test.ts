import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

// P1w 核心 UI 组件 JSDOM 行为测试：
// 1. ExpertTeamsPage：6 套内置专家团、首次使用引导仅在 0 项目时出现、
//    点击卡片切右栏详情（成员边界「不做什么」+ 审稿人只读行，且不提前写 P2「默认能自己办的事」）、
//    「不套研究流程」三张小卡、一键「用这个团开项目」落盘调用链。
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
          contents: `import { createElement } from 'react'; export default function MyPacksSection() { return createElement('div', { 'data-testid': 'my-packs-stub' }, '我的团占位'); }`,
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

      // 首次使用引导仅在 0 项目时出现
      assert.ok(doc.querySelector('[aria-label="首次使用引导"]'), "0 项目时应展示首次引导");

      // 展示内置专家团（编程与日常工作不再套假「团」概念，不放在专家团页底下）
      const bodyText = rootEl.textContent ?? "";
      assert.match(bodyText, /英文综述/);
      assert.match(bodyText, /科研论文/);
      assert.ok(!bodyText.includes("编程团"), "专家团页不再展示假「编程团」卡");
      assert.ok(!bodyText.includes("办公团"), "专家团页不再展示假「办公团」卡");
      assert.equal(doc.querySelector('section[aria-label="不套研究流程"]'), null);

      // 右栏「团档案」含三栏统计、成员接力线（带职责概括）、只读审稿人、边界说明与底部主操作栏
      const detail = doc.querySelector('aside[aria-label*="团档案"]');
      assert.ok(detail, "应展示右栏专家团档案");
      const detailText = detail!.textContent ?? "";
      assert.match(detailText, /英文综述/);
      assert.match(detailText, /不做什么：/);
      assert.match(detailText, /审稿人（只读）/);
      assert.match(detailText, /默认能自己办的事/);
      assert.match(detailText, /用这个团开项目/);
      assert.match(detailText, /请进已有项目/);
      assert.match(detailText, /另存为我的版本/);
      assert.equal(detail!.querySelector('button[aria-label*="收起"]'), null, "右栏常驻不放收起关闭钮");
      // 2026-12-04 方向 A：左栏双列紧凑团卡去掉重复按钮，用轻箭头接力链展示分工；主操作统一收口在右栏底部
      const cards = Array.from(doc.querySelectorAll("[data-team-card]"));
      assert.ok(cards.length >= 6);
      assert.ok(cards.every((c) => !(c.textContent ?? "").includes("用这个团开项目")), "左栏团卡不重复堆叠开项目按钮");
      assert.ok(cards.every((c) => !(c.textContent ?? "").includes("请进已有项目")), "左栏团卡不重复堆叠请进按钮");
      assert.match(cards[0].textContent ?? "", /从检索到定稿，交一篇英文综述/);
      assert.match(cards[0].textContent ?? "", /检索→精读→大纲→初稿→定稿/);
      assert.match(cards[0].textContent ?? "", /5 位负责人 \+ 审稿人 · 要你动手 \d+ 件/);
      assert.equal(detailText.split("不做什么").length - 1, 1, "「不做什么」只写一次");
      assert.match(detailText, /制定检索与纳排标准/, "成员接力行默认露出简明职责");
      assert.ok(!detailText.includes("技能：lit-search"), "成员细节默认收着");
      const firstMember = detail!.querySelector<HTMLButtonElement>('ol button[aria-expanded="false"]');
      await act(async () => firstMember!.click());
      assert.match(doc.querySelector('aside[aria-label*="团档案"]')!.textContent ?? "", /技能：lit-search/);

      // 点击「科研论文」卡片，右栏档案应切换
      const researchCard = doc.querySelector<HTMLElement>('[data-team-card="builtin:research-paper"]');
      assert.ok(researchCard, "应有科研论文专家团卡片");
      await act(async () => {
        researchCard!.click();
      });
      await flush(act);
      const researchDetail = doc.querySelector('aside[aria-label*="团档案"]');
      assert.match(researchDetail?.getAttribute("aria-label") ?? "", /科研论文/);

      // 在右栏底部点「用这个团开项目」：打开同一个新建项目弹框，预选研究流程团与当前选中这一套
      const openBtn = Array.from(researchDetail!.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("用这个团开项目"),
      );
      assert.ok(openBtn, "右栏底栏应有「用这个团开项目」按钮");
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
      const subDetail = doc.querySelector('aside[aria-label*="团档案"]')!;
      const revBtn = Array.from(subDetail.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "返修",
      );
      assert.ok(revBtn, "投稿与返修右栏头部应提供首投/返修切换");
      await act(async () => {
        revBtn!.click();
      });
      await flush(act);
      const incBtn = doc.querySelector<HTMLButtonElement>('aside[aria-label*="团档案"] button[aria-label="增加轮次"]');
      assert.ok(incBtn, "切到返修后应露出轮次步进按钮");
      await act(async () => {
        incBtn!.click();
      });
      await flush(act);
      assert.match(doc.querySelector('aside[aria-label*="团档案"]')!.textContent ?? "", /审稿意见回复（第2轮）/);

      // 选中项目专家团「软件研发专家团」，右栏展示并行岗位分工（无串行科研规则串戏）并可预选 coding + role:software-dev 开项目
      assert.ok(doc.querySelector('section[aria-label="科研专家团"]'), "分组标题应对齐为科研专家团");
      assert.ok(doc.querySelector('section[aria-label="项目专家团"]'), "分组标题应对齐为项目专家团");
      const devCard = doc.querySelector<HTMLElement>('[data-team-card="role:software-dev"]');
      assert.ok(devCard, "应展示软件研发专家团卡片");
      await act(async () => {
        devCard!.click();
      });
      await flush(act);
      const devDetail = doc.querySelector('aside[aria-label*="软件研发专家团"]')!;
      assert.ok(devDetail, "右栏应切换到软件研发专家团档案");
      assert.match(devDetail.textContent ?? "", /岗位分工（并行协作）/);
      assert.match(devDetail.textContent ?? "", /协作方式/);
      assert.match(devDetail.textContent ?? "", /团队共同边界/);
      assert.ok(!(devDetail.textContent ?? "").includes("补检、跟进与交前自查"), "项目专家团不串出科研补检规则");
      assert.match(devDetail.textContent ?? "", /全栈开发/);
      assert.match(devDetail.textContent ?? "", /动手/);
      assert.match(devDetail.textContent ?? "", /只读/);
      const devOpenBtn = Array.from(devDetail.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("用这个团开项目"),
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
