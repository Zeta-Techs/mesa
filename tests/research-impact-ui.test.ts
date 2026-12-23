/**
 * R4 T17a 补料后的版本差异与下游影响清单 UI 及共读夹具验收测试
 * （对应 docs/design-research-main-chat.md §04 S12、§08、§11 F2，验收 A37、A38）：
 * 1. 前后端共读夹具 `tests/fixtures/research-impact-f2.json` 交叉校验（`compareIncludedRecords` 与 `step-loop.ts` 同源口径）：
 *    - 104 → 119 补料新增（15 新增、104 未变）；
 *    - 2 篇仅摘要补齐全文（DOI 与 bibKey 优先级归一，不计入新增）、1 篇有引用记录删除、DOI 相同但引用键不同歧义、仅标题相同线索；
 * 2. A37 UI 验收（F2 临时目录夹具）：
 *    - 采纳前：检索副本补 15 篇待审时，主对话、顶栏「清单」与右栏「任务与清单」的正式数全部保持 104（绝不提前变成 119），并显式显示「候选比正式多 15 篇，待审」；
 *    - 采纳后：三处正式数全部变为 119，主对话状态卡展示「正式清单 104 → 119：新增 15、补齐 0、删除 0」及「其余 104 篇未变文献直接复用既有笔记」；
 *    - 建议跟进项默认只勾「精读新增 15 篇」，「检查大纲」「检查初稿引用」默认不勾；勾选并点击记下选择后如实提示将在下一步开放建链（不伪装已开工，0 次创建工作区/模型调用），卸载重挂载后勾选保留；
 * 3. A38 UI 验收（F2 临时目录夹具）：
 *    - 给 2 篇仅摘要文献补上 PDF、删除 1 篇被大纲和稿件引用的记录并补入新文献；
 *    - 主对话状态卡区分新增、补齐（2 篇）、删除（1 篇），「需你确认」区块列出歧义记录且不自动合并；
 *    - 展开「精读笔记 / 大纲 / 稿件」三组：指出补齐与被删记录对应的笔记文件、`references.bib` 行号、`outline.md` 引用行号与 `manuscript/draft.md` 引用行号，支持点开文件定位，新笔记对结论只标「建议人工复核」；
 *    - 全过程比对所有笔记、引文库、大纲、稿件及 CLI 会话文件的 SHA-256 哈希，断言 100% 只读零修改；
 * 4. 取不到上一版正式清单（验收记录缺失或 Git 提交对象缺失）时，显式展示「无法判断是否最新」与具体原因，不猜测。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import {
  compareIncludedRecords,
  parseNormalizedIncludedRecords,
  readImpactFollowupSelection,
} from "../src/research-impact.ts";
import { catchUpProbes, notesDroppedIds, notesFollowupIds } from "../src/step-loop.ts";
import { createF2SupplementFixture } from "./research-main-chat-fixtures.ts";

const TAURI_STUB = `
  export async function invoke(cmd, args = {}) {
    if (typeof globalThis.__t17aInvoke === "function") {
      return await globalThis.__t17aInvoke(cmd, args);
    }
    return null;
  }
  export function convertFileSrc(s) { return s; }
  export async function openPath() {}
  export async function openUrl() {}
  export async function revealItemInDir() {}
  export async function listen(event, handler) {
    const map = globalThis.__t17aEventListeners;
    if (map) {
      let set = map.get(event);
      if (!set) { set = new Set(); map.set(event, set); }
      set.add(handler);
      return () => set.delete(handler);
    }
    return () => {};
  }
  export async function emitTo() {}
  const regDrop = async () => () => {};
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
      export { default as ChatSurface } from "./src/components/ChatSurface";
      export { default as ResearchChecklistButton } from "./src/components/ResearchChecklistButton";
      export { default as RightPaneResearchSignoff } from "./src/components/RightPaneResearchSignoff";
      export { notifyProjectChecklistChanged } from "./src/use-research-checklist";
      export { notifyResearchImpactChanged, readImpactFollowupSelection } from "./src/research-impact";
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
      name: "t17a-test-boundaries",
      setup(b) {
        b.onResolve({ filter: /\.svg\?raw$/ }, (a) => ({ path: a.path, namespace: "svgraw" }));
        b.onLoad({ filter: /.*/, namespace: "svgraw" }, () => ({
          loader: "js",
          contents: `export default '<svg viewBox="0 0 16 16"></svg>';`,
        }));
        b.onResolve({ filter: /\?(worker|url|raw)$/ }, (a) => ({ path: a.path, namespace: "asseturl" }));
        b.onLoad({ filter: /.*/, namespace: "asseturl" }, () => ({
          loader: "js",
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

const bundleSource = compiledBundle.outputFiles[0]!.text;
const nodeReq = createRequire(import.meta.url);

function mountUiHarness(
  invokeImpl: (cmd: string, args: Record<string, unknown>) => Promise<unknown> | unknown,
) {
  const dom = new JSDOM(`<!doctype html><html><body><div id="root"></div></body></html>`, {
    url: "http://localhost:17575/",
    pretendToBeVisual: true,
  });
  const w = dom.window;
  const g = globalThis as Record<string, unknown>;
  const saved: Array<[string, PropertyDescriptor | undefined]> = [];
  const eventListeners = new Map<string, Set<(evt: { event: string; payload: unknown }) => void>>();

  class StubDOMMatrix {
    a = 1; b = 0; c = 0; d = 1; e = 0; f = 0;
  }

  Object.defineProperty(w.navigator, "platform", {
    value: process.platform === "win32" ? "Win32" : "MacIntel",
    configurable: true,
  });
  const bindings: Record<string, unknown> = {
    window: w,
    document: w.document,
    navigator: w.navigator,
    HTMLElement: w.HTMLElement,
    HTMLButtonElement: w.HTMLButtonElement,
    HTMLTextAreaElement: w.HTMLTextAreaElement,
    HTMLInputElement: w.HTMLInputElement,
    HTMLSelectElement: w.HTMLSelectElement,
    Node: w.Node,
    Element: w.Element,
    DOMParser: w.DOMParser,
    MutationObserver: w.MutationObserver,
    Event: w.Event,
    KeyboardEvent: w.KeyboardEvent,
    MouseEvent: w.MouseEvent,
    CustomEvent: w.CustomEvent,
    localStorage: w.localStorage,
    sessionStorage: w.sessionStorage,
    getComputedStyle: w.getComputedStyle.bind(w),
    requestAnimationFrame: (cb: FrameRequestCallback) => Number(setTimeout(() => cb(0), 0)),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    DOMMatrix: StubDOMMatrix,
    IS_REACT_ACT_ENVIRONMENT: true,
    __t17aInvoke: async (cmd: string, args: Record<string, unknown> = {}) => await invokeImpl(cmd, args),
    __t17aEventListeners: eventListeners,
  };
  for (const [k, v] of Object.entries(bindings)) {
    saved.push([k, Object.getOwnPropertyDescriptor(g, k)]);
    Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
  }
  const NoopObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  };
  (w as unknown as Record<string, unknown>).ResizeObserver = g.ResizeObserver = NoopObserver;
  (w as unknown as Record<string, unknown>).IntersectionObserver = g.IntersectionObserver = NoopObserver;
  (w as unknown as Record<string, unknown>).DOMMatrix = StubDOMMatrix;
  (w as unknown as Record<string, unknown>).matchMedia = g.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  });
  w.Element.prototype.scrollTo = () => {};
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.HTMLElement.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, toJSON() {} }) as DOMRect;

  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundleSource)(nodeReq, mod, mod.exports);
  const host = w.document.getElementById("root")!;
  const root = mod.exports.createRoot(host);

  async function flush(turns = 5): Promise<void> {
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
    createElement: mod.exports.createElement as typeof import("react").createElement,
    act: mod.exports.act as typeof import("react").act,
    useAppStore: mod.exports.useAppStore as typeof import("../src/store.ts").useAppStore,
    ChatSurface: mod.exports.ChatSurface,
    ResearchChecklistButton: mod.exports.ResearchChecklistButton,
    RightPaneResearchSignoff: mod.exports.RightPaneResearchSignoff,
    notifyProjectChecklistChanged: mod.exports.notifyProjectChecklistChanged as (root: string) => void,
    notifyResearchImpactChanged: mod.exports.notifyResearchImpactChanged as (root: string) => void,
    readSelectionInDom: mod.exports.readImpactFollowupSelection as typeof readImpactFollowupSelection,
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

function makeChatSurfaceProps(overrides: Record<string, unknown>) {
  return {
    messages: [],
    state: "idle",
    syncState: "waiting",
    loading: false,
    active: true,
    agentId: "claude-code",
    running: false,
    canResume: false,
    attention: null,
    readOnly: false,
    readonlySupported: true,
    skills: [],
    mcps: [],
    onSend: async () => null,
    onAllowWrite: () => {},
    onOpenTerminal: () => {},
    hooksEnabled: false,
    hasStatusBar: false,
    ...overrides,
  };
}

// ============================================================================
// 1. 前后端共读夹具与 step-loop 口径对齐校验
// ============================================================================

test("共读夹具 research-impact-f2.json：前端 compareIncludedRecords 与 step-loop 严格匹配 Rust 判定顺序与歧义规则", () => {
  const raw = JSON.parse(
    readFileSync(join(process.cwd(), "tests", "fixtures", "research-impact-f2.json"), "utf8"),
  ) as {
    cases: Array<{
      name: string;
      base?: Array<Record<string, unknown>>;
      inheritBaseFrom?: string;
      baseOverrides?: Array<Record<string, unknown>>;
      targetDropBaseIds?: string[];
      targetAppend: Array<Record<string, unknown>>;
      expected: {
        baseCount: number;
        targetCount: number;
        addedIds: string[];
        completedTargetIds: string[];
        removedBaseIds: string[];
        unchangedCount: number;
        ambiguousKinds: string[];
      };
    }>;
  };

  for (const c of raw.cases) {
    const baseArr = c.inheritBaseFrom
      ? structuredClone(raw.cases.find((p) => p.name === c.inheritBaseFrom)!.base ?? [])
      : structuredClone(c.base ?? []);
    for (const ov of c.baseOverrides ?? []) {
      const idx = baseArr.findIndex((r) => r.id === ov.id);
      if (idx >= 0) baseArr[idx] = structuredClone(ov);
    }
    const dropSet = new Set(c.targetDropBaseIds ?? []);
    const targetArr = [
      ...baseArr.filter((r) => !dropSet.has(String(r.id ?? ""))),
      ...structuredClone(c.targetAppend),
    ];

    const baseRecs = parseNormalizedIncludedRecords(baseArr, { onlyIncluded: true })!;
    const targetRecs = parseNormalizedIncludedRecords(targetArr, { onlyIncluded: true })!;
    const got = compareIncludedRecords(baseRecs, targetRecs);

    assert.equal(got.baseCount, c.expected.baseCount, `case=${c.name} baseCount`);
    assert.equal(got.targetCount, c.expected.targetCount, `case=${c.name} targetCount`);
    assert.deepEqual(
      got.added.map((r) => r.recordKey),
      c.expected.addedIds,
      `case=${c.name} addedIds`,
    );
    assert.deepEqual(
      got.completed.map((x) => x.target.recordKey),
      c.expected.completedTargetIds,
      `case=${c.name} completedTargetIds`,
    );
    assert.deepEqual(
      got.removed.map((r) => r.recordKey),
      c.expected.removedBaseIds,
      `case=${c.name} removedBaseIds`,
    );
    assert.equal(got.unchangedCount, c.expected.unchangedCount, `case=${c.name} unchangedCount`);
    assert.deepEqual(
      got.ambiguous.map((a) => a.kind),
      c.expected.ambiguousKinds,
      `case=${c.name} ambiguousKinds`,
    );
  }

  // 验证 step-loop.ts 已与同源 id → doi → bibKey 口径对齐（直接从 included.json 删掉的篇也能被 notesDroppedIds 识别）
  const indexJson = JSON.stringify([
    { id: "old-id-1", doi: "10.1000/same-doi", bibKey: "KeyA", fulltextStatus: "abstract-only", notePath: "notes/a.md" },
    { id: "deleted-50", bibKey: "Her2025_050", fulltextStatus: "fulltext", notePath: "notes/050.md" },
  ]);
  const updatedIncludedJson = JSON.stringify([
    { id: "new-zotero-id", url: "https://doi.org/10.1000/SAME-DOI", bibKey: "KeyA", title: "Matched By DOI", decision: "included" },
    { id: "truly-new", doi: "10.1000/truly-new", bibKey: "New2026", title: "Truly New", decision: "included" },
  ]);
  assert.deepEqual(notesFollowupIds(updatedIncludedJson, indexJson), ["truly-new"]);
  assert.deepEqual(notesDroppedIds(updatedIncludedJson, indexJson, ""), ["deleted-50"]);
  const probes = catchUpProbes(updatedIncludedJson, indexJson);
  assert.equal(probes?.length, 1);
  assert.equal(probes?.[0]?.title, "Matched By DOI");
});

// ============================================================================
// 2. A37 UI 验收：采纳前后正式数 104 → 119、候选差异 15、复用 104 篇笔记与跟进勾选记忆
// ============================================================================

test("A37：补料 15 篇采纳前主对话/顶栏/右栏正式数均保持 104 并显示候选差异 15；采纳后变为 119 且建议仅补读新增 15 篇", async () => {
  const f2 = createF2SupplementFixture({ scenario: "a37" });
  const stub = f2.createTauriInvokeStub();
  const ui = mountUiHarness(stub.invoke);
  try {
    const hashesBefore = f2.hashDownstreamAndSessionFiles();
    const h = ui.createElement;

    const renderWorkbench = () =>
      h(
        "div",
        null,
        h(ui.ResearchChecklistButton, {
          cwd: f2.projectRoot,
          onOpen: () => {},
        }),
        h(
          ui.ChatSurface,
          makeChatSurfaceProps({
            cwd: f2.projectRoot,
            tabId: "tab-f2-main",
            reuseKey: f2.mainRun.reuseKey,
          }),
        ),
        h(ui.RightPaneResearchSignoff, {
          projectRoot: f2.projectRoot,
          activeCwd: f2.projectRoot,
          active: true,
        }),
      );

    await ui.act(async () => {
      ui.root.render(renderWorkbench());
    });
    await ui.flush(8);

    // --- 采纳前断言：三处正式数全部为 104，候选差异 15 另行显示 ---
    const topBtnPre = ui.host.querySelector<HTMLButtonElement>("[data-checklist-formal-count]")!;
    assert.ok(topBtnPre, "顶栏应渲染清单按钮");
    assert.equal(topBtnPre.getAttribute("data-checklist-formal-count"), "104");
    assert.match(topBtnPre.getAttribute("data-checklist-candidate-diff") ?? "", /候选比正式多 15 篇，待审/);
    assert.match(topBtnPre.textContent ?? "", /正式 104（\+15 待审）/);

    const rightFormalPre = ui.host.querySelector("[data-rightpane-formal-count]")!;
    assert.equal(rightFormalPre.getAttribute("data-rightpane-formal-count"), "104");
    assert.match(rightFormalPre.textContent ?? "", /纳入 104 篇/);
    assert.doesNotMatch(rightFormalPre.textContent ?? "", /纳入 119 篇/);
    const rightDiffPre = ui.host.querySelector("[data-rightpane-candidate-diff]")!;
    assert.match(rightDiffPre.textContent ?? "", /候选比正式多 15 篇，待审/);

    const mainCardPre = ui.host.querySelector('[data-research-impact-card="1"]')!;
    assert.ok(mainCardPre, "主对话采纳前应渲染 Mesa 补料待审状态卡");
    assert.equal(mainCardPre.getAttribute("data-mesa-system-card"), "1");
    assert.equal(mainCardPre.getAttribute("data-impact-phase"), "pre_adoption");
    assert.equal(mainCardPre.getAttribute("data-impact-formal-count"), "104");
    assert.match(mainCardPre.textContent ?? "", /当前正式清单 104 篇/);
    assert.match(mainCardPre.textContent ?? "", /候选比正式多 15 篇，待审/);

    // --- 执行正式采纳并刷新 ---
    f2.adoptSearchCandidate();
    await ui.act(async () => {
      ui.notifyProjectChecklistChanged(f2.projectRoot);
      ui.notifyResearchImpactChanged(f2.projectRoot);
    });
    await ui.flush(8);

    // --- 采纳后断言：三处正式数变为 119，主对话展示影响清单与跟进建议 ---
    const topBtnPost = ui.host.querySelector<HTMLButtonElement>("[data-checklist-formal-count]")!;
    assert.equal(topBtnPost.getAttribute("data-checklist-formal-count"), "119");
    assert.equal(topBtnPost.getAttribute("data-checklist-candidate-diff"), null);

    const rightFormalPost = ui.host.querySelector("[data-rightpane-formal-count]")!;
    assert.equal(rightFormalPost.getAttribute("data-rightpane-formal-count"), "119");
    assert.match(rightFormalPost.textContent ?? "", /纳入 119 篇/);
    assert.equal(ui.host.querySelector("[data-rightpane-candidate-diff]"), null);

    const mainCardPost = ui.host.querySelector('[data-research-impact-card="1"]')!;
    assert.equal(mainCardPost.getAttribute("data-impact-phase"), "post_adoption");
    assert.equal(mainCardPost.getAttribute("data-impact-formal-count"), "119");
    const headline = mainCardPost.querySelector('[data-impact-headline="1"]')!;
    assert.equal(headline.textContent?.trim(), "正式清单 104 → 119：新增 15、补齐 0、删除 0");
    const reuseNote = mainCardPost.querySelector('[data-impact-reuse-note="1"]')!;
    assert.match(reuseNote.textContent ?? "", /其余 104 篇未变文献直接复用既有笔记/);

    // 默认勾选核对：只勾「精读新增 15 篇」，「检查大纲」「检查初稿引用」默认不勾
    const readAddedBox = mainCardPost.querySelector<HTMLInputElement>('[data-impact-option="read_added"]')!;
    const outlineBox = mainCardPost.querySelector<HTMLInputElement>('[data-impact-option="check_outline"]')!;
    const draftBox = mainCardPost.querySelector<HTMLInputElement>('[data-impact-option="check_draft_citations"]')!;
    assert.equal(readAddedBox.checked, true);
    assert.equal(outlineBox.checked, false);
    assert.equal(draftBox.checked, false);

    // 用户额外勾选「检查大纲」并点击记下选择：不伪装成已经开工，且重挂载后保留勾选
    const callsBeforeSaveSel = stub.calls.length;
    await ui.act(async () => {
      outlineBox.click();
    });
    await ui.flush(2);
    assert.equal(outlineBox.checked, true);

    const confirmSelBtn = mainCardPost.querySelector<HTMLButtonElement>('[data-impact-confirm-selection="1"]')!;
    await ui.act(async () => {
      confirmSelBtn.click();
    });
    await ui.flush(3);

    const notice = mainCardPost.querySelector('[data-impact-t17b-notice="1"]')!;
    assert.match(notice.textContent ?? "", /精读新增 15 篇、检查大纲/);
    assert.match(notice.textContent ?? "", /当前未启动后台任务/);

    const callsAfterSaveSel = stub.calls.slice(callsBeforeSaveSel).map((c) => c.cmd);
    assert.equal(callsAfterSaveSel.includes("create_workspace"), false, "不得伪装或偷跑建工作区");
    assert.equal(callsAfterSaveSel.includes("pty_spawn"), false, "不得偷调模型会话");

    const stored = ui.readSelectionInDom(f2.projectRoot, f2.shaL2, f2.isWindows);
    assert.deepEqual(stored?.selectedOptionIds, ["read_added", "check_outline"]);
    assert.equal(stored?.confirmed, true);

    // 全程不修改任何下游笔记、大纲、稿件或 CLI 会话文件
    assert.deepEqual(f2.hashDownstreamAndSessionFiles(), hashesBefore);
  } finally {
    await ui.cleanup();
    f2.cleanup();
  }
});

// ============================================================================
// 3. A38 UI 验收：补齐 2 篇 PDF + 删除 1 篇被引用记录 + 歧义进「需你确认」 + 文件行号定位 + 严格只读
// ============================================================================

test("A38：区分新增/补齐/删除与歧义记录，精确定位受影响笔记文件与大纲/初稿引用行号，全过程稿件哈希零修改", async () => {
  const f2 = createF2SupplementFixture({ scenario: "a38" });
  f2.adoptSearchCandidate();
  const stub = f2.createTauriInvokeStub();
  const ui = mountUiHarness(stub.invoke);
  const openedFiles: Array<{ path: string; root: string; line: number | null }> = [];
  try {
    const hashesBefore = f2.hashDownstreamAndSessionFiles();
    const h = ui.createElement;

    await ui.act(async () => {
      ui.root.render(
        h(
          ui.ChatSurface,
          makeChatSurfaceProps({
            cwd: f2.projectRoot,
            tabId: "tab-f2-a38",
            reuseKey: f2.mainRun.reuseKey,
            onOpenFile: (target: { path: string; root: string; line: number | null }) => {
              openedFiles.push(target);
            },
          }),
        ),
      );
    });
    await ui.flush(8);

    const card = ui.host.querySelector('[data-research-impact-card="1"]')!;
    assert.ok(card, "应渲染采纳后影响清单状态卡");
    const headline = card.querySelector('[data-impact-headline="1"]')!;
    assert.equal(
      headline.textContent?.trim(),
      "正式清单 104 → 119：新增 16、补齐 2、删除 1、需你确认 2",
    );

    // 歧义记录进入「需你确认」，绝不自动合并
    const ambigBox = card.querySelector('[data-impact-ambiguous="1"]')!;
    assert.ok(ambigBox, "歧义记录必须显示在「需你确认」区块");
    assert.ok(ambigBox.querySelector('[data-impact-ambiguous-item="doi_bibkey_conflict"]'));
    assert.ok(ambigBox.querySelector('[data-impact-ambiguous-item="title_clue_only"]'));
    assert.match(ambigBox.textContent ?? "", /DOI 相同.*引用键不同/);

    // 默认勾选：只勾「精读新增 16 篇」与「补读并复核 2 篇」，不勾大纲与初稿
    const readAdded = card.querySelector<HTMLInputElement>('[data-impact-option="read_added"]')!;
    const rereadComp = card.querySelector<HTMLInputElement>('[data-impact-option="reread_completed"]')!;
    const checkOutline = card.querySelector<HTMLInputElement>('[data-impact-option="check_outline"]')!;
    const checkDraft = card.querySelector<HTMLInputElement>('[data-impact-option="check_draft_citations"]')!;
    assert.equal(readAdded.checked, true);
    assert.equal(rereadComp.checked, true);
    assert.equal(checkOutline.checked, false);
    assert.equal(checkDraft.checked, false);

    // 展开「精读笔记」组（超过 8 项默认收起，点击展开核对新增、补齐、删除残留笔记文件）
    const notesToggle = card.querySelector<HTMLButtonElement>('[data-impact-group-toggle="notes"]')!;
    await ui.act(async () => {
      notesToggle.click();
    });
    await ui.flush(2);

    const notesGroup = card.querySelector('[data-impact-group="notes"]')!;
    assert.ok(notesGroup.querySelector('[data-impact-file-link="notes/103-stack-degradation.md"]'));
    assert.ok(notesGroup.querySelector('[data-impact-file-link="notes/104-ohmic-drop.md"]'));
    assert.ok(
      notesGroup.querySelector('[data-impact-file-link="notes/050-nimo-dissolution.md"]'),
      "被删记录应指出残留单篇笔记文件",
    );
    const bibLink = notesGroup.querySelector<HTMLButtonElement>('[data-impact-file-link="references.bib"]')!;
    assert.equal(bibLink.getAttribute("data-impact-file-line"), "5", "应精确指出 references.bib 第 5 行");

    // 「大纲」组与「稿件」组有失效引用（<=8 项自动展开），精确指向 outline.md 第 6 行与 manuscript/draft.md 第 5 行
    const outlineGroup = card.querySelector('[data-impact-group="outline"]')!;
    const outlineRemovedItem = outlineGroup.querySelector('[data-impact-change-kind="removed_citation"]')!;
    const outlineFileBtn = outlineRemovedItem.querySelector<HTMLButtonElement>(
      '[data-impact-file-link="outline.md"]',
    )!;
    assert.equal(outlineFileBtn.getAttribute("data-impact-file-line"), "6", "应精确指出大纲引用行号第 6 行");

    const manuscriptGroup = card.querySelector('[data-impact-group="manuscript"]')!;
    const msRemovedItem = manuscriptGroup.querySelector('[data-impact-change-kind="removed_citation"]')!;
    const msFileBtn = msRemovedItem.querySelector<HTMLButtonElement>(
      '[data-impact-file-link="manuscript/draft.md"]',
    )!;
    assert.equal(msFileBtn.getAttribute("data-impact-file-line"), "5", "应精确指出初稿引用行号第 5 行");
    assert.equal(msFileBtn.textContent, "manuscript/draft.md第 5 行", "行号只写一遍");
    assert.match(manuscriptGroup.textContent ?? "", /建议人工复核/);
    assert.match(manuscriptGroup.textContent ?? "", /不对文字结论的科学影响做机械判定/);

    // 点击大纲与初稿行号按钮可直达对应文件与行号
    await ui.act(async () => {
      outlineFileBtn.click();
      msFileBtn.click();
    });
    assert.equal(openedFiles.length, 2);
    assert.equal(openedFiles[0]?.line, 6);
    assert.match(openedFiles[0]?.path ?? "", /outline\.md$/);
    assert.equal(openedFiles[1]?.line, 5);
    assert.match(openedFiles[1]?.path ?? "", /manuscript[\\/]draft\.md$/);

    // 严格比对全部下游文件与会话文件哈希：一字未改
    assert.deepEqual(
      f2.hashDownstreamAndSessionFiles(),
      hashesBefore,
      "全过程严禁静默改动任何笔记、引文库、大纲、稿件或 CLI 会话文件",
    );
  } finally {
    await ui.cleanup();
    f2.cleanup();
  }
});

// ============================================================================
// 4. 取不到上一版正式清单时明确显示「无法判断是否最新」与原因
// ============================================================================

test("缺失验收记录或 Git 历史提交对象时：主对话状态卡明确显示「无法判断是否最新」与原因，绝不猜测", async () => {
  const f2 = createF2SupplementFixture({ scenario: "a37" });
  f2.adoptSearchCandidate({ omitGitCommit: true });
  const stub = f2.createTauriInvokeStub();
  const ui = mountUiHarness(stub.invoke);
  try {
    const h = ui.createElement;
    await ui.act(async () => {
      ui.root.render(
        h(
          ui.ChatSurface,
          makeChatSurfaceProps({
            cwd: f2.projectRoot,
            tabId: "tab-f2-unknown",
            reuseKey: f2.mainRun.reuseKey,
          }),
        ),
      );
    });
    await ui.flush(6);

    const card = ui.host.querySelector('[data-research-impact-card="1"]')!;
    assert.ok(card, "取不到上一版时应展示状态卡而非静默隐藏");
    assert.equal(card.getAttribute("data-impact-freshness"), "unknown");
    assert.match(card.textContent ?? "", /无法判断是否最新/);
    const reasonEl = card.querySelector('[data-impact-unknown-reason="1"]')!;
    assert.match(reasonEl.textContent ?? "", /Git 历史中找不到验收记录指向的提交/);
  } finally {
    await ui.cleanup();
    f2.cleanup();
  }
});

test("笔记文件被改名/移除时不省略并明确标示缺失，普通子会话与编程项目不误插补料影响卡", async () => {
  const { rmSync } = await import("node:fs");
  const f2 = createF2SupplementFixture({ scenario: "a38" });
  // 模拟被删记录对应的旧单篇笔记已被用户手工改名或移除
  rmSync(join(f2.projectRoot, "notes", "050-nimo-dissolution.md"), { force: true });
  f2.adoptSearchCandidate();
  const stub = f2.createTauriInvokeStub();
  const ui = mountUiHarness(stub.invoke);
  try {
    const h = ui.createElement;

    // 1) 普通子会话（非 project-main: 复用键）不得挂载补料影响卡
    await ui.act(async () => {
      ui.root.render(
        h(
          ui.ChatSurface,
          makeChatSurfaceProps({
            cwd: f2.projectRoot,
            tabId: "tab-f2-sub",
            reuseKey: "ws:lit-notes",
          }),
        ),
      );
    });
    await ui.flush(5);
    assert.equal(
      ui.host.querySelector('[data-research-impact-card="1"]'),
      null,
      "非主对话子会话不得出现主对话补料影响卡",
    );

    // 2) 主对话挂载时，被移除的原笔记文件明确显示「文件不存在或已改名」，不被省略
    await ui.act(async () => {
      ui.root.render(
        h(
          ui.ChatSurface,
          makeChatSurfaceProps({
            cwd: f2.projectRoot,
            tabId: "tab-f2-main-missing",
            reuseKey: f2.mainRun.reuseKey,
          }),
        ),
      );
    });
    await ui.flush(8);

    const card = ui.host.querySelector('[data-research-impact-card="1"]')!;
    const notesToggle = card.querySelector<HTMLButtonElement>('[data-impact-group-toggle="notes"]')!;
    await ui.act(async () => {
      notesToggle.click();
    });
    await ui.flush(2);

    const missingBadge = card.querySelector('[data-impact-file-missing="notes/050-nimo-dissolution.md"]');
    assert.ok(missingBadge, "被移除或改名的关联笔记必须显式标出，不得静默省略");
    assert.match(missingBadge.textContent ?? "", /文件不存在或已改名/);
  } finally {
    await ui.cleanup();
    f2.cleanup();
  }
});

test("离开期间文件变了：窗口重新获得焦点、卡片重新出现时各重读一次；卡片区自己滚动，不挤走输入框", async () => {
  const f2 = createF2SupplementFixture({ scenario: "a37" });
  const stub = f2.createTauriInvokeStub();
  let reads = 0;
  const ui = mountUiHarness(async (cmd, args) => {
    if (cmd === "research_downstream_impact") reads += 1;
    return await stub.invoke(cmd, args);
  });
  const observed: Array<{ target: Element; fire: (shown: boolean) => void }> = [];
  (globalThis as Record<string, unknown>).IntersectionObserver = class {
    private cb: (entries: Array<{ isIntersecting: boolean }>) => void;
    constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) { this.cb = cb; }
    observe(target: Element) { observed.push({ target, fire: (shown) => this.cb([{ isIntersecting: shown }]) }); }
    unobserve() {}
    disconnect() {}
  };
  try {
    await ui.act(async () => {
      ui.root.render(ui.createElement(ui.ChatSurface, makeChatSurfaceProps({
        cwd: f2.projectRoot, tabId: "tab-f2-main", reuseKey: f2.mainRun.reuseKey,
      })));
    });
    await ui.flush(8);
    const card = () => ui.host.querySelector('[data-research-impact-card="1"]');
    assert.equal(card()?.getAttribute("data-impact-phase"), "pre_adoption");

    const region = ui.host.querySelector('[data-main-chat-cards="1"]')!;
    assert.ok(region.contains(card()));
    assert.match(region.className, /max-h-\[60%\].*overflow-y-auto/);
    assert.equal(region.querySelector("textarea"), null, "输入框不在卡片区里");

    f2.adoptSearchCandidate();
    await ui.act(async () => { ui.w.dispatchEvent(new ui.w.Event("focus")); });
    await ui.flush(8);
    assert.notEqual(card()?.getAttribute("data-impact-phase"), "pre_adoption", "回到窗口后显示最新状态");

    const watch = observed.filter((o) => o.target.getAttribute("data-research-impact-wrap") === "1").pop()!;
    const before = reads;
    await ui.act(async () => watch.fire(false));
    await ui.flush(4);
    assert.equal(reads, before, "看不见时不读");
    await ui.act(async () => watch.fire(true));
    await ui.flush(4);
    assert.equal(reads, before + 1, "重新出现时读一次");
  } finally {
    await ui.cleanup();
    f2.cleanup();
  }
});

