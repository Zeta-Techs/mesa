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
import { starterContextFor } from "../src/chat-empty-start.ts";
import { isSignoffInboxItem, resolveLedgerReadRoots, resolveLedgerWriteRoot, signoffInboxCount } from "../src/research-signoff.ts";
import { parseIncludedRecords } from "../src/screening-review.ts";
import { missingToFetchCount, readToFetchSkipped, stepDataRoots } from "../src/step-flow.ts";
import { buildGuidanceCard, resolveProjectEntryRoute } from "../src/workspace-flow.ts";
import { createF1ReviewFixture, createF3WorkspacesFixture, hashLedgerFiles, sha256File, type F3WorkspaceStateKey } from "./research-main-chat-fixtures.ts";
import { SELECT, pickOption } from "./select-menu.ts";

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
  export async function listen(event, cb) {
    if (globalThis.__rmcEventListeners) {
      let set = globalThis.__rmcEventListeners.get(event);
      if (!set) {
        set = new Set();
        globalThis.__rmcEventListeners.set(event, set);
      }
      set.add(cb);
      return () => set.delete(cb);
    }
    return () => {};
  }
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
      export { subscribeToasts } from "./src/toast";
      export { openConversation, openProjectChat, openProjectMain, openQuickChat } from "./src/quick-chat-launch";
      export { missingToFetchWithFiles, searchCountLineWithFiles } from "./src/research-report-load";
      export { default as RightPaneResearchSignoff } from "./src/components/RightPaneResearchSignoff";
      export { default as ResearchChecklistButton } from "./src/components/ResearchChecklistButton";
      export { default as WorkspaceFlowStrip } from "./src/components/WorkspaceFlowStrip";
      export { default as RightPaneTasks } from "./src/components/RightPaneTasks";
      export { default as PendingConfirmList } from "./src/components/PendingConfirmList";
      export { default as PendingConfirmModal } from "./src/components/PendingConfirmModal";
      export { default as PaywallModal } from "./src/components/PaywallModal";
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
  const eventListeners = new Map<string, Set<(event: { event: string; payload: unknown }) => void>>();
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

  Object.defineProperty(w.navigator, "platform", {
    value: process.platform === "win32" ? "Win32" : "MacIntel",
    configurable: true,
  });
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
    __rmcDragDropListeners: dragDropListeners,
    __rmcEventListeners: eventListeners,
    __rmcExternalCalls: externalCalls,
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
    subscribeToasts: mod.exports.subscribeToasts as typeof import("../src/toast.ts").subscribeToasts,
    openProjectMain: mod.exports.openProjectMain as typeof import("../src/quick-chat-launch.ts").openProjectMain,
    openProjectChat: mod.exports.openProjectChat as typeof import("../src/quick-chat-launch.ts").openProjectChat,
    openQuickChat: mod.exports.openQuickChat as typeof import("../src/quick-chat-launch.ts").openQuickChat,
    openConversation: mod.exports.openConversation as typeof import("../src/quick-chat-launch.ts").openConversation,
    missingToFetchWithFiles: mod.exports
      .missingToFetchWithFiles as typeof import("../src/research-report-load.ts").missingToFetchWithFiles,
    searchCountLineWithFiles: mod.exports
      .searchCountLineWithFiles as typeof import("../src/research-report-load.ts").searchCountLineWithFiles,
    RightPaneResearchSignoff: mod.exports.RightPaneResearchSignoff,
    ResearchChecklistButton: mod.exports.ResearchChecklistButton,
    WorkspaceFlowStrip: mod.exports.WorkspaceFlowStrip,
    RightPaneTasks: mod.exports.RightPaneTasks,
    PendingConfirmList: mod.exports.PendingConfirmList,
    PendingConfirmModal: mod.exports.PendingConfirmModal,
    PaywallModal: mod.exports.PaywallModal,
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
    emitTauriEvent(event: string, payload: unknown) {
      const listeners = eventListeners.get(event);
      if (!listeners) return;
      for (const listener of [...listeners]) {
        listener({ event, payload });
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

test("【T04b · 原地打开与零绕行】右栏「待确认文献」与「待获取全文」均在当前聊天页原地打开大窗，不切 workspaces 页且 store 已移除 stepListOpenReq", async () => {
  const f1 = createF1ReviewFixture();
  const stub = f1.createTauriInvokeStub();
  const ui = mountUiHarness(stub.invoke);
  try {
    ui.useAppStore.setState({
      page: "terminals",
      selectProjectReq: null,
      projectFocusReq: null,
    });
    assert.equal("stepListOpenReq" in ui.useAppStore.getState(), false);
    assert.equal("setStepListOpenReq" in ui.useAppStore.getState(), false);

    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.RightPaneResearchSignoff, {
          projectRoot: f1.projectRoot,
          activeCwd: f1.searchWorktreePath,
          active: true,
        }),
      );
    });
    await ui.flush(4);

    // 1. 「待确认文献」直接在当前聊天页原地打开大窗，不改 page、不发项目聚焦请求
    const pendingBtn = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("待确认文献"),
    )!;
    await ui.act(async () => pendingBtn.click());
    await ui.flush(4);

    const afterPending = ui.useAppStore.getState();
    assert.equal(afterPending.page, "terminals");
    assert.equal(afterPending.selectProjectReq, null);
    assert.equal(afterPending.projectFocusReq, null);
    assert.match(ui.w.document.body.textContent ?? "", /文献清单 · 核对待确认篇目/);

    const doneBtn = [...ui.w.document.body.querySelectorAll("[role='dialog'] button")].find(
      (b) => (b.textContent ?? "").trim() === "完成",
    )!;
    await ui.act(async () => doneBtn.click());
    await ui.flush(3);

    // 2. 「待获取全文」同样直接在当前聊天页原地打开大窗，不改 page、不发项目聚焦请求
    const paywallBtn = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("待获取全文"),
    )!;
    await ui.act(async () => paywallBtn.click());
    await ui.flush(5);

    const afterPaywall = ui.useAppStore.getState();
    assert.equal(afterPaywall.page, "terminals");
    assert.equal(afterPaywall.selectProjectReq, null);
    assert.equal(afterPaywall.projectFocusReq, null);
    const paywallDialog = ui.w.document.body.querySelector("[role='dialog']:not(.ccode-exiting)")!;
    assert.match(paywallDialog.textContent ?? "", /待获取全文清单（还缺\s*8\s*篇）/);

    const closeBtn = [...paywallDialog.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "关闭",
    )!;
    await ui.act(async () => closeBtn.click());
    await ui.flush(3);
    assert.equal(ui.useAppStore.getState().page, "terminals");
  } finally {
    await ui.cleanup();
    f1.cleanup();
  }
});

test("【T05 · 同源计数与检索步锚定】右栏顶部汇总、底部内联待获取列表与文件探测口径一致为 8 篇，且右栏选中精读步时读源与移出写根仍锚定检索步副本", async () => {
  const f1 = createF1ReviewFixture();
  const stub = f1.createTauriInvokeStub();
  const ui = mountUiHarness(stub.invoke);
  try {
    // 1. 当前聚焦在检索步副本时：顶部「等你处理」、底部内联「移出」列表与 missingToFetchWithFiles 全部同源为 8 篇
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.RightPaneResearchSignoff, {
          projectRoot: f1.projectRoot,
          activeCwd: f1.searchWorktreePath,
          active: true,
        }),
      );
    });
    await ui.flush(4);

    const paywallBtnText =
      [...ui.host.querySelectorAll("button")]
        .map((b) => (b.textContent ?? "").trim())
        .find((t) => t.startsWith("待获取全文")) ?? "";
    assert.match(paywallBtnText, /还缺\s*8\s*篇/);

    const inlineRemoveCount = [...ui.host.querySelectorAll("button")].filter(
      (b) => (b.textContent ?? "").trim() === "移出",
    ).length;
    assert.equal(inlineRemoveCount, 8, "底部内联待获取列表应扣除 ✓、[已补]、已落盘 PDF 并停在 --- 分隔线前，精确列出 8 条待补");
    assert.equal(await ui.missingToFetchWithFiles(f1.projectRoot, f1.toFetchText), 8);

    // 2. 右栏切到非检索步（如「文献精读与笔记」）时：签字锁定对象切到精读步，但底部内联待获取列表与移出写根仍锚定检索步副本
    const notesStepBtn = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("文献精读与笔记"),
    )!;
    await ui.act(async () => notesStepBtn.click());
    await ui.flush(3);

    const afterSwitchRemoveBtns = [...ui.host.querySelectorAll("button")].filter(
      (b) => (b.textContent ?? "").trim() === "移出",
    );
    assert.equal(afterSwitchRemoveBtns.length, 8, "选中精读步后底部内联列表仍按检索步读源保持 8 条待获取");
    assert.equal(ui.host.querySelector("[data-to-fetch-write-root]")?.getAttribute("data-to-fetch-write-root"), "step");
    assert.doesNotMatch(ui.host.textContent ?? "", /写入根|指纹|哨兵/, "内部用词不上界面");
    const paneNow = ui.host.textContent ?? "";
    assert.ok(paneNow.indexOf("研究步骤") >= 0 && paneNow.indexOf("研究步骤") < paneNow.indexOf("等你处理"), "研究步骤排在最前");

    // 3. 在选中「文献精读与笔记」的状态下点击「移出」：必须写进检索步副本而非精读副本或项目根，且三处数字同步变为 7
    const notesHasToFetchBefore = stub.calls.filter((c) => c.cmd === "drop_fetch_line").length;
    assert.equal(notesHasToFetchBefore, 0);
    await ui.act(async () => afterSwitchRemoveBtns[0]!.click());
    await ui.flush(4);

    const dropCalls = stub.calls.filter((c) => c.cmd === "drop_fetch_line");
    assert.equal(dropCalls.length, 1);
    assert.equal(resolve(String(dropCalls[0]!.args.root)), resolve(f1.searchWorktreePath), "移出写根必须锚定检索步活跃副本而非精读步");
    const afterRemoveBtns = [...ui.host.querySelectorAll("button")].filter(
      (b) => (b.textContent ?? "").trim() === "移出",
    );
    assert.equal(afterRemoveBtns.length, 7);
    const updatedPaywallBtnText =
      [...ui.host.querySelectorAll("button")]
        .map((b) => (b.textContent ?? "").trim())
        .find((t) => t.startsWith("待获取全文")) ?? "";
    assert.match(updatedPaywallBtnText, /还缺\s*7\s*篇/);
  } finally {
    await ui.cleanup();
    f1.cleanup();
  }
});

