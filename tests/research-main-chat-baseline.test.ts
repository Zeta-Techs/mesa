/**
 * R0 基线与目标验收测试（T01，对应 docs/design-research-main-chat.md §09–§12 及附录，验收 A01）：
 * 1. F1 / F3 临时目录夹具自检（钉死 312=96+204+12、88 全文 / 8 缺全文、1 份待审报告，以及 F3 同名步骤与四态哈希隔离）；
 * 2. 现状基线用例（必须全部通过，每条标明在 T02 / T04 / T05 哪个任务后改变，或保持不变）；
 * 3. 目标行为用例（A02、A05、A06、A07 含拖放仲裁、A08、A09、A10、A11 可自动化部分，先以 node:test todo 挂载真实断言，
 *    对应任务落地后直接移除 todo 转为必过门禁）。
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { buildAppInboxItems } from "../src/inbox-aggregate.ts";
import { isSignoffInboxItem, resolveLedgerReadRoots, resolveLedgerWriteRoot, signoffInboxCount } from "../src/research-signoff.ts";
import { parseIncludedRecords } from "../src/screening-review.ts";
import { missingToFetchCount, readToFetchSkipped, stepDataRoots } from "../src/step-flow.ts";
import { createF1ReviewFixture, createF3WorkspacesFixture, hashLedgerFiles, sha256File, type F3WorkspaceStateKey } from "./research-main-chat-fixtures.ts";

const TAURI_STUB = `
  export async function invoke(cmd, args = {}) {
    if (typeof globalThis.__rmcInvoke === "function") {
      const res = await globalThis.__rmcInvoke(cmd, args);
      if (res !== undefined && res !== null) return res;
    }
    return cmd === "home_dir" ? "/Users/u" : /exist|list|files|refs|paths|search/i.test(cmd) ? [] : null;
  }
  export function convertFileSrc(s) { return s; }
  export async function openPath(p) { globalThis.__rmcExternalCalls?.push({ fn: "openPath", target: p }); }
  export async function openUrl(u) { globalThis.__rmcExternalCalls?.push({ fn: "openUrl", target: u }); }
  export async function revealItemInDir(p) { globalThis.__rmcExternalCalls?.push({ fn: "revealItemInDir", target: p }); }
  export async function listen() { return () => {}; }
  export async function emitTo() {}
  const regDrop = async (cb) => { globalThis.__rmcDragDropListeners?.add(cb); return () => globalThis.__rmcDragDropListeners?.delete(cb); };
  export function getCurrentWindow() { return { listen: async () => () => {}, onFocusChanged: async () => () => {} }; }
  export async function currentMonitor() { return null; }
  export function getCurrentWebview() { return { onDragDropEvent: regDrop }; }
  export function getCurrentWebviewWindow() { return { label: "main", listen: async () => () => {}, onFocusChanged: async () => () => {}, onDragDropEvent: regDrop }; }
  export class Channel { constructor() { this.onmessage = () => {}; } }
  export class LogicalPosition { constructor(x, y) { this.x = x; this.y = y; } }
  export class LogicalSize { constructor(width, height) { this.width = width; this.height = height; } }
  export const Menu = { new: async () => ({ popup: async () => {} }) };
  export async function readText() { return ""; }
  export async function writeText() {}
  export async function open() { return null; }
  export async function save() { return null; }
  export async function message() {}
  export async function ask() { return false; }
  export async function confirm() { return false; }
  export async function exit() {}
  export async function relaunch() {}
  export function getVersion() { return Promise.resolve("0.2.3"); }
  export const platform = () => (process.platform === "win32" ? "windows" : "macos");
  export async function check() { return null; }
  export async function isPermissionGranted() { return true; }
  export async function requestPermission() { return "granted"; }
  export async function onAction() { return { unregister: async () => {} }; }
  export async function registerActionTypes() {}
`;

const compiledBundle = await build({
  stdin: {
    contents: `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { useAppStore } from "./src/store";
      export { openProjectMain } from "./src/quick-chat-launch";
      export { missingToFetchWithFiles, searchCountLineWithFiles } from "./src/research-report-load";
      export { default as RightPaneResearchSignoff } from "./src/components/RightPaneResearchSignoff";
      export { default as PendingConfirmList } from "./src/components/PendingConfirmList";
      export { default as StepFlow } from "./src/components/StepFlow";
      export { default as ChatSurface } from "./src/components/ChatSurface";
    `,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  define: { "import.meta.env.DEV": "false" },
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  logLevel: "silent",
  plugins: [
    {
      name: "rmc-test-boundaries",
      setup(b) {
        b.onResolve({ filter: /\.svg\?raw$/ }, (a) => ({ path: a.path, namespace: "svgraw" }));
        b.onLoad({ filter: /.*/, namespace: "svgraw" }, () => ({
          loader: "js",
          contents: `export default '<svg viewBox="0 0 16 16"></svg>';`,
        }));
        b.onResolve({ filter: /\?(worker|url|raw)$/ }, (a) => ({ path: a.path, namespace: "asseturl" }));
        b.onLoad({ filter: /.*/, namespace: "asseturl" }, () => ({
          loader: "js",
          // pdfjs 校验 workerSrc 必须是惰性 data: URL 字符串（见 product-decisions.md「UI 组件测试打包口径」）
          contents: `export default "data:text/javascript,";`,
        }));
        b.onResolve({ filter: /\/ConfirmDialog$/ }, (a) => ({ path: a.path, namespace: "confirmdlg" }));
        b.onLoad({ filter: /.*/, namespace: "confirmdlg" }, () => ({
          loader: "js",
          contents: `
            export const confirmDialog = async () => true;
            export const alertDialog = async () => {};
            export const confirmDialogOpen = () => false;
            export const ConfirmDialogHost = () => null;
          `,
        }));
        b.onResolve({ filter: /^@tauri-apps\// }, (a) => ({ path: a.path, namespace: "tauri" }));
        b.onLoad({ filter: /.*/, namespace: "tauri" }, () => ({ loader: "js", contents: TAURI_STUB }));
      },
    },
  ],
});

const nodeReq = createRequire(import.meta.url);
const bundleSource = compiledBundle.outputFiles[0]!.text;

type DragDropPayload =
  | { type: "enter" | "over"; position: { x: number; y: number }; paths: string[] }
  | { type: "drop"; position: { x: number; y: number }; paths: string[] }
  | { type: "leave" };

