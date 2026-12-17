/**
 * R3 T12 统一审阅、批注与返工 UI 及纯逻辑验收测试
 * （对应 docs/design-research-main-chat.md §06 D1–D4、§09 T12、§11 A26–A28）：
 * - 前后端双端镜像对账：`reviewWorkspaceSlug` 共读 `tests/fixtures/review-workspace-slugs.json`；
 * - 纯函数单测：
 *   1. `review-lock.ts`：`createSignoffTargetLock`、`bindCandidateToLock`、`formatReviewingHeaderTitle`、`compareReviewLock`；
 *   2. `review-annotations.ts`：`sha256HexUtf8`、`buildAnnotationAnchor`、`relocateAnnotation`（唯一偏移更新、上下文消歧、歧义/删除标 `needs_relocate` 绝不猜）、`formatCombinedReviewNotesMd`、`computeReviewSendKey`、`coalesceReviewSendBack`；
 * - A26：打开审阅后显示「正在审阅 · <步骤名> v1」并固化审阅锁；切换主对话焦点标签、调换协作栏位、在审阅内打开另一份文件，锁定的候选与工作区均不变；
 *   正文划选写行级批注落盘在项目根 `.ccode/local/review-records/<slug>.json`（工作副本零写入），侧聊暂存仅在点「加入本次审阅」后才归入；
 *   关闭重开后批注仍在，点击批注跳回原文件原行号；目标文件变更后唯一命中自动更新行号，片段找不到时标「需重新定位」；
 * - A27：依次桩出「工作树新提交」「非 Git 成果内容变化」「实时候选与锁不一致」三种核验后变化，每种都不静默切换视图、均禁用「保存进项目」并提示「需重新核验」及原因；
 *   重新核验成功后更新审阅锁并放行，`merge_workspace` 携带**新**候选 id；
 * - A28：3 条批注点「退回修改」先出核对面板（列目标会话、3 条批注含文件/版本/片段、当前候选 v 号）；
 *   原会话与新会话附言草稿独立隔离切换不串；连点确认也只投递 1 次，条目标「已发送」且旧批注保留；
 *   改发新会话时交接简报（`relay_prepare`）只生成 1 次，同一批意见不会重复投递给原会话。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
import { PIPELINE_TEMPLATES } from "../src/pipeline-presets.ts";
import {
  listAsideCarryNotes,
  pushAsideCarryNote,
  removeAsideCarryNote,
} from "../src/research-signoff.ts";
import {
  buildAnnotationAnchor,
  coalesceReviewSendBack,
  computeReviewSendKey,
  formatCombinedReviewNotesMd,
  relocateAnnotation,
  relocateAnnotationList,
  reviewWorkspaceSlug,
  selectAnnotationsForSendTarget,
  sha256HexUtf8,
  type ReviewAnnotation,
  type ReviewAnnotationInput,
  type ReviewAnnotationPatch,
  type ReviewRecordDto,
} from "../src/review-annotations.ts";
import {
  bindCandidateToLock,
  compareReviewLock,
  createSignoffTargetLock,
  extractDeliverableHashes,
  formatReviewingHeaderTitle,
} from "../src/review-lock.ts";
import type { PendingTerminal } from "../src/store.ts";

// ============================================================================
// 1. 双端共读夹具与纯逻辑单元测试
// ============================================================================

test("reviewWorkspaceSlug 与后端 projects::draft_step_slug 共读夹具逐项一致", () => {
  const raw = readFileSync("tests/fixtures/review-workspace-slugs.json", "utf8");
  const cases = JSON.parse(raw) as Array<{
    stepName: string;
    workspaceName: string;
    slug: string;
  }>;
  assert.ok(cases.length >= 7);
  for (const c of cases) {
    assert.equal(
      reviewWorkspaceSlug(c.stepName, c.workspaceName),
      c.slug,
      `step=${c.stepName} ws=${c.workspaceName}`,
    );
  }
});

test("sha256HexUtf8 与 Node crypto SHA-256 在中英文、多分组文本上完全一致", () => {
  const samples = [
    "",
    "hello mesa review",
    "# 综述初稿\n\n双金属协同位点在工业电流密度下显著降低过电位 [@Li2025]。\n",
    "跨 64 字节分组边界的长文本：".repeat(25),
  ];
  for (const s of samples) {
    const expected = createHash("sha256").update(s, "utf8").digest("hex");
    assert.equal(sha256HexUtf8(s), expected);
  }
});

test("review-lock 纯函数：固化审阅锁、标题格式、候选更新与三种漂移判定", () => {
  const lock1 = createSignoffTargetLock({
    projectRoot: "/proj/her-review",
    stepName: "综述初稿",
    dataWsId: "ws-draft",
    dataWsPath: "/worktrees/ws-draft",
    runId: "run-1",
    headCommit: "1".repeat(40),
    candidateId: "cand-1",
    deliveryToken: "tok-1",
    deliverableHashes: extractDeliverableHashes(
      [
        { path: "output/review.pdf", sha256: "a".repeat(64), disposition: "copy" },
        { path: "manuscript/sections.json", sha256: null, disposition: "conflict" },
      ],
      { "output/review.pdf": "a".repeat(64) },
    ),
    versionNumber: 1,
    nowMs: 1700000000000,
  });

  assert.equal(Object.isFrozen(lock1), true);
  assert.equal(Object.isFrozen(lock1.deliverableHashes), true);
  assert.equal(formatReviewingHeaderTitle(lock1.stepName, lock1.versionNumber), "正在审阅 · 综述初稿 v1");

  // 无变化
  assert.deepEqual(
    compareReviewLock(lock1, {
      headCommit: "1".repeat(40),
      uncommitted: false,
      deliverableHashes: {
        "output/review.pdf": "a".repeat(64),
        "manuscript/sections.json": "c".repeat(64),
      },
      candidateId: "cand-1",
      latestVerifiedCandidateId: "cand-1",
      hasReceiptForLive: true,
    }),
    { drifted: false, kind: "none", reason: "", needsReverify: false },
  );

  // 漂移 1：工作树新提交
  const headDrift = compareReviewLock(lock1, {
    headCommit: "2".repeat(40),
    uncommitted: false,
  });
  assert.equal(headDrift.drifted, true);
  assert.equal(headDrift.kind, "head_changed");
  assert.match(headDrift.reason, /新提交/);
  assert.equal(headDrift.needsReverify, true);

  // 漂移 2：非 Git 成果内容变化
  const delivDrift = compareReviewLock(lock1, {
    headCommit: "1".repeat(40),
    uncommitted: false,
    deliverableHashes: {
      "output/review.pdf": "b".repeat(64),
      "manuscript/sections.json": "__unhashed__",
    },
    candidateId: "cand-2",
  });
  assert.equal(delivDrift.drifted, true);
  assert.equal(delivDrift.kind, "deliverable_changed");
  assert.match(delivDrift.reason, /output\/review\.pdf 内容已变化/);
  assert.equal(delivDrift.needsReverify, true);

  // 漂移 3：传入/已锁候选与实时候选或最新核验候选不一致
  const candDrift = compareReviewLock(lock1, {
    headCommit: "1".repeat(40),
    uncommitted: false,
    deliverableHashes: {
      "output/review.pdf": "a".repeat(64),
      "manuscript/sections.json": "__unhashed__",
    },
    candidateId: "cand-newer",
    latestVerifiedCandidateId: "cand-newer",
    hasReceiptForLive: true,
  });
  assert.equal(candDrift.drifted, true);
  assert.equal(candDrift.kind, "candidate_changed");
  assert.equal(candDrift.needsReverify, true);

  // 重新核验后 bindCandidateToLock 保持同一工作区身份并推进候选与 v 号
  const lock2 = bindCandidateToLock(lock1, "cand-2", "2".repeat(40), {
    headCommit: "2".repeat(40),
    deliveryToken: "tok-2",
    deliverableHashes: { "output/review.pdf": "b".repeat(64) },
  });
  assert.equal(lock2.projectRoot, lock1.projectRoot);
  assert.equal(lock2.dataWsId, lock1.dataWsId);
  assert.equal(lock2.dataWsPath, lock1.dataWsPath);
  assert.equal(lock2.candidateId, "cand-2");
  assert.equal(lock2.versionNumber, 2);
  assert.equal(formatReviewingHeaderTitle(lock2.stepName, lock2.versionNumber), "正在审阅 · 综述初稿 v2");
});

test("relocateAnnotation 纯函数：唯一命中更新行号、单侧上下文消歧、多处歧义与片段消失标 needs_relocate 绝不瞎猜", () => {
  const docV1 = [
    "# 1 引言",
    "",
    "碱性电解水制氢在工业电流密度下面临析氧过电位偏高的问题。",
    "",
    "## 2 机理讨论",
    "本节指出：双金属协同位点显著降低决速步能垒。",
    "实验采用泡沫镍负载催化剂。",
  ].join("\n");

  const quote = "双金属协同位点显著降低决速步能垒";
  const anchor = buildAnnotationAnchor(docV1, quote);
  assert.equal(anchor.line, 6);
  assert.equal(anchor.endLine, 6);
  assert.ok(anchor.prefix.includes("## 2 机理讨论"));
  assert.ok(anchor.suffix.includes("实验采用泡沫镍"));

  const baseAnn: ReviewAnnotation = {
    id: "ann-reloc-1",
    filePath: "manuscript/draft.md",
    fileVersion: sha256HexUtf8(docV1),
    anchor,
    comment: "请补出 DFT 计算泛函与截断能参数",
    source: "selection",
    status: "pending",
    createdAt: "2026-12-16T00:00:00Z",
    updatedAt: "2026-12-16T00:00:00Z",
    sendRecords: [],
  };

  // 1. 文件未变：unchanged
  const same = relocateAnnotation(baseAnn, docV1);
  assert.equal(same.kind, "unchanged");
  assert.equal(same.changed, false);

  // 2. 前方插入新段落、原句下移到第 9 行且后文微调：唯一命中自动更新行号
  const docV2 = [
    "# 1 引言",
    "",
    "新增背景第一段。",
    "新增背景第二段。",
    "碱性电解水制氢在工业电流密度下面临析氧过电位偏高的问题。",
    "",
    "## 2 机理讨论",
    "",
    "本节指出：双金属协同位点显著降低决速步能垒。",
    "实验改用碳布基底对照。",
  ].join("\n");
  const moved = relocateAnnotation(baseAnn, docV2);
  assert.equal(moved.kind, "relocated");
  assert.equal(moved.annotation.status, "pending");
  assert.equal(moved.annotation.anchor.line, 9);
  assert.equal(moved.annotation.fileVersion, sha256HexUtf8(docV2));

  // 3. 同一短句在全文出现两处，但原 prefix 仍唯一匹配第 2 处：靠上下文唯一消歧
  const docDisambig = [
    "# 摘要",
    "摘要先提一句：双金属协同位点显著降低决速步能垒。",
    "",
    "## 2 机理讨论",
    "本节指出：双金属协同位点显著降低决速步能垒。",
    "后文已改写。",
  ].join("\n");
  const disambig = relocateAnnotation(baseAnn, docDisambig);
  assert.equal(disambig.kind, "relocated");
  assert.equal(disambig.annotation.anchor.line, 5);
  assert.equal(disambig.annotation.status, "pending");

  // 4. 同一短句出现两处且前后文均被改写（无法靠上下文消歧）：严禁按旧行号距离猜测，必须标 needs_relocate
  const docAmbiguous = [
    "# 新摘要",
    "结论一：双金属协同位点显著降低决速步能垒；因此值得关注。",
    "",
    "## 讨论重构",
    "结论二：双金属协同位点显著降低决速步能垒；但稳定性存疑。",
  ].join("\n");
  const ambig = relocateAnnotation(baseAnn, docAmbiguous);
  assert.equal(ambig.kind, "needs_relocate_ambiguous");
  assert.equal(ambig.annotation.status, "needs_relocate");

  // 5. 原句被彻底删除或改写：标 needs_relocate
  const docDeleted = "# 1 引言\n\n本段已全部重写为单原子催化剂路径。\n";
  const miss = relocateAnnotation(baseAnn, docDeleted);
  assert.equal(miss.kind, "needs_relocate_not_found");
  assert.equal(miss.annotation.status, "needs_relocate");

  // 6. 批量重定位产出待持久化补丁
  const batch = relocateAnnotationList([baseAnn], {
    "manuscript/draft.md": { text: docDeleted },
  });
  assert.equal(batch.patches.length, 1);
  assert.equal(batch.patches[0]!.status, "needs_relocate");
});

test("发回拼装与防重纯函数：formatCombinedReviewNotesMd 与 coalesceReviewSendBack 并发在途合并", async () => {
  const sampleAnn: ReviewAnnotation = {
    id: "a-1",
    filePath: "manuscript/draft.md",
    fileVersion: "abcdef0123456789".repeat(4),
    anchor: {
      quote: "核心只写镁负极与界面",
      prefix: "",
      suffix: "",
      line: 12,
      endLine: 12,
      markPath: null,
    },
    comment: "改成只在背景提一句",
    source: "selection",
    status: "pending",
    createdAt: "2026-12-16T00:00:00Z",
    updatedAt: "2026-12-16T00:00:00Z",
    sendRecords: [],
  };

  const md = formatCombinedReviewNotesMd({
    stepName: "综述初稿",
    workspaceName: "draft",
    versionNumber: 2,
    candidateId: "cand1234567890abcdef",
    annotations: [sampleAnn],
    overallNotes: "通篇统一把电势换算为 RHE 口径。",
    targetDraft: "改完第 2 节请顺带跑一遍 bib 核对。",
  });
  assert.match(md, /# 审阅退回意见 · 综述初稿 v2/);
  assert.match(md, /锁定候选：`cand12345678`/);
  assert.match(md, /## 行级批注（1 条）/);
  assert.match(md, /1\. \*\*\[正文划选\]\*\* `manuscript\/draft\.md:12`（文件版本 `abcdef01`）/);
  assert.match(md, /> 摘录：「核心只写镁负极与界面」/);
  assert.match(md, /- 修改意见：改成只在背景提一句/);
  assert.match(md, /## 总体意见[\s\S]*通篇统一把电势换算为 RHE 口径。/);
  assert.match(md, /## 本次交接附言[\s\S]*改完第 2 节请顺带跑一遍 bib 核对。/);

  const sendKeyOrig = computeReviewSendKey({
    candidateKey: "cand-1",
    annotations: [sampleAnn],
    overallNotes: "总体",
    targetDraft: "附言 A",
    targetKey: "original",
  });
  const sendKeyFresh = computeReviewSendKey({
    candidateKey: "cand-1",
    annotations: [sampleAnn],
    overallNotes: "总体",
    targetDraft: "附言 A",
    targetKey: "fresh:claude::p1::sonnet",
  });
  assert.notEqual(sendKeyOrig, sendKeyFresh);

  const localCompleted = new Set<string>();
  let executions = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });

  const p1 = coalesceReviewSendBack(
    sendKeyOrig,
    [],
    async () => {
      executions += 1;
      await gate;
      return true;
    },
    localCompleted,
  );
  const p2 = coalesceReviewSendBack(
    sendKeyOrig,
    [],
    async () => {
      executions += 1;
      return true;
    },
    localCompleted,
  );
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, true);
  assert.equal(r2, true);
  assert.equal(executions, 1, "并发连点同一发送键只执行 1 次");

  const r3 = await coalesceReviewSendBack(
    sendKeyOrig,
    [],
    async () => {
      executions += 1;
      return true;
    },
    localCompleted,
  );
  assert.equal(r3, false, "已完成投递的发送键再次触发被幂等拦截");
  assert.equal(executions, 1);

  const selectedAfterOrig = selectAnnotationsForSendTarget(
    [
      {
        ...sampleAnn,
        status: "sent",
        sendRecords: [
          {
            targetKind: "original",
            targetKey: "original",
            sendKey: sendKeyOrig,
            sessionLabel: "原执行会话",
            round: 1,
            candidateId: "cand-1",
            sentAt: "2026-12-16T01:00:00Z",
          },
        ],
      },
    ],
    "fresh:claude::p1::sonnet",
    "cand-1",
  );
  assert.equal(selectedAfterOrig.toSend.length, 1, "切到新会话时未发给新会话的批注可正常交接");
});

// ============================================================================
// 2. JSDOM + esbuild 真实组件集成底座（临时目录派生 F5 审阅夹具，不碰真实配置）
// ============================================================================

const compiledReviewBundle = await build({
  stdin: {
    contents: `
      export { createElement, act, useState } from "react";
      export { createRoot } from "react-dom/client";
      export { default as WorkspaceReviewView } from "./src/components/WorkspaceReviewView";
      export {
        pushAsideCarryNote,
        listAsideCarryNotes,
        removeAsideCarryNote,
      } from "./src/research-signoff";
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
      name: "t12-review-ui-stubs",
      setup(b) {
        b.onResolve({ filter: /^\.\.\/store$/ }, () => ({ path: "store", namespace: "stub" }));
        b.onResolve({ filter: /^\.\/ArtifactChecklist$/ }, () => ({ path: "artifacts", namespace: "stub" }));
        b.onResolve({ filter: /^\.\/WatchRunReview$/ }, () => ({ path: "watch", namespace: "stub" }));
        b.onResolve({ filter: /^\.\/OfficePreviewModal$/ }, () => ({ path: "office", namespace: "stub" }));
        b.onResolve({ filter: /^\.\/ConfirmDialog$/ }, () => ({ path: "confirm", namespace: "stub" }));
        b.onResolve({ filter: /^monaco-editor$/ }, () => ({ path: "monaco", namespace: "stub" }));
        b.onResolve({ filter: /\/MdToc$/ }, () => ({ path: "toc", namespace: "stub" }));
        b.onResolve({ filter: /\/MermaidDiagrams$/ }, () => ({ path: "mermaid", namespace: "stub" }));
        b.onResolve({ filter: /\?(worker|url|raw)$/ }, () => ({ path: "asset", namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, (args) => {
          if (args.path === "asset") {
            return { loader: "js", contents: `export default "data:text/javascript,";` };
          }
          if (args.path === "confirm") {
            return {
              loader: "js",
              contents: `
                export const confirmDialog = async () => true;
                export const alertDialog = async () => {};
              `,
            };
          }
          if (args.path === "store") {
            return {
              loader: "js",
              contents: `
                export const useAppStore = Object.assign(
                  (fn) => fn(globalThis.__t12ReviewStore),
                  { getState: () => globalThis.__t12ReviewStore },
                );
                export const selectHiddenProfiles = () => [];
              `,
            };
          }
          if (args.path === "artifacts") {
            return {
              loader: "js",
              contents: `export const loadArtifactRows = async () => [];`,
            };
          }
          if (args.path === "monaco") {
            return {
              loader: "js",
              contents: `
                const model = { getValue() { return ""; }, setValue() {}, getFullModelRange() { return {}; }, getLineCount() { return 100; } };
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
          return { loader: "js", contents: `export default function Stub() { return null; }` };
        });
      },
    },
  ],
});

const nodeRequire = createRequire(import.meta.url);
const reviewBundleCode = compiledReviewBundle.outputFiles[0]!.text;

/** 在临时目录内创建 F5 审阅夹具（项目根 + 独立工作副本 + 真实项目根审阅台账持久化模拟） */
function createF5ReviewTempFixture(tag: string) {
  const baseDir = mkdtempSync(join(tmpdir(), `mesa-t12-${tag}-`));
  const projectRoot = join(baseDir, "project-root").replace(/\\/g, "/");
  const worktreePath = join(baseDir, "worktrees", "ws-draft").replace(/\\/g, "/");
  mkdirSync(join(projectRoot, ".ccode"), { recursive: true });
  mkdirSync(join(worktreePath, "manuscript"), { recursive: true });
  mkdirSync(join(worktreePath, "output"), { recursive: true });

  const initialDraftMd = [
    "# 碱性电解水非贵金属催化剂综述初稿",
    "",
    "## 1 引言",
    "工业级大电流密度下的析氧过电位与长期稳定性仍是核心瓶颈 [@Li2025]。",
    "双金属协同位点在工业电流密度下显著降低过电位 [@Li2025]。",
    "",
    "## 2 结论与展望",
    "原位表征与理论计算需在同一电位标尺下闭环对齐。",
  ].join("\n");

  const initialOutlineMd = [
    "# 综述大纲",
    "",
    "## 1 引言与边界",
    "聚焦碱性电解水工业电流密度工况。",
  ].join("\n");

  writeFileSync(join(worktreePath, "manuscript", "draft.md"), initialDraftMd, "utf8");
  writeFileSync(join(worktreePath, "outline.md"), initialOutlineMd, "utf8");
  writeFileSync(
    join(worktreePath, "references.bib"),
    "@article{Li2025,\n  title={Operando HER/OER},\n  year={2025}\n}\n",
    "utf8",
  );
  writeFileSync(join(worktreePath, "output", "review-final.pdf"), "pdf-v1-bytes", "utf8");

  const draftStep =
    PIPELINE_TEMPLATES.find((t) => t.id === "lit-review")?.steps.find(
      (s) => s.workspaceName === "draft",
    ) ??
    PIPELINE_TEMPLATES.flatMap((t) => t.steps).find((s) => s.workspaceName === "draft")!;

  let annSeq = 1;

  function recordPathFor(rootDir: string, slug: string): string {
    return join(rootDir, ".ccode", "local", "review-records", `${slug}.json`);
  }

  function loadRecordDisk(
    rootDir: string,
    slug: string,
    meta?: {
      workspaceId?: string | null;
      workspaceName?: string | null;
      stepName?: string | null;
      headCommit?: string | null;
      candidateId?: string | null;
    },
  ): ReviewRecordDto {
    const file = recordPathFor(rootDir, slug);
    if (existsSync(file)) {
      return JSON.parse(readFileSync(file, "utf8")) as ReviewRecordDto;
    }
    const ver = 1;
    return {
      schemaVersion: 1,
      workspaceSlug: slug,
      workspaceId: meta?.workspaceId ?? null,
      workspaceName: meta?.workspaceName ?? null,
      stepName: meta?.stepName ?? null,
      currentVersion: ver,
      versions:
        meta?.headCommit || meta?.candidateId
          ? [
              {
                versionNumber: 1,
                headCommit: meta?.headCommit ?? null,
                candidateId: meta?.candidateId ?? null,
                recordedAt: "2026-12-16T00:00:00Z",
              },
            ]
          : [],
      annotations: [],
      sendDrafts: {},
      dispatchedSendKeys: [],
    };
  }

  function saveRecordDisk(rootDir: string, slug: string, rec: ReviewRecordDto): ReviewRecordDto {
    const file = recordPathFor(rootDir, slug);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(rec, null, 2), "utf8");
    return structuredClone(rec);
  }

  function handleReviewRecordInvoke(command: string, args: Record<string, any>): ReviewRecordDto | undefined {
    if (
      ![
        "read_review_record",
        "record_review_version",
        "upsert_review_annotation",
        "update_review_annotations_batch",
        "delete_review_annotation",
        "mark_review_annotations_sent",
        "save_review_send_draft",
      ].includes(command)
    ) {
      return undefined;
    }
    const rootDir = String(args.projectRoot);
    const slug = reviewWorkspaceSlug(args.stepName, args.workspaceSlug || args.workspaceName);

    if (command === "read_review_record") {
      return structuredClone(
        loadRecordDisk(rootDir, slug, {
          workspaceId: args.workspaceId,
          workspaceName: args.workspaceName,
          stepName: args.stepName,
          headCommit: args.headCommit,
          candidateId: args.candidateId,
        }),
      );
    }

    if (command === "record_review_version") {
      const rec = loadRecordDisk(rootDir, slug, args);
      const cand = args.candidateId ? String(args.candidateId) : null;
      const head = args.headCommit ? String(args.headCommit) : null;
      const existingByCand = cand ? rec.versions.find((v) => v.candidateId === cand) : undefined;
      if (existingByCand) {
        rec.currentVersion = existingByCand.versionNumber;
      } else if (rec.versions.length === 0) {
        rec.versions.push({
          versionNumber: 1,
          headCommit: head,
          candidateId: cand,
          runId: args.runId ?? null,
          recordedAt: "2026-12-16T00:00:00Z",
        });
        rec.currentVersion = 1;
      } else {
        const last = rec.versions[rec.versions.length - 1]!;
        if (!last.candidateId && cand && (!last.headCommit || last.headCommit === head)) {
          last.candidateId = cand;
          rec.currentVersion = last.versionNumber;
        } else if (last.candidateId === cand && last.headCommit === head) {
          rec.currentVersion = last.versionNumber;
        } else {
          const nextNum = rec.versions.length + 1;
          rec.versions.push({
            versionNumber: nextNum,
            headCommit: head,
            candidateId: cand,
            runId: args.runId ?? null,
            recordedAt: "2026-12-16T00:05:00Z",
          });
          rec.currentVersion = nextNum;
        }
      }
      return saveRecordDisk(rootDir, slug, rec);
    }

    if (command === "upsert_review_annotation") {
      const rec = loadRecordDisk(rootDir, slug, args);
      const inp = args.annotation as ReviewAnnotationInput;
      const id = inp.id?.trim() || `ann-${annSeq++}`;
      const nextAnn: ReviewAnnotation = {
        id,
        filePath: inp.filePath,
        fileVersion: inp.fileVersion,
        anchor: inp.anchor,
        comment: inp.comment,
        source: inp.source,
        status: inp.status ?? "pending",
        createdAt: "2026-12-16T00:01:00Z",
        updatedAt: "2026-12-16T00:01:00Z",
        sendRecords: [],
      };
      const idx = rec.annotations.findIndex((a) => a.id === id);
      if (idx >= 0) rec.annotations[idx] = nextAnn;
      else rec.annotations.push(nextAnn);
      return saveRecordDisk(rootDir, slug, rec);
    }

    if (command === "update_review_annotations_batch") {
      const rec = loadRecordDisk(rootDir, slug);
      const patches = (args.patches ?? []) as ReviewAnnotationPatch[];
      for (const p of patches) {
        const hit = rec.annotations.find((a) => a.id === p.id);
        if (!hit) continue;
        if (p.fileVersion !== undefined) hit.fileVersion = p.fileVersion;
        if (p.anchor !== undefined) hit.anchor = p.anchor;
        if (p.comment !== undefined) hit.comment = p.comment;
        if (p.status !== undefined) hit.status = p.status;
      }
      return saveRecordDisk(rootDir, slug, rec);
    }

    if (command === "delete_review_annotation") {
      const rec = loadRecordDisk(rootDir, slug);
      rec.annotations = rec.annotations.filter((a) => a.id !== args.annotationId);
      return saveRecordDisk(rootDir, slug, rec);
    }

    if (command === "mark_review_annotations_sent") {
      const rec = loadRecordDisk(rootDir, slug);
      const inp = args.input as {
        annotationIds: string[];
        targetKind: "original" | "fresh";
        targetKey: string;
        sendKey: string;
        sessionLabel: string;
        agentId?: string | null;
        sessionId?: string | null;
        round: number;
        candidateId?: string | null;
      };
      if (!rec.dispatchedSendKeys.includes(inp.sendKey)) {
        rec.dispatchedSendKeys.push(inp.sendKey);
        for (const a of rec.annotations) {
          if (inp.annotationIds.includes(a.id)) {
            a.status = "sent";
            a.sendRecords.push({
              targetKind: inp.targetKind,
              targetKey: inp.targetKey,
              sendKey: inp.sendKey,
              sessionLabel: inp.sessionLabel,
              agentId: inp.agentId ?? null,
              sessionId: inp.sessionId ?? null,
              round: inp.round,
              candidateId: inp.candidateId ?? null,
              sentAt: "2026-12-16T00:10:00Z",
            });
          }
        }
      }
      return saveRecordDisk(rootDir, slug, rec);
    }

    if (command === "save_review_send_draft") {
      const rec = loadRecordDisk(rootDir, slug);
      rec.sendDrafts[String(args.targetSlot)] = String(args.draft ?? "");
      return saveRecordDisk(rootDir, slug, rec);
    }

    return undefined;
  }

  return {
    baseDir,
    projectRoot,
    worktreePath,
    draftStep,
    recordPathFor,
    handleReviewRecordInvoke,
    cleanup() {
      while (listAsideCarryNotes().length > 0) removeAsideCarryNote(0);
      rmSync(baseDir, { recursive: true, force: true });
    },
  };
}