test("【T02 · A03】随手聊、编程项目、日常工作项目、普通子会话与终端模式走 openQuickChat / openProjectMain / openProjectChat 时路由与复用键不变", async () => {
  const f1 = createF1ReviewFixture();
  const codingProject = { ...f1.project, id: "p-coding", path: join(f1.baseDir, "code-repo"), name: "编译器工程", workMode: "coding" };
  const officeProject = { ...f1.project, id: "p-office", path: join(f1.baseDir, "daily-office"), name: "组会周报", workMode: "office" };
  const projects = [f1.project, codingProject, officeProject];
  const stub = f1.createTauriInvokeStub({
    onInvoke(cmd, args) {
      if (cmd === "ensure_scratch_dir") return join(f1.baseDir, "ccode", "scratch");
      if (cmd === "list_projects") return projects;
      if (cmd === "run_list" && args.projectRoot !== f1.projectRoot) return [];
      if (cmd === "run_find" && args.sessionId === "sess-sub-term") return null;
      return undefined;
    },
  });
  const ui = mountUiHarness(stub.invoke);
  try {
    // 1. 随手聊（含终端工作界面）：走 quickchat:<uuid>，不强制覆写 surface，目录归 general
    await ui.openQuickChat();
    const quickPending = ui.useAppStore.getState().pendingTerminal;
    assert.equal(quickPending?.title, "随手聊");
    assert.match(quickPending?.reuseKey ?? "", /^quickchat:/);
    assert.equal(quickPending?.surface, undefined, "随手聊不强制切 chat，保留终端模式设置");
    assert.equal(starterContextFor(quickPending?.cwd ?? "", projects, f1.isWindows), "general");

    // 2. 编程项目与日常工作项目主入口：workKind 分别为 coding / office，不产出科研专属动作或 research 上下文
    for (const [proj, expectedKind, expectedCtx] of [
      [codingProject, "coding", "coding"],
      [officeProject, "office", "office"],
    ] as const) {
      ui.useAppStore.setState({ pendingTerminal: null, terminalRunInputs: [] });
      assert.equal(resolveProjectEntryRoute(proj).workKind, expectedKind);
      assert.equal(starterContextFor(proj.path, projects, f1.isWindows), expectedCtx);
      const card = buildGuidanceCard(proj, 0);
      assert.equal(card.actions.some((a) => a.id === "import_zotero" || a.id === "open_signoff"), false);
      const ok = await ui.openProjectMain(proj);
      assert.equal(ok, true);
      assert.equal(ui.useAppStore.getState().page, "terminal");
      assert.match(ui.useAppStore.getState().pendingTerminal?.reuseKey ?? "", /^project-main:/);
    }

    // 3. 科研项目内的普通子会话（项目行「＋ 新对话」）与终端模式历史子会话恢复：绝不占用 project-main:，不强制覆盖终端模式 surface
    ui.useAppStore.setState({ pendingTerminal: null });
    ui.openProjectChat(f1.project, false);
    const subBlank = ui.useAppStore.getState().pendingTerminal;
    assert.match(subBlank?.reuseKey ?? "", /^project-chat:research:/);
    assert.equal(subBlank?.surface, undefined, "普通子会话不强制覆写 surface='chat'");

    ui.useAppStore.setState({ pendingTerminal: null });
    const subSession = { ...f1.mainSession, sessionId: "sess-sub-term", title: "跑脚本子会话" };
    await new Promise<void>((r) => ui.openConversation(subSession, { onOpened: r, onSkipped: r }));
    const subResumed = ui.useAppStore.getState().pendingTerminal;
    assert.equal(subResumed?.resume?.sessionId, "sess-sub-term");
    assert.equal(subResumed?.reuseKey?.startsWith("project-main:"), false);
    assert.equal(subResumed?.surface, undefined, "恢复普通子会话不强制切回 chat 模式");
  } finally {
    await ui.cleanup();
    f1.cleanup();
  }
});