function mountUiHarness(invokeImpl: (cmd: string, args: Record<string, unknown>) => Promise<unknown> | unknown) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const w = dom.window;
  const g = globalThis as Record<string, unknown>;
  const saved: Array<[string, PropertyDescriptor | undefined]> = [];
  const dragDropListeners = new Set<(event: { payload: DragDropPayload }) => void>();
  const externalCalls: Array<{ fn: string; target: string }> = [];

  class StubDOMMatrix {
    multiplySelf() { return this; }
    preMultiplySelf() { return this; }
    invertSelf() { return this; }
    translateSelf() { return this; }
    scaleSelf() { return this; }
    multiply() { return this; }
    inverse() { return this; }
  }

  const bindings: Record<string, unknown> = {
    window: w, document: w.document, navigator: w.navigator, HTMLElement: w.HTMLElement,
    HTMLButtonElement: w.HTMLButtonElement, HTMLTextAreaElement: w.HTMLTextAreaElement,
    HTMLInputElement: w.HTMLInputElement, HTMLSelectElement: w.HTMLSelectElement,
    Node: w.Node, Element: w.Element, DOMParser: w.DOMParser, MutationObserver: w.MutationObserver,
    Event: w.Event, KeyboardEvent: w.KeyboardEvent, MouseEvent: w.MouseEvent, CustomEvent: w.CustomEvent,
    localStorage: w.localStorage, sessionStorage: w.sessionStorage,
    getComputedStyle: w.getComputedStyle.bind(w),
    requestAnimationFrame: (cb: FrameRequestCallback) => Number(setTimeout(() => cb(Date.now()), 0)),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    DOMMatrix: StubDOMMatrix, IS_REACT_ACT_ENVIRONMENT: true,
    __rmcInvoke: async (cmd: string, args: Record<string, unknown> = {}) => await invokeImpl(cmd, args),
    __rmcDragDropListeners: dragDropListeners, __rmcExternalCalls: externalCalls,
  };
  for (const [k, v] of Object.entries(bindings)) {
    saved.push([k, Object.getOwnPropertyDescriptor(g, k)]);
    Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
  }
  const NoopObserver = class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } };
  (w as unknown as Record<string, unknown>).ResizeObserver = g.ResizeObserver = NoopObserver;
  (w as unknown as Record<string, unknown>).IntersectionObserver = g.IntersectionObserver = NoopObserver;
  (w as unknown as Record<string, unknown>).DOMMatrix = StubDOMMatrix;
  (w as unknown as Record<string, unknown>).matchMedia = g.matchMedia = () => ({
    matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  });
  w.Element.prototype.scrollTo = () => {};
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.HTMLElement.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, toJSON() {} }) as DOMRect;

  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundleSource)(nodeReq, mod, mod.exports);
  const host = w.document.getElementById("root")!;
  const root = mod.exports.createRoot(host);

  async function flush(turns = 3): Promise<void> {
    for (let i = 0; i < turns; i += 1) {
      await mod.exports.act(async () => {
        await Promise.resolve();
      });
    }
  }

  return {
    w,
    host,
    root,
    flush,
    dragDropListeners,
    externalCalls,
    createElement: mod.exports.createElement as typeof import("react").createElement,
    act: mod.exports.act as typeof import("react").act,
    useAppStore: mod.exports.useAppStore as typeof import("../src/store.ts").useAppStore,
    openProjectMain: mod.exports.openProjectMain as typeof import("../src/quick-chat-launch.ts").openProjectMain,
    missingToFetchWithFiles: mod.exports
      .missingToFetchWithFiles as typeof import("../src/research-report-load.ts").missingToFetchWithFiles,
    searchCountLineWithFiles: mod.exports
      .searchCountLineWithFiles as typeof import("../src/research-report-load.ts").searchCountLineWithFiles,
    RightPaneResearchSignoff: mod.exports.RightPaneResearchSignoff,
    PendingConfirmList: mod.exports.PendingConfirmList,
    StepFlow: mod.exports.StepFlow,
    ChatSurface: mod.exports.ChatSurface,
    setInvoke(next: (cmd: string, args: Record<string, unknown>) => Promise<unknown> | unknown) {
      g.__rmcInvoke = async (cmd: string, args: Record<string, unknown> = {}) => await next(cmd, args);
    },
    emitDragDrop(payload: DragDropPayload) {
      for (const listener of [...dragDropListeners]) {
        listener({ payload });
      }
    },
    async cleanup() {
      await mod.exports.act(async () => root.unmount());
      for (const [k, desc] of saved) {
        if (desc) Object.defineProperty(g, k, desc);
        else Reflect.deleteProperty(g, k);
      }
      dom.window.close();
    },
  };
}

// ============================================================================
// 一、A01 测试数据构造器自检（F1 / F3）
// ============================================================================

test("A01 数据基线：F1 综述夹具严格对齐 §11（312=96+204+12、88 全文 / 8 缺全文、1 份待审报告且无额外待办）", async () => {
  const f1 = createF1ReviewFixture();
  const stub = f1.createTauriInvokeStub();
  const ui = mountUiHarness(stub.invoke);
  try {
    const jsonText = readFileSync(join(f1.searchWorktreePath, "papers", "included.json"), "utf8");
    const rows = parseIncludedRecords(jsonText);
    assert.equal(rows.length, 312);
    assert.equal(rows.filter((r) => r.decision === "included").length, 96);
    assert.equal(rows.filter((r) => r.decision === "excluded").length, 204);
    const pending = rows.filter((r) => r.decision === "pending");
    assert.equal(pending.length, 12);
    assert.equal(
      pending.filter((r) => r.reason.includes("没有报告恒电流测试时长")).length,
      4,
    );

    const parts = await ui.searchCountLineWithFiles(f1.projectRoot, jsonText);
    assert.deepEqual(parts, ["纳入 96 篇（综述 12）", "待确认 12", "已有全文 88", "缺全文 8"]);

    const inbox = buildAppInboxItems({
      snapshot: {
        projects: [{ path: f1.projectRoot, name: f1.project.name }],
        workspaces: [f1.searchWorkspace],
        health: { [f1.searchWorkspace.id]: { readyToMerge: true, conflict: false, staleBase: false } },
        artifactReady: [],
        schedules: [],
        helpRequests: [],
      },
      terminalRunInputs: [],
      sessions: [f1.mainSession],
      liveTail: {},
      helpDismissed: {},
      skillAdaptJobs: {},
      profileIssues: {},
      profiles: [],
      depCheck: null,
      isWindows: f1.isWindows,
    });
    assert.equal(inbox.length, 1, "除 1 份待审检索报告外无额外待办");
    assert.equal(inbox[0]?.key, `ready:${f1.searchWorkspace.id}`);
    assert.equal(isSignoffInboxItem(inbox[0]!), true);
    assert.equal(signoffInboxCount(inbox), 1);
  } finally {
    await ui.cleanup();
    f1.cleanup();
  }
});

