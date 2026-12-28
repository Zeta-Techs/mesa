/**
 * R3 T13 采纳与下一步邀请 UI 及纯逻辑验收测试
 * （对应 docs/design-research-main-chat.md §04 S10/S11、§06 D5/D6、§09 T13、§11 F2/F5，验收 A29、A30）：
 * - 纯逻辑单测（`src/adoption-outcome.ts`）：
 *   1. `classifyAdoptionOutcome` / `classifyAdoptionError` 三态判定（`succeeded` / `partial` / `failed`）、失败阶段细分（核验阻断、候选过期、主仓冲突、主仓有未提交修改、保护路径）与部分成功恢复点；
 *   2. `buildAdoptionReceiptInput` 幂等键构造与三态文案边界（部分成功与失败绝不含「已保存」）；
 *   3. `resolveNextWorkflowStep` 按流程顺序推进（文献检索 → 文献精读 → 综述大纲 → 综述初稿 → 润色与定稿，末步返回 `null`）；
 *   4. `compareAdoptionLiveFacts` 重开计数变化检测、`buildAdoptionUpstreamAcceptance` 与 `appendUpstreamAcceptance` 的 `resultVersion` 贯通；
 * - A29 UI 验收（覆盖 `WorkspaceReviewView`「保存进项目」与 `RightPaneResearchSignoff`「签字并保存进项目」两处采纳出口）：
 *   1. 核验阻断（`merged: false, failed_phase: "candidate"`）；
 *   2. 主仓冲突（`merged: false, failedPhase: "conflict"`，且临时目录主仓用户未提交修改保持原样）；
 *   3. 登记失败（`merged: true, ledgerWritten: false`）：
 *   断言三者均不显示「已保存」、不出现下一步邀请卡、开工相关命令 0 次；登记失败显示已完成/未完成/重试恢复点（并验证点「补记验收记录」可幂等完成登记）；同一次结果回执只记 1 张；
 * - A30 UI 验收（F2 临时目录夹具：104 篇纳入、102 篇有全文、2 篇 `[仅摘要]` 含题名）：
 *   1. 成功合入后主对话邀请卡显示正式版本（含 T12 `v2` + 短哈希 + 保存时间）、`104 / 102 / 2` 及两篇仅摘要题名与「只能引用摘要层面的结论」（可折叠展开）；
 *   2. 卸载整个组件树再重新挂载（模拟关窗重开）：邀请卡仍在且内容一致；若保存后磁盘清单篇数变化，显示「保存后清单有变化」而不篡改原 104 / 102 / 2 快照；
 *   3. 点击「一起讨论」：经 `seedTaskDraftIfEmpty` 原地播种 `.ccode/drafts/lit-notes.md`，内容含正式版本（含 `appendUpstreamAcceptance` 的 `resultVersion`）、104 篇与仅摘要边界，关窗重开不再弹出；
 *   4. 点击「稍后」：0 次任务书/工作区写入，立即收起，卸载重挂载后卡不再出现；
 *   5. 点击「直接开始」：进入 T09/T10 S07 开工方式选择宿主（不绕过门槛），卸载重挂载后旧邀请不再重复弹出。
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import {
  buildAdoptionInviteId,
  buildAdoptionReceiptInput,
  buildAdoptionUpstreamAcceptance,
  classifyAdoptionError,
  classifyAdoptionOutcome,
  compareAdoptionLiveFacts,
  formatAbstractOnlyBoundaryLead,
  formatAdoptionInviteHeadline,
  formatFormalVersionBadge,
  injectUpstreamAdoptionSection,
  resolveNextWorkflowStep,
  type AdoptionInviteDto,
  type AdoptionInviteInputDto,
  type AdoptionSavedFactsDto,
} from "../src/adoption-outcome.ts";
import type {
  MainChatReceiptDto,
  MainChatReceiptInputDto,
} from "../src/main-chat-followup.ts";
import { PIPELINE_TEMPLATES } from "../src/pipeline-presets.ts";
import { projectMainReuseKey } from "../src/quick-chat.ts";
import { appendUpstreamAcceptance } from "../src/research-acceptance.ts";
import type {
  ProjectConfigDto,
  ProjectDto,
  ProjectStepDto,
  WorkspaceDto,
  WorkspaceHealthDto,
} from "../src/types.ts";
import { matchPapersInDir } from "./research-main-chat-fixtures.ts";

// ============================================================================
// 1. 纯逻辑单元测试
// ============================================================================

test("classifyAdoptionOutcome 与 classifyAdoptionError：严格三分保存结果，部分成功与失败绝不含「已保存」", () => {
  // 1) 成功态：merged && ledgerWritten && versionId 同时成立
  const ok = classifyAdoptionOutcome({
    merged: true,
    archived: false,
    failedPhase: null,
    ledgerWritten: true,
    versionId: "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b",
    message: "文件已进入项目",
  });
  assert.equal(ok.status, "succeeded");
  assert.equal(ok.shortVersion, "9a8b7c6d");
  assert.ok(ok.headline.includes("已保存"));

  // 2) 部分成功：merged: true 但 ledgerWritten: false
  const partialLedger = classifyAdoptionOutcome({
    merged: true,
    archived: false,
    failedPhase: null,
    ledgerWritten: false,
    versionId: "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b",
    message: "验收记录未写下",
    salvage: {
      copied: ["papers/f2-001.pdf"],
      conflicts: [],
      skippedProtected: [],
      failed: ["output/summary.pdf"],
    },
  });
  assert.equal(partialLedger.status, "partial");
  assert.equal(partialLedger.headline, "文件已进入项目，验收记录未写下");
  assert.equal(partialLedger.headline.includes("已保存"), false);
  assert.ok(partialLedger.recovery.completedStep.includes("9a8b7c6d"));
  assert.ok(partialLedger.recovery.pendingStep.includes("output/summary.pdf"));
  assert.ok(partialLedger.recovery.retryInstruction.includes("补记验收记录"));
  assert.equal(partialLedger.recovery.canRetryIdempotently, true);

  // 2b) 部分成功：缺少 versionId 或 state 阶段登记失败同样不能算成功
  const partialNoVer = classifyAdoptionOutcome({
    merged: true,
    ledgerWritten: true,
    versionId: "",
  });
  assert.equal(partialNoVer.status, "partial");
  assert.equal(partialNoVer.headline.includes("已保存"), false);

  const partialState = classifyAdoptionOutcome({
    merged: true,
    ledgerWritten: true,
    versionId: "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b",
    failedPhase: "state",
  });
  assert.equal(partialState.status, "partial");
  assert.equal(partialState.headline.includes("已保存"), false);

  // 3) 失败态：核验阻断（兼容 snake_case failed_phase）、主仓冲突、主仓未提交修改、候选过期
  const failVerify = classifyAdoptionOutcome({
    merged: false,
    failed_phase: "candidate",
    message: "CANDIDATE_BLOCKED：存在未解决核验阻塞项",
  });
  assert.equal(failVerify.status, "failed");
  assert.equal(failVerify.category, "verify_blocked");
  assert.equal(failVerify.categoryLabel, "核验阻断");
  assert.equal(failVerify.headline.includes("已保存"), false);

  const failConflict = classifyAdoptionOutcome({
    merged: false,
    failedPhase: "conflict",
    message: "最终合并失败；已自动回退，主仓库保持干净",
  });
  assert.equal(failConflict.status, "failed");
  assert.equal(failConflict.category, "conflict");
  assert.equal(failConflict.categoryLabel, "主仓合并冲突");
  assert.equal(failConflict.headline.includes("已保存"), false);

  const failDirty = classifyAdoptionError(
    new Error("主文件夹里还有没保存的改动（README.md），请先处理"),
  );
  assert.equal(failDirty.status, "failed");
  assert.equal(failDirty.category, "main_dirty");
  assert.equal(failDirty.headline.includes("已保存"), false);

  const failStale = classifyAdoptionError(
    new Error("CANDIDATE_STALE：你看过之后工作区有新提交，请重新核验"),
  );
  assert.equal(failStale.status, "failed");
  assert.equal(failStale.category, "candidate_stale");
  assert.equal(failStale.headline.includes("已保存"), false);
});

test("buildAdoptionReceiptInput、resolveNextWorkflowStep、compareAdoptionLiveFacts 与 appendUpstreamAcceptance 贯通", () => {
  const reviewTpl = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
  const steps = structuredClone(reviewTpl.steps);

  // 顺序验证：检索 -> 精读 -> 大纲 -> 初稿 -> 润色与定稿 -> null
  const after0 = resolveNextWorkflowStep({
    steps,
    savedWorkspaceName: steps[0]!.workspaceName,
    projectRoot: "/proj/her",
  });
  assert.equal(after0?.step.name, steps[1]!.name);

  const after1 = resolveNextWorkflowStep({
    steps,
    savedWorkspaceName: steps[1]!.workspaceName,
    projectRoot: "/proj/her",
  });
  assert.equal(after1?.step.name, steps[2]!.name);

  const afterLast = resolveNextWorkflowStep({
    steps,
    savedWorkspaceName: steps[steps.length - 1]!.workspaceName,
    projectRoot: "/proj/her",
  });
  assert.equal(afterLast, null, "最后一步保存后不应再产生下一步邀请");

  // 综述后面接了论文、手上已有实验数据：存完综述直接邀请结果分析，不回头邀请论文前几步
  const paper = structuredClone(PIPELINE_TEMPLATES.find((t) => t.id === "research-paper")!.steps);
  const analysis = paper.find((s) => s.workspaceName === "exp-analysis")!;
  const joined = resolveNextWorkflowStep({
    steps: [...steps, ...paper],
    savedWorkspaceName: steps[steps.length - 1]!.workspaceName,
    settings: [`科研论文从哪步做起：「${analysis.name}」。手上已有实验数据（放在 data/raw/）`],
    projectRoot: "/proj/her",
  });
  assert.equal(joined?.step.workspaceName, "exp-analysis");

  // 幂等回执构造
  const stamp = "2026-12-16T07:20:00Z";
  const rOk1 = buildAdoptionReceiptInput({
    projectRoot: "/proj/her",
    stepName: "文献检索",
    workspaceName: "lit-search",
    outcome: classifyAdoptionOutcome({
      merged: true,
      ledgerWritten: true,
      versionId: "abcdef1234567890",
    }),
    versionNumber: 2,
    attemptStamp: stamp,
  });
  const rOk2 = buildAdoptionReceiptInput({
    projectRoot: "/proj/her",
    stepName: "文献检索",
    workspaceName: "lit-search",
    outcome: classifyAdoptionOutcome({
      merged: true,
      ledgerWritten: true,
      versionId: "abcdef1234567890",
    }),
    versionNumber: 2,
    attemptStamp: "2026-12-16T08:00:00Z",
  });
  assert.equal(rOk1.kind, "adopted");
  assert.equal(rOk1.idempotencyKey, rOk2.idempotencyKey, "同一 versionId 的成功回执幂等键恒定");

  const rPartial = buildAdoptionReceiptInput({
    projectRoot: "/proj/her",
    stepName: "文献检索",
    workspaceName: "lit-search",
    outcome: classifyAdoptionOutcome({
      merged: true,
      ledgerWritten: false,
      versionId: "abcdef1234567890",
    }),
    attemptStamp: stamp,
  });
  assert.equal(rPartial.kind, "adopt_partial");
  assert.equal(rPartial.title.includes("已保存"), false);
  assert.equal(rPartial.summary.includes("已保存"), false);

  const rFail = buildAdoptionReceiptInput({
    projectRoot: "/proj/her",
    stepName: "文献检索",
    workspaceName: "lit-search",
    outcome: classifyAdoptionOutcome({
      merged: false,
      failedPhase: "conflict",
      message: "主分支存在冲突",
    }),
    attemptStamp: stamp,
  });
  assert.equal(rFail.kind, "adopt_failed");
  assert.equal(rFail.title.includes("已保存"), false);

  // 邀请与上游验收贯通
  const savedFacts: AdoptionSavedFactsDto = {
    kind: "search",
    includedCount: 104,
    fulltextCount: 102,
    abstractOnlyCount: 2,
    missingFulltextCount: 0,
    abstractOnlyTitles: [
      "Operando NiFe LDH reconstruction at 500 mA cm-2",
      "Industrial alkaline electrolyzer anode degradation",
    ],
    artifactFacts: [],
  };
  const invite: AdoptionInviteDto = {
    inviteId: buildAdoptionInviteId("文献检索", "abcdef1234567890"),
    versionId: "abcdef1234567890",
    versionNumber: 2,
    savedAt: stamp,
    savedStepName: "文献检索",
    savedWorkspaceName: "lit-search",
    nextStepName: "文献精读",
    nextWorkspaceName: "lit-notes",
    facts: savedFacts,
    handledAction: null,
    handledAt: null,
  };
  assert.equal(
    formatAdoptionInviteHeadline(invite),
    "接下来：文献精读",
  );
  assert.ok(formatFormalVersionBadge(invite).includes("v2 · abcdef12"));

  const noDrift = compareAdoptionLiveFacts(savedFacts, { ...savedFacts });
  assert.equal(noDrift.changed, false);
  const withDrift = compareAdoptionLiveFacts(savedFacts, {
    ...savedFacts,
    includedCount: 105,
    fulltextCount: 103,
  });
  assert.equal(withDrift.changed, true);
  assert.ok(withDrift.notice.includes("保存后清单有变化"));

  const upstreamRow = buildAdoptionUpstreamAcceptance(invite);
  assert.equal(upstreamRow.resultVersion, "v2 · abcdef1234567890");
  const seeded = appendUpstreamAcceptance(
    injectUpstreamAdoptionSection("# 任务书：文献精读\n", invite),
    [upstreamRow],
  );
  assert.ok(seeded.includes("v2 · abcdef1234567890"));
  assert.ok(seeded.includes("104"));
  assert.ok(seeded.includes(formatAbstractOnlyBoundaryLead(2)));
  assert.ok(seeded.includes("Operando NiFe LDH reconstruction at 500 mA cm-2"));

  // 编辑框里不露内部标记；旧草稿带标记的重写一遍后也干净，两段都不重复，人写在后面的字还在
  assert.doesNotMatch(seeded, /<!-- mesa-/);
  const legacy = seeded
    .replace("## 上游正式输入与可用边界", "<!-- mesa-adoption-input-boundary -->\n## 上游正式输入与可用边界")
    .replace("\n\n## 上游科研验收", "\n<!-- /mesa-adoption-input-boundary -->\n\n人补的一句\n\n<!-- mesa-upstream-acceptance -->\n## 上游科研验收")
    + "<!-- /mesa-upstream-acceptance -->\n\n末尾人写的话\n";
  assert.equal(legacy.match(/<!-- \/?mesa-/g)?.length, 4);
  const again = appendUpstreamAcceptance(injectUpstreamAdoptionSection(legacy, invite), [upstreamRow]);
  assert.doesNotMatch(again, /<!-- /);
  assert.equal(again.split("## 上游科研验收").length, 2);
  assert.equal(again.split("## 上游正式输入与可用边界").length, 2);
  assert.match(again, /人补的一句/);
  assert.match(again, /末尾人写的话/);
  assert.equal(appendUpstreamAcceptance(again, [upstreamRow]), again, "重复写入不再变化");
});

// ============================================================================
// 2. JSDOM + esbuild 真实组件集成底座（临时目录派生 F2/F5 夹具，零真实配置触碰）
// ============================================================================

const TAURI_STUB = `
  export async function invoke(cmd, args = {}) {
    if (typeof globalThis.__t13Invoke === "function") {
      const res = await globalThis.__t13Invoke(cmd, args);
      if (res !== undefined) return res;
    }
    if (cmd === "home_dir") return "/Users/u";
    if (cmd === "cli_default_permission") return { tier: null };
    if (cmd === "combo_surface") return {};
    if (cmd === "git_status") return { isRepo: true, branch: "ws/lit-search", ahead: 1, behind: 0, files: [] };
    if (cmd === "workspace_unmerged_files") return { merging: false, files: [], staleBase: false };
    if (cmd === "check_citation_health") return { bibFound: true, totalRefs: 1, resolved: 1, missing: [] };
    if (cmd === "research_checks_read") return { items: [], files: [], skipped: 0 };
    if (cmd === "workspace_settings") return { run: [], runMode: "nonconcurrent" };
    if (cmd === "workspace_doctor") return { findings: [], fixed: [] };
    if (cmd === "path_context") return { kind: "other" };
    if (cmd === "file_viewer_is_open") return false;
    if (/exist|list|files|refs|paths|search|inspect|discover|acceptances|preflight|updates|permits/i.test(cmd)) return [];
    return null;
  }
  export function convertFileSrc(s) { return s; }
  export async function openPath(p) {
    if (typeof globalThis.__t13OpenPath === "function") globalThis.__t13OpenPath(p);
  }
  export async function openUrl() {}
  export async function revealItemInDir() {}
  export async function listen() { return () => {}; }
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
  export async function confirm() { return true; }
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
      export { default as WorkspaceReviewView } from "./src/components/WorkspaceReviewView";
      export { default as RightPaneResearchSignoff } from "./src/components/RightPaneResearchSignoff";
      export { default as MainChatReceiptCards, triggerMainChatFollowupCheck } from "./src/components/MainChatReceiptCards";
      export { default as MainChatAdoptionInviteCard } from "./src/components/MainChatAdoptionInviteCard";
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
      name: "t13-adoption-ui-stubs",
      setup(b) {
        b.onResolve({ filter: /^@tauri-apps\// }, () => ({ path: "tauri", namespace: "stub" }));
        b.onResolve({ filter: /^\.\/ConfirmDialog$/ }, () => ({ path: "confirm", namespace: "stub" }));
        b.onResolve({ filter: /^\.\/DoctorDialog$/ }, () => ({ path: "doctor", namespace: "stub" }));
        b.onResolve({ filter: /^\.\/ArtifactChecklist$/ }, () => ({ path: "artifacts", namespace: "stub" }));
        b.onResolve({ filter: /^\.\/WatchRunReview$/ }, () => ({ path: "watch", namespace: "stub" }));
        b.onResolve({ filter: /^\.\/OfficePreviewModal$/ }, () => ({ path: "office", namespace: "stub" }));
        b.onResolve({ filter: /^monaco-editor$/ }, () => ({ path: "monaco", namespace: "stub" }));
        b.onResolve({ filter: /^pdfjs-dist/ }, () => ({ path: "pdfjs", namespace: "stub" }));
        b.onResolve({ filter: /\/MdToc$/ }, () => ({ path: "toc", namespace: "stub" }));
        b.onResolve({ filter: /\/MermaidDiagrams$/ }, () => ({ path: "mermaid", namespace: "stub" }));
        b.onResolve({ filter: /\?(worker|url|raw)$/ }, () => ({ path: "asset", namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, (args) => {
          if (args.path === "tauri") return { loader: "js", contents: TAURI_STUB };
          if (args.path === "asset") return { loader: "js", contents: `export default "data:text/javascript,";` };
          if (args.path === "confirm") {
            return {
              loader: "js",
              contents: `
                export const confirmDialog = async () => true;
                export const alertDialog = async () => {};
              `,
            };
          }
          if (args.path === "doctor") {
            return {
              loader: "js",
              contents: `export const doctorGate = async () => true;`,
            };
          }
          if (args.path === "artifacts") {
            return {
              loader: "js",
              contents: `
                export const loadArtifactRows = async () => [];
                export const absoluteResourcePath = (_r, p) => p;
                export default function Stub() { return null; }
              `,
            };
          }
          if (args.path === "monaco") {
            return {
              loader: "js",
              contents: `
                const model = { getValue() { return ""; }, setValue() {}, getFullModelRange() { return {}; }, getLineCount() { return 20; } };
                const ed = {
                  dispose() {}, updateOptions() {}, layout() {}, focus() {}, hasTextFocus() { return false; },
                  addCommand() {}, getDomNode() { return null; }, getSelection() { return null; },
                  executeEdits() {}, pushUndoStop() {}, onDidChangeModelContent() { return { dispose() {} }; },
                  getModel() { return model; }, getValue() { return ""; }, revealLineInCenter() {}, setPosition() {},
                };
                export const editor = { defineTheme() {}, setTheme() {}, create() { return ed; } };
                export const KeyMod = { CtrlCmd: 2048, Shift: 1024, WinCtrl: 2048 };
                export const KeyCode = { Enter: 3, KeyB: 41, KeyC: 42, KeyI: 53, KeyX: 56 };
                export const languages = { register() {}, setMonarchTokensProvider() {}, getLanguages() { return []; } };
              `,
            };
          }
          if (args.path === "pdfjs") {
            return {
              loader: "js",
              contents: `
                const pdfjs = {
                  GlobalWorkerOptions: {},
                  getDocument() { return { promise: Promise.reject(new Error("stub")) }; },
                };
                export const GlobalWorkerOptions = pdfjs.GlobalWorkerOptions;
                export const getDocument = pdfjs.getDocument;
                export default pdfjs;
              `,
            };
          }
          return { loader: "js", contents: `export default function Stub() { return null; }` };
        });
      },
    },
  ],
});

const nodeRequire = createRequire(import.meta.url);
const bundleCode = compiledBundle.outputFiles[0]!.text;

function installDomEnv() {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const saved: Record<string, PropertyDescriptor | undefined> = {};
  const keys = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "Element",
    "Node",
    "Text",
    "Event",
    "MouseEvent",
    "KeyboardEvent",
    "CustomEvent",
    "MutationObserver",
    "ResizeObserver",
    "IntersectionObserver",
    "localStorage",
    "sessionStorage",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "getComputedStyle",
  ];
  for (const k of keys) {
    saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
  }
  const RO = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Object.assign(dom.window, {
    ResizeObserver: RO,
    IntersectionObserver: RO,
    matchMedia: () => ({
      matches: false,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return false;
      },
    }),
  });
  if (!dom.window.HTMLElement.prototype.scrollIntoView) {
    dom.window.HTMLElement.prototype.scrollIntoView = function () {};
  }
  for (const k of keys) {
    const val = (dom.window as unknown as Record<string, unknown>)[k];
    if (val !== undefined) {
      Object.defineProperty(globalThis, k, {
        value: val,
        configurable: true,
        writable: true,
      });
    }
  }
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("exports", "require", "module", bundleCode);
  fn(mod.exports, nodeRequire, mod);

  return {
    dom,
    exports: mod.exports as {
      createElement: typeof import("react").createElement;
      act: typeof import("react").act;
      createRoot: typeof import("react-dom/client").createRoot;
      useAppStore: typeof import("../src/store.ts").useAppStore;
      WorkspaceReviewView: typeof import("../src/components/WorkspaceReviewView.tsx").default;
      RightPaneResearchSignoff: typeof import("../src/components/RightPaneResearchSignoff.tsx").default;
      MainChatReceiptCards: typeof import("../src/components/MainChatReceiptCards.tsx").default;
      triggerMainChatFollowupCheck: typeof import("../src/components/MainChatReceiptCards.tsx").triggerMainChatFollowupCheck;
      MainChatAdoptionInviteCard: typeof import("../src/components/MainChatAdoptionInviteCard.tsx").default;
    },
    cleanup() {
      dom.window.close();
      delete (globalThis as Record<string, unknown>).__t13Invoke;
      delete (globalThis as Record<string, unknown>).__t13OpenPath;
      for (const k of keys) {
        const desc = saved[k];
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    },
  };
}

async function flushEffects(act: typeof import("react").act, rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

/**
 * 在系统临时目录构造 F2 检索待采纳夹具（104 篇纳入 = 102 篇带 PDF 全文 + 2 篇 `[仅摘要]`，208 篇排除）：
 * - 提供与后端 `main_chat_receipts.rs` / `task_drafts.rs` / `research_quality.rs` 一致的真实落盘模拟，
 *   确保卸载组件重新挂载后完全依赖磁盘 `.ccode/local/` JSON 还原。
 */