test("【T05 · 仅摘要落盘与旧 localStorage 只读兼容】StepFlow 待获取全文大窗点「跳过 / 恢复」写入 papers/to-fetch.md 的 [仅摘要] 前缀，旧 localStorage 只读兼容且加载不自动迁移、后续不再写入", async () => {
  const f1 = createF1ReviewFixture();
  const stub = f1.createTauriInvokeStub();
  const ui = mountUiHarness(stub.invoke);
  try {
    const toFetchAbs = join(f1.searchWorktreePath, "papers", "to-fetch.md");
    const hashBefore = sha256File(toFetchAbs);
    const legacyKey = `ccode.toFetchSkipped.v1:${f1.projectRoot}`;
    // 预埋一条旧版 localStorage 记录：加载时必须只读兼容显示为仅摘要，且不得自动写盘迁移
    ui.w.localStorage.setItem(legacyKey, JSON.stringify(["doi:10.1000/f1-inc-096"]));
    const rawStorageBefore = ui.w.localStorage.getItem(legacyKey);

    ui.useAppStore.setState({
      page: "workspaces",
      selectProjectReq: null,
      projectFocusReq: null,
    });

    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.StepFlow, {
          projectPath: f1.projectRoot,
          step: f1.steps[0]!,
          ws: f1.searchWorkspace,
          runStatus: "review",
          hasDraft: false,
          draft: { relPath: ".ccode/drafts/lit-search.md", exists: false, text: null },
          onSeed() {},
          onStart() {},
        }),
      );
    });
    await ui.flush(5);

    const inlinePaywallToggle = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("待获取"),
    )!;
    await ui.act(async () => inlinePaywallToggle.click());
    await ui.flush(4);

    const enlargeBtn = [...ui.host.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").includes("放大") && !(b.textContent ?? "").includes("放大筛选"),
    )!;
    await ui.act(async () => enlargeBtn.click());
    await ui.flush(4);

    // 1. 加载阶段：旧 localStorage 里的 096 只读兼容计为仅摘要（还缺 7 篇 · 仅摘要 1），盘上 to-fetch.md 哈希未动
    assert.equal(sha256File(toFetchAbs), hashBefore, "加载时严禁自动把旧 localStorage 标记迁移写盘");
    const paywallDialog = () => ui.w.document.body.querySelector("[role='dialog']:not(.ccode-exiting)")!;
    assert.match(paywallDialog().textContent ?? "", /待获取全文清单（还缺\s*7\s*篇）/);
    assert.match(paywallDialog().textContent ?? "", /仅摘要\s*1/);

    const skipButtons = [...paywallDialog().querySelectorAll("button")].filter(
      (b) => (b.textContent ?? "").trim() === "跳过",
    );
    assert.equal(skipButtons.length, 7, "除旧 localStorage 兼容的 1 篇外应渲染 7 个「跳过」按钮");

    // 2. 点击第 1 篇缺全文（f1-inc-089）的「跳过」：调后端 set_fetch_abstract_only 写进 papers/to-fetch.md，不再写 localStorage
    stub.calls.length = 0;
    await ui.act(async () => skipButtons[0]!.click());
    await ui.flush(4);

    assert.equal(
      ui.w.localStorage.getItem(legacyKey),
      rawStorageBefore,
      "此后不再向 localStorage 写入新的跳过标记",
    );
    assert.equal(readToFetchSkipped(f1.projectRoot).has("doi:10.1000/f1-inc-089"), false);

    const abstractOnlyCalls = stub.calls.filter((c) => c.cmd === "set_fetch_abstract_only");
    assert.equal(abstractOnlyCalls.length, 1);
    assert.equal(abstractOnlyCalls[0]!.args.abstractOnly, true);
    assert.notEqual(sha256File(toFetchAbs), hashBefore);
    assert.match(
      readFileSync(toFetchAbs, "utf8"),
      /4\.\s*\[仅摘要\]\s*Alkaline Non-Precious Catalyst Stability Study 089/,
    );
    assert.match(paywallDialog().textContent ?? "", /待获取全文清单（还缺\s*6\s*篇）/);
    assert.match(paywallDialog().textContent ?? "", /仅摘要\s*2/);

    // 3. 点击刚落盘为 [仅摘要] 的 f1-inc-089 上的「恢复」：从 papers/to-fetch.md 移除 [仅摘要] 前缀
    const row089 = [...paywallDialog().querySelectorAll("li[data-to-fetch-line]")].find((li) =>
      (li.textContent ?? "").includes("Stability Study 089"),
    )!;
    const restore089Btn = [...row089.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "恢复",
    )!;
    await ui.act(async () => restore089Btn.click());
    await ui.flush(4);
    assert.doesNotMatch(readFileSync(toFetchAbs, "utf8"), /\[仅摘要\].*Stability Study 089/);
    assert.match(paywallDialog().textContent ?? "", /待获取全文清单（还缺\s*7\s*篇）/);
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

    if (f3.pathVariants.realFlippedDriveRoot) {
      assert.deepEqual(
        resolveLedgerReadRoots({
          projectRoot: rootA, dataWsPath: f3.pathVariants.realFlippedDriveRoot.replace(/\\/g, "/"),
          saved: false, workspaceStatus: "active", mergedAt: null, isWindows: true,
        }),
        [rootA],
        "同一项目根仅盘符大小写与斜杠方向不同时应折叠去重为单一根",
      );
    }

    const win = f3.pathVariants.windowsSamples;
    assert.deepEqual(
      resolveLedgerReadRoots({ projectRoot: win.upperDriveRoot, dataWsPath: win.lowerDriveSlashSameRoot, saved: false, workspaceStatus: "active", mergedAt: null, isWindows: true }),
      [win.upperDriveRoot],
    );
    assert.equal(
      resolveLedgerWriteRoot({ projectRoot: win.upperDriveRoot, dataWsPath: win.lowerDriveChildWorktree, saved: false, workspaceStatus: "active", mergedAt: null }),
      win.lowerDriveChildWorktree,
    );
    assert.deepEqual(
      resolveLedgerReadRoots({ projectRoot: win.upperDriveRoot, dataWsPath: win.crossDriveWorktree, saved: false, workspaceStatus: "active", mergedAt: null, isWindows: true }),
      [win.crossDriveWorktree, win.upperDriveRoot],
      "活跃未合入的跨盘工作区（D:\\ → C:\\）必须优先读跨盘副本再回退项目根",
    );
    assert.equal(
      resolveLedgerWriteRoot({ projectRoot: win.upperDriveRoot, dataWsPath: win.crossDriveWorktree, saved: true, workspaceStatus: "active", mergedAt: "2026-12-14T12:00:00Z" }),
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

test("【T02 · A02】冷启动会话列表延迟时连续点项目名三次：合并请求并只恢复最近原主会话一次；读取失败不建空白主对话并提供可点击重试", async () => {
  const f1 = createF1ReviewFixture();
  const olderMainRun = {
    ...f1.mainRun,
    id: "run-f1-main-older",
    sessionId: "sess-f1-older",
    createdAt: "2026-12-10T08:00:00Z",
  };
  const olderMainSession = {
    ...f1.mainSession,
    sessionId: "sess-f1-older",
    title: "旧主对话",
  };
  const otherProject = {
    ...f1.project,
    id: "proj-other",
    path: join(f1.baseDir, "other-project"),
    name: "并行另一课题",
  };
  const stub = f1.createTauriInvokeStub();
  const ui = mountUiHarness(stub.invoke);
  const notices: Array<{ message: string; tone: string; actions?: Array<{ label: string; onClick: () => void }> }> = [];
  const unsubToast = ui.subscribeToasts((n) => notices.push(n));
  try {
    // 1. 冷启动会话扫描尚在途中时连点三次 + 故意以 [旧记录, 新记录] 顺序返回 run_list + 另一项目并发打开互不阻塞
    let runListCallsF1 = 0;
    let listSessionsCalls = 0;
    let pendingSetCount = 0;
    let releaseScan!: () => void;
    const scanGate = new Promise<void>((r) => {
      releaseScan = r;
    });
    ui.useAppStore.setState({
      page: "workspaces",
      terminalRunInputs: [],
      sessions: [],
      pendingTerminal: null,
    });
    const unsubPending = ui.useAppStore.subscribe((st, prev) => {
      if (st.pendingTerminal && st.pendingTerminal !== prev.pendingTerminal) pendingSetCount += 1;
    });
    ui.setInvoke(async (cmd, args) => {
      if (cmd === "run_list") {
        if (args.projectRoot === otherProject.path) return [];
        runListCallsF1 += 1;
        return [structuredClone(olderMainRun), structuredClone(f1.mainRun)];
      }
      if (cmd === "list_sessions") {
        listSessionsCalls += 1;
        await scanGate;
        return [structuredClone(olderMainSession), structuredClone(f1.mainSession)];
      }
      return stub.invoke(cmd, args);
    });

    // 先启动冷启动在途会话扫描，再并发三连点项目 F1；同时点另一个项目应立即返回不阻塞
    const bootScan = ui.useAppStore.getState().loadSessions(false);
    const tripleClick = Promise.all([
      ui.openProjectMain(f1.project),
      ui.openProjectMain(f1.project.path),
      ui.openProjectMain(f1.project),
    ]);
    assert.equal(await ui.openProjectMain(otherProject), true, "不同项目的在途请求互不阻塞");
    ui.useAppStore.setState({ pendingTerminal: null });
    pendingSetCount = 0;

    releaseScan();
    const results = await tripleClick;
    await bootScan;
    unsubPending();

    assert.deepEqual(results, [true, true, true]);
    assert.equal(runListCallsF1, 1, "同一项目三次并发点击必须共用一次 run_list");
    assert.equal(listSessionsCalls, 1, "必须复用冷启动在途会话扫描，不重复强制全量扫描");
    assert.equal(pendingSetCount, 1, "只派发一次主会话恢复，不额外新建空白主会话");
    const restored = ui.useAppStore.getState().pendingTerminal;
    assert.equal(restored?.resume?.sessionId, f1.mainSession.sessionId, "多条主对话记录时按时间恢复最近一段");
    assert.equal(restored?.reuseKey, f1.mainRun.reuseKey);
    assert.equal(restored?.surface, "chat");

    // 2. run_list 读取失败：绝不新建空白主对话，弹出单条带「重试」按钮的错误提示；点击「重试」恢复成功后接回原主会话
    notices.length = 0;
    ui.useAppStore.setState({ terminalRunInputs: [], pendingTerminal: null });
    let shouldFail = true;
    let retryRunCalls = 0;
    ui.setInvoke(async (cmd, args) => {
      if (cmd === "run_list") {
        if (shouldFail) throw new Error("读取运行记录失败");
        retryRunCalls += 1;
      }
      return stub.invoke(cmd, args);
    });
    const failedOk = await ui.openProjectMain(f1.project);
    assert.equal(failedOk, false);
    assert.equal(ui.useAppStore.getState().pendingTerminal, null, "读取失败时严禁误建空白主对话");
    assert.equal(notices.length, 1, "只弹一条带重试动作的错误提示");
    assert.match(notices[0]!.message, /读取运行记录失败/);
    const retryAction = notices[0]!.actions?.find((a) => a.label === "重试");
    assert.ok(retryAction, "错误提示必须提供「重试」按钮");
    shouldFail = false;
    retryAction!.onClick();
    assert.equal(await ui.openProjectMain(f1.project), true);
    assert.equal(retryRunCalls, 1, "点重试触发的在途请求与后续等待合并为同一次");
    assert.equal(ui.useAppStore.getState().pendingTerminal?.resume?.sessionId, f1.mainSession.sessionId);
  } finally {
    unsubToast();
    await ui.cleanup();
    f1.cleanup();
  }
});

/** 按后端口径回：有作业在跑且当前对话能执行命令，才判「可能改到计算正在用的文件」 */
function isolationFor(jobs: Array<Record<string, unknown>>, args: Record<string, unknown>) {
  const active = jobs.filter((j) => j.state === "running");
  const blocked = active.length > 0 && (args.req as { shellEnabled: boolean }).shellEnabled;
  return {
    tier: "unsandboxed_shell", hardIsolated: false, activeComputeCount: active.length,
    concurrentDispatchAllowed: !blocked, effectiveMode: blocked ? "text_only_or_wait" : "sandboxed_scoped",
    verifyAllowed: true, verifyBlockReason: null, warning: "", activeAttemptDirs: active.map((j) => j.attemptDir),
  };
}

test("计算在跑的提醒：右栏启动后顶部马上出现、停止后消失；只读对话不提醒；编程项目同样有", async () => {
  const f1 = createF1ReviewFixture();
  const codingProject = { ...f1.project, id: "p-coding", path: join(f1.baseDir, "code-repo"), name: "编译器工程", workMode: "coding" };
  let hostJobs: Array<Record<string, unknown>> = [];
  const stub = f1.createTauriInvokeStub({
    onInvoke(cmd, args) {
      if (cmd === "list_projects") return [f1.project, codingProject];
      if (cmd === "recovery_ticket_list") return [];
      if (cmd === "host_job_list") return structuredClone(hostJobs);
      if (cmd === "host_job_check_writer_isolation") return isolationFor(hostJobs, args);
      if (cmd === "host_job_create_attempt") {
        const req = args.req as { label: string; projectRoot: string; workingDir: string };
        hostJobs = [{
          attemptId: "att-1", runId: "run-1", seq: 1, nonce: "n1", specDigest: "d1",
          projectRoot: req.projectRoot, label: req.label, state: "running", targetKind: "local",
          targetNodeId: null, attemptDir: req.workingDir, resourceKeys: [req.workingDir],
          supervisorPid: 1, workloadPid: 2, exitCode: null, reason: "", lastProbeSummary: null,
          freezesDestructive: false, createdAt: "2026-12-25T00:00:00Z", updatedAt: "2026-12-25T00:00:00Z",
        }];
        return hostJobs[0];
      }
      if (cmd === "host_job_stop") {
        hostJobs = hostJobs.map((j) => ({ ...j, state: "succeeded" }));
        return hostJobs[0];
      }
      return undefined;
    },
  });
  const ui = mountUiHarness(stub.invoke);
  const reminder = /当前对话的 AI 可能改到计算正在用的文件/;
  const strip = (key: string, cwd: string, shellEnabled: boolean) =>
    ui.createElement("div", { key, "data-testid": key },
      ui.createElement(ui.WorkspaceFlowStrip, {
        cwd, turnCount: 2, focusedAgent: { agentId: "claude-code", shellEnabled },
        onOpenSignoff: () => {}, onOpenDesk: () => {}, onOpenTasks: () => {}, onPrefillPrompt: () => {},
      }));
  const textOf = (key: string) => ui.host.querySelector(`[data-testid='${key}']`)?.textContent ?? "";
  const clickButton = (label: string) =>
    ui.act(async () => [...ui.host.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === label)!.click());
  try {
    await ui.act(async () => {
      ui.root.render(ui.createElement("div", null,
        strip("research", f1.projectRoot, true), strip("readonly", f1.projectRoot, false), strip("coding", codingProject.path, true),
        ui.createElement(ui.RightPaneTasks, {
          runs: [], ports: [], loading: false, error: null, cwd: f1.projectRoot,
          onRefresh: () => {}, onOpenPreviewUrl: () => {},
        })));
    });
    await ui.flush(4);
    assert.equal(textOf("research"), "");
    assert.doesNotMatch(textOf("coding"), reminder);

    const cmdInput = [...ui.host.querySelectorAll("input")].find((i) => i.placeholder.includes("命令行"))!;
    await ui.act(async () => {
      Object.getOwnPropertyDescriptor(ui.w.HTMLInputElement.prototype, "value")!.set!.call(cmdInput, "python run_dft.py");
      cmdInput.dispatchEvent(new ui.w.Event("input", { bubbles: true }));
    });
    await clickButton("启动托管");
    await ui.flush(4);
    assert.match(textOf("research"), /长作业运行 1/);
    assert.match(textOf("research"), reminder);
    assert.match(textOf("coding"), reminder);
    assert.match(textOf("readonly"), /长作业运行 1/);
    assert.doesNotMatch(textOf("readonly"), reminder);

    await clickButton("停止");
    await ui.flush(4);
    assert.equal(textOf("research"), "", "跑完后作业条数不变，提示也要消失");
    assert.doesNotMatch(textOf("coding"), reminder);
  } finally {
    await ui.cleanup();
    f1.cleanup();
  }
});

test("【T03 · A04】科研主对话常态收起顶部工作指引；限流票据、运行中长作业、隔离需确认时出单行提示；长作业/限流在右栏「后台任务」全可达；非科研项目保持原样", async () => {
  const f1 = createF1ReviewFixture();
  const codingProject = { ...f1.project, id: "p-coding", path: join(f1.baseDir, "code-repo"), name: "编译器工程", workMode: "coding" };
  let tickets: Array<Record<string, unknown>> = [];
  let hostJobs: Array<Record<string, unknown>> = [];
  const stub = f1.createTauriInvokeStub({
    onInvoke(cmd, args) {
      if (cmd === "list_projects") return [f1.project, codingProject];
      if (cmd === "recovery_ticket_list") return structuredClone(tickets);
      if (cmd === "host_job_list") return structuredClone(hostJobs);
      if (cmd === "host_job_check_writer_isolation") return isolationFor(hostJobs, args);
      if (cmd === "host_job_create_attempt") {
        const req = args.req as { label: string; projectRoot: string; workingDir: string };
        const created = {
          attemptId: "att-dft-1", runId: "run-dft-1", seq: 1, nonce: "n1", specDigest: "d1",
          projectRoot: req.projectRoot, label: req.label, state: "running", targetKind: "local",
          targetNodeId: null, attemptDir: req.workingDir, resourceKeys: [req.workingDir],
          supervisorPid: 4321, workloadPid: 4322, exitCode: null, reason: "独立监工运行中",
          lastProbeSummary: "CPU 98%", freezesDestructive: false,
          createdAt: "2026-12-15T01:00:00Z", updatedAt: "2026-12-15T01:00:00Z",
        };
        hostJobs = [created];
        return created;
      }
      if (cmd === "host_job_stop") {
        hostJobs = hostJobs.map((j) => ({ ...j, state: "succeeded", reason: "已停止" }));
        return hostJobs[0] ?? null;
      }
      if (cmd === "recovery_ticket_resolve") {
        const found = tickets[0] ?? { ticketId: args.ticketId, runId: "run-1", agentId: "codex", generation: 1, reason: "429" };
        tickets = [];
        return {
          ticket: found,
          claimedByCaller: true,
          hotHandoff: args.action === "hot_handoff" ? { prompt: "承接上一段被限流的检索进展继续核对" } : null,
        };
      }
      return undefined;
    },
  });
  const ui = mountUiHarness(stub.invoke);
  try {
    let openedTasks = 0;
    let openedResearch = 0;
    let openedDesk = 0;
    const prefilled: string[] = [];

    // 1. 科研项目常态：顶部 WorkspaceFlowStrip 完全不渲染（无「科研主对话工作空间」、无「工作指引」、无超过 24 轮续聊建议）
    await ui.act(async () => {
      ui.root.render(
        ui.createElement("div", null,
          ui.createElement("div", { "data-testid": "top-strip" },
            ui.createElement(ui.WorkspaceFlowStrip, {
              cwd: f1.projectRoot, turnCount: 30,
              focusedAgent: { agentId: "claude-code", shellEnabled: true },
              onOpenSignoff: () => { openedResearch += 1; },
              onOpenDesk: () => { openedDesk += 1; },
              onOpenTasks: () => { openedTasks += 1; },
              onPrefillPrompt: (t: string) => prefilled.push(t),
            }),
          ),
          ui.createElement("div", { "data-testid": "top-actions" },
            ui.createElement(ui.ResearchChecklistButton, {
              cwd: f1.projectRoot,
              onOpen: () => { openedResearch += 1; },
            }),
          ),
        ),
      );
    });
    await ui.flush(4);
    const stripBox = ui.host.querySelector("[data-testid='top-strip']")!;
    assert.equal(stripBox.textContent ?? "", "", "科研主对话常态不得展示顶部工作指引条或续聊建议");
    assert.equal((ui.host.querySelector("[data-testid='top-actions']")!.textContent ?? "").trim(), "清单 2");

    // 2. 限流恢复票据、运行中长作业、隔离需确认三种情形分别出现单行提示，点击直达右栏「后台任务」
    tickets = [{
      ticketId: "tk-1", runId: "run-1", generation: 1, projectRoot: f1.projectRoot,
      agentId: "codex", resumeAtMs: 0, status: "pending", reason: "429 rate limit",
      createdAt: "2026-12-15T00:00:00Z", updatedAt: "2026-12-15T00:00:00Z",
    }];
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.WorkspaceFlowStrip, {
          key: "ticket-case", cwd: f1.projectRoot, turnCount: 4,
          onOpenSignoff: () => {}, onOpenDesk: () => {},
          onOpenTasks: () => { openedTasks += 1; }, onPrefillPrompt: () => {},
        }),
      );
    });
    await ui.flush(4);
    assert.match(ui.host.textContent ?? "", /限流恢复票据 1 条待处理/);
    assert.doesNotMatch(ui.host.textContent ?? "", /工作指引|科研主对话工作空间/);
    await ui.act(async () => (ui.host.querySelector("button") as HTMLButtonElement).click());
    assert.equal(openedTasks, 1);

    tickets = [];
    hostJobs = [{
      attemptId: "att-1", runId: "run-1", seq: 1, nonce: "n1", specDigest: "d1",
      projectRoot: f1.projectRoot, label: "DFT-VN", state: "running", targetKind: "local",
      targetNodeId: null, attemptDir: f1.projectRoot, resourceKeys: [f1.projectRoot],
      supervisorPid: 100, workloadPid: 101, exitCode: null, reason: "运行中",
      lastProbeSummary: null, freezesDestructive: false,
      createdAt: "2026-12-15T00:00:00Z", updatedAt: "2026-12-15T00:00:00Z",
    }];
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.WorkspaceFlowStrip, {
          key: "job-case", cwd: f1.projectRoot, turnCount: 4,
          onOpenSignoff: () => {}, onOpenDesk: () => {},
          onOpenTasks: () => { openedTasks += 1; }, onPrefillPrompt: () => {},
        }),
      );
    });
    await ui.flush(4);
    assert.match(ui.host.textContent ?? "", /长作业运行 1/);
    await ui.act(async () => (ui.host.querySelector("button") as HTMLButtonElement).click());
    assert.equal(openedTasks, 2);

    // 3. 右栏「后台任务」在科研项目下承载长作业启动/停止与限流恢复票据
    tickets = [{
      ticketId: "tk-2", runId: "run-2", generation: 1, projectRoot: f1.projectRoot,
      agentId: "codex", resumeAtMs: 0, status: "pending", reason: "429",
      createdAt: "2026-12-15T00:00:00Z", updatedAt: "2026-12-15T00:00:00Z",
    }];
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.RightPaneTasks, {
          runs: [], ports: [], loading: false, error: null,
          cwd: f1.projectRoot,
          onPrefillPrompt: (t: string) => prefilled.push(t),
          onRefresh: () => {}, onOpenPreviewUrl: () => {},
        }),
      );
    });
    await ui.flush(4);

    // 限流热接棒
    const handoffBtn = [...ui.host.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes("明示热接棒"))!;
    await ui.act(async () => handoffBtn.click());
    await ui.flush(2);
    assert.equal(prefilled.at(-1), "承接上一段被限流的检索进展继续核对");

    // 隔离体检、暂存清理、CLI 路径自检与 SSH 节点入口已撤（2026-12-25）
    assert.doesNotMatch(ui.host.textContent ?? "", /隔离体检|清理暂存|CLI 路径|SSH/);

    // 启动托管长作业并受控停止
    const cmdInput = [...ui.host.querySelectorAll("input")].find((i) => i.placeholder.includes("命令行"))!;
    await ui.act(async () => {
      const setter = Object.getOwnPropertyDescriptor(ui.w.HTMLInputElement.prototype, "value")!.set!;
      setter.call(cmdInput, "python run_dft.py");
      cmdInput.dispatchEvent(new ui.w.Event("input", { bubbles: true }));
      cmdInput.dispatchEvent(new ui.w.Event("change", { bubbles: true }));
    });
    await ui.act(async () => ([...ui.host.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes("启动托管"))!).click());
    await ui.flush(3);
    assert.match(ui.host.textContent ?? "", /#1 python/);
    await ui.act(async () => ([...ui.host.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "停止")!).click());
    await ui.flush(3);
    assert.match(ui.host.textContent ?? "", /受控停止信号/);
    assert.doesNotMatch(ui.host.textContent ?? "", /清理暂存/);

    // 4. 非科研项目（coding）保持原有顶部工作指引条，且顶栏不出现科研「清单」按钮；右栏「开始研究」承接科研引导动作
    await ui.act(async () => {
      ui.root.render(
        ui.createElement("div", null,
          ui.createElement(ui.WorkspaceFlowStrip, {
            key: "coding-strip", cwd: codingProject.path, turnCount: 2,
            onOpenSignoff: () => {}, onOpenDesk: () => {}, onPrefillPrompt: () => {},
          }),
          ui.createElement("div", { "data-testid": "coding-checklist-btn" },
            ui.createElement(ui.ResearchChecklistButton, { cwd: codingProject.path, onOpen: () => {} }),
          ),
          ui.createElement(ui.RightPaneResearchSignoff, {
            projectRoot: f1.projectRoot, activeCwd: f1.projectRoot, active: true,
            onPrefillPrompt: (t: string) => prefilled.push(t),
            onOpenDesk: () => { openedDesk += 1; },
          }),
        ),
      );
    });
    await ui.flush(4);
    assert.match(ui.host.textContent ?? "", /编译器工程 · 编程工作空间/);
    assert.match(ui.host.textContent ?? "", /工作指引/);
    assert.equal(ui.host.querySelector("[data-testid='coding-checklist-btn']")!.textContent ?? "", "");
    assert.match(ui.host.textContent ?? "", /开始研究/);
    await ui.act(async () => ([...ui.host.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes("讨论本步任务书"))!).click());
    assert.match(prefilled.at(-1) ?? "", /任务书目标、边界与交付清单/);
    await ui.act(async () => ([...ui.host.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes("开启多栏协作桌"))!).click());
    assert.equal(openedDesk, 1);
  } finally {
    await ui.cleanup();
    f1.cleanup();
  }
});