test("A01 数据基线：F3 工作区夹具构造同名「文献检索」步、项目 A 四种状态独立题录与初始哈希、中文空格路径变体", () => {
  const f3 = createF3WorkspacesFixture();
  try {
    assert.equal(f3.projectA.configRead.config.steps[0]?.name, "文献检索");
    assert.equal(f3.projectB.configRead.config.steps[0]?.name, "文献检索");
    assert.match(f3.projectA.root, /项目 A 碱性电解水 综述/);

    const allSeeds = [
      f3.projectA.rootCorpus,
      f3.projectA.cases.activeUnmerged.corpus,
      f3.projectA.cases.savedKeepCopy.corpus,
      f3.projectA.cases.savedArchived.corpus,
      f3.projectA.cases.archivedUnadopted.corpus,
      f3.projectB.rootCorpus,
      f3.projectB.activeCorpus,
    ];
    const jsonHashes = new Set(allSeeds.map((s) => s.initialHashes["papers/included.json"]));
    const fetchHashes = new Set(allSeeds.map((s) => s.initialHashes["papers/to-fetch.md"]));
    assert.equal(jsonHashes.size, 7, "项目 A 根与四态副本、项目 B 根与活跃副本的 included.json 哈希必须两两不同");
    assert.equal(fetchHashes.size, 7, "7 处 to-fetch.md 哈希必须两两不同");
  } finally {
    f3.cleanup();
  }
});

// ============================================================================
// 二、现状基线用例（必须全部通过，每条标明在哪个任务后改变）
// ============================================================================

test("【现状 · T04 后改变】右栏「待确认文献 / 待获取全文」按钮当前会设置 stepListOpenReq 并切到 workspaces 页", async () => {
  const f1 = createF1ReviewFixture();
  const stub = f1.createTauriInvokeStub();
  const ui = mountUiHarness(stub.invoke);
  try {
    ui.useAppStore.setState({
      page: "terminals",
      stepListOpenReq: null,
      selectProjectReq: null,
      projectFocusReq: null,
    });

    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.RightPaneResearchSignoff, {
          projectRoot: f1.projectRoot,
          activeCwd: f1.searchWorktreePath,
          active: true,
        }),
      );
    });
    await ui.flush();

    const tasksTab = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("任务与清单"),
    )!;
    await ui.act(async () => tasksTab.click());

    const pendingBtn = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("待确认文献"),
    )!;
    await ui.act(async () => pendingBtn.click());

    const afterPending = ui.useAppStore.getState();
    assert.equal(afterPending.page, "workspaces");
    assert.equal(afterPending.selectProjectReq, f1.projectRoot);
    assert.equal(afterPending.stepListOpenReq?.projectRoot, f1.projectRoot);
    assert.equal(afterPending.stepListOpenReq?.stepName, "文献检索与筛选");
    assert.equal(afterPending.stepListOpenReq?.list, "pending");
    assert.equal(afterPending.projectFocusReq?.focus, "step");
    assert.equal(afterPending.projectFocusReq?.stepIndex, 0);

    ui.useAppStore.setState({ page: "terminals", stepListOpenReq: null });
    const paywallBtn = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("待获取全文"),
    )!;
    await ui.act(async () => paywallBtn.click());

    const afterPaywall = ui.useAppStore.getState();
    assert.equal(afterPaywall.page, "workspaces");
    assert.equal(afterPaywall.stepListOpenReq?.list, "paywall");
    assert.equal(afterPaywall.stepListOpenReq?.stepName, "文献检索与筛选");
  } finally {
    await ui.cleanup();
    f1.cleanup();
  }
});

test("【现状 · T05 后改变】同一份 F1 待获取清单在三套口径下数字不一（右栏 11 / StepFlow 9 / 含文件探测 8），且右栏读选中步工作区而非检索步", async () => {
  const f1 = createF1ReviewFixture();
  const stub = f1.createTauriInvokeStub();
  const ui = mountUiHarness(stub.invoke);
  try {
    // 1. 当前聚焦在检索步副本时：三套口径对同一份 F1 to-fetch.md 算出三个不同数字
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.RightPaneResearchSignoff, {
          projectRoot: f1.projectRoot,
          activeCwd: f1.searchWorktreePath,
          active: true,
        }),
      );
    });
    await ui.flush();

    const tasksTab = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("任务与清单"),
    )!;
    await ui.act(async () => tasksTab.click());

    const paywallBtnText =
      [...ui.host.querySelectorAll("button")]
        .map((b) => (b.textContent ?? "").trim())
        .find((t) => t.startsWith("待获取全文")) ?? "";

    // 口径 1：右栏 parseSimpleToFetch 只认 `✓`，不认 `[已补]`、不停在 `---`、不看 papers/、不扣仅摘要 → 11
    assert.equal(paywallBtnText, "待获取全文 · 还缺 11 篇");
    // 口径 2：StepFlow 纯文本 missingToFetchCount（未做 papers/ 文件探测）认 `✓` 与 `[已补]` 并停在 `---` → 9
    assert.equal(missingToFetchCount(f1.toFetchText, {}), 9);
    // 口径 3：missingToFetchWithFiles 结合 to_fetch_progress 对照项目根 papers/f1-inc-088.pdf → 真实缺全文 8
    assert.equal(await ui.missingToFetchWithFiles(f1.projectRoot, f1.toFetchText), 8);

    // 2. 右栏切到非检索步（如「文献精读与笔记」）时，loadToFetchLedger 改读该选中步工作区，丢失未合入检索步的 to-fetch.md
    const notesStepBtn = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("文献精读与笔记"),
    )!;
    await ui.act(async () => notesStepBtn.click());
    await ui.flush();

    assert.match(ui.host.textContent ?? "", /暂无待获取全文条目/);
    const afterSwitchBtnText =
      [...ui.host.querySelectorAll("button")]
        .map((b) => (b.textContent ?? "").trim())
        .find((t) => t.startsWith("待获取全文")) ?? "";
    assert.equal(afterSwitchBtnText, "待获取全文", "选中精读步后右栏读不到检索步副本，缺全文篇数直接消失");
  } finally {
    await ui.cleanup();
    f1.cleanup();
  }
});