function createF2AdoptionTempFixture(tag: string) {
  const baseDir = mkdtempSync(join(tmpdir(), `mesa-t13-${tag}-`));
  const projectRoot = join(baseDir, "alkaline-her-review").replace(/\\/g, "/");
  const searchWorktree = join(baseDir, "worktrees", "lit-search").replace(/\\/g, "/");
  mkdirSync(join(projectRoot, ".ccode", "local"), { recursive: true });
  mkdirSync(join(projectRoot, "papers"), { recursive: true });
  mkdirSync(join(projectRoot, "notes"), { recursive: true });
  mkdirSync(join(searchWorktree, "papers"), { recursive: true });

  // 主仓放入一份用户的未提交本地笔记修改，用于校验合并失败/阻断后保持原样
  const userUncommittedPath = join(projectRoot, "notes", "user-uncommitted.md");
  const userUncommittedContent = "# 用户主仓未提交草稿\n保持工业电流密度 >= 500 mA/cm2 口径不变。\n";
  writeFileSync(userUncommittedPath, userUncommittedContent, "utf8");

  const abstractTitle1 = "Operando Raman tracking of NiFe LDH active phase at industrial current density";
  const abstractTitle2 = "Long-term alkaline water electrolyzer stack degradation over 5000 hours";

  // 102 篇有全文 PDF（落盘于 projectRoot/papers/），2 篇仅摘要无 PDF，208 篇排除
  const records: Array<Record<string, unknown>> = [];
  for (let i = 1; i <= 102; i += 1) {
    const pad = String(i).padStart(3, "0");
    const pdfRel = `papers/f2-inc-${pad}.pdf`;
    writeFileSync(join(projectRoot, "papers", `f2-inc-${pad}.pdf`), "%PDF-1.4\n%%EOF\n", "utf8");
    records.push({
      id: `f2-inc-${pad}`,
      title: `Non-precious alkaline HER catalyst study ${pad}`,
      decision: "included",
      reason: "满足工业电流密度与稳定性标准",
      authors: "Li, H.; Zhang, W.",
      year: "2025",
      source: "Nature Catalysis",
      url: `https://doi.org/10.1038/s41929-025-01${pad}`,
      pdf: pdfRel,
    });
  }
  records.push(
    {
      id: "f2-abs-103",
      title: abstractTitle1,
      decision: "included",
      reason: "会议快报仅公开摘要数据",
      authors: "Chen, Y.; Wang, Q.",
      year: "2025",
      source: "Joule",
      url: "https://doi.org/10.1016/j.joule.2025.02.103",
    },
    {
      id: "f2-abs-104",
      title: abstractTitle2,
      decision: "included",
      reason: "出版社付费墙批准仅摘要引用",
      authors: "Liu, M.; Zhao, K.",
      year: "2025",
      source: "Energy & Environmental Science",
      url: "https://doi.org/10.1039/d5ee00104a",
    },
  );
  for (let i = 1; i <= 208; i += 1) {
    const pad = String(i).padStart(3, "0");
    records.push({
      id: `f2-exc-${pad}`,
      title: `Low current density acidic HER report ${pad}`,
      decision: "excluded",
      reason: "酸性体系或未达工业电流密度",
      authors: "Smith, J.",
      year: "2024",
      source: "ACS Catalysis",
      url: `https://doi.org/10.1021/acscatal.4c0${pad}`,
    });
  }

  const includedJsonText = JSON.stringify(records, null, 2);
  const toFetchText = [
    "# 待获取全文清单",
    "",
    "共 2 篇（0 篇待补，2 篇仅摘要）",
    "",
    `- [仅摘要] ${abstractTitle1} — Joule https://doi.org/10.1016/j.joule.2025.02.103`,
    `- [仅摘要] ${abstractTitle2} — Energy & Environmental Science https://doi.org/10.1039/d5ee00104a`,
    "",
  ].join("\n");
  const screeningText = "# 文献检索与筛选报告\n\n终判纳入 104 篇（102 篇全文，2 篇仅摘要），排除 208 篇。\n";

  // 初始未合入前，台账位于检索工作区副本
  writeFileSync(join(searchWorktree, "papers", "included.json"), includedJsonText, "utf8");
  writeFileSync(join(searchWorktree, "papers", "to-fetch.md"), toFetchText, "utf8");
  writeFileSync(join(searchWorktree, "papers", "screening.md"), screeningText, "utf8");

  const reviewTpl = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
  const steps: ProjectStepDto[] = structuredClone(reviewTpl.steps);
  const cfg: ProjectConfigDto = {
    topic: "碱性电解水非贵金属催化剂长期稳定性综述",
    settings: ["写作语言：英文", "目标用途：期刊综述"],
    artifactDir: "artifacts",
    resources: [],
    steps,
    litSource: "search",
    workMode: "research",
  };
  const project: ProjectDto = {
    id: "proj-f2-her",
    name: "碱性电解水综述",
    path: projectRoot,
    workMode: "research",
    stepCount: steps.length,
    createdAt: "2026-12-16T00:00:00Z",
  };

  const reviewedSha = "11223344556677889900aabbccddeeff00112233";
  const mergedVersionId = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
  const candidateId = "cand-f2-search-v2-verified";
  const deliveryToken = "deliv-tok-f2-v2";

  const searchWs: WorkspaceDto = {
    id: "ws-f2-search",
    repoPath: projectRoot,
    repoName: "alkaline-her-review",
    name: steps[0]!.workspaceName,
    branch: "ws/lit-search",
    worktreePath: searchWorktree,
    baseBranch: "main",
    portBase: 4100,
    status: "active",
    createdAt: "2026-12-16T01:00:00Z",
    archivedAt: null,
    mergedAt: null,
  };

  const receiptsPath = join(projectRoot, ".ccode", "local", "main-chat-receipts.json");
  const invitesPath = join(projectRoot, ".ccode", "local", "adoption-invites.json");

  function readReceiptsFromDisk(): { nextSeq: number; entries: MainChatReceiptDto[]; seenKeys: string[] } {
    if (!existsSync(receiptsPath)) return { nextSeq: 1, entries: [], seenKeys: [] };
    return JSON.parse(readFileSync(receiptsPath, "utf8"));
  }

  function writeReceiptsToDisk(data: { nextSeq: number; entries: MainChatReceiptDto[]; seenKeys: string[] }) {
    mkdirSync(dirname(receiptsPath), { recursive: true });
    writeFileSync(receiptsPath, JSON.stringify(data, null, 2), "utf8");
  }

  function readInvitesFromDisk(): { entries: AdoptionInviteDto[] } {
    if (!existsSync(invitesPath)) return { entries: [] };
    return JSON.parse(readFileSync(invitesPath, "utf8"));
  }

  function writeInvitesToDisk(data: { entries: AdoptionInviteDto[] }) {
    mkdirSync(dirname(invitesPath), { recursive: true });
    writeFileSync(invitesPath, JSON.stringify(data, null, 2), "utf8");
  }

  let mergeBehavior: (args: Record<string, unknown>) => unknown = () => ({
    merged: true,
    archived: false,
    failedPhase: null,
    message: "文件已进入项目 · a1b2c3d4",
    output: "",
    versionId: mergedVersionId,
    reviewedSha,
    ledgerWritten: true,
    salvage: { copied: [], conflicts: [], skippedProtected: [], failed: [] },
  });

  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  let wsHealth: WorkspaceHealthDto = {
    ahead: 1,
    behind: 0,
    uncommitted: false,
    conflict: false,
    conflictFiles: [],
    staleBase: false,
    readyToMerge: true,
    mainDirty: false,
    mainOffBase: false,
    worktreeHead: reviewedSha,
    mainBranch: "main",
  };

  async function invoke(cmd: string, args: Record<string, unknown> = {}): Promise<unknown> {
    calls.push({ cmd, args });

    if (cmd === "list_projects") return [project];
    if (cmd === "read_project_config") return { exists: true, config: cfg, version: 1 };
    if (cmd === "list_workspaces") return [{ ...searchWs }];
    if (cmd === "workspace_health") return { ...wsHealth };
    if (cmd === "workspace_diff") {
      return {
        inWorkspace: true,
        workspaceId: searchWs.id,
        workspaceName: searchWs.name,
        repoPath: projectRoot,
        worktreePath: searchWorktree,
        branch: searchWs.branch,
        baseBranch: "main",
        totalAdd: 120,
        totalDel: 0,
        files: [
          { path: "papers/screening.md", status: "A", additions: 10, deletions: 0 },
          { path: "papers/included.json", status: "A", additions: 104, deletions: 0 },
          { path: "papers/to-fetch.md", status: "A", additions: 6, deletions: 0 },
        ],
      };
    }
    if (cmd === "workspace_file_diff") {
      return { diff: "@@ -0,0 +1,3 @@\n+# 文献检索与筛选报告\n", truncated: false };
    }
    if (cmd === "workspace_review_deliverables") {
      return {
        token: deliveryToken,
        candidateId,
        files: [],
      };
    }
    if (cmd === "read_review_record" || cmd === "record_review_version") {
      return {
        workspaceSlug: "lit-search",
        workspaceId: searchWs.id,
        workspaceName: searchWs.name,
        stepName: steps[0]!.name,
        currentVersion: 2,
        annotations: [],
        dispatchedSendKeys: [],
        sendDrafts: { original: "", fresh: "" },
      };
    }
    if (cmd === "probe_candidate_live") {
      return {
        candidateId,
        headCommit: reviewedSha,
        deliverableHashes: {},
        latestVerifiedCandidateId: candidateId,
        hasReceiptForLive: true,
      };
    }
    if (cmd === "candidate_verify_run") {
      return {
        candidateId,
        verdict: "all_passed",
        trustLevel: "mesa_verified",
        coverageComplete: true,
        uncoveredPaths: [],
        items: [],
        sciDiffs: [],
        identity: {
          headCommit: reviewedSha,
          deliverableHashes: {},
        },
        attribution: {
          snapshotBeforeSend: true,
          dirtyBeforeTurn: false,
          externalEditDuringTurn: false,
          needsReview: [],
          humanOnlyGray: [],
        },
      };
    }
    if (cmd === "read_research_ledger" || cmd === "read_file_preview") {
      const p = String(args.path ?? "").replace(/\\/g, "/");
      if (!existsSync(p)) {
        throw new Error(`文件不存在: ${p}`);
      }
      const text = readFileSync(p, "utf8");
      return { text, truncated: false, revision: "rev-1", readOnlyReason: null };
    }
    if (cmd === "to_fetch_progress_readonly") {
      const items = Array.isArray(args.items)
        ? (args.items as Array<{ title: string; url: string }>)
        : [];
      return matchPapersInDir(projectRoot, items);
    }
    if (cmd === "merge_workspace") {
      const res = (await mergeBehavior(args)) as Record<string, unknown>;
      if (res && res.merged === true && res.ledgerWritten === true && res.versionId) {
        // 模拟真实合入：台账进入项目根，工作区记录 mergedAt
        writeFileSync(join(projectRoot, "papers", "included.json"), includedJsonText, "utf8");
        writeFileSync(join(projectRoot, "papers", "to-fetch.md"), toFetchText, "utf8");
        writeFileSync(join(projectRoot, "papers", "screening.md"), screeningText, "utf8");
        searchWs.mergedAt = "2026-12-16T07:30:00Z";
        wsHealth = { ...wsHealth, ahead: 0, readyToMerge: false, ledgerPending: false };
      } else if (res && res.merged === true && res.ledgerWritten === false) {
        writeFileSync(join(projectRoot, "papers", "included.json"), includedJsonText, "utf8");
        writeFileSync(join(projectRoot, "papers", "to-fetch.md"), toFetchText, "utf8");
        writeFileSync(join(projectRoot, "papers", "screening.md"), screeningText, "utf8");
        wsHealth = { ...wsHealth, ledgerPending: true };
      }
      return res;
    }
    if (cmd === "record_main_chat_receipts") {
      const items = (args.items as MainChatReceiptInputDto[]) ?? [];
      const ledger = readReceiptsFromDisk();
      const known = new Set([...ledger.entries.map((e) => e.idempotencyKey), ...ledger.seenKeys]);
      const added: MainChatReceiptDto[] = [];
      for (const raw of items) {
        if (known.has(raw.idempotencyKey)) continue;
        known.add(raw.idempotencyKey);
        ledger.seenKeys.push(raw.idempotencyKey);
        const entry: MainChatReceiptDto = {
          seq: ledger.nextSeq++,
          idempotencyKey: raw.idempotencyKey,
          kind: raw.kind,
          taskLabel: raw.taskLabel,
          workspaceName: raw.workspaceName ?? null,
          worktreePath: raw.worktreePath ?? null,
          runId: raw.runId ?? null,
          sourceKind: raw.sourceKind,
          sourceRef: raw.sourceRef ?? null,
          title: raw.title,
          summary: raw.summary,
          occurredAt: raw.occurredAt || "2026-12-16T07:30:00Z",
          notifiedAt: null,
        };
        ledger.entries.push(entry);
        added.push(entry);
      }
      if (added.length > 0) writeReceiptsToDisk(ledger);
      return added;
    }
    if (cmd === "list_main_chat_receipts") {
      const ledger = readReceiptsFromDisk();
      return {
        entries: ledger.entries,
        latestSeq: ledger.entries.at(-1)?.seq ?? 0,
        unnotifiedCount: ledger.entries.filter((e) => !e.notifiedAt).length,
        hasMore: false,
      };
    }
    if (cmd === "record_adoption_invite") {
      const raw = args.invite as AdoptionInviteInputDto;
      const ledger = readInvitesFromDisk();
      const hit = ledger.entries.find((e) => e.inviteId === raw.inviteId);
      if (hit) return hit;
      const entry: AdoptionInviteDto = {
        inviteId: raw.inviteId,
        versionId: raw.versionId,
        versionNumber: raw.versionNumber ?? null,
        savedAt: raw.savedAt || "2026-12-16T07:30:00Z",
        savedStepName: raw.savedStepName,
        savedWorkspaceName: raw.savedWorkspaceName ?? null,
        nextStepName: raw.nextStepName ?? null,
        nextWorkspaceName: raw.nextWorkspaceName ?? null,
        facts: raw.facts,
        handledAction: null,
        handledAt: null,
      };
      ledger.entries.push(entry);
      writeInvitesToDisk(ledger);
      return entry;
    }
    if (cmd === "get_active_adoption_invite") {
      const ledger = readInvitesFromDisk();
      const latest = ledger.entries.at(-1);
      if (latest && !latest.handledAction) return latest;
      return null;
    }
    if (cmd === "resolve_adoption_invite") {
      const inviteId = String(args.inviteId ?? "");
      const action = String(args.action ?? "");
      const ledger = readInvitesFromDisk();
      const hit = [...ledger.entries].reverse().find((e) => e.inviteId === inviteId);
      if (!hit) return null;
      if (!hit.handledAction) {
        hit.handledAction = action;
        hit.handledAt = "2026-12-16T07:35:00Z";
        writeInvitesToDisk(ledger);
      }
      return hit;
    }
    if (cmd === "research_upstream_acceptances") {
      const stepName = String(args.stepName ?? "");
      const idx = steps.findIndex((s) => s.name === stepName);
      if (idx <= 0) return [];
      const ledger = readInvitesFromDisk();
      const rows = [];
      for (const prev of steps.slice(0, idx)) {
        const hit = [...ledger.entries]
          .reverse()
          .find((e) => e.savedStepName === prev.name || e.savedWorkspaceName === prev.workspaceName);
        if (hit) rows.push(buildAdoptionUpstreamAcceptance(hit));
      }
      return rows;
    }
    if (cmd === "read_task_draft") {
      const stepName = String(args.stepName ?? "");
      const st = steps.find((s) => s.name === stepName);
      const slug = st?.workspaceName || "draft";
      const relPath = `.ccode/drafts/${slug}.md`;
      const abs = join(projectRoot, ...relPath.split("/"));
      if (!existsSync(abs)) {
        return { relPath, text: null, revision: null };
      }
      const text = readFileSync(abs, "utf8");
      return { relPath, text, revision: "rev-draft-1" };
    }
    if (cmd === "write_task_draft") {
      const stepName = String(args.stepName ?? "");
      const content = String(args.content ?? "");
      const st = steps.find((s) => s.name === stepName);
      const slug = st?.workspaceName || "draft";
      const relPath = `.ccode/drafts/${slug}.md`;
      const abs = join(projectRoot, ...relPath.split("/"));
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, "utf8");
      return { relPath, text: content, revision: "rev-draft-2" };
    }
    return undefined;
  }

  return {
    baseDir,
    projectRoot,
    searchWorktree,
    userUncommittedPath,
    userUncommittedContent,
    abstractTitle1,
    abstractTitle2,
    steps,
    searchWs,
    reviewedSha,
    mergedVersionId,
    candidateId,
    deliveryToken,
    calls,
    invoke,
    setMergeBehavior(fn: (args: Record<string, unknown>) => unknown) {
      mergeBehavior = fn;
    },
    readReceiptsFromDisk,
    readInvitesFromDisk,
    writeReceiptsToDisk,
    cleanup() {
      rmSync(baseDir, { recursive: true, force: true });
    },
  };
}