function mountReviewDom(opts: {
  invoke: (command: string, args: Record<string, any>) => Promise<any>;
  onPendingTerminal?: (req: PendingTerminal) => void;
}) {
  const dom = new JSDOM('<div id="root"></div>', {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const w = dom.window;
  (w.HTMLElement.prototype as any).scrollIntoView = function scrollIntoViewStub() {};

  class FakeObserver {
    observe() {}
    disconnect() {}
    unobserve() {}
    takeRecords() {
      return [];
    }
  }

  const store = {
    page: "terminal",
    pendingTerminal: null as PendingTerminal | null,
    helpPending: {} as Record<string, number>,
    runningScripts: {},
    terminalRunInputs: [],
    profiles: [
      {
        id: "prof-codex",
        agent: "codex",
        name: "Codex 主连接",
        models: ["gpt-5"],
        defaultModel: "gpt-5",
        lastUsedAt: "2026-12-16T00:02:00Z",
      },
      {
        id: "prof-claude",
        agent: "claude-code",
        name: "Claude 审改连接",
        models: ["claude-sonnet-4-5"],
        defaultModel: "claude-sonnet-4-5",
        lastUsedAt: "2026-12-16T00:01:00Z",
      },
    ],
    setPage(p: string) {
      store.page = p;
    },
    setSelectProjectReq() {},
    setProjectSurfaceReq() {},
    setFilePreviewReq() {},
    openAssistant() {},
    openConsult() {},
    setPendingTerminal(req: PendingTerminal) {
      store.pendingTerminal = req;
      opts.onPendingTerminal?.(req);
    },
  };

  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  const globals: Record<string, unknown> = {
    window: w,
    document: w.document,
    navigator: w.navigator,
    HTMLElement: w.HTMLElement,
    HTMLInputElement: w.HTMLInputElement,
    HTMLTextAreaElement: w.HTMLTextAreaElement,
    Node: w.Node,
    NodeFilter: w.NodeFilter,
    Range: w.Range,
    Event: w.Event,
    CustomEvent: w.CustomEvent,
    MouseEvent: w.MouseEvent,
    KeyboardEvent: w.KeyboardEvent,
    localStorage: w.localStorage,
    sessionStorage: w.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
    IntersectionObserver: FakeObserver,
    MutationObserver: FakeObserver,
    ResizeObserver: FakeObserver,
    DOMMatrix: class {
      multiplySelf() { return this; }
      preMultiplySelf() { return this; }
      invertSelf() { return this; }
      translateSelf() { return this; }
      scaleSelf() { return this; }
      multiply() { return this; }
      inverse() { return this; }
    },
    requestAnimationFrame: (fn: () => void) => {
      fn();
      return 0;
    },
    cancelAnimationFrame: () => {},
    getComputedStyle: (el: Element) => w.getComputedStyle(el),
    self: w,
    __t12ReviewStore: store,
  };

  for (const [k, v] of Object.entries(globals)) {
    restore.push([k, Object.getOwnPropertyDescriptor(globalThis, k)]);
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }

  Object.assign(w, {
    __TAURI_INTERNALS__: {
      invoke: (command: string, args: Record<string, any> = {}) => opts.invoke(command, args),
      transformCallback: () => 1,
    },
  });

  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", reviewBundleCode)(
    nodeRequire,
    mod,
    mod.exports,
  );
  const {
    createElement: h,
    act,
    useState,
    createRoot,
    WorkspaceReviewView,
    pushAsideCarryNote: bundlePushAsideCarryNote,
    listAsideCarryNotes: bundleListAsideCarryNotes,
    removeAsideCarryNote: bundleRemoveAsideCarryNote,
  } = mod.exports;
  const host = w.document.getElementById("root")!;
  const root = createRoot(host);

  async function flushReact(turns = 5) {
    for (let i = 0; i < turns; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  }

  function findTextNode(rootNode: Node, needle: string): Node | null {
    const walker = w.document.createTreeWalker(rootNode, w.NodeFilter.SHOW_TEXT);
    let cur = walker.nextNode();
    while (cur) {
      if ((cur.textContent ?? "").includes(needle)) return cur;
      cur = walker.nextNode();
    }
    return null;
  }

  return {
    dom,
    window: w,
    host,
    root,
    store,
    h,
    act,
    useState,
    WorkspaceReviewView,
    bundlePushAsideCarryNote,
    flushReact,
    findTextNode,
    async unmountAndRestore() {
      while (bundleListAsideCarryNotes().length > 0) bundleRemoveAsideCarryNote(0);
      await act(async () => {
        root.unmount();
      });
      w.close();
      for (const [k, desc] of restore) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else Reflect.deleteProperty(globalThis, k);
      }
    },
  };
}

// ============================================================================
// 3. A26 验收：审阅锁不随切标签/调换栏位/切文件改变 + 行级批注落盘项目根、回到原文与需重新定位
// ============================================================================

test("A26：审阅锁恒定、行级批注写入项目根（工作副本零写入）、侧聊显式归入、关闭重开跳回原文及片段缺失显示需重新定位", async () => {
  const fx = createF5ReviewTempFixture("a26");
  const headSha = "a".repeat(40);
  const upsertCalls: Array<Record<string, any>> = [];

  const ui = mountReviewDom({
    invoke: async (command, args) => {
      const recHandled = fx.handleReviewRecordInvoke(command, args);
      if (recHandled !== undefined) {
        if (command === "upsert_review_annotation") upsertCalls.push(structuredClone(args));
        return recHandled;
      }
      if (command === "workspace_diff") {
        return {
          inWorkspace: true,
          workspaceId: "ws-draft",
          workspaceName: "draft",
          branch: "ccode/draft",
          reviewOnly: false,
          baseBranch: "main",
          mergeBase: "0".repeat(40),
          files: [
            { path: "manuscript/draft.md", status: "M", additions: 12, deletions: 0 },
            { path: "outline.md", status: "M", additions: 5, deletions: 0 },
          ],
          ahead: 1,
          totalAdd: 17,
          totalDel: 0,
          worktreePath: fx.worktreePath,
        };
      }
      if (command === "git_status") {
        return { isRepo: true, branch: "ccode/draft", ahead: 1, behind: 0, files: [], totalAdd: 0, totalDel: 0 };
      }
      if (command === "workspace_health") {
        return {
          conflict: false,
          conflictFiles: [],
          uncommitted: false,
          mainDirty: false,
          mainOffBase: false,
          readyToMerge: true,
          worktreeHead: headSha,
          ahead: 1,
          behind: 0,
        };
      }
      if (command === "workspace_review_deliverables") {
        return {
          token: "tok-a26-v1",
          workspaceId: "ws-draft",
          projectRoot: fx.projectRoot,
          payloadDir: `${fx.baseDir}/frozen`,
          files: [
            {
              path: "output/review-final.pdf",
              size: 12,
              sha256: sha256HexUtf8(readFileSync(join(fx.worktreePath, "output", "review-final.pdf"), "utf8")),
              disposition: "copy",
            },
          ],
        };
      }
      if (command === "candidate_verify_run") {
        return {
          schemaVersion: 1,
          trustLevel: "mesa_verified",
          candidateId: "cand-a26-v1",
          identity: {
            candidateId: "cand-a26-v1",
            kind: "git_worktree",
            headCommit: headSha,
            fileHashes: {},
            deliverableHashes: {
              "output/review-final.pdf": sha256HexUtf8(
                readFileSync(join(fx.worktreePath, "output", "review-final.pdf"), "utf8"),
              ),
            },
            sharedInputHashes: {},
            uncoveredPaths: [],
            coverageComplete: true,
          },
          attribution: { needsReview: [], humanOnlyGray: [] },
          verdict: "all_passed",
          coverageComplete: true,
          uncoveredPaths: [],
          items: [],
          sciDiffs: [],
          verifiedAt: "2026-12-16T00:00:00Z",
        };
      }
      if (command === "workspace_unmerged_files") return { merging: false, files: [], staleBase: false };
      if (command === "list_workspaces") {
        return [
          {
            id: "ws-draft",
            name: "draft",
            repoPath: fx.projectRoot,
            repoName: "碱性电解水综述",
            branch: "ccode/draft",
            worktreePath: fx.worktreePath,
            baseBranch: "main",
            portBase: 18100,
            status: "active",
            createdAt: "2026-12-15T00:00:00Z",
            archivedAt: null,
            mergedAt: null,
          },
        ];
      }
      if (command === "read_project_config") {
        return {
          config: {
            topic: "碱性电解水非贵金属催化剂",
            steps: [fx.draftStep],
            resources: [],
            artifactDir: "artifacts",
            workMode: "research",
          },
          warnings: [],
          version: "v1",
        };
      }
      if (command === "check_citation_health") {
        return { bibFound: true, totalRefs: 1, resolved: 1, missing: [] };
      }
      if (command === "research_checks_read") {
        return { items: [], files: [], skipped: 0 };
      }
      if (command === "workspace_settings") return { run: [], runMode: "nonconcurrent" };
      if (command === "workspace_doctor") return { findings: [], fixed: [] };
      if (command === "read_file_preview" || command === "read_research_ledger") {
        const reqPath = String(args.path ?? "").replace(/\\/g, "/");
        if (reqPath.endsWith("manuscript/draft.md")) {
          const text = readFileSync(join(fx.worktreePath, "manuscript", "draft.md"), "utf8");
          return { text, revision: sha256HexUtf8(text).slice(0, 8), truncated: false };
        }
        if (reqPath.endsWith("outline.md")) {
          const text = readFileSync(join(fx.worktreePath, "outline.md"), "utf8");
          return { text, revision: sha256HexUtf8(text).slice(0, 8), truncated: false };
        }
        if (reqPath.endsWith("references.bib")) {
          const text = readFileSync(join(fx.worktreePath, "references.bib"), "utf8");
          return { text, revision: "bib1", truncated: false };
        }
        throw new Error(`not found: ${reqPath}`);
      }
      if (command === "list_dir") {
        const p = String(args.path ?? "").replace(/\\/g, "/");
        if (p.endsWith("/manuscript")) {
          return [{ name: "draft.md", path: `${fx.worktreePath}/manuscript/draft.md`, isDir: false }];
        }
        return [];
      }
      if (
        command === "list_sessions" ||
        command === "list_human_task_states" ||
        command === "list_skills" ||
        command === "reviewer_group_list"
      ) {
        return [];
      }
      if (command === "path_context") return { kind: "other" };
      throw new Error(command);
    },
  });

  // 模拟 TerminalPage 外层宿主：持有主对话焦点标签、左右协作栏顺序以及原窗打开的 WorkspaceReviewView
  let switchChatTab!: (tabId: string) => void;
  let swapCollabPanes!: () => void;
  let closeReview!: () => void;
  let reopenReview!: () => void;

  function MainChatReviewHost() {
    const [focusedTab, setFocusedTab] = ui.useState("tab-project-main");
    const [paneOrder, setPaneOrder] = ui.useState<"main-left" | "collab-left">("main-left");
    const [reviewOpen, setReviewOpen] = ui.useState(true);
    switchChatTab = setFocusedTab;
    swapCollabPanes = () => setPaneOrder((p: string) => (p === "main-left" ? "collab-left" : "main-left"));
    closeReview = () => setReviewOpen(false);
    reopenReview = () => setReviewOpen(true);

    return ui.h(
      "div",
      { "data-focused-tab": focusedTab, "data-pane-order": paneOrder },
      reviewOpen
        ? ui.h(ui.WorkspaceReviewView, {
            worktreePath: fx.worktreePath,
            onClose: () => setReviewOpen(false),
          })
        : ui.h("div", { "data-review-closed": "true" }, "主对话聊天区"),
    );
  }

  try {
    await ui.act(async () => {
      ui.root.render(ui.h(MainChatReviewHost));
    });
    await ui.flushReact(10);

    // 1. 标题显示「正在审阅 · <步骤名> v1」，且锁死工作区与候选
    const lockTitle = ui.host.querySelector("[data-review-lock-title]")!;
    assert.ok(lockTitle, "科研步骤审阅应渲染 data-review-lock-title");
    assert.equal(lockTitle.textContent, `正在审阅 · ${fx.draftStep.name} v1`);
    assert.equal(lockTitle.getAttribute("data-locked-workspace-id"), "ws-draft");
    assert.equal(lockTitle.getAttribute("data-locked-candidate-id"), "cand-a26-v1");
    assert.equal(lockTitle.getAttribute("data-locked-head"), headSha);

    // 2. 切换主对话焦点标签、调换左右协作栏位、在审阅内打开另一份文件 outline.md → 锁定的工作区和候选丝毫不变
    await ui.act(async () => {
      switchChatTab("tab-collab-subsession-2");
      swapCollabPanes();
    });
    const outlineBtn = [...ui.host.querySelectorAll("aside ul button")].find((b) =>
      (b.getAttribute("title") ?? "").endsWith("outline.md"),
    ) as HTMLButtonElement | undefined;
    assert.ok(outlineBtn, "左侧文件列表应包含 outline.md");
    await ui.act(async () => {
      outlineBtn.click();
    });
    await ui.flushReact(6);

    assert.equal(
      ui.host.querySelector("[data-review-doc]")?.getAttribute("data-active-review-file"),
      "outline.md",
    );
    const lockTitleAfterNav = ui.host.querySelector("[data-review-lock-title]")!;
    assert.equal(lockTitleAfterNav.textContent, `正在审阅 · ${fx.draftStep.name} v1`);
    assert.equal(lockTitleAfterNav.getAttribute("data-locked-workspace-id"), "ws-draft");
    assert.equal(lockTitleAfterNav.getAttribute("data-locked-candidate-id"), "cand-a26-v1");
    assert.equal(lockTitleAfterNav.getAttribute("data-locked-head"), headSha);

    // 3. 切回 manuscript/draft.md 划选正文写一条行级批注
    const draftBtn = [...ui.host.querySelectorAll("aside ul button")].find((b) =>
      (b.getAttribute("title") ?? "").endsWith("manuscript/draft.md"),
    ) as HTMLButtonElement;
    await ui.act(async () => {
      draftBtn.click();
    });
    await ui.flushReact(6);

    const quote = "双金属协同位点在工业电流密度下显著降低过电位";
    const mdBody = ui.host.querySelector(".md-body") as HTMLElement;
    assert.ok(mdBody, "Markdown 正文阅读器应已渲染");
    const textNode = ui.findTextNode(mdBody, quote);
    assert.ok(textNode, "正文中应能找到目标句子");

    const startOffset = textNode.textContent!.indexOf(quote);
    const range = ui.window.document.createRange();
    range.setStart(textNode, startOffset);
    range.setEnd(textNode, startOffset + quote.length);
    const fakeRect = {
      left: 16,
      top: 32,
      right: 180,
      bottom: 52,
      width: 164,
      height: 20,
      x: 16,
      y: 32,
      toJSON() {
        return {};
      },
    } as DOMRect;
    range.getBoundingClientRect = () => fakeRect;
    (mdBody.parentElement as HTMLElement).getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        right: 900,
        bottom: 700,
        width: 900,
        height: 700,
        x: 0,
        y: 0,
        toJSON() {
          return {};
        },
      }) as DOMRect;

    const sel = ui.window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    await ui.act(async () => {
      ui.window.document.dispatchEvent(new ui.window.Event("selectionchange"));
    });

    const floatBarInput = ui.host.querySelector(
      "[data-selection-float-bar] input",
    ) as HTMLInputElement;
    assert.ok(floatBarInput, "划选后应弹出带输入框的行级批注浮条");
    await ui.act(async () => {
      floatBarInput.dispatchEvent(new ui.window.MouseEvent("mousedown", { bubbles: true }));
      floatBarInput.focus();
      const setter = Object.getOwnPropertyDescriptor(
        ui.window.HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(floatBarInput, "补充原位拉曼光谱对照证据");
      floatBarInput.dispatchEvent(new ui.window.Event("input", { bubbles: true }));
    });
    const addOpinionBtn = [...ui.host.querySelectorAll("[data-selection-float-bar] button")].find(
      (b) => b.textContent === "加入意见",
    ) as HTMLButtonElement;
    assert.ok(addOpinionBtn);
    await ui.act(async () => {
      addOpinionBtn.dispatchEvent(
        new ui.window.MouseEvent("mousedown", { bubbles: true, button: 0 }),
      );
      addOpinionBtn.click();
    });
    await ui.flushReact(8);

    // 校验存储命令收到正确的项目根（非工作副本）、工作区 slug、文件版本哈希和带上下文的定位片段
    assert.equal(upsertCalls.length, 1);
    const savedCall = upsertCalls[0]!;
    const expectedDraftVersion = sha256HexUtf8(
      readFileSync(join(fx.worktreePath, "manuscript", "draft.md"), "utf8"),
    );
    assert.equal(savedCall.projectRoot, fx.projectRoot);
    assert.notEqual(savedCall.projectRoot, fx.worktreePath);
    assert.equal(savedCall.workspaceSlug, "draft");
    assert.equal(savedCall.annotation.filePath, "manuscript/draft.md");
    assert.equal(savedCall.annotation.fileVersion, expectedDraftVersion);
    assert.equal(savedCall.annotation.anchor.quote, quote);
    assert.equal(savedCall.annotation.anchor.line, 5);
    assert.ok(savedCall.annotation.anchor.prefix.length > 0);
    assert.ok(savedCall.annotation.anchor.suffix.length > 0);
    assert.equal(
      existsSync(fx.recordPathFor(fx.projectRoot, "draft")),
      true,
      "批注文件必须落盘在项目根 .ccode/local/review-records/draft.json",
    );
    assert.equal(
      existsSync(join(fx.worktreePath, ".ccode", "local", "review-records")),
      false,
      "AI 可写工作副本内绝不写入批注台账",
    );

    // 4. 侧聊意见：暂存进缓冲区时不会自动混入结构化批注，只有用户显式点「加入本次审阅」才归入
    await ui.act(async () => {
      ui.bundlePushAsideCarryNote(
        "【侧边复核 · 综述初稿】建议补充泡沫镍空白基底在工业电流密度下的背景电流说明",
      );
    });
    await ui.flushReact(4);
    assert.equal(upsertCalls.length, 1, "未点「加入本次审阅」前侧聊暂存不写入批注台账");
    const joinReviewBtn = [...ui.host.querySelectorAll('section[aria-label="侧聊候选意见"] button')].find(
      (b) => b.textContent === "加入本次审阅",
    ) as HTMLButtonElement;
    assert.ok(joinReviewBtn, "应出现显式「加入本次审阅」按钮");
    await ui.act(async () => {
      joinReviewBtn.click();
    });
    await ui.flushReact(6);
    assert.equal(upsertCalls.length, 2);
    assert.equal(upsertCalls[1]!.annotation.source, "aside");

    // 5. 关闭审阅再重新打开 → 批注仍在；先切到 outline.md，再点该条行级批注 → 自动跳回 manuscript/draft.md 第 5 行
    await ui.act(async () => {
      closeReview();
    });
    assert.ok(ui.host.querySelector("[data-review-closed]"));

    await ui.act(async () => {
      reopenReview();
    });
    await ui.flushReact(10);

    // 展开右侧批注栏
    const openNotesBtn = [...ui.host.querySelectorAll("header button")].find((b) =>
      /退回修改…/.test(b.textContent ?? ""),
    ) as HTMLButtonElement;
    assert.ok(openNotesBtn);
    if (openNotesBtn.getAttribute("aria-expanded") !== "true") {
      await ui.act(async () => {
        openNotesBtn.click();
      });
    }
    const sidebar = ui.host.querySelector('aside[aria-label="退回意见"]')!;
    assert.ok(sidebar);
    assert.match(sidebar.textContent ?? "", /补充原位拉曼光谱对照证据/);
    assert.match(sidebar.textContent ?? "", /manuscript\/draft\.md:5/);

    // 先切去 outline.md，再点批注跳回原文件原位置
    const outlineBtn2 = [...ui.host.querySelectorAll("aside ul button")].find((b) =>
      (b.getAttribute("title") ?? "").endsWith("outline.md"),
    ) as HTMLButtonElement;
    await ui.act(async () => {
      outlineBtn2.click();
    });
    await ui.flushReact(5);
    assert.equal(
      ui.host.querySelector("[data-review-doc]")?.getAttribute("data-active-review-file"),
      "outline.md",
    );

    const locateBtn = [...sidebar.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("manuscript/draft.md:5"),
    ) as HTMLButtonElement;
    assert.ok(locateBtn, "批注卡片上应有定位按钮");
    await ui.act(async () => {
      locateBtn.click();
    });
    await ui.flushReact(6);
    const reviewDoc = ui.host.querySelector("[data-review-doc]")!;
    assert.equal(reviewDoc.getAttribute("data-active-review-file"), "manuscript/draft.md");
    assert.equal(reviewDoc.getAttribute("data-revealed-line"), "5");

    // 6a. 目标文件上方插入两行但原句仍唯一存在 → 重开审阅后行号自动更新为 manuscript/draft.md:7
    writeFileSync(
      join(fx.worktreePath, "manuscript", "draft.md"),
      [
        "# 碱性电解水非贵金属催化剂综述初稿",
        "",
        "> 修订说明：补充大电流工况界定。",
        "",
        "## 1 引言",
        "工业级大电流密度下的析氧过电位与长期稳定性仍是核心瓶颈 [@Li2025]。",
        "双金属协同位点在工业电流密度下显著降低过电位 [@Li2025]。",
      ].join("\n"),
      "utf8",
    );
    await ui.act(async () => {
      closeReview();
    });
    await ui.act(async () => {
      reopenReview();
    });
    await ui.flushReact(10);

    const openNotesRelocBtn = [...ui.host.querySelectorAll("header button")].find((b) =>
      /退回修改…/.test(b.textContent ?? ""),
    ) as HTMLButtonElement;
    if (openNotesRelocBtn.getAttribute("aria-expanded") !== "true") {
      await ui.act(async () => {
        openNotesRelocBtn.click();
      });
    }
    const sidebarAfterShift = ui.host.querySelector('aside[aria-label="退回意见"]')!;
    assert.match(
      sidebarAfterShift.textContent ?? "",
      /manuscript\/draft\.md:7/,
      "目标文件变更但片段唯一命中时自动更新行号提示",
    );

    // 6b. 模拟目标文件改动到片段彻底找不到 → 重新打开后该批注状态变为「需重新定位」
    writeFileSync(
      join(fx.worktreePath, "manuscript", "draft.md"),
      "# 碱性电解水综述（重写版）\n\n全文已改写为单原子催化剂机理，原双金属段落已删除。\n",
      "utf8",
    );
    await ui.act(async () => {
      closeReview();
    });
    await ui.act(async () => {
      reopenReview();
    });
    await ui.flushReact(10);

    const openNotesBtn2 = [...ui.host.querySelectorAll("header button")].find((b) =>
      /退回修改…/.test(b.textContent ?? ""),
    ) as HTMLButtonElement;
    if (openNotesBtn2.getAttribute("aria-expanded") !== "true") {
      await ui.act(async () => {
        openNotesBtn2.click();
      });
    }
    const sidebarAfterMutate = ui.host.querySelector('aside[aria-label="退回意见"]')!;
    assert.match(sidebarAfterMutate.textContent ?? "", /需重新定位/);
    assert.ok(
      sidebarAfterMutate.querySelector('[data-annotation-status="needs_relocate"]'),
      "片段找不到时必须标记为 needs_relocate（需重新定位）",
    );
  } finally {
    await ui.unmountAndRestore();
    fx.cleanup();
  }
});