test("【现状 · T02 后改变】openProjectMain 在 run_list 失败或会话列表尚未扫描完时均新建空白主对话，且连点会发出多次请求", async () => {
  const f1 = createF1ReviewFixture();
  const stub = f1.createTauriInvokeStub();
  const ui = mountUiHarness(stub.invoke);
  try {
    // 1. run_list 失败被 .catch(() => []) 吞掉，直接新建空白主对话
    ui.useAppStore.setState({
      page: "workspaces",
      terminalRunInputs: [],
      sessions: [f1.mainSession],
      pendingTerminal: null,
    });
    ui.setInvoke(async (cmd, args) => {
      if (cmd === "run_list") throw new Error("数据库繁忙");
      return stub.invoke(cmd, args);
    });
    await ui.openProjectMain(f1.project);
    const pendingOnErr = ui.useAppStore.getState().pendingTerminal;
    assert.ok(pendingOnErr, "现状下 run_list 报错仍会写入 pendingTerminal 新建空白主对话");
    assert.equal(pendingOnErr?.autoStart, false);
    assert.equal(pendingOnErr?.resumeSessionId, undefined);

    // 2. 冷启动会话列表尚未扫描完（sessions 为空），即使 run_list 返回原主会话也会新建空白主对话
    ui.useAppStore.setState({
      page: "workspaces",
      terminalRunInputs: [],
      sessions: [],
      sessionsLoading: true,
      pendingTerminal: null,
    });
    ui.setInvoke(stub.invoke);
    await ui.openProjectMain(f1.project);
    const pendingBeforeScan = ui.useAppStore.getState().pendingTerminal;
    assert.ok(pendingBeforeScan, "现状下 sessions 未扫完会直接新建空白主对话");
    assert.equal(pendingBeforeScan?.resumeSessionId, undefined);

    // 3. 连点三次项目名：在标签尚未落进 terminalRunInputs 时并发发出 3 次 run_list 请求与 3 次 setPendingTerminal
    let runListCalls = 0;
    let pendingCount = 0;
    let releaseRunList!: () => void;
    const gate = new Promise<void>((r) => {
      releaseRunList = r;
    });
    ui.useAppStore.setState({
      page: "workspaces",
      terminalRunInputs: [],
      sessions: [],
      pendingTerminal: null,
    });
    const unsub = ui.useAppStore.subscribe((state, prev) => {
      if (state.pendingTerminal && state.pendingTerminal !== prev.pendingTerminal) {
        pendingCount += 1;
      }
    });
    ui.setInvoke(async (cmd, args) => {
      if (cmd === "run_list") {
        runListCalls += 1;
        await gate;
        return structuredClone(f1.runs);
      }
      return stub.invoke(cmd, args);
    });

    const clicks = Promise.all([
      ui.openProjectMain(f1.project),
      ui.openProjectMain(f1.project),
      ui.openProjectMain(f1.project),
    ]);
    releaseRunList();
    await clicks;
    unsub();

    assert.equal(runListCalls, 3, "现状下尚未合并并发点击，三次连点发出 3 次 run_list");
    assert.equal(pendingCount, 3, "三次连点重复触发 3 次新建主对话请求");
  } finally {
    await ui.cleanup();
    f1.cleanup();
  }
});

test("【现状 · T05 后改变】StepFlow 待获取全文大窗点「跳过」只写 localStorage，不写进 papers/to-fetch.md", async () => {
  const f1 = createF1ReviewFixture();
  const stub = f1.createTauriInvokeStub();
  const ui = mountUiHarness(stub.invoke);
  try {
    const toFetchAbs = join(f1.searchWorktreePath, "papers", "to-fetch.md");
    const hashBefore = sha256File(toFetchAbs);

    ui.useAppStore.setState({
      page: "workspaces",
      selectProjectReq: null,
      projectFocusReq: null,
      stepListOpenReq: {
        projectRoot: f1.projectRoot,
        stepName: f1.steps[0]!.name,
        list: "paywall",
        token: 1,
      },
    });

    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.StepFlow, {
          projectPath: f1.projectRoot,
          step: f1.steps[0]!,
          ws: f1.searchWorkspace,
          runStatus: "pending",
          hasDraft: false,
          draft: { relPath: ".ccode/drafts/lit-search.md", exists: false, text: null },
          onSeed() {},
          onStart() {},
        }),
      );
    });
    await ui.flush(6);

    const skipButtons = [...ui.w.document.body.querySelectorAll("button")].filter(
      (b) => (b.textContent ?? "").trim() === "跳过",
    );
    assert.ok(skipButtons.length >= 8, `待获取全文大窗应渲染至少 8 个「跳过」按钮，实际 ${skipButtons.length}`);

    stub.calls.length = 0;
    await ui.act(async () => skipButtons[0]!.click());
    await ui.flush(2);

    // 1. localStorage 写入了 ccode.toFetchSkipped.v1:<projectRoot>
    const skipped = readToFetchSkipped(f1.projectRoot);
    assert.equal(skipped.has("doi:10.1000/f1-inc-089"), true);

    // 2. 未触发任何后端台账写命令，盘上 papers/to-fetch.md 哈希原封未动且不含 [仅摘要]
    const writeCalls = stub.calls.filter((c) =>
      ["save_research_ledger", "drop_fetch_line", "write_file"].includes(c.cmd),
    );
    assert.deepEqual(writeCalls, []);
    assert.equal(sha256File(toFetchAbs), hashBefore);
    assert.doesNotMatch(readFileSync(toFetchAbs, "utf8"), /\[仅摘要\]/);
  } finally {
    await ui.cleanup();
    f1.cleanup();
  }
});