// ============================================================================
// 3. A29 验收用例：三种失败/部分成功均不冒充「已保存」、不出邀请、0 次开工、回执只记 1 张
// ============================================================================

test("A29：核验阻断、主仓冲突、登记失败在右栏签字台与宽屏审阅页均不显示「已保存」、无下一步邀请、0 次开工，登记失败显示恢复点且可幂等补记", async () => {
  const env = installDomEnv();
  const fx = createF2AdoptionTempFixture("a29");
  try {
    (globalThis as Record<string, unknown>).__t13Invoke = fx.invoke;
    const {
      createElement,
      act,
      createRoot,
      RightPaneResearchSignoff,
      WorkspaceReviewView,
      MainChatReceiptCards,
      MainChatAdoptionInviteCard,
    } = env.exports;

    const mainReuseKey = projectMainReuseKey(fx.projectRoot, false);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    const kickoffCmds = new Set([
      "create_workspace",
      "write_workspace_task_md",
      "pty_spawn",
      "run_create",
      "write_task_draft",
    ]);
    const countKickoffCalls = () => fx.calls.filter((c) => kickoffCmds.has(c.cmd)).length;

    // 挂载主对话回执卡 + 主对话邀请卡 + 右栏签字台
    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(
            "div",
            { "data-testid": "main-chat-zone" },
            createElement(MainChatReceiptCards, {
              cwd: fx.projectRoot,
              reuseKey: mainReuseKey,
              active: true,
            }),
            createElement(MainChatAdoptionInviteCard, {
              cwd: fx.projectRoot,
              reuseKey: mainReuseKey,
              active: true,
            }),
          ),
          createElement(
            "div",
            { "data-testid": "right-pane-zone" },
            createElement(RightPaneResearchSignoff, {
              projectRoot: fx.projectRoot,
              activeCwd: fx.projectRoot,
              active: true,
            }),
          ),
        ),
      );
    });
    await flushEffects(act, 8);

    // 清掉挂载初期可能派生的 review_ready 回执，聚焦每次采纳动作本身产生的回执张数
    fx.writeReceiptsToDisk({ nextSeq: 1, entries: [], seenKeys: ["init"] });

    // 切换到右栏「审阅与签字」并跑一次独立核验拿到权威候选锁
    const rightZone = host.querySelector('[data-testid="right-pane-zone"]')!;
    const signoffTabBtn = [...rightZone.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("审阅与签字"),
    )!;
    await act(async () => {
      signoffTabBtn.click();
    });
    await flushEffects(act, 4);

    const verifyBtn = [...rightZone.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("重新核验"),
    )!;
    await act(async () => {
      verifyBtn.click();
    });
    await flushEffects(act, 6);

    const findSignoffAdoptBtn = () =>
      [...rightZone.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("签字并保存进项目"),
      )!;
    assert.ok(findSignoffAdoptBtn(), "核验通过后应出现签字采纳按钮");

    // ---------------- 场景 1：核验阻断（merged: false, failed_phase: "candidate"） ----------------
    fx.setMergeBehavior(() => ({
      merged: false,
      archived: false,
      failed_phase: "candidate",
      message: "CANDIDATE_BLOCKED：检索报告存在未核销阻塞项",
      ledgerWritten: false,
    }));
    const before1 = fx.readReceiptsFromDisk().entries.length;
    await act(async () => {
      findSignoffAdoptBtn().click();
    });
    await flushEffects(act, 8);

    const adoptErrNode1 = rightZone.querySelector('[data-signoff-adopt-error="1"]');
    assert.ok(adoptErrNode1?.textContent?.includes("核验阻断"), `应提示核验阻断：${adoptErrNode1?.textContent}`);
    assert.equal(adoptErrNode1?.textContent?.includes("已保存"), false);
    assert.equal(host.querySelectorAll('[data-adoption-invite-card="1"]').length, 0, "核验阻断不得出现下一步邀请卡");
    assert.equal(countKickoffCalls(), 0, "核验阻断不得触发任何开工或播种命令");
    const receiptsAfter1 = fx.readReceiptsFromDisk().entries.filter((e) => e.kind.startsWith("adopt"));
    assert.equal(receiptsAfter1.length - before1, 1, "核验阻断回执只应记 1 张");
    assert.equal(receiptsAfter1.at(-1)?.kind, "adopt_failed");
    assert.equal(receiptsAfter1.at(-1)?.title.includes("已保存"), false);
    assert.equal(
      readFileSync(fx.userUncommittedPath, "utf8"),
      fx.userUncommittedContent,
      "主仓未提交修改保持原样",
    );

    // ---------------- 场景 2：主仓冲突（在宽屏 WorkspaceReviewView 点「保存进项目」） ----------------
    const reviewZone = document.createElement("div");
    document.body.appendChild(reviewZone);
    const reviewRoot = createRoot(reviewZone);
    await act(async () => {
      reviewRoot.render(
        createElement(WorkspaceReviewView, {
          worktreePath: fx.searchWorktree,
          repoPath: fx.projectRoot,
          onClose: () => {},
        }),
      );
    });
    await flushEffects(act, 10);

    fx.setMergeBehavior(() => ({
      merged: false,
      archived: false,
      failedPhase: "conflict",
      message: "最终合并失败；已自动回退，主仓库保持干净",
      ledgerWritten: false,
    }));

    const saveBtn = [...reviewZone.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "保存进项目",
    );
    assert.ok(saveBtn, "宽屏审阅页应渲染「保存进项目」主按钮");

    const before2 = fx.readReceiptsFromDisk().entries.filter((e) => e.kind.startsWith("adopt")).length;
    await act(async () => {
      saveBtn.click();
    });
    await flushEffects(act, 8);

    const reviewText2 = reviewZone.textContent ?? "";
    assert.ok(reviewText2.includes("主仓合并冲突"), `应提示主仓合并冲突：${reviewText2}`);
    assert.equal(reviewText2.includes("已保存"), false, "冲突失败时审阅页绝不得出现「已保存」");
    assert.equal(host.querySelectorAll('[data-adoption-invite-card="1"]').length, 0, "冲突失败不得出现下一步邀请卡");
    assert.equal(countKickoffCalls(), 0, "冲突失败不得触发开工命令");
    const receiptsAfter2 = fx.readReceiptsFromDisk().entries.filter((e) => e.kind.startsWith("adopt"));
    assert.equal(receiptsAfter2.length - before2, 1, "主仓冲突回执只应记 1 张");
    assert.equal(receiptsAfter2.at(-1)?.kind, "adopt_failed");
    assert.equal(
      readFileSync(fx.userUncommittedPath, "utf8"),
      fx.userUncommittedContent,
      "冲突失败后主仓用户未提交修改原样保留",
    );

    // ---------------- 场景 3：登记失败（merged: true, ledgerWritten: false） ----------------
    fx.setMergeBehavior(() => ({
      merged: true,
      archived: false,
      failedPhase: null,
      versionId: fx.mergedVersionId,
      reviewedSha: fx.reviewedSha,
      ledgerWritten: false,
      message: "已合并进 main，验收记录未写下",
      output: "",
    }));

    const before3 = fx.readReceiptsFromDisk().entries.filter((e) => e.kind.startsWith("adopt")).length;
    await act(async () => {
      saveBtn.click();
    });
    await flushEffects(act, 8);

    const partialBanner = reviewZone.querySelector('[data-adoption-partial-recovery="1"]');
    assert.ok(partialBanner, "登记失败必须展示部分成功恢复点横幅");
    assert.ok(partialBanner.textContent?.includes("文件已进入项目，验收记录未写下"));
    assert.ok(partialBanner.querySelector('[data-recovery-completed="1"]')?.textContent?.includes("a1b2c3d4"));
    assert.ok(partialBanner.querySelector('[data-recovery-pending="1"]')?.textContent?.includes("acceptance-log.jsonl"));
    assert.ok(partialBanner.querySelector('[data-recovery-how="1"]')?.textContent?.includes("补记验收记录"));
    assert.ok(partialBanner.querySelector('[data-adoption-retry-ledger="1"]'));
    assert.ok(partialBanner.querySelector('[data-adoption-open-folder="1"]'));

    // 审阅页与主对话均不得显示「已保存」，无下一步邀请卡，0 次开工
    assert.equal((reviewZone.textContent ?? "").includes("已保存"), false, "部分成功绝不显示「已保存」");
    const mainText3 = host.querySelector('[data-testid="main-chat-zone"]')?.textContent ?? "";
    assert.equal(mainText3.includes("已保存"), false, "主对话回执在部分成功时绝不显示「已保存」");
    assert.equal(host.querySelectorAll('[data-adoption-invite-card="1"]').length, 0, "部分成功不得出现下一步邀请卡");
    assert.equal(fx.readInvitesFromDisk().entries.length, 0, "部分成功不得落盘下一步邀请");
    assert.equal(countKickoffCalls(), 0, "部分成功不得触发开工命令");

    const receiptsAfter3 = fx.readReceiptsFromDisk().entries.filter((e) => e.kind.startsWith("adopt"));
    assert.equal(receiptsAfter3.length - before3, 1, "部分成功回执只应记 1 张");
    assert.equal(receiptsAfter3.at(-1)?.kind, "adopt_partial");

    // 顺带验证点击「补记验收记录」走幂等恢复（不带 expectReviewedSha、带原候选）成功后才转为已保存并出邀请卡
    let retryMergeArgs: Record<string, unknown> | null = null;
    fx.setMergeBehavior((args) => {
      retryMergeArgs = args;
      return {
        merged: true,
        archived: false,
        failedPhase: null,
        versionId: fx.mergedVersionId,
        reviewedSha: fx.reviewedSha,
        ledgerWritten: true,
        message: "已完成原版本产物接收与验收记录",
        output: "",
      };
    });
    const retryBtn = partialBanner.querySelector<HTMLButtonElement>('[data-adoption-retry-ledger="1"]')!;
    await act(async () => {
      retryBtn.click();
    });
    await flushEffects(act, 8);

    assert.ok(retryMergeArgs, "点击补记验收记录应调用 merge_workspace");
    assert.equal(
      (retryMergeArgs as Record<string, unknown>).expectReviewedSha,
      undefined,
      "幂等补记不传 expectReviewedSha 以触发后端 delivery_pending / is-ancestor 补账分支",
    );
    assert.equal(
      (retryMergeArgs as Record<string, unknown>).expectCandidateId,
      fx.candidateId,
      "补记带上当初核验过的候选：合入后工作区若又有新提交，落到正常合并路径时由后端候选门拒收",
    );
    assert.equal(reviewZone.querySelector('[data-adoption-partial-recovery="1"]'), null);
    assert.ok((reviewZone.textContent ?? "").includes("已保存 · a1b2c3d4"));
    assert.equal(host.querySelectorAll('[data-adoption-invite-card="1"]').length, 1);

    await act(async () => {
      reviewRoot.unmount();
      root.unmount();
    });
  } finally {
    fx.cleanup();
    env.cleanup();
  }
});