test("【T03 · A05】F1 清单关闭与展开各查看一次：顶栏「清单 2」直达「任务与清单」页，侧栏同源展示 12 篇待确认、8 篇缺全文、1 份待审报告，重复打开不重复统计，读取失败不误报 0", async () => {
  const f1 = createF1ReviewFixture();
  let progressCalls = 0;
  let mutatingProgressCalls = 0;
  let failLedger = false;
  const stub = f1.createTauriInvokeStub({
    onInvoke(cmd) {
      if (cmd === "to_fetch_progress_readonly") progressCalls += 1;
      if (cmd === "to_fetch_progress") mutatingProgressCalls += 1;
      if (cmd === "read_research_ledger" && failLedger) {
        throw new Error("只读权限拒绝访问: papers/included.json");
      }
      return undefined;
    },
  });
  const ui = mountUiHarness(stub.invoke);
  try {
    let openCalled = 0;
    for (const active of [true, false, true]) {
      await ui.act(async () => {
        ui.root.render(
          ui.createElement("div", null,
            ui.createElement("div", { "data-testid": "topbar-btn" },
              ui.createElement(ui.ResearchChecklistButton, {
                cwd: f1.projectRoot,
                active,
                onOpen: () => { openCalled += 1; },
              }),
            ),
            ui.createElement("div", { "data-testid": "right-pane" },
              ui.createElement(ui.RightPaneResearchSignoff, {
                projectRoot: f1.projectRoot,
                activeCwd: f1.projectRoot,
                active,
              }),
            ),
          ),
        );
      });
      await ui.flush(4);
    }

    const topBtnText = (ui.host.querySelector("[data-testid='topbar-btn']")!.textContent ?? "").trim();
    const paneText = ui.host.querySelector("[data-testid='right-pane']")!.textContent ?? "";
    assert.equal(topBtnText, "清单 2", "顶栏只算待确认与缺全文两组，待审报告计在「待处理」里");
    assert.match(paneText, /等你处理.*3\s*组/, "侧栏默认落在「任务与清单」并展示 3 组待处理事项");
    assert.match(paneText, /12\s*篇/, "待确认文献应展示 12 篇");
    assert.match(paneText, /还缺\s*8\s*篇/, "待获取全文应按真实缺全文口径展示 8 篇而非 11 篇");
    assert.match(paneText, /1\s*份/, "待审检索报告应展示 1 份");
    assert.equal(progressCalls, 1, "顶栏与侧栏关闭再展开共用同源快照，不重复统计");
    assert.equal(mutatingProgressCalls, 0, "清单计数严禁调用会改文件名与写配置的 to_fetch_progress");

    // 用户先切到「审阅与签字」，再点顶栏「清单 2」：必须直接切回「任务与清单」页签而不是停在签字页
    const signoffTab = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("审阅与签字"),
    )!;
    await ui.act(async () => signoffTab.click());
    assert.match(ui.host.textContent ?? "", /签字对象：/);

    const topBtn = ui.host.querySelector("[data-testid='topbar-btn'] button") as HTMLButtonElement;
    await ui.act(async () => topBtn.click());
    assert.equal(openCalled, 1);
    assert.match(ui.host.textContent ?? "", /等你处理/, "点击顶栏「清单 2」必须直接落回「任务与清单」页");

    // 读取失败时显式呈现「读取失败」状态，绝不静默显示 0；点「重试」恢复后回到 3 组
    failLedger = true;
    await ui.act(async () => {
      ui.useAppStore.getState().bumpHumanTasks();
    });
    await ui.flush(4);
    assert.equal(
      (ui.host.querySelector("[data-testid='topbar-btn']")!.textContent ?? "").trim(),
      "清单 · 读取失败",
    );
    assert.match(ui.host.textContent ?? "", /读取失败：.*只读权限拒绝访问/);

    failLedger = false;
    const retryBtn = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("重试"),
    )!;
    await ui.act(async () => retryBtn.click());
    await ui.flush(4);
    assert.equal(
      (ui.host.querySelector("[data-testid='topbar-btn']")!.textContent ?? "").trim(),
      "清单 2",
    );
  } finally {
    await ui.cleanup();
    f1.cleanup();
  }
});

