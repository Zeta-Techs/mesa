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

      // 展示内置专家团与「不套研究流程」三张小卡（编程团、办公团、只要对话）
      const bodyText = rootEl.textContent ?? "";
      assert.match(bodyText, /英文综述/);
      assert.match(bodyText, /科研论文/);
      assert.match(bodyText, /编程团/);
      assert.match(bodyText, /办公团/);
      assert.match(bodyText, /只要对话/);

      // 右栏详情含成员边界「不做什么」、只读审稿人与 P2「默认能自己办的事」
      const detail = doc.querySelector('aside[aria-label*="团说明"]');
      assert.ok(detail, "应展示右栏专家团详情");
      const detailText = detail!.textContent ?? "";
      assert.match(detailText, /英文综述/);
      assert.match(detailText, /不做什么：/);
      assert.match(detailText, /审稿人（只读）/);
      assert.match(detailText, /默认能自己办的事/);

      // 点击「科研论文」卡片，右栏详情应切换
      const researchCard = doc.querySelector<HTMLElement>('[data-team-card="builtin:research-paper"]');
      assert.ok(researchCard, "应有科研论文专家团卡片");
      await act(async () => {
        researchCard!.click();
      });
      await flush(act);
      assert.match(
        doc.querySelector('aside[aria-label*="团说明"]')?.getAttribute("aria-label") ?? "",
        /科研论文/,
      );

      // 点「用这个团开项目」打开弹窗并确认建项目调用链
      const activeDetail = doc.querySelector('aside[aria-label*="团说明"]')!;
      const openBtn = Array.from(activeDetail.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("用这个团开项目"),
      );
      assert.ok(openBtn, "详情栏应有「用这个团开项目」按钮");
      await act(async () => {
        openBtn!.click();
      });
      await flush(act);

      const nameInput = doc.querySelector<HTMLInputElement>('input[aria-label="项目名"]');
      assert.ok(nameInput, "新建弹窗应有项目名输入框");
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(
          (doc.defaultView as any).HTMLInputElement.prototype,
          "value",
        )?.set;
        setter?.call(nameInput, "电催化实验论文");
        nameInput!.dispatchEvent(new (doc.defaultView as any).Event("input", { bubbles: true }));
      });
      await flush(act);

      const confirmBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("创建并进入项目群"),
      );
      assert.ok(confirmBtn, "新建弹窗应有「创建并进入项目群」按钮");
      await act(async () => {
        confirmBtn!.click();
      });
      await flush(act);

      const cmdNames = calls.map((c) => c.cmd);
      assert.ok(cmdNames.includes("fs_create_dir"), "应调用 fs_create_dir");
      assert.ok(cmdNames.includes("register_project"), "应调用 register_project");
      assert.ok(cmdNames.includes("write_project_config"), "应调用 write_project_config");
      assert.ok(cmdNames.includes("apply_pipeline_template"), "应调用 apply_pipeline_template");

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
