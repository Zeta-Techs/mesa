import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { PIPELINE_TEMPLATES } from "../src/pipeline-presets.ts";

const INCLUDED = JSON.stringify([
  { id: "doi:1", title: "Solvating magnesium polysulfide", decision: "included", reason: "题目针对可充电 Mg-S" },
  { id: "doi:2", title: "Neighboring system paper", decision: "pending", reason: "相邻体系待确认" },
]);
const SCREENING = `# 筛选
## 验收摘要
1. 回答了什么：完成 Mg-S 检索与筛选。
5. 需要人决定：确认 pending 项；获取付费全文；如需写 Zotero 库须另行明确授权。
## 质量状态
已生成待审。
`;
const TO_FETCH = `1. Paywalled paper — 10.1000/xyz
`;

test("审阅摘要只出示计数和筛选决定，不摊纳入表", async () => {
  const bundle = await build({
    stdin: { contents: `export {createElement,act} from 'react'; export {createRoot} from 'react-dom/client'; export {default as Panel} from './src/components/ScreeningReviewPanel';`, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
    external: ["react", "react-dom/client", "react/jsx-runtime", "@tauri-apps/api/core", "@tauri-apps/plugin-opener"],
  });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  Object.assign(dom.window, { __TAURI_INTERNALS__: { invoke: async (command: string, args: any) => {
    if (command === "list_dir") return [];
    // 台账走整份读通道；预览通道 256 KB 封顶，两百篇带摘要的清单在那边恒是截断的——
    // 曾把截断当「没有 included.json」，待确认整块读不出来（2026-10-17 用户实测）
    if (command === "read_file_preview") return { text: "[", truncated: true, revision: null, readOnlyReason: "文件超过 256 KB，仅预览开头部分，不能保存" };
    if (command !== "read_research_ledger") throw new Error(command);
    if (String(args.path).endsWith("included.json")) return { text: INCLUDED, truncated: false, revision: "j1" };
    if (String(args.path).endsWith("to-fetch.md")) return { text: TO_FETCH, truncated: false, revision: "t1" };
    if (String(args.path).endsWith("screening.md")) return { text: SCREENING, truncated: false, revision: "s1" };
    if (String(args.path).endsWith("included.md")) return { text: "- paper", truncated: false, revision: "m1" };
    throw new Error(String(args.path));
  } } });
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const { createElement: h, act, createRoot, Panel } = mod.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(Panel, { root: "/tree" }, h("p", null, "筛选决定槽"))));
    assert.match(host.textContent!, /纳入 1 · 待确认 1 · 待获取 1 · 共 2 篇/);
    assert.match(host.textContent!, /Neighboring system paper/);
    assert.ok([...host.querySelectorAll("button")].some((b) => b.textContent === "纳入"));
    const excludePicked = [...host.querySelectorAll("button")].find((b) => b.textContent === "排除所选");
    const tools = excludePicked?.parentElement?.querySelector(":scope > .ml-auto");
    assert.ok(tools, "指标表状态和排序跟在排除所选右侧");
    assert.match(tools!.textContent ?? "", /排序/);
    assert.equal(tools!.querySelector("select")?.value, "listed");
    assert.doesNotMatch(host.textContent!, /验收摘要与未决项/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, d] of restore) {
      if (d) Object.defineProperty(globalThis, key, d);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("R42 面板从候选清单展开试筛、题录来源对照与规则影响预览", async () => {
  const bundle = await build({
    stdin: { contents: `export {createElement,act} from 'react'; export {createRoot} from 'react-dom/client'; export {default as Panel} from './src/components/ScreeningReviewPanel';`, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
    external: ["react", "react-dom/client", "react/jsx-runtime", "@tauri-apps/api/core", "@tauri-apps/plugin-opener"],
    define: { "import.meta.env.DEV": "false" },
  });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  const globals = { window: dom.window, document: dom.window.document, navigator: dom.window.navigator, localStorage: dom.window.localStorage, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true };
  const restore = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const records = JSON.stringify([
    { id: "a", title: "High paper", doi: "10.1000/shared", relevance: "high", source: "Journal A", decision: "included", abstract: "Complete abstract" },
    { id: "b", title: "Borderline paper", doi: "10.1000/shared", borderline: true, source: "Journal B", decision: "pending", reason: "对照不明", screeningRule: "对照" },
    { id: "c", title: "Manual exclusion", relevance: "borderline", decision: "excluded", manualDecision: true, reason: "人已定", screeningRule: "对照" },
  ]);
  const calls: string[] = [];
  Object.assign(dom.window, { __TAURI_INTERNALS__: { invoke: async (command: string, args: { path: string; items: unknown[] }) => {
    calls.push(command);
    if (command === "list_dir" || command === "existing_files") return [];
    if (command === "to_fetch_progress_readonly") return args.items.length === 3 ? ["high.pdf", null, null] : [null];
    if (command !== "read_research_ledger") throw new Error(command);
    if (args.path.endsWith("included.json")) return { text: records, truncated: false, revision: "v1" };
    if (args.path.endsWith("to-fetch.md")) return { text: "1. Borderline paper — 10.1000/shared", truncated: false, revision: "v2" };
    throw new Error(args.path);
  } } });
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const { createElement: h, act, createRoot, Panel } = mod.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(Panel, { root: "/candidate", projectRoot: "/project" })));
    const summary = host.querySelector<HTMLElement>('[aria-label="试筛校准与缺口盘点"]')!;
    await act(async () => {
      const details = summary.parentElement as HTMLDetailsElement;
      details.open = true;
      details.dispatchEvent(new dom.window.Event("toggle"));
    });
    const calibration = summary.parentElement!;
    assert.match(calibration.textContent!, /已纳入 1.*待确认 1.*已排除 1/s);
    assert.match(calibration.textContent!, /已有全文 1.*付费墙待获取 1/s);
    await act(async () => calibration.querySelector<HTMLButtonElement>('[aria-label="抽取试筛样本"]')!.click());
    assert.match(calibration.textContent!, /低相关反例 没有可用样本/);
    assert.match(calibration.textContent!, /DOI 10\.1000\/shared.*Journal A.*Journal B/s);
    const input = calibration.querySelector<HTMLInputElement>('[aria-label="拟调整的纳排口径"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, "对照");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    const impact = calibration.querySelector('[aria-label="规则调整影响预览"]')!.textContent!;
    assert.match(impact, /待复查候选 1 条.*Borderline paper/s);
    assert.doesNotMatch(impact, /Manual exclusion/);
    assert.ok(calls.every((name) => !name.startsWith("save_") && name !== "to_fetch_progress"));
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of restore) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("逐篇纳入后那一行原地改显结果，下面的篇目不往上窜", async () => {
  const bundle = await build({
    stdin: { contents: `export {createElement,act} from 'react'; export {createRoot} from 'react-dom/client'; export {default as List} from './src/components/PendingConfirmList';`, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
    external: ["react", "react-dom/client", "react/jsx-runtime", "@tauri-apps/api/core", "@tauri-apps/plugin-opener"],
  });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const pending = JSON.stringify(["Alpha paper", "Beta paper", "Gamma paper"].map((title, i) => (
    { id: `doi:${i}`, title, decision: "pending", reason: "待人判定" }
  )));
  let rev = 0;
  Object.assign(dom.window, { __TAURI_INTERNALS__: { invoke: async (command: string, args: any) => {
    if (command === "list_dir") return [];
    if (command === "journal_metrics_status") return { available: false, journalCount: 0 };
    if (command === "save_research_ledger") return `r${++rev}`;
    if (command !== "read_research_ledger") throw new Error(command);
    if (String(args.path).endsWith("included.json")) return { text: pending, truncated: false, revision: "j1" };
    if (String(args.path).endsWith("to-fetch.md")) return { text: TO_FETCH, truncated: false, revision: "t1" };
    throw new Error(String(args.path));
  } } });
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const { createElement: h, act, createRoot, List } = mod.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  const firstList = () => [...host.querySelector("ul")!.children].map((li) => li.textContent ?? "");
  try {
    await act(async () => root.render(h(List, { projectRoot: "/project" })));
    const before = firstList();
    assert.equal(before.length, 3);
    const beta = host.querySelector("ul")!.children[1]!;
    const include = [...beta.querySelectorAll("button")].find((b) => b.textContent === "纳入")!;
    await act(async () => include.click());
    const after = firstList();
    assert.equal(after.length, 3, "拍过板的那篇还留在原位");
    assert.match(after[0]!, /Alpha paper/);
    assert.match(after[1]!, /Beta paper.*✓ 已纳入.*改为排除/);
    assert.match(after[2]!, /Gamma paper/);
    assert.match(host.textContent!, /待确认 2/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, d] of restore) {
      if (d) Object.defineProperty(globalThis, key, d);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("已纳入里移出一篇，那一行原地写「已移出」，下面的篇目不往上窜", async () => {
  const bundle = await build({
    stdin: { contents: `export {createElement,act} from 'react'; export {createRoot} from 'react-dom/client'; export {default as List} from './src/components/PendingConfirmList';`, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
    external: ["react", "react-dom/client", "react/jsx-runtime", "@tauri-apps/api/core", "@tauri-apps/plugin-opener"],
  });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const pending = JSON.stringify(["Alpha paper", "Beta paper", "Gamma paper"].map((title, i) => (
    { id: `doi:${i}`, title, decision: "included", reason: "纳入（主线）" }
  )));
  let rev = 0;
  Object.assign(dom.window, { __TAURI_INTERNALS__: { invoke: async (command: string, args: any) => {
    if (command === "list_dir") return [];
    if (command === "journal_metrics_status") return { available: false, journalCount: 0 };
    if (command === "save_research_ledger") return `r${++rev}`;
    if (command !== "read_research_ledger") throw new Error(command);
    if (String(args.path).endsWith("included.json")) return { text: pending, truncated: false, revision: "j1" };
    if (String(args.path).endsWith("to-fetch.md")) return { text: TO_FETCH, truncated: false, revision: "t1" };
    throw new Error(String(args.path));
  } } });
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const { createElement: h, act, createRoot, List } = mod.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  const firstList = () => [...host.querySelector("ul")!.children].map((li) => li.textContent ?? "");
  try {
    await act(async () => root.render(h(List, { projectRoot: "/project" })));
    const before = firstList();
    assert.equal(before.length, 3);
    const beta = host.querySelector("ul")!.children[1]!;
    const remove = [...beta.querySelectorAll("button")].find((b) => b.textContent === "移出")!;
    await act(async () => remove.click());
    const after = firstList();
    assert.equal(after.length, 3, "移出的那篇还留在原位");
    assert.match(after[0]!, /Alpha paper/);
    assert.match(after[1]!, /Beta paper.*已移出/);
    assert.match(after[2]!, /Gamma paper/);
    assert.match(host.textContent!, /已纳入 2/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, d] of restore) {
      if (d) Object.defineProperty(globalThis, key, d);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("检索步评审先出待确认与筛选决定，不重复摊 included.md", async () => {
  const bundle = await build({
    stdin: { contents: `export {createElement,act} from 'react'; export {createRoot} from 'react-dom/client'; export {default as Review} from './src/components/WorkspaceReviewView';`, resolveDir: process.cwd(), loader: "tsx" },
    // WorkspaceReviewView 的图里有 monaco/katex 的 css：Node 测试不渲染样式，按空模块吞掉
    loader: { ".css": "empty" },
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
    external: ["react", "react-dom/client", "react/jsx-runtime"],
    plugins: [{ name: "host", setup(b) {
      b.onResolve({ filter: /^\.\.\/store$/ }, () => ({ path: "store", namespace: "stub" }));
      b.onResolve({ filter: /^\.\/ArtifactChecklist$/ }, () => ({ path: "artifacts", namespace: "stub" }));
      b.onResolve({ filter: /^\.\/WatchRunReview$/ }, () => ({ path: "watch", namespace: "stub" }));
      b.onResolve({ filter: /^\.\/OfficePreviewModal$/ }, () => ({ path: "preview", namespace: "stub" }));
      b.onResolve({ filter: /^\.\/ConfirmDialog$/ }, () => ({ path: "confirm", namespace: "stub" }));
      // Vite 专属的 ?worker/?url 导入（monaco/pdfjs 的 worker）：Node 测试里按空资产桩掉
      b.onResolve({ filter: /\?(worker|url|raw)$/ }, () => ({ path: "asset", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
        loader: "js",
        contents: args.path === "asset" ? "export default \"data:text/javascript,\";"
          : args.path === "confirm" ? "export const confirmDialog=async()=>true;"
          : args.path === "store" ? "export const useAppStore=Object.assign(fn=>fn(globalThis.__reviewStore),{getState:()=>globalThis.__reviewStore});export const selectHiddenProfiles=()=>[];"
          : args.path === "artifacts" ? "export const loadArtifactRows=async()=>[];"
          : "export default function Watch(){return null;}",
      }));
    } }],
  });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  class FakeObserver { observe() {} disconnect() {} unobserve() {} takeRecords() { return []; } }
  for (const [key, value] of Object.entries({
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, localStorage: dom.window.localStorage,
    sessionStorage: dom.window.sessionStorage, IS_REACT_ACT_ENVIRONMENT: true,
    IntersectionObserver: FakeObserver,
    // pdfjs 模块初始化即 new DOMMatrix()（SCALE_MATRIX 常量）；JSDOM 没有该 API，测试又不渲染 PDF，空壳够用
    DOMMatrix: class { multiplySelf() { return this; } preMultiplySelf() { return this; } invertSelf() { return this; } translateSelf() { return this; } scaleSelf() { return this; } multiply() { return this; } inverse() { return this; } },
    requestAnimationFrame: (fn: () => void) => { fn(); return 0; },
    cancelAnimationFrame: () => {},
    __reviewStore: { setPage() {}, setSelectProjectReq() {}, setFilePreviewReq() {}, setPendingTerminal() { throw new Error("no run expected"); }, runningScripts: {}, terminalRunInputs: [] },
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const step = PIPELINE_TEMPLATES.flatMap((t) => t.steps).find((s) => s.workspaceName === "lit-search")!;
  const files = [
    { path: "papers/included.json", status: "A", additions: 908, deletions: 0 },
    { path: "papers/screening.md", status: "A", additions: 200, deletions: 0 },
    { path: "scripts/build_outputs.py", status: "A", additions: 40, deletions: 0 },
    { path: "papers/included.md", status: "A", additions: 80, deletions: 0 },
    { path: "papers/to-fetch.md", status: "A", additions: 12, deletions: 0 },
  ];
  Object.assign(dom.window, { __TAURI_INTERNALS__: { invoke: async (command: string, args: any) => {
    if (command === "workspace_diff") return { inWorkspace: true, workspaceId: "w", workspaceName: "lit-search", branch: "ccode/lit-search", reviewOnly: false, baseBranch: "master", mergeBase: "abc", files, totalAdd: 3462, totalDel: 0, worktreePath: "/tree" };
    if (command === "git_status") return { isRepo: true, branch: "ccode/lit-search", ahead: 1, behind: 0, files: [], totalAdd: 0, totalDel: 0 };
    if (command === "workspace_health") return { conflict: false, uncommitted: false, mainDirty: true, mainOffBase: false, readyToMerge: false, worktreeHead: "a".repeat(40), ahead: 1, behind: 0 };
    if (command === "workspace_review_deliverables") return { token: "frozen", workspaceId: "w", projectRoot: "/project", payloadDir: "/frozen", files: [] };
    if (command === "workspace_unmerged_files") return { merging: false, files: [], staleBase: false };
    if (command === "list_workspaces") return [{ id: "w", name: "lit-search", status: "active", repoPath: "/project", worktreePath: "/tree", mergedAt: null }];
    if (command === "read_project_config") return { config: { steps: [step], resources: [], artifactDir: "artifacts" } };
    if (command === "check_citation_health") return { bibFound: false, totalRefs: 0, resolved: 0, missing: [] };
    if (command === "workspace_settings") return { run: [], runMode: "nonconcurrent" };
    if (command === "list_human_task_states" || command === "list_dir") return [];
    if (command === "research_get_acceptance") return null;
    if (command === "research_source") return { root: "/tree", projectId: "p", resultVersion: "v1", revision: "source-v1", warnings: [] };
    if (command === "research_get_run") throw new Error("no run");
    if (command === "workspace_file_diff") return `diff --git a/${args.path} b/${args.path}\n--- a/${args.path}\n+++ b/${args.path}\n@@ -0,0 +1 @@\n+ok\n`;
    if (command === "read_file_preview" || command === "read_research_ledger") {
      const path = String(args.path);
      if (path.endsWith("included.json")) return { text: INCLUDED, truncated: false, revision: "j1" };
      if (path.endsWith("to-fetch.md")) return { text: TO_FETCH, truncated: false, revision: "t1" };
      if (path.endsWith("screening.md")) return { text: SCREENING, truncated: false, revision: "s1" };
      if (path.endsWith("included.md")) return { text: "- paper", truncated: false, revision: "m1" };
      return { text: "", truncated: false, revision: "x" };
    }
    throw new Error(command);
  } } });
  const module = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
  const { createElement: h, act, createRoot, Review } = module.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(Review, { worktreePath: "/tree", onClose() {} })));
    assert.match(host.textContent!, /清单/);
    assert.match(host.textContent!, /过程/);
    assert.match(host.textContent!, /文件/);
    assert.match(host.textContent!, /papers\/included\.md/);
    assert.doesNotMatch(host.textContent!, /给精读留一句/);
    const listTab = [...host.querySelectorAll("button")].find((b) => b.textContent === "清单");
    assert.ok(listTab);
    await act(async () => listTab!.click());
    assert.match(host.textContent!, /Neighboring system paper/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, d] of restore) {
      if (d) Object.defineProperty(globalThis, key, d);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("已纳入一长串只先列前 20 篇，点「展开其余」才全列；只多几篇不折", async () => {
  const bundle = await build({
    stdin: { contents: `export {createElement,act} from 'react'; export {createRoot} from 'react-dom/client'; export {default as List} from './src/components/PendingConfirmList';`, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
    external: ["react", "react-dom/client", "react/jsx-runtime", "@tauri-apps/api/core", "@tauri-apps/plugin-opener"],
  });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  let count = 30;
  Object.assign(dom.window, { __TAURI_INTERNALS__: { invoke: async (command: string, args: any) => {
    if (command === "list_dir") return [];
    if (command === "journal_metrics_status") return { available: false, journalCount: 0 };
    if (command !== "read_research_ledger") throw new Error(command);
    if (String(args.path).endsWith("included.json")) {
      const rows = Array.from({ length: count }, (_, i) => ({ id: `doi:${i}`, title: `Paper ${i}`, decision: "included", reason: "相关" }));
      return { text: JSON.stringify(rows), truncated: false, revision: `j${count}` };
    }
    if (String(args.path).endsWith("to-fetch.md")) return { text: TO_FETCH, truncated: false, revision: "t1" };
    throw new Error(String(args.path));
  } } });
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const { createElement: h, act, createRoot, List } = mod.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  const rows = () => host.querySelector("ul")!.children.length;
  const toggle = () => [...host.querySelectorAll("button")].find((b) => /展开其余|收起，只看前/.test(b.textContent ?? ""));
  try {
    await act(async () => root.render(h(List, { projectRoot: "/project" })));
    assert.match(host.textContent!, /已纳入 30/);
    assert.equal(rows(), 20);
    assert.equal(toggle()?.textContent, "展开其余 10 篇");
    await act(async () => toggle()!.click());
    assert.equal(rows(), 30);
    assert.equal(toggle()?.textContent, "收起，只看前 20 篇");
    await act(async () => root.unmount());
    count = 24;
    const again = createRoot(host);
    await act(async () => again.render(h(List, { projectRoot: "/project2" })));
    assert.equal(rows(), 24);
    assert.equal(toggle(), undefined);
    await act(async () => again.unmount());
  } finally {
    dom.window.close();
    for (const [key, d] of restore) {
      if (d) Object.defineProperty(globalThis, key, d);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("评审面板里移出 / 恢复：清单不重装，影响因子排序、展开的已排除都还在，行原地写结果", async () => {
  const bundle = await build({
    stdin: { contents: `export {createElement,act} from 'react'; export {createRoot} from 'react-dom/client'; export {default as Panel} from './src/components/ScreeningReviewPanel';`, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
    external: ["react", "react-dom/client", "react/jsx-runtime", "@tauri-apps/api/core", "@tauri-apps/plugin-opener"],
  });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  let json = JSON.stringify([
    { id: "doi:a", title: "Alpha paper", decision: "included", reason: "纳入（主线）", source: "J A" },
    { id: "doi:b", title: "Beta paper", decision: "included", reason: "纳入（主线）", source: "J B" },
    { id: "doi:c", title: "Gamma paper", decision: "included", reason: "纳入（主线）", source: "J C" },
    { id: "doi:x", title: "Xi paper", decision: "excluded", reason: "排除：主题无关", source: "J X" },
    { id: "doi:y", title: "Ypsilon paper", decision: "excluded", reason: "排除：主题无关", source: "J Y" },
  ]);
  const ifs: Record<string, string> = { "J A": "3", "J B": "9", "J C": "6", "J X": "1", "J Y": "2" };
  let rev = 0;
  Object.assign(dom.window, { __TAURI_INTERNALS__: { invoke: async (command: string, args: any) => {
    if (command === "list_dir") return [];
    if (command === "journal_metrics_status") return { available: true, journalCount: 5 };
    if (command === "check_journal_metrics_update") return { upstreamUpdatedAt: null, hasUpdate: false };
    if (command === "lookup_journal_metrics") return (args.items ?? args.queries ?? args.names ?? []).map((q: any) => {
      const name = typeof q === "string" ? q : (q.source ?? q.name ?? q.journal ?? "");
      return ifs[name] ? { impactFactor: ifs[name], quartile: null, top: false } : null;
    });
    if (command === "save_research_ledger") {
      if (String(args.path ?? args.rel ?? "").endsWith("included.json") || String(args.text ?? "").trim().startsWith("[")) json = args.text;
      return `r${++rev}`;
    }
    if (command !== "read_research_ledger") return null;
    if (String(args.path).endsWith("included.json")) return { text: json, truncated: false, revision: `j${rev}` };
    if (String(args.path).endsWith("to-fetch.md")) return { text: TO_FETCH, truncated: false, revision: "t1" };
    throw new Error(String(args.path));
  } } });
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const { createElement: h, act, createRoot, Panel } = mod.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  const lists = () => [...host.querySelectorAll("ul")].map((ul) => [...ul.children].map((li) => li.textContent ?? ""));
  try {
    await act(async () => root.render(h(Panel, { root: "/tree", projectRoot: "/project", pane: "list" })));
    const select = host.querySelector("select") as HTMLSelectElement | null;
    assert.ok(select, "有排序下拉");
    {
      await act(async () => {
        select!.value = "if-desc";
        select!.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      });
    }
    const excludedToggle = [...host.querySelectorAll("button")].find((b) => /展开已排除/.test(b.textContent ?? ""))!;
    await act(async () => excludedToggle.click());
    const before = lists();
    const includedBefore = before[0]!;
    assert.equal(includedBefore.length, 3);
    // 移出第二行
    const second = host.querySelectorAll("ul")[0]!.children[1]!;
    const remove = [...second.querySelectorAll("button")].find((b) => b.textContent === "移出")!;
    await act(async () => remove.click());
    await act(async () => {});
    const afterRemove = lists();
    assert.equal(afterRemove[0]!.length, 3, "清单没被重装：移出的那篇还在原位");
    assert.match(afterRemove[0]![1]!, /已移出/);
    assert.deepEqual(afterRemove[0]!.map((t) => t.replace(/已移出.*/, "").slice(0, 12)), includedBefore.map((t) => t.slice(0, 12)), "顺序不变");
    assert.equal((host.querySelector("select") as HTMLSelectElement).value, "if-desc", "排序还在");
    assert.ok([...host.querySelectorAll("button")].some((b) => /收起已排除/.test(b.textContent ?? "")), "已排除还展开着");
    // 在已排除里恢复一篇
    const excludedList = host.querySelectorAll("ul")[host.querySelectorAll("ul").length - 1]!;
    const firstExcluded = [...excludedList.children].find((li) => /Xi paper/.test(li.textContent ?? ""))!;
    const restoreBtn = [...firstExcluded.querySelectorAll("button")].find((b) => b.textContent === "恢复为待确认")!;
    await act(async () => restoreBtn.click());
    await act(async () => {});
    const lastList = [...host.querySelectorAll("ul")].at(-1)!;
    assert.ok([...lastList.children].some((li) => /Xi paper.*已恢复为待确认/.test(li.textContent ?? "")), "恢复的那篇原地写结果");
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, d] of restore) {
      if (d) Object.defineProperty(globalThis, key, d);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