test("【T04a · A06】主对话输入半句话后点待确认文献：原地开大窗不进 workspaces 页，筛选、纳入、撤销、点开 PDF 进聊天右栏文件，关窗后保留输入草稿与滚动位置并刷新计数", async () => {
  const f1 = createF1ReviewFixture();
  const stub = f1.createTauriInvokeStub();
  const ui = mountUiHarness(stub.invoke);
  try {
    ui.useAppStore.setState({
      page: "terminals",
      previewReq: null,
      projectFilePane: null,
    });
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(
          "div",
          null,
          ui.createElement(
            "div",
            { "data-testid": "topbar" },
            ui.createElement(ui.ResearchChecklistButton, {
              cwd: f1.projectRoot,
              active: true,
              onOpen: () => {},
            }),
          ),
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

    // 1. 先经顶栏「清单 2」定位到「任务与清单」，再点「待确认文献」原地打开大窗
    const topChecklistBtn = ui.host.querySelector("[data-testid='topbar'] button") as HTMLButtonElement;
    assert.equal((topChecklistBtn.textContent ?? "").trim(), "清单 2");
    await ui.act(async () => topChecklistBtn.click());

    const pendingBtn = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("待确认文献"),
    )!;
    await ui.act(async () => pendingBtn.click());
    await ui.flush(5);

    assert.equal(ui.useAppStore.getState().page, "terminals", "点开待确认文献严禁切去 workspaces 页");
    assert.equal("stepListOpenReq" in ui.useAppStore.getState(), false, "不应再存在绕行项目档案的 stepListOpenReq");
    const dialog = () => ui.w.document.body.querySelector("[role='dialog']")!;
    assert.match(dialog().textContent ?? "", /文献清单 · 核对待确认篇目/);
    assert.match(dialog().textContent ?? "", /Borderline Alkaline NiMo Electrode Durability Candidate 01/);

    // 2. 关键词筛选 → 逐篇纳入 → 一键撤销（验证磁盘 included.json 实时写入与回退）
    const searchInput = [...dialog().querySelectorAll("input")].find((i) =>
      i.placeholder.includes("搜标题"),
    )!;
    await ui.act(async () => {
      const setter = Object.getOwnPropertyDescriptor(ui.w.HTMLInputElement.prototype, "value")!.set!;
      setter.call(searchInput, "Candidate 01");
      searchInput.dispatchEvent(new ui.w.Event("input", { bubbles: true }));
      searchInput.dispatchEvent(new ui.w.Event("change", { bubbles: true }));
    });
    await ui.flush(2);
    assert.match(dialog().textContent ?? "", /待确认 1 \/ 12/);

    const includeOneBtn = [...dialog().querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "纳入",
    )!;
    await ui.act(async () => includeOneBtn.click());
    await ui.flush(4);
    assert.match(dialog().textContent ?? "", /✓ 已纳入/);
    const jsonAbs = join(f1.searchWorktreePath, "papers", "included.json");
    assert.equal(
      parseIncludedRecords(readFileSync(jsonAbs, "utf8")).filter((r) => r.decision === "pending").length,
      11,
    );

    const undoBtn = [...dialog().querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "撤销",
    )!;
    await ui.act(async () => undoBtn.click());
    await ui.flush(4);
    assert.equal(
      parseIncludedRecords(readFileSync(jsonAbs, "utf8")).filter((r) => r.decision === "pending").length,
      12,
      "点撤销后应恢复回 12 篇待确认",
    );

    // 3. 重置筛选后从大窗点开已有 PDF：走聊天右栏 previewReq（文件模块），不切页、不写项目页 projectFilePane
    const resetFilterBtn = [...dialog().querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("重置筛选"),
    )!;
    await ui.act(async () => resetFilterBtn.click());
    await ui.flush(2);
    const expandIncludedBtn = [...dialog().querySelectorAll("button")].find((b) =>
      /展开其余|高确定性|边界篇优先/.test(b.textContent ?? ""),
    );
    if (expandIncludedBtn && (expandIncludedBtn.textContent ?? "").includes("边界篇优先")) {
      await ui.act(async () => expandIncludedBtn.click());
      await ui.flush(2);
    }
    const pdfTitleBtn = [...dialog().querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("Alkaline Non-Precious Catalyst Stability Study 001"),
    )!;
    await ui.act(async () => pdfTitleBtn.click());
    await ui.flush(3);
    assert.equal(ui.useAppStore.getState().page, "terminals", "从大窗点开 PDF 不得切去项目页");
    assert.equal(ui.useAppStore.getState().projectFilePane ?? null, null);
    assert.equal(ui.useAppStore.getState().previewReq?.name, "f1-inc-001.pdf");
    assert.equal(ui.useAppStore.getState().previewReq?.root, f1.projectRoot);

    // 4. 再次原地打开、纳入 1 篇后点「完成」关窗：保留输入草稿与滚动位置，顶栏与右栏计数同步刷新为 11 篇待确认
    await ui.act(async () => pendingBtn.click());
    await ui.flush(5);
    const firstIncludeBtn = [...dialog().querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "纳入",
    )!;
    await ui.act(async () => firstIncludeBtn.click());
    await ui.flush(4);
    const finishBtn = [...dialog().querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "完成",
    )!;
    await ui.act(async () => finishBtn.click());
    await ui.flush(5);

    assert.equal(ui.useAppStore.getState().page, "terminals");
    assert.equal(composer.value, "帮我先核对工业电流密度下的");
    assert.equal(ui.host.scrollTop, 240);
    assert.equal((topChecklistBtn.textContent ?? "").trim(), "清单 2");
    assert.match(ui.host.textContent ?? "", /待确认文献11\s*篇/);
    assert.match(ui.host.textContent ?? "", /还缺\s*9\s*篇/);
  } finally {
    await ui.cleanup();
    f1.cleanup();
  }
});

test("【T04a · 共用组件与写入护栏】StepFlow 与聊天共用 PendingConfirmModal；未保存/已保存 commitToProject 精准分流；切项目关闭旧大窗且丢弃迟到响应零写入", async () => {
  const f1 = createF1ReviewFixture();
  const f3 = createF3WorkspacesFixture();
  const f1Stub = f1.createTauriInvokeStub();
  const ui1 = mountUiHarness(f1Stub.invoke);
  try {
    // 1. StepFlow（项目页）与 RightPaneResearchSignoff（聊天页）打开的是同一个 PendingConfirmModal 结构与勾选链路
    ui1.useAppStore.setState({
      page: "workspaces",
      selectProjectReq: null,
      projectFocusReq: null,
    });
    await ui1.act(async () => {
      ui1.root.render(
        ui1.createElement(ui1.StepFlow, {
          projectPath: f1.projectRoot,
          step: f1.steps[0]!,
          ws: f1.searchWorkspace,
          runStatus: "review",
          hasDraft: false,
          draft: { relPath: ".ccode/drafts/lit-search.md", exists: false, text: null },
          onSeed() {},
          onStart() {},
        }),
      );
    });
    await ui1.flush(5);
    let enlargePendingBtn = [...ui1.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("放大筛选"),
    );
    if (!enlargePendingBtn) {
      const unfoldPendingBtn = [...ui1.host.querySelectorAll("button")].find((b) =>
        (b.textContent ?? "").includes("文献清单"),
      )!;
      await ui1.act(async () => unfoldPendingBtn.click());
      await ui1.flush(2);
      enlargePendingBtn = [...ui1.host.querySelectorAll("button")].find((b) =>
        (b.textContent ?? "").includes("放大筛选"),
      );
    }
    await ui1.act(async () => enlargePendingBtn!.click());
    await ui1.flush(4);
    const stepFlowDialog = ui1.w.document.body.querySelector("[role='dialog']:not(.ccode-exiting)")!;
    assert.match(stepFlowDialog.textContent ?? "", /文献清单 · 核对待确认篇目/);
    assert.match(stepFlowDialog.textContent ?? "", /纳入其余 12 篇待确认/);
    const closeStepFlowBtn = [...stepFlowDialog.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "完成",
    )!;
    await ui1.act(async () => closeStepFlowBtn.click());
    await ui1.flush(2);

    // 2. F3 未保存步骤（commitToProject=false）vs 已保存步骤（commitToProject=true）的写入根与自动提交行为
    let activeCaseWs = f3.projectA.cases.activeUnmerged.workspace;
    const commitCalls: Array<{ projectRoot: string; paths: string[] }> = [];
    let gateWriteCheck: Promise<void> | null = null;
    const ui3 = mountUiHarness(async (cmd, args) => {
      const p = String(args.path ?? "");
      if (cmd === "list_projects") return [f3.projectA.project, f3.projectB.project];
      if (cmd === "read_project_config") {
        if (gateWriteCheck) await gateWriteCheck;
        return p.includes("项目 B")
          ? structuredClone(f3.projectB.configRead)
          : structuredClone(f3.projectA.configRead);
      }
      if (cmd === "list_workspaces") {
        return [structuredClone(activeCaseWs), structuredClone(f3.projectB.activeWorkspace)];
      }
      if (cmd === "workspace_health") {
        const id = String(args.id ?? "");
        const isSaved = id === f3.projectA.cases.savedKeepCopy.workspace.id;
        return {
          uncommitted: false, ahead: isSaved ? 0 : 1, behind: 0, conflict: false, conflictFiles: [],
          mainOffBase: false, mainDirty: false, staleBase: false, readyToMerge: !isSaved,
        };
      }
      if (cmd === "workspace_drift") return null;
      if (cmd === "list_dir" || cmd === "list_human_task_states") return [];
      if (cmd === "journal_metrics_status") return { available: false, journalCount: 0 };
      if (cmd === "read_research_ledger" || cmd === "read_file_preview") {
        const abs = resolve(p);
        if (!readFileSync(abs, "utf8")) return null;
        return { text: readFileSync(abs, "utf8"), truncated: false, revision: "rev-f3" };
      }
      if (cmd === "save_research_ledger") {
        writeFileSync(resolve(p), String(args.content ?? args.text ?? ""), "utf8");
        return "rev-f3-next";
      }
      if (cmd === "commit_project_ledger") {
        commitCalls.push({ projectRoot: String(args.projectRoot), paths: (args.paths as string[]) ?? [] });
        return null;
      }
      return null;
    });
    try {
      // 2a. 未保存步骤（activeUnmerged）：只写工作区副本，不调用 commit_project_ledger，项目根哈希不变
      await ui3.act(async () => {
        ui3.root.render(
          ui3.createElement(ui3.RightPaneResearchSignoff, {
            projectRoot: f3.projectA.root, activeCwd: f3.projectA.root, active: true,
          }),
        );
      });
      await ui3.flush(4);
      const openBtn = () => [...ui3.host.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes("待确认文献"))!;
      await ui3.act(async () => openBtn().click());
      await ui3.flush(5);
      const incBtn1 = [...ui3.w.document.body.querySelectorAll("[role='dialog'] button")].find(
        (b) => (b.textContent ?? "").trim() === "纳入",
      )!;
      await ui3.act(async () => incBtn1.click());
      await ui3.flush(4);
      assert.equal(commitCalls.length, 0, "未保存步骤 commitToProject=false，不得自动向主仓提交台账");
      assert.deepEqual(hashLedgerFiles(f3.projectA.root), f3.projectA.rootCorpus.initialHashes);
      assert.notEqual(
        hashLedgerFiles(f3.projectA.cases.activeUnmerged.workspace.worktreePath)["papers/included.json"],
        f3.projectA.cases.activeUnmerged.corpus.initialHashes["papers/included.json"],
      );
      await ui3.act(async () =>
        ([...ui3.w.document.body.querySelectorAll("[role='dialog'] button")].find((b) => (b.textContent ?? "").trim() === "完成")!).click(),
      );
      await ui3.flush(3);

      // 2b. 已保存步骤（savedKeepCopy）：写项目根并触发 commit_project_ledger，旧保留副本哈希原封不动
      activeCaseWs = f3.projectA.cases.savedKeepCopy.workspace;
      await ui3.act(async () => openBtn().click());
      await ui3.flush(5);
      const incBtn2 = [...ui3.w.document.body.querySelectorAll("[role='dialog'] button")].find(
        (b) => (b.textContent ?? "").trim() === "纳入",
      )!;
      await ui3.act(async () => incBtn2.click());
      await ui3.flush(4);
      assert.equal(commitCalls.length, 1, "已保存步骤 commitToProject=true，写后应自动提交项目根台账");
      assert.equal(commitCalls[0]?.projectRoot, f3.projectA.root);
      assert.deepEqual(
        hashLedgerFiles(f3.projectA.cases.savedKeepCopy.workspace.worktreePath),
        f3.projectA.cases.savedKeepCopy.corpus.initialHashes,
      );

      // 3. 切项目防误写：在项目 A 大窗里点击「纳入」触发写入前重验挂起期间切到项目 B，旧大窗立即关闭且迟到重验返回后零写入
      const hashesABeforeSwitch = hashLedgerFiles(f3.projectA.root);
      const hashesBBeforeSwitch = hashLedgerFiles(f3.projectB.activeWorkspace.worktreePath);
      let releaseWriteCheck!: () => void;
      gateWriteCheck = new Promise<void>((r) => {
        releaseWriteCheck = r;
      });
      const incBtn3 = [...ui3.w.document.body.querySelectorAll("[role='dialog'] button")].find(
        (b) => (b.textContent ?? "").trim() === "纳入",
      )!;
      await ui3.act(async () => {
        incBtn3.click();
      });
      // 写入重验在途时切到项目 B：旧大窗必须立即关闭
      gateWriteCheck = null;
      await ui3.act(async () => {
        ui3.root.render(
          ui3.createElement(ui3.RightPaneResearchSignoff, {
            projectRoot: f3.projectB.root, activeCwd: f3.projectB.root, active: true,
          }),
        );
      });
      await ui3.flush(3);
      assert.equal(
        ui3.w.document.body.querySelector("[role='dialog']:not(.ccode-exiting)"),
        null,
        "切项目后旧可写大窗应立即关闭",
      );
      await ui3.act(async () => {
        releaseWriteCheck();
      });
      await ui3.flush(4);
      assert.deepEqual(hashLedgerFiles(f3.projectA.root), hashesABeforeSwitch, "切项目后的迟到写入重验严禁再改写项目 A");
      assert.deepEqual(
        hashLedgerFiles(f3.projectB.activeWorkspace.worktreePath),
        hashesBBeforeSwitch,
        "切项目后的旧请求严禁串写项目 B",
      );
    } finally {
      await ui3.cleanup();
    }
  } finally {
    await ui1.cleanup();
    f1.cleanup();
    f3.cleanup();
  }
});