// ============================================================================
// 4. A27 验收：三种核验后变化均禁用保存并提示需重新核验，重核后携带新候选 id 放行
// ============================================================================

test("A27：工作树新提交、非 Git 成果变化、实时候选不一致三种情况下均禁用保存并提示需重新核验，重新核验后以新候选 id 合入", async () => {
  const fx = createF5ReviewTempFixture("a27");
  let liveHead = "1".repeat(40);
  let livePdfHash = "a".repeat(64);
  let liveCand = "cand-a27-v1";
  let latestVerifiedCand = "cand-a27-v1";
  let hasReceiptForLive = true;
  let nextVerifyCand = "cand-a27-v1";
  let tokenSeq = 1;
  let mergedArgs: Record<string, any> | null = null;

  const ui = mountReviewDom({
    invoke: async (command, args) => {
      const recHandled = fx.handleReviewRecordInvoke(command, args);
      if (recHandled !== undefined) return recHandled;

      if (command === "workspace_diff") {
        return {
          inWorkspace: true,
          workspaceId: "ws-draft",
          workspaceName: "draft",
          branch: "ccode/draft",
          reviewOnly: false,
          baseBranch: "main",
          files: [{ path: "manuscript/section-status.md", status: "M", additions: 10, deletions: 0 }],
          ahead: 1,
          totalAdd: 10,
          totalDel: 0,
          worktreePath: fx.worktreePath,
        };
      }
      if (command === "git_status") {
        return { isRepo: true, branch: "ccode/draft", ahead: 1, behind: 0, files: [], totalAdd: 0, totalDel: 0 };
      }
      if (command === "workspace_health") {
        return {
          conflict: false,
          conflictFiles: [],
          uncommitted: false,
          mainDirty: false,
          mainOffBase: false,
          readyToMerge: true,
          worktreeHead: liveHead,
          ahead: 1,
          behind: 0,
        };
      }
      if (command === "workspace_review_deliverables") {
        return {
          token: `tok-${tokenSeq++}`,
          workspaceId: "ws-draft",
          projectRoot: fx.projectRoot,
          payloadDir: `${fx.baseDir}/frozen`,
          files: [
            {
              path: "output/review-final.pdf",
              size: 120,
              sha256: livePdfHash,
              disposition: "copy",
            },
          ],
        };
      }
      if (command === "probe_candidate_live") {
        return {
          candidateId: liveCand,
          headCommit: liveHead,
          deliverableHashes: { "output/review-final.pdf": livePdfHash },
          latestVerifiedCandidateId: latestVerifiedCand,
          hasReceiptForLive,
        };
      }
      if (command === "candidate_verify_run") {
        liveCand = nextVerifyCand;
        latestVerifiedCand = nextVerifyCand;
        hasReceiptForLive = true;
        return {
          schemaVersion: 1,
          trustLevel: "mesa_verified",
          candidateId: nextVerifyCand,
          identity: {
            candidateId: nextVerifyCand,
            kind: "git_worktree",
            headCommit: liveHead,
            fileHashes: {},
            deliverableHashes: { "output/review-final.pdf": livePdfHash },
            sharedInputHashes: {},
            uncoveredPaths: [],
            coverageComplete: true,
          },
          attribution: { needsReview: [], humanOnlyGray: [] },
          verdict: "all_passed",
          coverageComplete: true,
          uncoveredPaths: [],
          items: [],
          sciDiffs: [],
          verifiedAt: "2026-12-16T01:00:00Z",
        };
      }
      if (command === "merge_workspace") {
        mergedArgs = structuredClone(args);
        return {
          merged: true,
          archived: false,
          ledgerWritten: true,
          versionId: liveHead,
          message: "已保存进项目",
          output: "",
        };
      }
      if (command === "workspace_unmerged_files") return { merging: false, files: [], staleBase: false };
      if (command === "list_workspaces") {
        return [
          {
            id: "ws-draft",
            name: "draft",
            repoPath: fx.projectRoot,
            repoName: "碱性电解水综述",
            branch: "ccode/draft",
            worktreePath: fx.worktreePath,
            baseBranch: "main",
            portBase: 18100,
            status: "active",
            createdAt: "2026-12-15T00:00:00Z",
            archivedAt: null,
            mergedAt: null,
          },
        ];
      }
      if (command === "read_project_config") {
        return {
          config: {
            topic: "碱性电解水非贵金属催化剂",
            steps: [fx.draftStep],
            resources: [],
            artifactDir: "artifacts",
            workMode: "research",
          },
          warnings: [],
          version: "v1",
        };
      }
      if (command === "check_citation_health") return { bibFound: true, totalRefs: 1, resolved: 1, missing: [] };
      if (command === "research_checks_read") return { items: [], files: [], skipped: 0 };
      if (command === "workspace_settings") return { run: [], runMode: "nonconcurrent" };
      if (command === "workspace_doctor") return { findings: [], fixed: [] };
      if (command === "read_file_preview" || command === "read_research_ledger") {
        const reqPath = String(args.path ?? "").replace(/\\/g, "/");
        if (reqPath.endsWith("manuscript/draft.md")) {
          const text = readFileSync(join(fx.worktreePath, "manuscript", "draft.md"), "utf8");
          return { text, revision: "d1", truncated: false };
        }
        if (reqPath.endsWith("references.bib")) {
          const text = readFileSync(join(fx.worktreePath, "references.bib"), "utf8");
          return { text, revision: "b1", truncated: false };
        }
        throw new Error(`not found: ${reqPath}`);
      }
      if (command === "list_dir") return [];
      if (
        command === "list_sessions" ||
        command === "list_human_task_states" ||
        command === "list_skills" ||
        command === "reviewer_group_list"
      ) {
        return [];
      }
      if (command === "path_context") return { kind: "other" };
      throw new Error(command);
    },
  });

  const findSaveBtn = () =>
    [...ui.host.querySelectorAll("header button")].find((b) =>
      /^(保存进项目|需重新核验)$/.test((b.textContent ?? "").trim()),
    ) as HTMLButtonElement | undefined;

  const triggerPassiveProbe = async () => {
    const refreshBtn = ui.host.querySelector(
      'header button[title="刷新审阅数据"]',
    ) as HTMLButtonElement;
    assert.ok(refreshBtn);
    await ui.act(async () => {
      refreshBtn.click();
    });
    await ui.flushReact(6);
  };

  try {
    await ui.act(async () => {
      ui.root.render(ui.h(ui.WorkspaceReviewView, { worktreePath: fx.worktreePath, onClose() {} }));
    });
    await ui.flushReact(10);

    assert.equal(findSaveBtn()?.textContent, "保存进项目");
    assert.equal(findSaveBtn()?.disabled, false);

    // 变化 1：工作树产生新提交 → 绝不静默切换当前已锁对象，弹出横幅并禁用保存
    liveHead = "2".repeat(40);
    liveCand = "cand-a27-unverified-2";
    hasReceiptForLive = false;
    await triggerPassiveProbe();

    assert.equal(
      ui.host.querySelector("[data-review-lock-title]")?.getAttribute("data-locked-head"),
      "1".repeat(40),
      "后台探测到新提交时绝不静默篡改当前审阅锁",
    );
    const banner1 = ui.host.querySelector('[aria-label="审阅对象变化提醒"]')!;
    assert.ok(banner1);
    assert.match(banner1.textContent ?? "", /审阅对象已变化（工作区有新提交） · 需重新核验/);
    assert.equal(findSaveBtn()?.textContent, "需重新核验");
    assert.equal(findSaveBtn()?.disabled, true);

    // 重新核验到 v2，再测变化 2
    nextVerifyCand = "cand-a27-v2";
    const reverifyBtn1 = [...banner1.querySelectorAll("button")].find(
      (b) => b.textContent === "重新核验",
    ) as HTMLButtonElement;
    await ui.act(async () => {
      reverifyBtn1.click();
    });
    await ui.flushReact(8);
    assert.equal(findSaveBtn()?.textContent, "保存进项目");
    assert.equal(findSaveBtn()?.disabled, false);
    assert.match(
      ui.host.querySelector("[data-review-lock-title]")?.textContent ?? "",
      /v2$/,
    );

    // 变化 2：Git HEAD 不变，非 Git 成果内容哈希变化 → 禁用保存并提示需重新核验
    livePdfHash = "b".repeat(64);
    liveCand = "cand-a27-unverified-3";
    hasReceiptForLive = false;
    await triggerPassiveProbe();

    const banner2 = ui.host.querySelector('[aria-label="审阅对象变化提醒"]')!;
    assert.ok(banner2);
    assert.match(
      banner2.textContent ?? "",
      /审阅对象已变化（非 Git 成果 output\/review-final\.pdf 内容已变化） · 需重新核验/,
    );
    assert.equal(findSaveBtn()?.disabled, true);

    // 重新核验到 v3，再测变化 3
    nextVerifyCand = "cand-a27-v3";
    await ui.act(async () => {
      ([...banner2.querySelectorAll("button")].find((b) => b.textContent === "重新核验") as HTMLButtonElement).click();
    });
    await ui.flushReact(8);
    assert.equal(findSaveBtn()?.disabled, false);

    // 变化 3：最新候选身份与当前审阅锁候选不一致 → 禁用保存并提示需重新核验
    liveCand = "cand-a27-v4-final";
    latestVerifiedCand = "cand-a27-v4-final";
    hasReceiptForLive = true;
    await triggerPassiveProbe();

    const banner3 = ui.host.querySelector('[aria-label="审阅对象变化提醒"]')!;
    assert.ok(banner3);
    assert.match(banner3.textContent ?? "", /审阅对象已变化.*需重新核验/);
    assert.equal(findSaveBtn()?.disabled, true);

    // 重新核验成功后更新审阅锁并放行，merge_workspace 必须带新候选 id（cand-a27-v4-final）
    nextVerifyCand = "cand-a27-v4-final";
    await ui.act(async () => {
      ([...banner3.querySelectorAll("button")].find((b) => b.textContent === "重新核验") as HTMLButtonElement).click();
    });
    await ui.flushReact(8);

    const saveBtnFinal = findSaveBtn()!;
    assert.equal(saveBtnFinal.textContent, "保存进项目");
    assert.equal(saveBtnFinal.disabled, false);
    assert.equal(
      ui.host.querySelector("[data-review-lock-title]")?.getAttribute("data-locked-candidate-id"),
      "cand-a27-v4-final",
    );

    await ui.act(async () => {
      saveBtnFinal.click();
    });
    await ui.flushReact(8);

    assert.ok(mergedArgs, "重新核验通过后应调用 merge_workspace");
    assert.equal(mergedArgs!.expectCandidateId, "cand-a27-v4-final");
    assert.equal(mergedArgs!.expectReviewedSha, liveHead);
  } finally {
    await ui.unmountAndRestore();
    fx.cleanup();
  }
});