// ============================================================================
// 4. A30 验收用例：104 / 102 / 2 邀请卡、关窗重开还原、变化提醒、讨论播种与「稍后 / 确认开工」已处理不重弹
// ============================================================================

test("A30：成功采纳后主对话出 S11 邀请卡（版本 + 104/102/2 + 两篇题名），关窗重开仍在且检测清单变化，讨论播种与稍后/开工已处理不重弹", async () => {
  const env = installDomEnv();
  const fx = createF2AdoptionTempFixture("a30");
  try {
    (globalThis as Record<string, unknown>).__t13Invoke = fx.invoke;
    const {
      createElement,
      act,
      createRoot,
      WorkspaceReviewView,
      MainChatAdoptionInviteCard,
    } = env.exports;

    const mainReuseKey = projectMainReuseKey(fx.projectRoot, false);
    const seededPrompts: unknown[] = [];

    const mountMainInvite = async () => {
      const container = document.createElement("div");
      document.body.appendChild(container);
      const r = createRoot(container);
      await act(async () => {
        r.render(
          createElement(MainChatAdoptionInviteCard, {
            cwd: fx.projectRoot,
            reuseKey: mainReuseKey,
            active: true,
            onSeedInsert: (seed) => seededPrompts.push(seed),
          }),
        );
      });
      await flushEffects(act, 8);
      return {
        container,
        unmount: async () => {
          await act(async () => {
            r.unmount();
          });
          container.remove();
        },
      };
    };

    // 1. 先挂载主对话邀请宿主（尚未采纳时为空），再从 WorkspaceReviewView 成功保存进项目
    let mainMount = await mountMainInvite();
    assert.equal(mainMount.container.querySelector('[data-adoption-invite-card="1"]'), null);

    const reviewDiv = document.createElement("div");
    document.body.appendChild(reviewDiv);
    const reviewRoot = createRoot(reviewDiv);
    await act(async () => {
      reviewRoot.render(
        createElement(WorkspaceReviewView, {
          worktreePath: fx.searchWorktree,
          repoPath: fx.projectRoot,
          onClose: () => {},
        }),
      );
    });
    await flushEffects(act, 10);

    const saveBtn = [...reviewDiv.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "保存进项目",
    )!;
    await act(async () => {
      saveBtn.click();
    });
    await flushEffects(act, 10);
    await act(async () => {
      reviewRoot.unmount();
    });
    reviewDiv.remove();

    // 2. 断言邀请卡展示正式版本（含 v2 与短哈希 a1b2c3d4）、104 / 102 / 2、仅摘要边界句与两篇题名，且题名可折叠
    let card = mainMount.container.querySelector('[data-adoption-invite-card="1"]');
    assert.ok(card, "采纳成功后主对话应出现下一步邀请卡");
    const initialHeadline = card.querySelector('[data-adoption-invite-headline="1"]')?.textContent ?? "";
    const initialVersion = card.querySelector('[data-adoption-formal-version="1"]')?.textContent ?? "";
    const initialCounts = card.querySelector('[data-adoption-saved-counts="1"]')?.textContent ?? "";

    const nextStepTitle = fx.steps[1]!.name;
    assert.equal(initialHeadline, `接下来：${nextStepTitle}`);
    assert.ok(initialVersion.includes("v2"), `正式版本应含 T12 v 号：${initialVersion}`);
    assert.match(card.querySelector<HTMLElement>('[data-adoption-formal-version="1"]')!.title, /a1b2c3d4/, "短哈希放在悬停里");
    assert.ok(initialCounts.includes("104") && initialCounts.includes("102") && initialCounts.includes("2"));

    // 只有摘要的篇目默认收起，点开才列题名
    const toggleBtn = card.querySelector<HTMLButtonElement>('[data-adoption-abstract-toggle="1"]')!;
    await act(async () => {
      toggleBtn.click();
    });
    const titles = card.querySelector('[data-adoption-abstract-titles="1"]')?.textContent ?? "";
    assert.ok(titles.includes(fx.abstractTitle1) && titles.includes(fx.abstractTitle2));
    await act(async () => {
      toggleBtn.click();
    });
    assert.equal(card.querySelector('[data-adoption-abstract-titles="1"]'), null, "再点收起题名列表");

    // 3. 卸载组件再挂载（模拟关闭窗口再进入）：邀请卡仍在且内容一致
    await mainMount.unmount();
    mainMount = await mountMainInvite();
    card = mainMount.container.querySelector('[data-adoption-invite-card="1"]');
    assert.ok(card, "关窗重开后邀请卡必须仍在");
    assert.equal(
      card.querySelector('[data-adoption-invite-headline="1"]')?.textContent,
      initialHeadline,
    );
    assert.equal(
      card.querySelector('[data-adoption-formal-version="1"]')?.textContent,
      initialVersion,
    );
    assert.equal(card.querySelector('[data-adoption-saved-counts="1"]')?.textContent, initialCounts);
    assert.equal(card.querySelector('[data-adoption-counts-drift="1"]'), null);

    // 3b. 模拟保存后项目根清单新增 1 篇文献：重开后保留原 104/102/2 数字不篡改，并显式提示「保存后清单有变化」
    const incPath = join(fx.projectRoot, "papers", "included.json");
    const origIncRaw = readFileSync(incPath, "utf8");
    const mutatedRecords = JSON.parse(origIncRaw) as Array<Record<string, unknown>>;
    mutatedRecords.push({
      id: "f2-post-save-extra",
      title: "Extra post-save alkaline catalyst paper",
      decision: "included",
      reason: "保存后手动补入",
      url: "https://doi.org/10.1038/extra-post-save",
    });
    writeFileSync(incPath, JSON.stringify(mutatedRecords, null, 2), "utf8");

    await mainMount.unmount();
    mainMount = await mountMainInvite();
    card = mainMount.container.querySelector('[data-adoption-invite-card="1"]')!;
    assert.equal(
      card.querySelector('[data-adoption-saved-counts="1"]')?.textContent,
      initialCounts,
      "保存后清单变化不得悄悄篡改保存快照数字",
    );
    const driftNode = card.querySelector('[data-adoption-counts-drift="1"]');
    assert.ok(
      driftNode?.textContent?.includes("保存后清单有变化"),
      `应提示保存后清单有变化：${driftNode?.textContent}`,
    );
    // 恢复原 104 篇清单以便继续测试播种
    writeFileSync(incPath, origIncRaw, "utf8");

    // 4. 点「一起讨论」：经 seedTaskDraftIfEmpty 播种，内容含版本、104 篇和仅摘要边界；重开不再出现
    const discussBtn = card.querySelector<HTMLButtonElement>('[data-adoption-action="discuss"]')!;
    await act(async () => {
      discussBtn.click();
    });
    await flushEffects(act, 8);

    const seededDraftPath = join(fx.projectRoot, ".ccode", "drafts", "lit-notes.md");
    assert.equal(existsSync(seededDraftPath), true, "点击一起讨论应播种精读步草稿");
    const seededDraft = readFileSync(seededDraftPath, "utf8");
    assert.ok(seededDraft.includes(fx.mergedVersionId), "播种草稿应引用完整正式版本 ID");
    assert.ok(seededDraft.includes("v2 · a1b2c3d4"), "播种草稿应包含正式版本短标识与 v 号");
    assert.ok(
      seededDraft.includes("## 上游科研验收（非本步自动授权）") &&
        !seededDraft.includes("<!-- mesa-") &&
        seededDraft.includes(`v2 · ${fx.mergedVersionId}`),
      "正式版本号必须接入 appendUpstreamAcceptance 的 resultVersion 段",
    );
    assert.ok(seededDraft.includes("104"), "播种草稿应引用 104 篇纳入计数");
    assert.ok(seededDraft.includes("102"), "播种草稿应引用 102 篇有全文计数");
    assert.ok(seededDraft.includes("以下 2 篇只有摘要，只能引用摘要层面的结论"));
    assert.ok(seededDraft.includes(fx.abstractTitle1));
    assert.ok(seededDraft.includes(fx.abstractTitle2));
    assert.equal(seededPrompts.length, 1, "主对话输入框应收到一条讨论开场白");
    assert.ok(String(seededPrompts[0]).includes("104"));

    // 讨论点击后卡片立即收起，卸载再挂载也不再弹出
    assert.equal(mainMount.container.querySelector('[data-adoption-invite-card="1"]'), null);
    await mainMount.unmount();
    mainMount = await mountMainInvite();
    assert.equal(
      mainMount.container.querySelector('[data-adoption-invite-card="1"]'),
      null,
      "点过「一起讨论」后重开不得重复弹出旧邀请",
    );
    await mainMount.unmount();

    // 5. 新一版邀请测试点「稍后」：不写任务书或工作区，卸载重挂载后不再出现
    await fx.invoke("record_adoption_invite", {
      projectRoot: fx.projectRoot,
      invite: {
        inviteId: "文献检索::b2c3d4e5f60718293a4b5c6d7e8f901234567891",
        versionId: "b2c3d4e5f60718293a4b5c6d7e8f901234567891",
        versionNumber: 3,
        savedAt: "2026-12-16T08:00:00Z",
        savedStepName: fx.steps[0]!.name,
        savedWorkspaceName: fx.steps[0]!.workspaceName,
        nextStepName: fx.steps[1]!.name,
        nextWorkspaceName: fx.steps[1]!.workspaceName,
        facts: {
          kind: "search",
          includedCount: 104,
          fulltextCount: 102,
          abstractOnlyCount: 2,
          missingFulltextCount: 0,
          abstractOnlyTitles: [fx.abstractTitle1, fx.abstractTitle2],
          artifactFacts: [],
        },
      } satisfies AdoptionInviteInputDto,
    });

    const callsBeforeLater = fx.calls.length;
    mainMount = await mountMainInvite();
    card = mainMount.container.querySelector('[data-adoption-invite-card="1"]');
    assert.ok(card, "新版本未处理邀请应正常显示");

    const laterBtn = card.querySelector<HTMLButtonElement>('[data-adoption-action="later"]')!;
    await act(async () => {
      laterBtn.click();
    });
    await flushEffects(act, 6);

    assert.equal(mainMount.container.querySelector('[data-adoption-invite-card="1"]'), null);
    const callsDuringLater = fx.calls.slice(callsBeforeLater).map((c) => c.cmd);
    assert.equal(callsDuringLater.includes("write_task_draft"), false, "点「稍后」不得写任务书");
    assert.equal(callsDuringLater.includes("create_workspace"), false, "点「稍后」不得建工作区");

    await mainMount.unmount();
    mainMount = await mountMainInvite();
    assert.equal(
      mainMount.container.querySelector('[data-adoption-invite-card="1"]'),
      null,
      "点「稍后」后再挂载：卡不再出现",
    );
    await mainMount.unmount();

    // 6. 新一版邀请测试点「直接开始」：走 T09/T10 S07 选择宿主（不绕过门槛直接建工作区），重挂载不再弹出
    await fx.invoke("record_adoption_invite", {
      projectRoot: fx.projectRoot,
      invite: {
        inviteId: "文献检索::c3d4e5f60718293a4b5c6d7e8f90123456789123",
        versionId: "c3d4e5f60718293a4b5c6d7e8f90123456789123",
        versionNumber: 4,
        savedAt: "2026-12-16T08:10:00Z",
        savedStepName: fx.steps[0]!.name,
        savedWorkspaceName: fx.steps[0]!.workspaceName,
        nextStepName: fx.steps[1]!.name,
        nextWorkspaceName: fx.steps[1]!.workspaceName,
        facts: {
          kind: "search",
          includedCount: 104,
          fulltextCount: 102,
          abstractOnlyCount: 2,
          missingFulltextCount: 0,
          abstractOnlyTitles: [fx.abstractTitle1, fx.abstractTitle2],
          artifactFacts: [],
        },
      } satisfies AdoptionInviteInputDto,
    });

    mainMount = await mountMainInvite();
    card = mainMount.container.querySelector('[data-adoption-invite-card="1"]')!;
    const kickoffBtn = card.querySelector<HTMLButtonElement>('[data-adoption-action="kickoff"]')!;
    await act(async () => {
      kickoffBtn.click();
    });
    await flushEffects(act, 8);

    assert.ok(
      mainMount.container.querySelector('[data-s07-kickoff-choice="1"]'),
      "点「直接开始」应进入 T09/T10 S07 执行方式选择面板，不绕过开工确认门槛",
    );
    assert.equal(
      fx.calls.some((c) => c.cmd === "create_workspace"),
      false,
      "未经 S07 与开工确认弹层确认前不得直接创建工作区",
    );

    await mainMount.unmount();
    mainMount = await mountMainInvite();
    assert.ok(
      mainMount.container.querySelector('[data-adoption-invite-card="1"]'),
      "只打开了选择面板、没有真的开工，邀请要留着可以再点",
    );
    await mainMount.unmount();
  } finally {
    fx.cleanup();
    env.cleanup();
  }
});