test("【T04b · A07】主对话原地打开待获取全文大窗并拖入 PDF：可按影响因子排序、看出版社、无自动登录购买，返回保留原筛选与焦点，且独占拖放仲裁使 match_dropped_paper 仅触发一次、聊天附件栏不出现该 PDF", async () => {
  const f1 = createF1ReviewFixture();
  const droppedPdf = join(f1.baseDir, "f1-inc-089-downloaded.pdf");
  const afterClosePdf = join(f1.baseDir, "chat-only-note.pdf");
  writeFileSync(droppedPdf, "%PDF-1.4\n%%EOF\n", "utf8");
  writeFileSync(afterClosePdf, "%PDF-1.4\n%%EOF\n", "utf8");
  let matchedCount = 0;
  const stub = f1.createTauriInvokeStub({
    onInvoke(cmd) {
      if (cmd === "match_dropped_paper") {
        matchedCount += 1;
        writeFileSync(join(f1.projectRoot, "papers", "f1-inc-089.pdf"), "%PDF-1.4\n%%EOF\n", "utf8");
        return { name: "f1-inc-089.pdf", matchedTitle: f1.missingRecords[0]!.title };
      }
      return undefined;
    },
  });
  const ui = mountUiHarness(stub.invoke);
  try {
    ui.useAppStore.setState({
      page: "terminals",
      selectProjectReq: null,
      projectFocusReq: null,
      previewReq: null,
      projectFilePane: null,
    });

    // 同屏挂载顶栏「清单 2」、主聊天 ChatSurface 与右栏 RightPaneResearchSignoff，复现整窗 onDragDropEvent 多监听场景
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(
          "div",
          null,
          ui.createElement(
            "div",
            { "data-testid": "topbar" },
            ui.createElement(ui.ResearchChecklistButton, {
              cwd: f1.projectRoot,
              active: true,
              onOpen: () => {},
            }),
          ),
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
    await ui.flush(5);

    // 1. 经顶栏「清单 2」落到「任务与清单」，再点「待获取全文」原地打开大窗
    const topChecklistBtn = ui.host.querySelector("[data-testid='topbar'] button") as HTMLButtonElement;
    assert.equal((topChecklistBtn.textContent ?? "").trim(), "清单 2");
    await ui.act(async () => topChecklistBtn.click());

    const paywallBtn = () =>
      [...ui.host.querySelectorAll("button")].find((b) =>
        (b.textContent ?? "").includes("待获取全文"),
      )!;
    await ui.act(async () => paywallBtn().click());
    await ui.flush(6);

    assert.equal(ui.useAppStore.getState().page, "terminals", "点缺全文应在当前聊天原地打开大窗");
    const activeDialog = () =>
      ui.w.document.body.querySelector("[role='dialog']:not(.ccode-exiting)")!;
    assert.match(activeDialog().textContent ?? "", /待获取全文清单（还缺\s*8\s*篇）/);
    assert.match(activeDialog().textContent ?? "", /IF\s+\d+\.\d/, "应展示期刊影响因子标签");
    assert.ok(
      [...activeDialog().querySelectorAll("button")].some((b) => (b.textContent ?? "").trim() === "官网"),
      "未获取条目应提供出版社「官网」入口",
    );
    assert.ok(
      [...activeDialog().querySelectorAll("button")].some((b) => (b.textContent ?? "").trim() === "访问方式"),
      "大窗页脚应提供机构访问方式入口",
    );

    // 2. 切换按影响因子从高到低排序，并点击一篇聚焦记录行位置
    const sortSelect = activeDialog().querySelector(SELECT)!;
    await pickOption(ui.act, sortSelect, "if-desc");
    await ui.flush(2);
    const orderedRows = [...activeDialog().querySelectorAll("li[data-to-fetch-line]")];
    assert.match(
      orderedRows[0]?.textContent ?? "",
      /Stability Study 096/,
      "按影响因子降序排序后，IF 最高的 096 应排到最前",
    );

    const focusRowBtn = orderedRows[0]!.querySelector("button") as HTMLButtonElement;
    await ui.act(async () => focusRowBtn.click());
    await ui.flush(1);
    const focusedLine = orderedRows[0]!.getAttribute("data-to-fetch-line");
    assert.ok(focusedLine);

    // 3. 拖入已下载的 PDF（含 over + drop）：独占仲裁确保仅 match_dropped_paper 触发一次，聊天附件栏不出现该文件
    await ui.act(async () => {
      ui.emitDragDrop({
        type: "over",
        position: { x: 400, y: 300 },
        paths: [droppedPdf],
      });
    });
    assert.doesNotMatch(ui.host.textContent ?? "", /松开添加/, "上层大窗占用期间聊天区不得弹出松开添加蒙层");

    await ui.act(async () => {
      ui.emitDragDrop({
        type: "drop",
        position: { x: 400, y: 300 },
        paths: [droppedPdf],
      });
    });
    await ui.flush(6);

    assert.equal(matchedCount, 1, "待获取全文大窗应原地接收且仅触发 match_dropped_paper 一次");
    assert.equal(
      stub.calls.filter((c) => c.cmd === "match_dropped_paper").length,
      1,
      "后端 match_dropped_paper 命令只允许被调用一次",
    );
    assert.equal(
      stub.calls.some((c) => /^inst_/.test(c.cmd)),
      false,
      "不得自动触发机构登录或购买请求",
    );
    const chatAttachmentLeak =
      (ui.host.textContent ?? "").includes("f1-inc-089-downloaded.pdf") ||
      (ui.host.textContent ?? "").includes("f1-inc-089.pdf");
    assert.equal(chatAttachmentLeak, false, "上层大窗占用拖放时，聊天输入框附件栏不得出现该 PDF");
    assert.match(activeDialog().textContent ?? "", /已对上并保存：f1-inc-089\.pdf/);
    assert.match(activeDialog().textContent ?? "", /还缺\s*7/);

    // 4. 从大窗点已存 PDF 进聊天右栏「文件」预览，再重开待获取全文：保留先前的 IF 降序筛选与焦点行
    const savedRowBtn = [...activeDialog().querySelectorAll("li[data-to-fetch-line] button")].find((b) =>
      (b.textContent ?? "").includes("Stability Study 088"),
    )!;
    await ui.act(async () => savedRowBtn.click());
    await ui.flush(4);
    assert.equal(ui.useAppStore.getState().page, "terminals");
    assert.equal(ui.useAppStore.getState().previewReq?.name, "f1-inc-088.pdf");
    assert.match(ui.host.textContent ?? "", /还缺\s*7\s*篇/);

    // 关窗后拖放占用已释放：此时向聊天区拖入普通 PDF 应正常进入聊天附件栏
    await ui.act(async () => {
      ui.emitDragDrop({
        type: "drop",
        position: { x: 400, y: 300 },
        paths: [afterClosePdf],
      });
    });
    await ui.flush(3);
    assert.equal(matchedCount, 1, "大窗关闭后拖入聊天区的文件不得再触发待获取匹配");
    assert.equal((ui.host.textContent ?? "").includes("chat-only-note.pdf"), true, "大窗释放占用后聊天拖放附件恢复正常");

    // 重新打开待获取全文大窗：原排序（if-desc）与刚才点开的焦点行（088）完整保留
    await ui.act(async () => paywallBtn().click());
    await ui.flush(5);
    const reopenedSelect = activeDialog().querySelector(SELECT) as HTMLButtonElement;
    assert.equal(reopenedSelect.value, "if-desc", "返回重开后应保留原影响因子降序排序");
    const reopenedRows = [...activeDialog().querySelectorAll("li[data-to-fetch-line]")];
    assert.match(reopenedRows[0]?.textContent ?? "", /Stability Study 096/);
    const spotlightRow = activeDialog().querySelector("li.ring-cta-bd");
    assert.match(spotlightRow?.textContent ?? "", /Stability Study 088/, "返回重开后应保留上次聚焦行高亮");
  } finally {
    await ui.cleanup();
    f1.cleanup();
  }
});

test("【T04b · A08】F3 清单读到一半切到同名步骤的项目 B、旧项目 A 响应迟到：不串数据、不误开窗、不响应旧项目写操作", async () => {
  const f3 = createF3WorkspacesFixture();
  const droppedPdf = join(f3.baseDir, "a08-late-drop.pdf");
  writeFileSync(droppedPdf, "%PDF-1.4\n%%EOF\n", "utf8");

  let resolveSlowLedgerA!: (value: { text: string; truncated: boolean; revision: string }) => void;
  const slowLedgerA = new Promise<{ text: string; truncated: boolean; revision: string }>((r) => {
    resolveSlowLedgerA = r;
  });
  let gateConfigA: Promise<void> | null = null;
  let matchDroppedCalls = 0;

  const ui = mountUiHarness(async (cmd, args) => {
    const p = String(args.path ?? "");
    if (cmd === "read_project_config") {
      if (p.includes("项目 A") && gateConfigA) await gateConfigA;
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
    if (cmd === "workspace_health") {
      return {
        uncommitted: false, ahead: 1, behind: 0, conflict: false, conflictFiles: [],
        mainOffBase: false, mainDirty: false, staleBase: false, readyToMerge: true,
      };
    }
    if (cmd === "workspace_drift") return null;
    if (cmd === "to_fetch_progress" || cmd === "to_fetch_progress_readonly") return [];
    if (cmd === "journal_metrics_status") return { available: false, journalCount: 0 };
    if (cmd === "match_dropped_paper") {
      matchDroppedCalls += 1;
      return { name: "a08-late-drop.pdf", matchedTitle: "late" };
    }
    if (cmd === "read_research_ledger") {
      if (p.includes("项目 A") && slowLedgerGateOpen === false) return await slowLedgerA;
      const abs = resolve(p);
      return {
        text: readFileSync(abs, "utf8"),
        truncated: false,
        revision: p.includes("项目 A") ? "rev-a-live" : "rev-b-1",
      };
    }
    return null;
  });
  let slowLedgerGateOpen = false;

  try {
    // 1. 不串数据：先打开项目 A，使其 read_research_ledger 处于在途挂起态，再切到同名步骤的项目 B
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

    // 此时旧项目 A 的慢台账响应迟到返回——严禁覆盖当前项目 B 的清单
    slowLedgerGateOpen = true;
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

    // 2. 不误开窗：切回项目 A 后点「待获取全文」，在其目标重验挂起途中切去项目 B，迟到返回不得弹出项目 A 大窗
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.RightPaneResearchSignoff, {
          projectRoot: f3.projectA.root,
          activeCwd: f3.projectA.cases.activeUnmerged.workspace.worktreePath,
          active: true,
        }),
      );
    });
    await ui.flush(4);

    let releaseOpenTargetA!: () => void;
    gateConfigA = new Promise<void>((r) => {
      releaseOpenTargetA = r;
    });
    const paywallBtnA = () =>
      [...ui.host.querySelectorAll("button")].find((b) =>
        (b.textContent ?? "").includes("待获取全文"),
      )!;
    await ui.act(async () => {
      paywallBtnA().click();
    });

    gateConfigA = null;
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.RightPaneResearchSignoff, {
          projectRoot: f3.projectB.root,
          activeCwd: f3.projectB.activeWorkspace.worktreePath,
          active: true,
        }),
      );
    });
    await ui.flush(3);
    await ui.act(async () => {
      releaseOpenTargetA();
    });
    await ui.flush(4);
    assert.equal(
      ui.w.document.body.querySelector("[role='dialog']:not(.ccode-exiting)"),
      null,
      "切项目后旧项目的迟到开窗请求不得误弹出大窗",
    );

    // 3. 不响应旧项目写操作：在项目 A 打开待获取全文大窗，触发拖入写入前重验挂起期间切到项目 B，旧大窗立即关闭且零写入
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.RightPaneResearchSignoff, {
          projectRoot: f3.projectA.root,
          activeCwd: f3.projectA.cases.activeUnmerged.workspace.worktreePath,
          active: true,
        }),
      );
    });
    await ui.flush(4);
    await ui.act(async () => paywallBtnA().click());
    await ui.flush(5);
    assert.ok(ui.w.document.body.querySelector("[role='dialog']:not(.ccode-exiting)"));

    let releaseWriteCheckA!: () => void;
    gateConfigA = new Promise<void>((r) => {
      releaseWriteCheckA = r;
    });
    await ui.act(async () => {
      ui.emitDragDrop({
        type: "drop",
        position: { x: 400, y: 300 },
        paths: [droppedPdf],
      });
    });

    gateConfigA = null;
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.RightPaneResearchSignoff, {
          projectRoot: f3.projectB.root,
          activeCwd: f3.projectB.activeWorkspace.worktreePath,
          active: true,
        }),
      );
    });
    await ui.flush(3);
    assert.equal(
      ui.w.document.body.querySelector("[role='dialog']:not(.ccode-exiting)"),
      null,
      "切项目后旧项目的待获取全文大窗应立即关闭",
    );

    await ui.act(async () => {
      releaseWriteCheckA();
    });
    await ui.flush(4);
    assert.equal(matchDroppedCalls, 0, "切项目后的迟到写入重验返回后严禁再调用 match_dropped_paper");
  } finally {
    await ui.cleanup();
    f3.cleanup();
  }
});