// ============================================================================
// 5. A28 验收：3 条批注发回核对面板、草稿隔离、连点防重、已发送标记与改发新会话单次交接
// ============================================================================

test("A28：3 条批注核对面板、双目标草稿隔离、连点确认仅投递 1 次并标已发送、改发新会话交接简报仅生成 1 次且不重复投递原会话", async () => {
  const fx = createF5ReviewTempFixture("a28");
  const headSha = "c".repeat(40);
  const draftContent = readFileSync(join(fx.worktreePath, "manuscript", "draft.md"), "utf8");
  const draftVer = sha256HexUtf8(draftContent);

  // 预置 3 条来自三种来源的结构化批注
  for (const item of [
    {
      id: "ann-a28-1",
      quote: "工业级大电流密度下的析氧过电位与长期稳定性仍是核心瓶颈",
      line: 4,
      comment: "补充工业电流密度具体数值区间（≥500 mA cm⁻²）",
      source: "selection",
    },
    {
      id: "ann-a28-2",
      quote: "双金属协同位点在工业电流密度下显著降低过电位",
      line: 5,
      comment: "核对 [@Li2025] 原文实验条件是否为 1 M KOH",
      source: "check",
    },
    {
      id: "ann-a28-3",
      quote: "原位表征与理论计算需在同一电位标尺下闭环对齐",
      line: 8,
      comment: "【侧边复核】增加标准氢电极与可逆氢电极换算说明",
      source: "aside",
    },
  ] as const) {
    fx.handleReviewRecordInvoke("upsert_review_annotation", {
      projectRoot: fx.projectRoot,
      workspaceSlug: "draft",
      workspaceId: "ws-draft",
      workspaceName: "draft",
      stepName: fx.draftStep.name,
      headCommit: headSha,
      candidateId: "cand-a28-v1",
      annotation: {
        id: item.id,
        filePath: "manuscript/draft.md",
        fileVersion: draftVer,
        anchor: buildAnnotationAnchor(draftContent, item.quote, { lineHint: item.line }),
        comment: item.comment,
        source: item.source,
      },
    });
  }

  const writeNotesCalls: string[] = [];
  const relayPrepareCalls: Array<Record<string, any>> = [];
  const dispatchedTerminals: PendingTerminal[] = [];
  let writeGate: Promise<void> | null = null;

  const ui = mountReviewDom({
    onPendingTerminal(req) {
      dispatchedTerminals.push(structuredClone(req));
    },
    invoke: async (command, args) => {
      const recHandled = fx.handleReviewRecordInvoke(command, args);
      if (recHandled !== undefined) return recHandled;

      if (command === "write_review_notes") {
        if (writeGate) await writeGate;
        writeNotesCalls.push(String(args.content ?? ""));
        return null;
      }
      if (command === "relay_prepare") {
        relayPrepareCalls.push(structuredClone(args));
        return {
          framing:
            "〔前序对话交接 · 原会话 Codex〕\n已按大纲完成综述初稿第 1–2 节，现按审阅批注精确修订。",
        };
      }
      if (command === "list_sessions") {
        return [
          {
            agent: "codex",
            sessionId: "sess-orig-codex-01",
            filePath: "/mock/sessions/sess-orig.jsonl",
            projectPath: fx.projectRoot,
            workspace: "draft",
            title: "综述初稿写作",
            archived: false,
            internal: false,
          },
        ];
      }
      if (command === "workspace_diff") {
        return {
          inWorkspace: true,
          workspaceId: "ws-draft",
          workspaceName: "draft",
          branch: "ccode/draft",
          reviewOnly: false,
          baseBranch: "main",
          files: [{ path: "manuscript/draft.md", status: "M", additions: 8, deletions: 0 }],
          ahead: 1,
          totalAdd: 8,
          totalDel: 0,
          worktreePath: fx.worktreePath,
        };
      }
      if (command === "git_status") {
        return { isRepo: true, branch: "ccode/draft", ahead: 1, behind: 0, files: [], totalAdd: 0, totalDel: 0 };
      }
      if (command === "workspace_health") {
        return {
          conflict: false,
          conflictFiles: [],
          uncommitted: false,
          mainDirty: false,
          mainOffBase: false,
          readyToMerge: true,
          worktreeHead: headSha,
          ahead: 1,
          behind: 0,
        };
      }
      if (command === "workspace_review_deliverables") {
        return {
          token: "tok-a28",
          workspaceId: "ws-draft",
          projectRoot: fx.projectRoot,
          payloadDir: `${fx.baseDir}/frozen`,
          files: [],
        };
      }
      if (command === "candidate_verify_run") {
        return {
          schemaVersion: 1,
          trustLevel: "mesa_verified",
          candidateId: "cand-a28-v1",
          identity: {
            candidateId: "cand-a28-v1",
            kind: "git_worktree",
            headCommit: headSha,
            fileHashes: {},
            deliverableHashes: {},
            sharedInputHashes: {},
            uncoveredPaths: [],
            coverageComplete: true,
          },
          attribution: { needsReview: [], humanOnlyGray: [] },
          verdict: "all_passed",
          coverageComplete: true,
          uncoveredPaths: [],
          items: [],
          sciDiffs: [],
          verifiedAt: "2026-12-16T02:00:00Z",
        };
      }
      if (command === "workspace_unmerged_files") return { merging: false, files: [], staleBase: false };
      if (command === "list_workspaces") {
        return [
          {
            id: "ws-draft",
            name: "draft",
            repoPath: fx.projectRoot,
            repoName: "碱性电解水综述",
            branch: "ccode/draft",
            worktreePath: fx.worktreePath,
            baseBranch: "main",
            portBase: 18100,
            status: "active",
            createdAt: "2026-12-15T00:00:00Z",
            archivedAt: null,
            mergedAt: null,
            staleUpstream: null,
          },
        ];
      }
      if (command === "read_project_config") {
        return {
          config: {
            topic: "碱性电解水非贵金属催化剂",
            steps: [fx.draftStep],
            resources: [],
            artifactDir: "artifacts",
            workMode: "research",
          },
          warnings: [],
          version: "v1",
        };
      }
      if (command === "check_citation_health") return { bibFound: true, totalRefs: 1, resolved: 1, missing: [] };
      if (command === "research_checks_read") return { items: [], files: [], skipped: 0 };
      if (command === "workspace_settings") return { run: [], runMode: "nonconcurrent" };
      if (command === "workspace_doctor") return { findings: [], fixed: [] };
      if (command === "workspace_env_for") return [];
      if (command === "get_project_agent_binding") return { profile: "prof-codex", model: "gpt-5" };
      if (command === "read_file_preview" || command === "read_research_ledger") {
        const reqPath = String(args.path ?? "").replace(/\\/g, "/");
        if (reqPath.endsWith("manuscript/draft.md")) {
          return { text: draftContent, revision: "d1", truncated: false };
        }
        if (reqPath.endsWith("references.bib")) {
          return {
            text: readFileSync(join(fx.worktreePath, "references.bib"), "utf8"),
            revision: "b1",
            truncated: false,
          };
        }
        throw new Error(`not found: ${reqPath}`);
      }
      if (command === "list_dir") return [];
      if (
        command === "list_human_task_states" ||
        command === "list_skills" ||
        command === "reviewer_group_list"
      ) {
        return [];
      }
      if (command === "path_context") return { kind: "other" };
      throw new Error(command);
    },
  });

  const setTextareaValue = (el: HTMLTextAreaElement, val: string) => {
    const setter = Object.getOwnPropertyDescriptor(
      ui.window.HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    setter?.call(el, val);
    el.dispatchEvent(new ui.window.Event("input", { bubbles: true }));
    el.dispatchEvent(new ui.window.Event("change", { bubbles: true }));
  };

  try {
    let reviewClosedCount = 0;
    await ui.act(async () => {
      ui.root.render(
        ui.h(ui.WorkspaceReviewView, {
          worktreePath: fx.worktreePath,
          onClose() {
            reviewClosedCount += 1;
          },
        }),
      );
    });
    await ui.flushReact(10);

    // 1. 展开右侧批注栏，点「退回修改（3 条）」打开核对面板
    const topReturnBtn = [...ui.host.querySelectorAll("header button")].find((b) =>
      /退回修改…/.test(b.textContent ?? ""),
    ) as HTMLButtonElement;
    await ui.act(async () => {
      topReturnBtn.click();
    });
    const sidebarReturnBtn = [
      ...ui.host.querySelectorAll('aside[aria-label="退回意见"] button'),
    ].find((b) => (b.textContent ?? "").includes("退回修改（3 条）")) as HTMLButtonElement;
    assert.ok(sidebarReturnBtn, "批注栏底部应显示「退回修改（3 条）」");
    await ui.act(async () => {
      sidebarReturnBtn.click();
    });
    await ui.flushReact(4);

    const panel = ui.window.document.querySelector("[data-review-sendback-panel]") as HTMLElement;
    assert.ok(panel, "点退回修改应先弹出核对面板");
    // 核对三要素：目标会话、3 条意见（每条含文件、版本短哈希、片段）、当前候选版本 v1
    assert.match(panel.textContent ?? "", /原执行会话（推荐）/);
    assert.match(panel.textContent ?? "", /当前候选版本：v1/);
    assert.match(panel.textContent ?? "", /3 条行级批注/);
    assert.match(panel.textContent ?? "", new RegExp(`版本 ${draftVer.slice(0, 8)}`));
    assert.match(panel.textContent ?? "", /manuscript\/draft\.md:4/);
    assert.match(panel.textContent ?? "", /manuscript\/draft\.md:5/);
    assert.match(panel.textContent ?? "", /manuscript\/draft\.md:8/);
    assert.match(panel.textContent ?? "", /工业级大电流密度下的析氧过电位/);

    // 2. 草稿隔离验证：给原会话写附言，切到新会话不串稿，给新会话写另一句再切回原会话也互不污染
    const origDraftBox = panel.querySelector(
      'textarea[aria-label="原会话补充附言"]',
    ) as HTMLTextAreaElement;
    assert.ok(origDraftBox);
    await ui.act(async () => {
      setTextareaValue(origDraftBox, "原会话专属附言：保留引言结构");
    });

    const radios = [...panel.querySelectorAll('button[role="radio"]')] as HTMLButtonElement[];
    const origRadio = radios.find((b) => (b.textContent ?? "").includes("原执行会话"))!;
    const freshRadio = radios.find((b) => (b.textContent ?? "").includes("新开会话"))!;

    await ui.act(async () => {
      freshRadio.click();
    });
    const freshDraftBox = panel.querySelector(
      'textarea[aria-label="新会话补充附言"]',
    ) as HTMLTextAreaElement;
    assert.ok(freshDraftBox);
    assert.equal(freshDraftBox.value, "", "切到新开会话时不得串入原会话附言草稿");

    await ui.act(async () => {
      setTextareaValue(freshDraftBox, "新会话专属附言：请先阅读大纲再改");
    });

    await ui.act(async () => {
      origRadio.click();
    });
    const origDraftBoxAgain = panel.querySelector(
      'textarea[aria-label="原会话补充附言"]',
    ) as HTMLTextAreaElement;
    assert.equal(origDraftBoxAgain.value, "原会话专属附言：保留引言结构");

    // 3. 连点确认发回原会话：在途门控期间同步连点 2 次，实际只投递 1 次
    let releaseWrite!: () => void;
    writeGate = new Promise<void>((r) => {
      releaseWrite = r;
    });
    const confirmOrigBtn = [...ui.window.document.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("发回原执行会话（3 条）"),
    ) as HTMLButtonElement;
    assert.ok(confirmOrigBtn);

    await ui.act(async () => {
      confirmOrigBtn.click();
      confirmOrigBtn.click();
    });
    releaseWrite();
    writeGate = null;
    await ui.flushReact(10);

    assert.equal(writeNotesCalls.length, 1, "连点两次只写 1 次 .ccode/review-notes.md");
    assert.equal(dispatchedTerminals.length, 1, "连点两次只向原执行会话投递 1 次");
    assert.equal(dispatchedTerminals[0]!.resume?.sessionId, "sess-orig-codex-01");
    assert.equal(relayPrepareCalls.length, 0, "发回原执行会话不调新会话接力简报");
    assert.equal(reviewClosedCount, 1);
    assert.match(writeNotesCalls[0]!, /## 行级批注（3 条）/);
    assert.match(writeNotesCalls[0]!, /原会话专属附言：保留引言结构/);

    // 核对落盘台账：3 条批注全部保留且状态均变为 sent，记录了 original 与 round=1
    const diskAfterOrig = JSON.parse(
      readFileSync(fx.recordPathFor(fx.projectRoot, "draft"), "utf8"),
    ) as ReviewRecordDto;
    assert.equal(diskAfterOrig.annotations.length, 3);
    assert.ok(diskAfterOrig.annotations.every((a) => a.status === "sent"));
    assert.ok(
      diskAfterOrig.annotations.every(
        (a) => a.sendRecords.length === 1 && a.sendRecords[0]!.targetKind === "original" && a.sendRecords[0]!.round === 1,
      ),
    );

    // 4. 再次打开核对面板：原会话提示已发给该目标；切换到新会话后附言草稿不串、交接简报只生成 1 次，且不重复投递原会话
    await ui.act(async () => {
      sidebarReturnBtn?.click();
    });
    await ui.flushReact(4);

    let panel2 = ui.window.document.querySelector("[data-review-sendback-panel]") as HTMLElement | null;
    if (!panel2) {
      const reopenSidebarBtn = [
        ...ui.host.querySelectorAll('aside[aria-label="退回意见"] button'),
      ].find((b) => (b.textContent ?? "").includes("退回修改")) as HTMLButtonElement;
      await ui.act(async () => {
        reopenSidebarBtn.click();
      });
      await ui.flushReact(4);
      panel2 = ui.window.document.querySelector("[data-review-sendback-panel]") as HTMLElement;
    }
    assert.ok(panel2);
    assert.match(panel2!.textContent ?? "", /另有 3 条本版已发给该目标/);
    // 清空原会话附言后，原会话按钮显示「本批意见已发送」且禁用，绝不重复发给原会话
    const origDraftBox2 = panel2!.querySelector(
      'textarea[aria-label="原会话补充附言"]',
    ) as HTMLTextAreaElement;
    await ui.act(async () => {
      setTextareaValue(origDraftBox2, "");
    });
    const alreadySentBtn = [...ui.window.document.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("本批意见已发送"),
    ) as HTMLButtonElement;
    assert.ok(alreadySentBtn && alreadySentBtn.disabled, "同一批意见对原会话已投递时应禁用防重");

    // 切到「新开会话」，并在连接选择器中切换到 Claude 连接
    const freshRadio2 = [...panel2!.querySelectorAll('button[role="radio"]')].find((b) =>
      (b.textContent ?? "").includes("新开会话"),
    ) as HTMLButtonElement;
    await ui.act(async () => {
      freshRadio2.click();
    });
    await ui.flushReact(4);

    const pickerTrigger = panel2!.querySelector(
      'button[title="选择新开会话使用的 Agent 连接与模型"]',
    ) as HTMLButtonElement;
    assert.ok(pickerTrigger, "新开会话应渲染连接与模型选择器");
    await ui.act(async () => {
      pickerTrigger.click();
    });
    await ui.flushReact(3);
    const claudeAgentItem = [...ui.window.document.querySelectorAll('[role="menuitem"], button')].find(
      (el) => (el.textContent ?? "").includes("Claude Code"),
    ) as HTMLElement | undefined;
    if (claudeAgentItem) {
      await ui.act(async () => {
        claudeAgentItem.click();
      });
      await ui.flushReact(3);
      const sonnetItem = [...ui.window.document.querySelectorAll('[role="menuitemradio"], [role="menuitem"], button')].find(
        (el) => (el.textContent ?? "").includes("claude-sonnet-4-5"),
      ) as HTMLElement | undefined;
      if (sonnetItem) {
        await ui.act(async () => {
          sonnetItem.click();
        });
        await ui.flushReact(3);
      }
    }

    const freshDraftBox2 = panel2!.querySelector(
      'textarea[aria-label="新会话补充附言"]',
    ) as HTMLTextAreaElement;
    assert.equal(
      freshDraftBox2.value,
      "新会话专属附言：请先阅读大纲再改",
      "新会话附言草稿独立持久化保留，与原会话草稿互不干扰",
    );

    let releaseFreshWrite!: () => void;
    writeGate = new Promise<void>((r) => {
      releaseFreshWrite = r;
    });
    const confirmFreshBtn = [...ui.window.document.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("发给新会话修改（3 条）"),
    ) as HTMLButtonElement;
    assert.ok(confirmFreshBtn && !confirmFreshBtn.disabled);

    await ui.act(async () => {
      confirmFreshBtn.click();
      confirmFreshBtn.click();
    });
    releaseFreshWrite();
    writeGate = null;
    await ui.flushReact(10);

    assert.equal(relayPrepareCalls.length, 1, "最小交接简报（relay_prepare）只生成 1 次");
    assert.equal(dispatchedTerminals.length, 2, "新增 1 次新会话投递，原会话 0 次重复投递");
    const freshReq = dispatchedTerminals[1]!;
    assert.equal(freshReq.resume, undefined, "新开会话不得复用原执行会话 resume");
    assert.equal(freshReq.agentId, "claude-code");
    assert.equal(freshReq.profileId, "prof-claude");
    assert.match(freshReq.initialPrompt ?? "", /〔前序对话交接 · 原会话 Codex〕/);

    const diskAfterFresh = JSON.parse(
      readFileSync(fx.recordPathFor(fx.projectRoot, "draft"), "utf8"),
    ) as ReviewRecordDto;
    assert.ok(
      diskAfterFresh.annotations.every(
        (a) =>
          a.sendRecords.length === 2 &&
          a.sendRecords[0]!.targetKind === "original" &&
          a.sendRecords[1]!.targetKind === "fresh",
      ),
    );
  } finally {
    await ui.unmountAndRestore();
    fx.cleanup();
  }
});

// ============================================================================
// 6. 编程工作区零回归：非科研工作区保持原有标题与评审行为不变
// ============================================================================

test("编程工作区评审行为零回归：不显示科研审阅锁标题、不发起科研批注台账或候选核验命令", async () => {
  const invokedCommands: string[] = [];
  const ui = mountReviewDom({
    invoke: async (command) => {
      invokedCommands.push(command);
      if (command === "workspace_diff") {
        return {
          inWorkspace: true,
          workspaceId: "ws-coding-1",
          workspaceName: "feat-auth",
          branch: "ccode/feat-auth",
          reviewOnly: false,
          baseBranch: "main",
          files: [{ path: "src/auth.ts", status: "M", additions: 4, deletions: 1 }],
          ahead: 1,
          totalAdd: 4,
          totalDel: 1,
          worktreePath: "/coding-wt",
        };
      }
      if (command === "git_status") {
        return { isRepo: true, branch: "ccode/feat-auth", ahead: 1, behind: 0, files: [], totalAdd: 0, totalDel: 0 };
      }
      if (command === "workspace_health") {
        return {
          conflict: false,
          conflictFiles: [],
          uncommitted: false,
          mainDirty: false,
          mainOffBase: false,
          readyToMerge: true,
          worktreeHead: "d".repeat(40),
          ahead: 1,
          behind: 0,
        };
      }
      if (command === "workspace_review_deliverables") {
        return {
          token: "tok-coding",
          workspaceId: "ws-coding-1",
          projectRoot: "/coding-repo",
          payloadDir: "/frozen-coding",
          files: [],
        };
      }
      if (command === "workspace_unmerged_files") return { merging: false, files: [], staleBase: false };
      if (command === "list_workspaces") {
        return [
          {
            id: "ws-coding-1",
            name: "feat-auth",
            repoPath: "/coding-repo",
            repoName: "web-app",
            branch: "ccode/feat-auth",
            worktreePath: "/coding-wt",
            baseBranch: "main",
            portBase: 19100,
            status: "active",
            createdAt: "2026-12-15T00:00:00Z",
            archivedAt: null,
            mergedAt: null,
          },
        ];
      }
      if (command === "read_project_config") {
        return {
          config: { steps: [], resources: [], workMode: "coding" },
          warnings: [],
          version: "v1",
        };
      }
      if (command === "check_citation_health") return { bibFound: false, totalRefs: 0, resolved: 0, missing: [] };
      if (command === "research_checks_read") return { items: [], files: [], skipped: 0 };
      if (command === "workspace_doctor") return { findings: [], fixed: [] };
      if (command === "workspace_file_diff") return "diff --git a/src/auth.ts b/src/auth.ts\n";
      if (command === "list_human_task_states" || command === "list_skills") return [];
      throw new Error(command);
    },
  });

  try {
    await ui.act(async () => {
      ui.root.render(ui.h(ui.WorkspaceReviewView, { worktreePath: "/coding-wt", onClose() {} }));
    });
    await ui.flushReact(8);

    assert.equal(ui.host.querySelector("[data-review-lock-title]"), null);
    assert.match(ui.host.textContent ?? "", /审阅\/feat-auth/);
    assert.equal(
      invokedCommands.some((c) =>
        ["read_review_record", "candidate_verify_run", "probe_candidate_live"].includes(c),
      ),
      false,
      "编程工作区不触发科研审阅台账或科研候选核验命令",
    );
  } finally {
    await ui.unmountAndRestore();
  }
});