test("大纲还引用已移出的文献：勾选只改几段时提醒先改大纲并能跳过去；不拦建链，大纲改好后提醒消失", async () => {
  const f2 = createF2SupplementFixture({ scenario: "a38" });
  f2.adoptSearchCandidate();
  const stub = f2.createTauriInvokeStub();
  let outlineFixed = false;
  const ui = mountUiHarness(async (cmd, args) => {
    const res = await stub.invoke(cmd, args);
    if (cmd !== "research_downstream_impact") return res;
    const report = structuredClone(res) as Record<string, any>;
    report.followupOptions.push({
      id: "revise_affected_passages", label: "只改受影响的 2 段", description: "", defaultChecked: false, targetStepName: null,
    });
    if (outlineFixed) {
      for (const g of report.groups) {
        if (g.key === "outline") g.items = g.items.filter((i: { changeKind: string }) => i.changeKind !== "removed_citation");
      }
    }
    return report;
  });
  const opened: Array<{ path: string; line: number | null }> = [];
  try {
    await ui.act(async () => {
      ui.root.render(ui.createElement(ui.ChatSurface, makeChatSurfaceProps({
        cwd: f2.projectRoot, tabId: "tab-f2-outline", reuseKey: f2.mainRun.reuseKey,
        onOpenFile: (t: { path: string; line: number | null }) => opened.push(t),
      })));
    });
    await ui.flush(8);
    const notice = () => ui.host.querySelector('[data-impact-outline-first="1"]');
    assert.equal(notice(), null, "没勾这一项时不提醒");

    await ui.act(async () => ui.host.querySelector<HTMLInputElement>('[data-impact-option="revise_affected_passages"]')!.click());
    await ui.flush(2);
    assert.match(notice()?.textContent ?? "", /大纲还引用着已移出的文献：@\S+（第 \d+ 行）.*建议先改大纲/);
    assert.equal(ui.host.querySelector<HTMLButtonElement>('[data-impact-create-chain="1"]')!.disabled, false, "只提醒，不拦");

    await ui.act(async () => ui.host.querySelector<HTMLButtonElement>('[data-impact-open-outline="1"]')!.click());
    assert.match(opened[0]?.path ?? "", /outline\.md$/);
    assert.ok((opened[0]?.line ?? 0) > 0);

    outlineFixed = true;
    await ui.act(async () => ui.notifyResearchImpactChanged(f2.projectRoot));
    await ui.flush(8);
    assert.equal(notice(), null);
  } finally {
    await ui.cleanup();
    f2.cleanup();
  }
});