test("【现状 · T05 后不变】resolveLedgerReadRoots / resolveLedgerWriteRoot 在 F3 四种工作区状态与路径变体下的读写根保持严格隔离", () => {
  const f3 = createF3WorkspacesFixture();
  try {
    const rootA = f3.projectA.root;
    const stateKeys: F3WorkspaceStateKey[] = [
      "activeUnmerged",
      "savedKeepCopy",
      "savedArchived",
      "archivedUnadopted",
    ];
    for (const key of stateKeys) {
      const c = f3.projectA.cases[key];
      const ws = c.workspace;
      const writeRoot = resolveLedgerWriteRoot({
        projectRoot: rootA,
        dataWsPath: ws.worktreePath,
        saved: false,
        workspaceStatus: ws.status,
        mergedAt: ws.mergedAt,
      });
      const readRoots = resolveLedgerReadRoots({
        projectRoot: rootA,
        dataWsPath: ws.worktreePath,
        saved: false,
        workspaceStatus: ws.status,
        mergedAt: ws.mergedAt,
        isWindows: process.platform === "win32",
      });
      assert.equal(writeRoot, c.expectedWriteRoot, `${c.label} 写根不符合 R12 规则`);
      assert.deepEqual(readRoots, c.expectedReadRoots, `${c.label} 读源顺序不符合 R12 规则`);
    }

    // stepDataRoots 对已合并保留副本同样不回落旧副本
    const savedKeep = f3.projectA.cases.savedKeepCopy.workspace;
    assert.deepEqual(stepDataRoots(savedKeep, "review", rootA), [rootA]);

    // 真实临时目录的盘符大小写翻转与正反斜杠变体（Windows 本机直接验真盘符翻转）
    if (f3.pathVariants.realFlippedDriveRoot) {
      assert.deepEqual(
        resolveLedgerReadRoots({
          projectRoot: rootA,
          dataWsPath: f3.pathVariants.realFlippedDriveRoot.replace(/\\/g, "/"),
          saved: false,
          workspaceStatus: "active",
          mergedAt: null,
          isWindows: true,
        }),
        [rootA],
        "同一项目根仅盘符大小写与斜杠方向不同时应折叠去重为单一根",
      );
    }

    // 显式 Windows 样本（中文 + 空格 + 盘符大小写差异 + 跨盘步骤工作区，三平台 CI 同口径）
    const win = f3.pathVariants.windowsSamples;
    assert.deepEqual(
      resolveLedgerReadRoots({
        projectRoot: win.upperDriveRoot,
        dataWsPath: win.lowerDriveSlashSameRoot,
        saved: false,
        workspaceStatus: "active",
        mergedAt: null,
        isWindows: true,
      }),
      [win.upperDriveRoot],
    );
    assert.equal(
      resolveLedgerWriteRoot({
        projectRoot: win.upperDriveRoot,
        dataWsPath: win.lowerDriveChildWorktree,
        saved: false,
        workspaceStatus: "active",
        mergedAt: null,
      }),
      win.lowerDriveChildWorktree,
    );
    assert.deepEqual(
      resolveLedgerReadRoots({
        projectRoot: win.upperDriveRoot,
        dataWsPath: win.crossDriveWorktree,
        saved: false,
        workspaceStatus: "active",
        mergedAt: null,
        isWindows: true,
      }),
      [win.crossDriveWorktree, win.upperDriveRoot],
      "活跃未合入的跨盘工作区（D:\\ → C:\\）必须优先读跨盘副本再回退项目根",
    );
    assert.equal(
      resolveLedgerWriteRoot({
        projectRoot: win.upperDriveRoot,
        dataWsPath: win.crossDriveWorktree,
        saved: true,
        workspaceStatus: "active",
        mergedAt: "2026-12-14T12:00:00Z",
      }),
      win.upperDriveRoot,
      "跨盘工作区一旦保存合入后，写根必须切回项目根",
    );
  } finally {
    f3.cleanup();
  }
});

// ============================================================================
// 三、目标行为用例（先标 todo，挂载真实目标断言；T02–T05 完成后逐条去掉 todo 转为必过）
// ============================================================================

test(
  "【目标 · A02】冷启动会话列表延迟时连续点项目名三次：只恢复原主会话一次且不建空白主对话；run_list 失败提供重试不误建空会话",
  { todo: "待 T02 实现 openProjectMain 扫描等待、并发合并与失败可重试后转为必过" },
  async () => {
    const f1 = createF1ReviewFixture();
    const stub = f1.createTauriInvokeStub();
    const ui = mountUiHarness(stub.invoke);
    try {
      let runListCalls = 0;
      ui.useAppStore.setState({
        page: "workspaces",
        terminalRunInputs: [],
        sessions: [],
        sessionsLoading: true,
        pendingTerminal: null,
      });
      ui.setInvoke(async (cmd, args) => {
        if (cmd === "run_list") {
          runListCalls += 1;
          return structuredClone(f1.runs);
        }
        return stub.invoke(cmd, args);
      });

      const tripleClick = Promise.all([
        ui.openProjectMain(f1.project),
        ui.openProjectMain(f1.project),
        ui.openProjectMain(f1.project),
      ]);
      // 模拟冷启动会话扫描稍后完成
      await Promise.resolve();
      ui.useAppStore.setState({ sessions: [f1.mainSession], sessionsLoading: false });
      await tripleClick;

      assert.equal(runListCalls, 1, "连续三次点击必须共用同一个在途请求");
      const restored = ui.useAppStore.getState().pendingTerminal;
      assert.equal(restored?.resumeSessionId, f1.mainSession.sessionId, "应接回既有主会话而非新建空白会话");

      // run_list 失败时不得静默吞错开空白主对话
      ui.useAppStore.setState({ terminalRunInputs: [], pendingTerminal: null });
      ui.setInvoke(async (cmd, args) => {
        if (cmd === "run_list") throw new Error("读取运行记录失败");
        return stub.invoke(cmd, args);
      });
      await assert.rejects(() => ui.openProjectMain(f1.project), /读取运行记录失败|重试/);
      assert.equal(ui.useAppStore.getState().pendingTerminal, null);
    } finally {
      await ui.cleanup();
      f1.cleanup();
    }
  },
);

test(
  "【目标 · A05】F1 清单关闭与展开各查看一次：顶栏 3 组，侧栏显示 12 篇待确认、8 篇缺全文、1 份待审报告，重复打开不重复统计",
  { todo: "待 T03 清单默认视图与 T05 同源计数实现后转为必过" },
  async () => {
    const f1 = createF1ReviewFixture();
    const stub = f1.createTauriInvokeStub();
    const ui = mountUiHarness(stub.invoke);
    try {
      for (const active of [true, false, true]) {
        await ui.act(async () => {
          ui.root.render(
            ui.createElement(ui.RightPaneResearchSignoff, {
              projectRoot: f1.projectRoot,
              activeCwd: f1.projectRoot,
              active,
            }),
          );
        });
        await ui.flush(4);
      }
      const text = ui.host.textContent ?? "";
      assert.match(text, /清单\s*3|3\s*组/, "应展示 3 组待处理事项");
      assert.match(text, /12\s*篇/, "待确认文献应展示 12 篇");
      assert.match(text, /8\s*篇/, "待获取全文应按真实缺全文口径展示 8 篇而非 11 篇");
      assert.match(text, /1\s*份/, "待审检索报告应展示 1 份");
    } finally {
      await ui.cleanup();
      f1.cleanup();
    }
  },
);