test("【T05 · A09】F3 四种工作区状态分别打开与编辑清单：未合入写对应副本，已保存写项目根，归档未采纳不当作已完成且旧副本哈希不变", async () => {
  const f3 = createF3WorkspacesFixture();
  let currentWs = f3.projectA.cases.activeUnmerged.workspace;
  const ui = mountUiHarness(async (cmd, args) => {
    if (cmd === "read_project_config") return structuredClone(f3.projectA.configRead);
    if (cmd === "list_workspaces") return [structuredClone(currentWs)];
    if (cmd === "workspace_health") {
      return {
        uncommitted: false,
        ahead: currentWs.mergedAt ? 0 : 1,
        behind: 0,
        conflict: false,
        conflictFiles: [],
        mainOffBase: false,
        mainDirty: false,
        staleBase: false,
        readyToMerge: !currentWs.mergedAt && currentWs.status === "active",
      };
    }
    if (cmd === "to_fetch_progress" || cmd === "to_fetch_progress_readonly") return [];
    if (cmd === "read_research_ledger") {
      const abs = resolve(String(args.path ?? ""));
      return { text: readFileSync(abs, "utf8"), truncated: false, revision: "rev-f3" };
    }
    if (cmd === "drop_fetch_line") {
      const abs = resolve(String(args.path ?? ""));
      const title = String(args.title ?? "").trim();
      const next = readFileSync(abs, "utf8")
        .split("\n")
        .filter((l) => !(title && l.includes(title)))
        .join("\n");
      writeFileSync(abs, next, "utf8");
      return true;
    }
    return null;
  });
  try {
    // 1. 活跃未合入：步骤展示为「独立副本进行中」，编辑只写对应副本，项目根哈希不变
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.RightPaneResearchSignoff, {
          projectRoot: f3.projectA.root,
          activeCwd: currentWs.worktreePath,
          active: true,
        }),
      );
    });
    await ui.flush(4);
    await ui.act(async () =>
      ([...ui.host.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes("任务与清单"))!).click(),
    );
    assert.ok(ui.host.querySelector("[data-step-status='active_worktree']"));
    await ui.act(async () =>
      ([...ui.host.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "移出")!).click(),
    );
    await ui.flush(4);
    assert.deepEqual(hashLedgerFiles(f3.projectA.root), f3.projectA.rootCorpus.initialHashes, "未合入时编辑清单不得污染项目根");
    assert.notEqual(
      hashLedgerFiles(currentWs.worktreePath)["papers/to-fetch.md"],
      f3.projectA.cases.activeUnmerged.corpus.initialHashes["papers/to-fetch.md"],
    );

    // 2. 已保存保留副本 & 已保存并归档：步骤展示为「已采纳」，编辑均只写项目根，两份旧副本哈希保持不变
    const rootFetchHashBeforeSaved = hashLedgerFiles(f3.projectA.root)["papers/to-fetch.md"];
    for (const savedKey of ["savedKeepCopy", "savedArchived"] as const) {
      currentWs = f3.projectA.cases[savedKey].workspace;
      await ui.act(async () => {
        ui.root.render(
          ui.createElement(ui.RightPaneResearchSignoff, {
            projectRoot: f3.projectA.root,
            activeCwd: f3.projectA.root,
            active: false,
          }),
        );
      });
      await ui.act(async () => {
        ui.root.render(
          ui.createElement(ui.RightPaneResearchSignoff, {
            projectRoot: f3.projectA.root,
            activeCwd: f3.projectA.root,
            active: true,
          }),
        );
      });
      await ui.flush(5);
      assert.match(ui.host.textContent ?? "", /已采纳/);
      const rmBtn = [...ui.host.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "移出");
      assert.ok(rmBtn, `${f3.projectA.cases[savedKey].label} 应读项目根待获取条目`);
      await ui.act(async () => rmBtn!.click());
      await ui.flush(4);
      assert.deepEqual(
        hashLedgerFiles(currentWs.worktreePath),
        f3.projectA.cases[savedKey].corpus.initialHashes,
        `${f3.projectA.cases[savedKey].label} 的旧副本哈希必须保持原样`,
      );
    }
    assert.notEqual(
      hashLedgerFiles(f3.projectA.root)["papers/to-fetch.md"],
      rootFetchHashBeforeSaved,
      "已保存步骤编辑清单应落入项目根 papers/to-fetch.md",
    );

    // 3. 归档未采纳（status=archived, mergedAt=null）：展示「归档未采纳」，不当作已完成，且旧副本哈希不变
    const unadopted = f3.projectA.cases.archivedUnadopted;
    currentWs = unadopted.workspace;
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.RightPaneResearchSignoff, {
          projectRoot: f3.projectA.root,
          activeCwd: f3.projectA.root,
          active: false,
        }),
      );
    });
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.RightPaneResearchSignoff, {
          projectRoot: f3.projectA.root,
          activeCwd: f3.projectA.root,
          active: true,
        }),
      );
    });
    await ui.flush(5);
    assert.doesNotMatch(
      ui.host.textContent ?? "",
      /已保存进项目根|已采纳/,
      "归档未采纳（status=archived, mergedAt=null）不得当作已保存/已采纳完成展示",
    );
    assert.match(ui.host.textContent ?? "", /归档未采纳/);
    assert.deepEqual(hashLedgerFiles(unadopted.workspace.worktreePath), unadopted.corpus.initialHashes);
  } finally {
    await ui.cleanup();
    f3.cleanup();
  }
});