test("右栏签字台「签字并保存进项目」成功态同源产出邀请卡；最后一步保存后不催下一步，改问要不要接着投稿", async () => {
  const env = installDomEnv();
  const fx = createF2AdoptionTempFixture("signoff-and-last");
  try {
    (globalThis as Record<string, unknown>).__t13Invoke = fx.invoke;
    const {
      createElement,
      act,
      createRoot,
      RightPaneResearchSignoff,
      MainChatAdoptionInviteCard,
    } = env.exports;

    const mainReuseKey = projectMainReuseKey(fx.projectRoot, false);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(MainChatAdoptionInviteCard, {
            cwd: fx.projectRoot,
            reuseKey: mainReuseKey,
            active: true,
          }),
          createElement(RightPaneResearchSignoff, {
            projectRoot: fx.projectRoot,
            activeCwd: fx.projectRoot,
            active: true,
          }),
        ),
      );
    });
    await flushEffects(act, 8);

    const signoffTabBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("审阅与签字"),
    )!;
    await act(async () => {
      signoffTabBtn.click();
    });
    await flushEffects(act, 4);

    // 不用点「重新核验」：打开签字页已经核过一遍，先看到纳入了哪些文献
    const screening = host.querySelector('[data-signoff-screening="1"]')?.textContent ?? "";
    assert.match(screening, /纳入 104 篇 · 有全文 102/);
    assert.ok(screening.includes(fx.abstractTitle1));
    assert.ok([...host.querySelectorAll("button")].some((b) => b.textContent?.includes("签字并保存进项目")), "核验自动跑完即可签字");

    const verifyBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("重新核验"),
    )!;
    await act(async () => {
      verifyBtn.click();
    });
    await flushEffects(act, 6);

    const adoptBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("签字并保存进项目"),
    )!;
    await act(async () => {
      adoptBtn.click();
    });
    await flushEffects(act, 10);

    const card = host.querySelector('[data-adoption-invite-card="1"]');
    assert.ok(card, "右栏签字台保存成功后同样应在主对话弹出 S11 下一步邀请卡");
    assert.ok(card.textContent?.includes("104") && card.textContent?.includes("102"));

    // 先点「稍后」处理掉第一步邀请，再模拟最后一步保存成功：无下一步时不出邀请卡
    await act(async () => {
      card.querySelector<HTMLButtonElement>('[data-adoption-action="later"]')!.click();
    });
    await flushEffects(act, 6);
    assert.equal(host.querySelector('[data-adoption-invite-card="1"]'), null);

    const lastStep = fx.steps[fx.steps.length - 1]!;
    fx.searchWs.name = lastStep.workspaceName;
    fx.searchWs.mergedAt = null;
    await act(async () => {
      env.exports.useAppStore.setState((s) => ({ projectsVersion: s.projectsVersion + 1 }));
    });
    await flushEffects(act, 8);

    await act(async () => {
      const tasksTab = [...host.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("任务与清单"),
      )!;
      tasksTab.click();
    });
    await flushEffects(act, 6);

    const lastStepBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes(lastStep.name),
    )!;
    await act(async () => {
      lastStepBtn.click();
      signoffTabBtn.click();
    });
    await flushEffects(act, 6);

    const verifyBtn2 = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("重新核验"),
    )!;
    await act(async () => {
      verifyBtn2.click();
    });
    await flushEffects(act, 6);

    // 保存被拦后重新核验：旧候选的失败提示不再挂着
    fx.setMergeBehavior(() => {
      throw new Error("CANDIDATE_STALE：你看过之后工作区有新提交，请重新核验");
    });
    const clickByText = async (label: string) => {
      const btn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(label))!;
      await act(async () => {
        btn.click();
      });
      await flushEffects(act, 10);
    };
    await clickByText("签字并保存进项目");
    assert.match(host.textContent ?? "", /未保存进项目/);
    await clickByText("重新核验");
    assert.doesNotMatch(host.textContent ?? "", /未保存进项目/);

    fx.setMergeBehavior(() => ({
      merged: true,
      archived: false,
      failedPhase: null,
      versionId: "f9e8d7c6b5a4938271605f4e3d2c1b0a9f8e7d6c",
      reviewedSha: fx.reviewedSha,
      ledgerWritten: true,
      message: "定稿已进入项目",
      output: "",
    }));
    const adoptBtn2 = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("签字并保存进项目"),
    )!;
    await act(async () => {
      adoptBtn2.click();
    });
    await flushEffects(act, 10);

    assert.ok(
      host.querySelector('[data-signoff-adopt-success="1"]')?.textContent?.includes("已保存 · f9e8d7c6"),
      "最后一步保存成功应显示已保存与短版本",
    );
    const finished = host.querySelector('[data-adoption-invite-card="1"]');
    assert.match(finished?.textContent ?? "", /要接着投稿吗/);
    assert.equal(finished!.querySelector('[data-adoption-action="kickoff"]'), null, "没有下一步可开工");
    assert.deepEqual([...finished!.querySelectorAll("[data-adoption-followup]")].map((b) => b.textContent), ["接着投稿", "已有审稿意见，接返修"]);
    await act(async () => {
      finished!.querySelector<HTMLButtonElement>('[data-adoption-action="later"]')!.click();
    });
    await flushEffects(act, 6);
    assert.equal(host.querySelector('[data-adoption-invite-card="1"]'), null, "点「先不用」就收起");

    await act(async () => {
      root.unmount();
    });
  } finally {
    fx.cleanup();
    env.cleanup();
  }
});