test(
  "【目标 · A06】主对话输入半句话后点待确认文献：原地开大窗不进 workspaces 页，筛选、纳入、撤销并关窗后保留会话、输入草稿与滚动位置",
  { todo: "待 T04a 抽出待确认文献原地大窗并移除 setPage('workspaces') 跳转后转为必过" },
  async () => {
    const f1 = createF1ReviewFixture();
    const stub = f1.createTauriInvokeStub();
    const ui = mountUiHarness(stub.invoke);
    try {
      ui.useAppStore.setState({ page: "terminals", stepListOpenReq: null });
      await ui.act(async () => {
        ui.root.render(
          ui.createElement(
            "div",
            null,
            ui.createElement("textarea", {
              "aria-label": "主对话输入框",
              defaultValue: "帮我先核对工业电流密度下的",
            }),
            ui.createElement(ui.RightPaneResearchSignoff, {
              projectRoot: f1.projectRoot,
              activeCwd: f1.projectRoot,
              active: true,
            }),
          ),
        );
      });
      await ui.flush(4);

      const composer = ui.host.querySelector("textarea") as HTMLTextAreaElement;
      ui.host.scrollTop = 240;

      const tasksTab = [...ui.host.querySelectorAll("button")].find((b) =>
        (b.textContent ?? "").includes("任务与清单"),
      );
      if (tasksTab) await ui.act(async () => tasksTab.click());

      const pendingBtn = [...ui.host.querySelectorAll("button")].find((b) =>
        (b.textContent ?? "").includes("待确认文献"),
      )!;
      await ui.act(async () => pendingBtn.click());
      await ui.flush(4);

      assert.equal(ui.useAppStore.getState().page, "terminals", "点开待确认文献严禁切去 workspaces 页");
      assert.equal(ui.useAppStore.getState().stepListOpenReq ?? null, null, "不应再投递绕行项目档案的 stepListOpenReq");
      assert.match(ui.w.document.body.textContent ?? "", /Borderline Alkaline NiMo Electrode Durability Candidate 01/);
      assert.equal(composer.value, "帮我先核对工业电流密度下的");
      assert.equal(ui.host.scrollTop, 240);
    } finally {
      await ui.cleanup();
      f1.cleanup();
    }
  },
);

test(
  "【目标 · A07】主对话原地打开待获取全文大窗并拖入 PDF：可按影响因子排序、看出版社、无自动登录购买，且独占拖放仲裁使聊天附件栏不出现该 PDF",
  { todo: "待 T04b 抽出待获取全文原地大窗并加入上层弹窗独占拖放仲裁后转为必过" },
  async () => {
    const f1 = createF1ReviewFixture();
    const droppedPdf = join(f1.baseDir, "f1-inc-089-downloaded.pdf");
    writeFileSync(droppedPdf, "%PDF-1.4\n%%EOF\n", "utf8");
    let matchedCount = 0;
    const stub = f1.createTauriInvokeStub({
      onInvoke(cmd) {
        if (cmd === "match_dropped_paper") {
          matchedCount += 1;
          return { name: "f1-inc-089-downloaded.pdf", matchedTitle: f1.missingRecords[0]!.title };
        }
        return undefined;
      },
    });
    const ui = mountUiHarness(stub.invoke);
    try {
      ui.useAppStore.setState({
        page: "terminals",
        stepListOpenReq: {
          projectRoot: f1.projectRoot,
          stepName: f1.steps[0]!.name,
          list: "paywall",
          token: 1,
        },
      });

      // 同屏挂载主聊天 ChatSurface 与待获取全文大窗宿主，复现整窗 onDragDropEvent 双监听场景
      await ui.act(async () => {
        ui.root.render(
          ui.createElement(
            "div",
            null,
            ui.createElement(ui.ChatSurface, {
              messages: [], state: "linked", syncState: "watching", loading: false, active: true,
              agentId: "claude-code", cwd: f1.projectRoot, running: true, canResume: false, attention: "idle",
              readOnly: false, readonlySupported: true, skills: [], mcps: [],
              onSend: async () => null, onAllowWrite: () => {}, onOpenTerminal: () => {},
              onInterrupt: () => {}, onApprovalKey: () => {},
              hooksEnabled: false, ptyQuiet: true, nativeOn: true, onNativeToggle: () => {},
              tabId: "tab-f1-main", sessionId: f1.mainSession.sessionId, hasStatusBar: false,
            }),
            ui.createElement(ui.RightPaneResearchSignoff, {
              projectRoot: f1.projectRoot, activeCwd: f1.projectRoot, active: true,
            }),
          ),
        );
      });
      await ui.flush(4);

      const tasksTab = [...ui.host.querySelectorAll("button")].find((b) =>
        (b.textContent ?? "").includes("任务与清单"),
      );
      if (tasksTab) await ui.act(async () => tasksTab.click());
      const paywallBtn = [...ui.host.querySelectorAll("button")].find((b) =>
        (b.textContent ?? "").includes("待获取全文"),
      )!;
      await ui.act(async () => paywallBtn.click());
      await ui.flush(5);

      assert.equal(ui.useAppStore.getState().page, "terminals", "点缺全文应在当前聊天原地打开大窗");

      // 拖入已下载的 PDF 到大窗区域
      await ui.act(async () => {
        ui.emitDragDrop({
          type: "drop",
          position: { x: 400, y: 300 },
          paths: [droppedPdf],
        });
      });
      await ui.flush(4);

      assert.equal(matchedCount, 1, "待获取全文大窗应原地接收并匹配拖入的 PDF");
      assert.equal(
        stub.calls.some((c) => /^inst_/.test(c.cmd)),
        false,
        "不得自动触发机构登录或购买请求",
      );
      const chatAttachmentLeak = (ui.host.textContent ?? "").includes("f1-inc-089-downloaded.pdf");
      assert.equal(chatAttachmentLeak, false, "上层大窗占用拖放时，聊天输入框附件栏不得出现该 PDF");
    } finally {
      await ui.cleanup();
      f1.cleanup();
    }
  },
);