test("【T05 · A10】F1→F2 完成 8 纳入、4 排除、6 份全文、2 份仅摘要：仅摘要落盘 to-fetch.md，两处计数同步为 104 纳入 / 102 全文 / 2 仅摘要 / 0 缺全文，报告未审时仍有 1 组，且事件与运行结束自动刷新", async () => {
  const f1 = createF1ReviewFixture();
  // 先把 12 篇待定更新为 8 纳入（均补齐全文 PDF）+ 4 排除，再给原 8 篇缺全文中的 5 篇先补入 PDF，第 6 篇通过 inst-papers-changed 模拟外部补入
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
  for (let i = 0; i < 5; i += 1) {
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
        ui.createElement(
          "div",
          null,
          ui.createElement(
            "div",
            { "data-testid": "a10-topbar" },
            ui.createElement(ui.ResearchChecklistButton, {
              cwd: f1.projectRoot,
              active: true,
              onOpen: () => {},
            }),
          ),
          ui.createElement(ui.RightPaneResearchSignoff, {
            projectRoot: f1.projectRoot,
            activeCwd: f1.projectRoot,
            active: true,
          }),
        ),
      );
    });
    await ui.flush(5);
    assert.match(ui.host.textContent ?? "", /还缺\s*3\s*篇/);

    // 1. 第 6 篇全文（f1-inc-094）落入 papers/ 并推送 inst-papers-changed：无需手工刷新即自动从还缺 3 篇降为还缺 2 篇
    writeFileSync(join(f1.projectRoot, "papers", `${f1.missingRecords[5]!.id}.pdf`), "%PDF-1.4\n%%EOF\n", "utf8");
    await ui.act(async () => {
      ui.emitTauriEvent("inst-papers-changed", { projectRoot: f1.projectRoot });
    });
    await ui.flush(5);
    assert.match(ui.host.textContent ?? "", /还缺\s*2\s*篇/);

    // 2. 原地打开待获取全文大窗，将剩余 2 篇（f1-inc-095、f1-inc-096）点击「跳过」标为仅摘要并关闭大窗
    const openPaywallBtn = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("待获取全文"),
    )!;
    await ui.act(async () => openPaywallBtn.click());
    await ui.flush(5);

    const dialog = () => ui.w.document.body.querySelector("[role='dialog']:not(.ccode-exiting)")!;
    for (let round = 0; round < 2; round += 1) {
      const skipBtn = [...dialog().querySelectorAll("button")].find(
        (b) => (b.textContent ?? "").trim() === "跳过",
      )!;
      await ui.act(async () => skipBtn.click());
      await ui.flush(4);
    }
    const closeBtn = [...dialog().querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "关闭",
    )!;
    await ui.act(async () => closeBtn.click());
    await ui.flush(4);

    // 3. 核对盘上 to-fetch.md 已写入 2 处 [仅摘要]，未污染 localStorage，且顶栏与右栏及 StepFlow 统计行完全同源
    const toFetchOnDisk = readFileSync(join(f1.searchWorktreePath, "papers", "to-fetch.md"), "utf8");
    assert.equal((toFetchOnDisk.match(/\[仅摘要\]/g) ?? []).length, 2, "2 篇仅摘要决定应写入 to-fetch.md 文件前缀");
    assert.equal(readToFetchSkipped(f1.projectRoot).size, 0, "不得再向 localStorage 写入仅摘要标记");

    const topBtnText = (ui.host.querySelector("[data-testid='a10-topbar']")!.textContent ?? "").trim();
    assert.doesNotMatch(topBtnText, /^清单 \d/, "只剩检索报告待审时，清单不再重复计数");
    assert.match(topBtnText, /^清单/, "入口仍在，点开能看到步骤与任务书");

    const text = ui.host.textContent ?? "";
    assert.doesNotMatch(text, /还缺\s*[1-9]\d*\s*篇/, "缺全文应已清零");
    assert.match(text, /纳入\s*104\s*篇/);
    assert.match(text, /全文\s*102/);
    assert.match(text, /仅摘要\s*2/, "2 篇仅摘要应单独列出");
    assert.match(text, /1\s*组/, "检索报告未审时右栏汇总应保留 1 组");

    const stepLineParts = await ui.searchCountLineWithFiles(
      f1.projectRoot,
      readFileSync(join(f1.searchWorktreePath, "papers", "included.json"), "utf8"),
      [f1.searchWorktreePath, f1.projectRoot],
    );
    assert.deepEqual(stepLineParts, ["纳入 104 篇（综述 12）", "已有全文 102", "仅摘要 2"]);

    // 4. 模拟检索工作区后台 Agent 会话运行结束（working -> done）且盘上台账被 Agent 新增 1 条待获取：自动触发清单重算
    ui.useAppStore.setState({
      terminalRunInputs: [
        {
          tabId: "tab-bg-search",
          title: "文献检索",
          agentId: "claude-code",
          model: "sonnet",
          cwd: f1.searchWorktreePath,
          running: true,
          shell: false,
          attention: "working",
        },
      ],
    });
    writeFileSync(
      join(f1.searchWorktreePath, "papers", "to-fetch.md"),
      toFetchOnDisk.replace(
        "\n---\n",
        "\n12. Extra Industrial Stack Paper — Joule (2025) — https://doi.org/10.1000/f1-extra-097\n\n---\n",
      ),
      "utf8",
    );
    await ui.act(async () => {
      ui.useAppStore.setState({
        terminalRunInputs: [
          {
            tabId: "tab-bg-search",
            title: "文献检索",
            agentId: "claude-code",
            model: "sonnet",
            cwd: f1.searchWorktreePath,
            running: true,
            shell: false,
            attention: "done",
          },
        ],
      });
    });
    await ui.flush(5);
    assert.equal(
      (ui.host.querySelector("[data-testid='a10-topbar']")!.textContent ?? "").trim(),
      "清单 1",
      "对话运行结束后应自动重算清单并识别新增的 1 篇缺全文（文献事项 0 → 1）",
    );
    assert.match(ui.host.textContent ?? "", /还缺\s*1\s*篇/);
  } finally {
    await ui.cleanup();
    f1.cleanup();
  }
});

test("【T05 · A11】F3 模拟清单缺失、超大题录截断、解析失败、只读报错与 RIS 局部写入失败：不误报 0 或完成，明确指出失败文件并仅重试失败项", async () => {
  const f3 = createF3WorkspacesFixture();
  const activeWs = f3.projectA.cases.activeUnmerged.workspace;
  let mode: "missing" | "truncated" | "corrupt" | "readonly" | "ris-fail" | "ok" = "missing";
  let clearedCount = 0;
  const savedFiles: string[] = [];
  const ui = mountUiHarness(async (cmd, args) => {
    const p = String(args.path ?? "");
    if (cmd === "read_project_config") return structuredClone(f3.projectA.configRead);
    if (cmd === "list_workspaces") return [structuredClone(activeWs)];
    if (cmd === "workspace_health") {
      return {
        uncommitted: false,
        ahead: 1,
        behind: 0,
        conflict: false,
        conflictFiles: [],
        mainOffBase: false,
        mainDirty: false,
        staleBase: false,
        readyToMerge: true,
      };
    }
    if (cmd === "to_fetch_progress" || cmd === "to_fetch_progress_readonly") return [];
    if (cmd === "list_dir") return [];
    if (cmd === "journal_metrics_status") return { available: false, journalCount: 0 };
    if (cmd === "read_research_ledger") {
      if (mode === "missing") throw new Error("清单文件缺失: papers/to-fetch.md");
      if (mode === "truncated") {
        return {
          text: "[",
          truncated: true,
          revision: null,
          readOnlyReason: "超大题录文件超过上限: papers/included.json",
        };
      }
      if (mode === "corrupt" && p.endsWith("included.json")) {
        return { text: "{broken-json", truncated: false, revision: "rev-corrupt", readOnlyReason: null };
      }
      const abs = resolve(p);
      return { text: readFileSync(abs, "utf8"), truncated: false, revision: "rev-1" };
    }
    if (cmd === "save_research_ledger") {
      if (mode === "readonly") throw new Error("只读权限拒绝写入: papers/included.json");
      if (mode === "ris-fail" && p.endsWith("to-fetch.ris")) {
        throw new Error("RIS 写入失败: papers/to-fetch.ris");
      }
      savedFiles.push(p.replace(/\\/g, "/").split("/papers/")[1] ?? p);
      writeFileSync(resolve(p), String(args.content ?? args.text ?? ""), "utf8");
      return "rev-2";
    }
    return null;
  });
  try {
    // 1. 清单缺失：顶栏汇总与底部内联区均不得误报为「暂无 / 0 篇」，须指出失败文件并提供重试
    await ui.act(async () => {
      ui.root.render(
        ui.createElement(ui.RightPaneResearchSignoff, {
          projectRoot: f3.projectA.root,
          activeCwd: activeWs.worktreePath,
          active: true,
        }),
      );
    });
    await ui.flush(4);
    const tasksTab = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("任务与清单"),
    );
    if (tasksTab) await ui.act(async () => tasksTab.click());
    assert.doesNotMatch(ui.host.textContent ?? "", /暂无待获取全文条目/, "台账缺失时严禁误报为 0 篇或暂无");
    assert.match(ui.host.textContent ?? "", /papers\/to-fetch\.md/);
    assert.ok([...ui.host.querySelectorAll("button")].some((b) => (b.textContent ?? "").includes("重试")));

    // 2. 超大题录截断 / JSON 解析失败 / 只读 / RIS 局部写失败：均单独显示失败原因与重试，且不得提前触发 onCleared
    for (const nextMode of ["truncated", "corrupt", "readonly", "ris-fail"] as const) {
      mode = nextMode;
      savedFiles.length = 0;
      await ui.act(async () => {
        ui.root.render(
          ui.createElement(ui.PendingConfirmList, {
            worktreePath: activeWs.worktreePath,
            projectRoot: f3.projectA.root,
            refreshKey: nextMode,
            onCleared: () => {
              clearedCount += 1;
            },
          }),
        );
      });
      await ui.flush(4);
      if (nextMode === "truncated" || nextMode === "corrupt") {
        assert.match(ui.host.textContent ?? "", /papers\/included\.json/);
        assert.doesNotMatch(ui.host.textContent ?? "", /清单是空的/);
        assert.ok([...ui.host.querySelectorAll("button")].some((b) => (b.textContent ?? "").includes("重试")));
      }
      const includeBtn = [...ui.host.querySelectorAll("button")].find(
        (b) => (b.textContent ?? "").trim() === "纳入",
      );
      if (includeBtn) await ui.act(async () => includeBtn.click());
      await ui.flush(4);
    }
    assert.equal(clearedCount, 0, "截断、解析失败、只读或 RIS 局部写失败时均不得提前宣告人工事项完成");

    // 3. RIS 局部写失败恢复验证：已成功写入 included.json / included.md / endnote-import.ris / to-fetch.md，仅 papers/to-fetch.ris 失败；
    //    点「重试失败项」时只重试 papers/to-fetch.ris，已成功文件绝不重复写
    assert.deepEqual(
      savedFiles,
      ["included.json", "included.md", "endnote-import.ris", "to-fetch.md"],
      "首次纳入应完成其余台账并精确停在失败的 to-fetch.ris",
    );
    assert.match(ui.host.textContent ?? "", /papers\/to-fetch\.ris/);
    const retryFailedBtn = [...ui.host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("重试失败项"),
    );
    assert.ok(retryFailedBtn, "局部写失败必须提供「重试失败项」按钮");

    mode = "ok";
    savedFiles.length = 0;
    await ui.act(async () => retryFailedBtn!.click());
    await ui.flush(4);
    assert.deepEqual(
      savedFiles,
      ["to-fetch.ris"],
      "点重试只允许补写刚才失败的 papers/to-fetch.ris，已成功项不重复写入",
    );
    assert.doesNotMatch(ui.host.textContent ?? "", /关联文件写入未完成/);
  } finally {
    await ui.cleanup();
    f3.cleanup();
  }
});
