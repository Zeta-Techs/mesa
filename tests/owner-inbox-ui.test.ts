import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

// P1b UI 组件行为测试：
// 1. OwnerStationPane：待办箱区块 + 一键「处理待办（N 件）」+ 工位事实计数一行 + K5 订阅库检索式清单卡；
// 2. OwnerHandbackCard：固定三段交差说明（做了什么 / 要你判断的 / 对下游的影响）+ 交前自查返工钮与达上限提示。
const bundle = await build({
  stdin: {
    contents: `
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';
      export { default as OwnerStationPane } from './src/components/OwnerStationPane';
      export { OwnerHandbackCard } from './src/components/OwnerDmCards';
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
      name: "p1b-ui-stubs",
      setup(b) {
        b.onResolve({ filter: /\?(worker|url)$/ }, () => ({
          path: "asset-stub",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^asset-stub$/, namespace: "stub" }, () => ({
          contents: `export default "";`,
          loader: "js",
        }));
        b.onResolve({ filter: /^\.\/ProjectFilePreview$/ }, () => ({
          path: "file-preview-stub",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^file-preview-stub$/, namespace: "stub" }, () => ({
          contents: `import { createElement } from 'react'; export default function ProjectFilePreview({ path }) { return createElement('div', null, path); }`,
          loader: "js",
        }));
        b.onResolve({ filter: /^@tauri-apps\/plugin-dialog$/ }, () => ({
          path: "dialog-stub",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^dialog-stub$/, namespace: "stub" }, () => ({
          contents: `export async function open() { return null; }`,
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
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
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

test("OwnerStationPane：展示待办箱合轮钮、工位事实计数一行与 K5 订阅库检索式卡", async () => {
  await withDom(async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, OwnerStationPane } = mod;
    let runInboxClicked = 0;
    const root = createRoot(rootEl);

    await act(async () => {
      root.render(
        createElement(OwnerStationPane, {
          projectRoot: "/p/her",
          member: {
            id: "step:lit-search",
            stepIndex: 0,
            stepN: 1,
            name: "文献检索与筛选",
            shortName: "检索",
            avatar: "检",
            workspaceName: "lit-search",
            stepKind: "search",
            kindGroup: "lit",
            state: "open",
            stateLabel: "进行中",
            saved: false,
            archived: false,
            checksPassed: 0,
            checksBlocked: 0,
            checksNeedsHuman: 0,
            helpOpen: 0,
            humanDone: 0,
            humanTotal: 0,
            expectedArtifacts: ["papers/included.md"],
            hasUncommitted: false,
            ahead: 0,
            inboxPendingCount: 2,
            factStats: {
              deliveredRounds: 3,
              acceptedAsIs: 2,
              returnedCount: 1,
              verifyBlockedCount: 1,
            },
          },
          step: {
            name: "文献检索与筛选",
            workspaceName: "lit-search",
            brief: "检索相关文献",
            skills: ["lit-search"],
            expectedArtifacts: ["papers/included.md"],
          },
          cfg: { workMode: "research", resources: [], steps: [], settings: [] },
          workspace: { id: "ws-1", name: "lit-search", branch: "ws/lit-search", worktreePath: "/wt/lit-search" },
          draftRelPath: ".ccode/drafts/lit-search.md",
          draftText: "",
          profiles: [],
          effectiveLaunch: null,
          effectiveSource: "project",
          activeTab: "station",
          previewRelPath: null,
          inboxItems: [
            {
              id: "ibx-1",
              at: "2026-12-02T10:00:00Z",
              stepKey: "lit-search",
              stepName: "文献检索与筛选",
              source: "mesa",
              kind: "upstream_saved",
              summary: "上游保存了最新范围",
              status: "pending",
            },
            {
              id: "ibx-2",
              at: "2026-12-02T10:05:00Z",
              stepKey: "lit-search",
              stepName: "文献检索与筛选",
              source: "mesa",
              kind: "new_fulltext",
              summary: "新到全文 Smith.pdf",
              status: "pending",
            },
          ],
          onRunInboxRound: () => {
            runInboxClicked += 1;
          },
          subscriptionQueries: [
            {
              database: "Web of Science",
              query: 'TS=("HER" AND "electrocatalysis")',
              source: "project",
              exportHint: "导出 RIS 后拖进本步导入",
            },
            {
              database: "Scopus",
              query: 'TITLE-ABS-KEY("HER" AND "electrocatalysis")',
              source: "template",
              exportHint: "在学校网络打开 Scopus 粘贴检索并导出 RIS",
            },
          ],
          onSelectTab: () => {},
          onCloseFileTab: () => {},
          onCollapse: () => {},
          onOpenFile: () => {},
          onOpenKickoff: () => {},
          onContinueStep: () => {},
          onFreshRound: () => {},
          onOpenTerminal: () => {},
          onOpenReview: () => {},
          onOpenHelp: () => {},
          onOpenConsult: () => {},
          onOpenMembersTab: () => {},
          onLitSourceChange: async () => {},
          onClearDm: () => {},
          onRefresh: () => {},
        }),
      );
    });

    const inboxSec = doc.querySelector('section[aria-label="负责人待办箱"]');
    assert.ok(inboxSec, "应展示待办箱区块");
    assert.match(inboxSec!.textContent ?? "", /待办箱 · 2 件/);
    const runBtn = Array.from(inboxSec!.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("处理待办（2 件）"),
    );
    assert.ok(runBtn, "应有一键合并处理待办按钮");
    await act(async () => {
      runBtn!.click();
    });
    assert.equal(runInboxClicked, 1);

    // 工位事实计数一行
    const factEl = doc.querySelector('[aria-label="工位事实计数"]');
    assert.ok(factEl);
    assert.match(factEl!.textContent ?? "", /交了 3 轮 · 原样保存 2 次 · 退回 1 次 · 核验拦下 1 次/);

    // K5 订阅库检索式清单（单卡分栏切换：默认展示第一家，点标签切换另一家，不堆叠多张大卡）
    const qSec = doc.querySelector('section[aria-label="订阅库检索式清单"]');
    assert.ok(qSec);
    assert.match(qSec!.textContent ?? "", /Web of Science/);
    assert.match(qSec!.textContent ?? "", /TS=\("HER" AND "electrocatalysis"\)/);
    const scopusTab = Array.from(qSec!.querySelectorAll('[role="tab"]')).find((el) =>
      el.textContent?.includes("Scopus"),
    ) as HTMLButtonElement | undefined;
    assert.ok(scopusTab, "多家订阅库应以分栏标签切换展示");
    await act(async () => {
      scopusTab!.click();
    });
    assert.match(qSec!.textContent ?? "", /TITLE-ABS-KEY\("HER" AND "electrocatalysis"\)/);

    await act(async () => {
      root.unmount();
    });
  });
});

test("OwnerHandbackCard：展示固定三段交差说明与交前自查返工按钮", async () => {
  await withDom(async ({ doc, rootEl, mod }) => {
    const { createElement, act, createRoot, OwnerHandbackCard } = mod;
    let retryClicks = 0;
    const root = createRoot(rootEl);

    await act(async () => {
      root.render(
        createElement(OwnerHandbackCard, {
          member: {
            id: "step:draft",
            stepIndex: 3,
            stepN: 4,
            name: "综述初稿",
            shortName: "初稿",
            avatar: "初",
            workspaceName: "draft",
            workspaceId: "ws-draft",
            stepKind: "draft",
            kindGroup: "write",
            state: "review",
            stateLabel: "等你审",
            saved: false,
            archived: false,
            checksPassed: 4,
            checksBlocked: 1,
            checksNeedsHuman: 0,
            helpOpen: 0,
            humanDone: 0,
            humanTotal: 0,
            expectedArtifacts: ["manuscript/draft.md"],
            hasUncommitted: false,
            ahead: 1,
          },
          lastReplyText: "### 做了什么\n补写了第 3 节机理综述。\n### 要你判断的\n图 2 是否改自绘？\n### 对下游的影响\n定稿步需核对新增 3 条引用。",
          selfCheck: {
            action: "retry",
            attempt: 1,
            maxAttempts: 2,
            blocked: [{ id: "c1", title: "缺少 1 条 bib 引文" }],
            needsHumanCount: 0,
            retryPrompt: "请补全引文",
            summary: "核验拦下 1 条，可交回「综述初稿」自查修改（已返工 1/2 次）",
          },
          onRunSelfCheckRetry: () => {
            retryClicks += 1;
          },
          onOpenReview: () => {},
        }),
      );
    });

    const card = doc.querySelector('section[aria-label="交差状态卡"]');
    assert.ok(card);
    const txt = card!.textContent ?? "";
    assert.match(txt, /做了什么：/);
    assert.match(txt, /要你判断的：/);
    assert.match(txt, /对下游的影响：/);
    assert.match(txt, /核验拦下 1 条/);

    const retryBtn = Array.from(card!.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("交回自查改（1/2）"),
    );
    assert.ok(retryBtn, "应渲染自查返工按钮");
    await act(async () => {
      retryBtn!.click();
    });
    assert.equal(retryClicks, 1);

    await act(async () => {
      root.unmount();
    });
  });
});