test(
  "【目标 · A08】F3 清单读到一半切到同名步骤的项目 B、旧项目 A 响应迟到：不串数据、不误开窗、不响应旧项目写操作",
  { todo: "待 T04/T05 为台账读取与可写弹窗补齐切项目取消与迟到响应丢弃后转为必过" },
  async () => {
    const f3 = createF3WorkspacesFixture();
    let resolveSlowLedgerA!: (value: { text: string; truncated: boolean; revision: string }) => void;
    const slowLedgerA = new Promise<{ text: string; truncated: boolean; revision: string }>((r) => {
      resolveSlowLedgerA = r;
    });

    const ui = mountUiHarness(async (cmd, args) => {
      const p = String(args.path ?? "");
      if (cmd === "read_project_config") {
        return p.includes("项目 B")
          ? structuredClone(f3.projectB.configRead)
          : structuredClone(f3.projectA.configRead);
      }
      if (cmd === "list_workspaces") {
        return [
          structuredClone(f3.projectA.cases.activeUnmerged.workspace),
          structuredClone(f3.projectB.activeWorkspace),
        ];
      }
      if (cmd === "read_research_ledger") {
        if (p.includes("项目 A")) return await slowLedgerA;
        return {
          text: f3.projectB.activeCorpus.toFetchText,
          truncated: false,
          revision: "rev-b-1",
        };
      }
      return null;
    });

    try {
      // 1. 先打开项目 A，使其 read_research_ledger 处于在途挂起态
      await ui.act(async () => {
        ui.root.render(
          ui.createElement(ui.RightPaneResearchSignoff, {
            projectRoot: f3.projectA.root,
            activeCwd: f3.projectA.cases.activeUnmerged.workspace.worktreePath,
            active: true,
          }),
        );
      });
      await ui.flush(2);

      // 2. 立即切到拥有同名「文献检索」步的项目 B（项目 B 立即返回）
      await ui.act(async () => {
        ui.root.render(
          ui.createElement(ui.RightPaneResearchSignoff, {
            projectRoot: f3.projectB.root,
            activeCwd: f3.projectB.activeWorkspace.worktreePath,
            active: true,
          }),
        );
      });
      await ui.flush(4);

      const tasksTab = [...ui.host.querySelectorAll("button")].find((b) =>
        (b.textContent ?? "").includes("任务与清单"),
      );
      if (tasksTab) await ui.act(async () => tasksTab.click());
      assert.match(ui.host.textContent ?? "", /PROJ-B-ACTIVE-UNMERGED/);

      // 3. 此时旧项目 A 的慢响应迟到返回——严禁覆盖当前项目 B 的清单！
      await ui.act(async () => {
        resolveSlowLedgerA({
          text: f3.projectA.cases.activeUnmerged.corpus.toFetchText,
          truncated: false,
          revision: "rev-a-late",
        });
      });
      await ui.flush(4);

      assert.doesNotMatch(
        ui.host.textContent ?? "",
        /PROJ-A-ACTIVE-UNMERGED/,
        "迟到的旧项目 A 台账响应不得串进项目 B 视图",
      );
      assert.match(ui.host.textContent ?? "", /PROJ-B-ACTIVE-UNMERGED/);
    } finally {
      await ui.cleanup();
      f3.cleanup();
    }
  },
);

test(
  "【目标 · A09】F3 四种工作区状态分别打开与编辑清单：未合入写对应副本，已保存写项目根，归档未采纳不当作已完成且旧副本哈希不变",
  { todo: "待 T04/T05 区分归档未采纳状态并接通原地清单四态哈希写入验证后转为必过" },
  async () => {
    const f3 = createF3WorkspacesFixture();
    let currentWs = f3.projectA.cases.activeUnmerged.workspace;
    const ui = mountUiHarness(async (cmd, args) => {
      if (cmd === "read_project_config") return structuredClone(f3.projectA.configRead);
      if (cmd === "list_workspaces") return [structuredClone(currentWs)];
      if (cmd === "read_research_ledger") {
        const abs = resolve(String(args.path ?? ""));
        return { text: readFileSync(abs, "utf8"), truncated: false, revision: "rev-f3" };
      }
      if (cmd === "drop_fetch_line") {
        const abs = resolve(String(args.path ?? ""));
        const title = String(args.title ?? "").trim();
        const next = readFileSync(abs, "utf8").split("\n").filter((l) => !(title && l.includes(title))).join("\n");
        writeFileSync(abs, next, "utf8");
        return true;
      }
      return null;
    });
    try {
      // 1. 活跃未合入：编辑只写对应副本，项目根哈希不变
      await ui.act(async () => {
        ui.root.render(ui.createElement(ui.RightPaneResearchSignoff, { projectRoot: f3.projectA.root, activeCwd: currentWs.worktreePath, active: true }));
      });
      await ui.flush(4);
      await ui.act(async () => ([...ui.host.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes("任务与清单"))!).click());
      await ui.act(async () => ([...ui.host.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "移出")!).click());
      await ui.flush(3);
      assert.deepEqual(hashLedgerFiles(f3.projectA.root), f3.projectA.rootCorpus.initialHashes, "未合入时编辑清单不得污染项目根");
      assert.notEqual(
        hashLedgerFiles(currentWs.worktreePath)["papers/to-fetch.md"],
        f3.projectA.cases.activeUnmerged.corpus.initialHashes["papers/to-fetch.md"],
      );

      // 2. 已保存保留副本 & 已保存并归档：编辑均只写项目根，两份旧副本哈希保持不变
      for (const savedKey of ["savedKeepCopy", "savedArchived"] as const) {
        currentWs = f3.projectA.cases[savedKey].workspace;
        await ui.act(async () => {
          ui.root.render(ui.createElement(ui.RightPaneResearchSignoff, { projectRoot: f3.projectA.root, activeCwd: f3.projectA.root, active: false }));
        });
        await ui.act(async () => {
          ui.root.render(ui.createElement(ui.RightPaneResearchSignoff, { projectRoot: f3.projectA.root, activeCwd: f3.projectA.root, active: true }));
        });
        await ui.flush(4);
        const rmBtn = [...ui.host.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "移出");
        if (rmBtn) await ui.act(async () => rmBtn.click());
        await ui.flush(3);
        assert.deepEqual(
          hashLedgerFiles(currentWs.worktreePath),
          f3.projectA.cases[savedKey].corpus.initialHashes,
          `${f3.projectA.cases[savedKey].label} 的旧副本哈希必须保持原样`,
        );
      }

      // 3. 归档未采纳（status=archived, mergedAt=null）：不当作已完成，且旧副本哈希不变
      const unadopted = f3.projectA.cases.archivedUnadopted;
      currentWs = unadopted.workspace;
      await ui.act(async () => {
        ui.root.render(ui.createElement(ui.RightPaneResearchSignoff, { projectRoot: f3.projectA.root, activeCwd: f3.projectA.root, active: false }));
      });
      await ui.act(async () => {
        ui.root.render(ui.createElement(ui.RightPaneResearchSignoff, { projectRoot: f3.projectA.root, activeCwd: f3.projectA.root, active: true }));
      });
      await ui.flush(4);
      assert.doesNotMatch(
        ui.host.textContent ?? "",
        /已保存进项目根/,
        "归档未采纳（status=archived, mergedAt=null）不得当作已保存完成展示",
      );
      assert.deepEqual(hashLedgerFiles(unadopted.workspace.worktreePath), unadopted.corpus.initialHashes);
    } finally {
      await ui.cleanup();
      f3.cleanup();
    }
  },
);

test(
  "【目标 · A10】F1→F2 完成 8 纳入、4 排除、6 份全文、2 份仅摘要：仅摘要落盘 to-fetch.md，两处计数同步为 104 纳入 / 102 全文 / 2 仅摘要 / 0 缺全文，报告未审时仍有 1 组",
  { todo: "待 T05 实现仅摘要落盘 [仅摘要] 前缀与两处计数同源回流后转为必过" },
  async () => {
    const f1 = createF1ReviewFixture();
    // 先把 12 篇待定更新为 8 纳入（均补齐全文 PDF）+ 4 排除，再给原 8 篇缺全文中的 6 篇补入 PDF
    for (let i = 0; i < 12; i += 1) {
      const rec = f1.pendingRecords[i]!;
      if (i < 8) {
        rec.decision = "included";
        const pdfName = `${rec.id}.pdf`;
        rec.pdf = `papers/${pdfName}`;
        writeFileSync(join(f1.projectRoot, "papers", pdfName), "%PDF-1.4\n%%EOF\n", "utf8");
      } else {
        rec.decision = "excluded";
      }
    }
    for (let i = 0; i < 6; i += 1) {
      const miss = f1.missingRecords[i]!;
      writeFileSync(join(f1.projectRoot, "papers", `${miss.id}.pdf`), "%PDF-1.4\n%%EOF\n", "utf8");
    }
    writeFileSync(
      join(f1.searchWorktreePath, "papers", "included.json"),
      `${JSON.stringify(f1.records, null, 2)}\n`,
      "utf8",
    );

    const stub = f1.createTauriInvokeStub();
    const ui = mountUiHarness(stub.invoke);
    try {
      await ui.act(async () => {
        ui.root.render(
          ui.createElement(ui.RightPaneResearchSignoff, {
            projectRoot: f1.projectRoot,
            activeCwd: f1.projectRoot,
            active: true,
          }),
        );
      });
      await ui.flush(4);

      // 剩余 2 篇（f1-inc-095、f1-inc-096）标记仅摘要后应落盘进 papers/to-fetch.md，且右栏显示 0 缺全文 / 2 仅摘要 / 1 组待审报告
      const toFetchOnDisk = readFileSync(join(f1.searchWorktreePath, "papers", "to-fetch.md"), "utf8");
      assert.match(toFetchOnDisk, /\[仅摘要\]/, "仅摘要决定应写入 to-fetch.md 文件前缀而非仅留 localStorage");
      const text = ui.host.textContent ?? "";
      assert.doesNotMatch(text, /还缺\s*[1-9]\d*\s*篇/, "缺全文应已清零");
      assert.match(text, /仅摘要\s*2/, "2 篇仅摘要应单独列出");
      assert.match(text, /清单\s*1|1\s*组/, "检索报告未审时清单顶栏仍应保留 1 组");
    } finally {
      await ui.cleanup();
      f1.cleanup();
    }
  },
);

test(
  "【目标 · A11】F3 模拟清单缺失、超大题录截断、只读报错与 RIS 写入失败：不误报 0 或完成，明确指出失败文件并支持仅重试失败项",
  { todo: "待 T05 实现台账读取错误态区分与关联 RIS/to-fetch 局部写失败可重试后转为必过" },
  async () => {
    const f3 = createF3WorkspacesFixture();
    const activeWs = f3.projectA.cases.activeUnmerged.workspace;
    let mode: "missing" | "truncated" | "readonly" | "ris-fail" = "missing";
    let clearedCount = 0;
    const ui = mountUiHarness(async (cmd, args) => {
      const p = String(args.path ?? "");
      if (cmd === "read_project_config") return structuredClone(f3.projectA.configRead);
      if (cmd === "list_workspaces") return [structuredClone(activeWs)];
      if (cmd === "list_dir") return [];
      if (cmd === "journal_metrics_status") return { available: false, journalCount: 0 };
      if (cmd === "read_research_ledger") {
        if (mode === "missing") throw new Error("清单文件缺失: papers/to-fetch.md");
        if (mode === "truncated") return { text: "[", truncated: true, revision: null, readOnlyReason: "超大题录文件超过上限: papers/included.json" };
        const abs = resolve(p);
        return { text: readFileSync(abs, "utf8"), truncated: false, revision: "rev-1" };
      }
      if (cmd === "save_research_ledger") {
        if (mode === "readonly") throw new Error("只读权限拒绝写入: papers/included.json");
        if (mode === "ris-fail" && p.endsWith(".ris")) throw new Error("RIS 写入失败: papers/to-fetch.ris");
        writeFileSync(resolve(p), String(args.content ?? args.text ?? ""), "utf8");
        return "rev-2";
      }
      return null;
    });
    try {
      // 1. 清单缺失：不得误报为「暂无 / 0 篇」，须指出失败文件并提供重试
      await ui.act(async () => {
        ui.root.render(ui.createElement(ui.RightPaneResearchSignoff, { projectRoot: f3.projectA.root, activeCwd: activeWs.worktreePath, active: true }));
      });
      await ui.flush(4);
      const tasksTab = [...ui.host.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes("任务与清单"));
      if (tasksTab) await ui.act(async () => tasksTab.click());
      assert.doesNotMatch(ui.host.textContent ?? "", /暂无待获取全文条目/, "台账缺失时严禁误报为 0 篇或暂无");
      assert.match(ui.host.textContent ?? "", /papers\/to-fetch\.md/);
      assert.ok([...ui.host.querySelectorAll("button")].some((b) => (b.textContent ?? "").includes("重试")));

      // 2. 超大题录截断 / 只读 / RIS 局部写失败：均不得提前触发 onCleared 冒充完成
      for (const nextMode of ["truncated", "readonly", "ris-fail"] as const) {
        mode = nextMode;
        await ui.act(async () => {
          ui.root.render(
            ui.createElement(ui.PendingConfirmList, {
              worktreePath: activeWs.worktreePath,
              projectRoot: f3.projectA.root,
              refreshKey: nextMode,
              onCleared: () => { clearedCount += 1; },
            }),
          );
        });
        await ui.flush(4);
        const includeBtn = [...ui.host.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "纳入");
        if (includeBtn) await ui.act(async () => includeBtn.click());
        await ui.flush(3);
      }
      assert.equal(clearedCount, 0, "截断、只读或 RIS 局部写失败时均不得提前宣告人工事项完成");
    } finally {
      await ui.cleanup();
      f3.cleanup();
    }
  },
);
