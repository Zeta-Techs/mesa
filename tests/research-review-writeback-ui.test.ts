/**
 * R4 T16b 会审意见逐条写回任务书（带版本与冲突核对）及旧研讨历史入口 UI 验收测试
 * （对应 docs/design-research-main-chat.md §04 S06、§06 E、§11 A36）：
 * 1. A36 完整闭环：
 *    - 发起针对「文献检索」步骤任务书的独立会审，记录 targetStep 与 baselineRevision，首轮提示词包含 mesa-task-edits 代码块规范与最小示例；
 *    - 两位只读评审正式提交意见，共解析出 3 条带 edit 的结构化建议（稳定 ID）；
 *    - 用户勾选其中 2 条（第 3 条不勾），其间另一会话修改了任务书草稿；
 *    - 点击「预览写回」：显示「任务书在会审后已被更新」与基线版本差异，2 条中 1 条「可应用」、1 条「冲突」（附具体冲突原因），且冲突未解决前禁止直接写回；
 *    - 用户在预览弹窗中改写冲突那条并点「重新判定」通过，确认这 2 条后一次 CAS 写入：草稿仅含这 2 条修改，未勾选的第 3 条绝不出现，模型自写的 task-proposals 文件原封不动；
 *    - 会审结果卡标出这两条「已采纳」及版本号，再次预览显示「已采纳」不可重复写入；
 *    - 右栏任务书改动历史出现 `review`（会审写回）快照，点击「撤销」完整回到写入前版本。
 * 2. 预览后被改（CAS 拒绝且零部分写入）：
 *    - 打开预览后草稿又被外部修改，点击「确认写回任务书」时被后端拒绝并提示重新预览，磁盘草稿无任何部分写入。
 * 3. 非正式意见不产出建议：
 *    - 同一评审的第二次重复回信与阶段推进后的迟到回复中即使带有 mesa-task-edits 代码块，也不产生任何建议；
 *    - 解析不出合法结构化修改的回复作为文字建议展示，仅提供「放进主对话输入框」。
 * 4. 不针对任务书的会审：
 *    - 选择「不针对任务书」发起会审，结果卡无写回勾选框与「预览写回」按钮，只有「放进主对话输入框」，点击只填入主对话输入框且不自动发送。
 * 5. 「历史研讨记录」：
 *    - 「协作」菜单次级入口「历史研讨记录」列出本项目旧研讨（consult_list），点击打开原 ConsultPage / ConsultView，记录可读且「带回商量」可用。
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import {
  buildInitialBlindReviewPrompt,
  type AdoptedReviewSuggestionDto,
  type IndependentReviewRecordDto,
  type ReviewSuggestionDto,
  type ReviewSuggestionEditDto,
  type ReviewWritebackItemPreviewDto,
  type ReviewWritebackPreviewDto,
} from "../src/independent-review.ts";

const TAURI_STUB = `
  export async function invoke(cmd, args = {}) {
    if (typeof globalThis.__t16bInvoke === "function") {
      const res = await globalThis.__t16bInvoke(cmd, args);
      if (res !== undefined) return res;
    }
    if (cmd === "home_dir") return "/Users/u";
    if (cmd === "cli_default_permission") return { tier: null };
    if (cmd === "combo_surface") return {};
    if (cmd === "git_status") return { isRepo: true, files: [] };
    if (cmd === "desk_sync_state") return { active: Boolean(args?.state?.active), paneBranches: {}, paneStats: {}, costUsd: null };
    if (/exist|list|files|refs|paths|search|inspect|discover|acceptances|preflight|updates|proposals/i.test(cmd)) return [];
    return null;
  }
  export function convertFileSrc(s) { return s; }
  export async function openPath() {}
  export async function openUrl() {}
  export async function revealItemInDir() {}
  export async function listen(event, handler) {
    if (typeof globalThis.__t16bListen === "function") {
      return globalThis.__t16bListen(event, handler);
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
      import React, { useMemo, useRef, useState } from "react";
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { useAppStore } from "./src/store";
      import { useAppStore } from "./src/store";
      import { sanitizeDeskPaneIds } from "./src/collab-desk";
      import { computeSpaceLayout } from "./src/space-layout";
      import CollabMenuButton from "./src/components/CollabMenuButton";
      import RightPaneTaskDraftSection from "./src/components/RightPaneTaskDraftSection";
      import ConsultPage from "./src/pages/ConsultPage";
      import { useCollabDesk } from "./src/components/useCollabDesk";

      export function ReviewWritebackBench({
        projectRoot,
        projectCfg,
        initialTabs,
        initialActiveId,
        statuses,
        sessionByTab,
        onSendRawToTab,
        onPrefillToTab,
        exposeRef,
      }) {
        const page = useAppStore((s) => s.page);
        const [tabs, setTabs] = useState(initialTabs);
        const [activeId, setActiveId] = useState(initialActiveId);
        const [extraPaneIds, setExtraPaneIds] = useState([]);
        const [focusedPaneId, setFocusedPaneId] = useState(null);
        const [launcherOpen, setLauncherOpen] = useState(false);
        const [toasts, setToasts] = useState([]);
        const tabSeqRef = useRef(initialTabs.length);

        const visiblePaneIds = useMemo(
          () => sanitizeDeskPaneIds(activeId, extraPaneIds, new Set(tabs.map((t) => t.id))),
          [activeId, extraPaneIds, tabs],
        );
        const splitActive = visiblePaneIds.length >= 2;
        const focusedId =
          splitActive && focusedPaneId && visiblePaneIds.includes(focusedPaneId)
            ? focusedPaneId
            : activeId;
        const focusedTab = tabs.find((t) => t.id === focusedId);
        const activeCwd = statuses[focusedId]?.cwd ?? focusedTab?.initialCwd ?? projectRoot;

        const addTab = (init) => {
          tabSeqRef.current += 1;
          const id = "tab-gen-" + tabSeqRef.current;
          const row = {
            id,
            initialCwd: init?.cwd,
            initialAgentId: init?.agentId ?? "claude-code",
            initialTitle: init?.title ?? "新对话",
            initialModel: init?.model ?? "",
            permission: init?.permission ?? "write_tree",
            readonly: Boolean(init?.readonly),
            permissionMode: init?.permissionMode ?? null,
            nativeMode: true,
          };
          setTabs((prev) => [...prev, row]);
          setActiveId(id);
          return id;
        };

        const desk = useCollabDesk({
          activeId,
          focusedId,
          visiblePaneIds,
          tabs,
          statuses,
          sessionByTab,
          activeCwd,
          launcherOpen,
          onOpenLauncher: () => setLauncherOpen(true),
          onCloseLauncher: () => setLauncherOpen(false),
          onExitDesk: () => {
            setExtraPaneIds([]);
            setFocusedPaneId(null);
          },
          onInspectPaneBranch: () => {},
          addTab,
          setActiveId,
          setExtraPaneIds,
          setFocusedPaneId,
          setChatSurfaceForTabs: () => {},
          sendRawToTab: async (tid, text) => {
            if (onSendRawToTab) return await onSendRawToTab(tid, text);
            return null;
          },
          prefillToTab: (tid, text) => {
            onPrefillToTab?.(tid, text);
          },
          toast: (msg, tone) => setToasts((prev) => [...prev, { msg, tone }]),
        });

        if (exposeRef) {
          exposeRef.current = { tabs, activeId, focusedId, toasts, desk };
        }

        return React.createElement(
          "div",
          { "data-t16b-bench": "1" },
          React.createElement(
            "header",
            { "data-t16b-topbar": "1" },
            React.createElement(CollabMenuButton, {
              inCurrentScope: desk.inCurrentScope,
              visiblePaneCount: visiblePaneIds.length,
              memberCount: desk.memberPaneIds.length,
              maxVisiblePanes: computeSpaceLayout({
                viewportWidth: 1440,
                rightPaneOpen: true,
                memberCount: Math.max(1, desk.memberPaneIds.length),
              }).maxVisiblePanes,
              reviewRecordCount: desk.reviewRecordCount,
              activeReviewStageLabel: desk.activeReviewStageLabel,
              legacyConsultCount: desk.legacyConsultCount,
              onOpenPrimaryAction: desk.openPrimaryActionModal,
              onOpenPresetsLauncher: () => setLauncherOpen(true),
              onOpenReviewPanel: desk.openReviewPanel,
              onOpenConsultHistory: desk.openConsultHistory,
              onExitDesk: desk.requestExitDesk,
            }),
          ),
          desk.barNode,
          desk.launcherNode,
          React.createElement(
            "aside",
            { "data-t16b-right-pane": "1" },
            React.createElement(RightPaneTaskDraftSection, {
              projectRoot,
              cfg: projectCfg,
              workspaces: [],
              active: true,
              onPrefillPrompt: (txt) => onPrefillToTab?.(focusedId, txt),
            }),
          ),
          page === "consult"
            ? React.createElement(
                "section",
                { "data-t16b-consult-view": "1" },
                React.createElement(ConsultPage, { visible: true }),
              )
            : null,
        );
      }
    `,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  loader: { ".css": "empty", ".png": "dataurl", ".svg": "empty" },
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  plugins: [
    {
      name: "t16b-ui-stubs",
      setup(b) {
        b.onResolve(
          {
            filter:
              /^(@tauri-apps\/api\/(core|event|window|webview|webviewWindow|menu)|@tauri-apps\/plugin-[\w-]+)$/,
          },
          (args) => ({ path: args.path, namespace: "tauri-stub" }),
        );
        b.onLoad({ filter: /.*/, namespace: "tauri-stub" }, () => ({
          contents: TAURI_STUB,
          loader: "js",
        }));
        b.onResolve({ filter: /\?(worker|url)$/ }, () => ({
          path: "asset-stub",
          namespace: "asset-stub",
        }));
        b.onLoad({ filter: /.*/, namespace: "asset-stub" }, () => ({
          contents: "export default '';",
          loader: "js",
        }));
      },
    },
  ],
});

function loadBundle() {
  const req = createRequire(import.meta.url);
  const mod = { exports: {} as Record<string, any> };
  const fn = new Function("require", "module", "exports", compiledBundle.outputFiles[0]!.text);
  fn(req, mod, mod.exports);
  return mod.exports;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function splitLines(text: string): string[] {
  const norm = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const stripped = norm.endsWith("\n") ? norm.slice(0, -1) : norm;
  return stripped ? stripped.split("\n") : [];
}

function locateSection(lines: string[], section: string): [number, number] | null {
  const title = `## ${section.replace(/^##\s*/, "").trim()}`;
  const start = lines.findIndex((l) => l.trim() === title);
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i]!.startsWith("## ")) {
      end = i;
      break;
    }
  }
  return [start, end];
}

function parseFencedTaskEdits(opinionText: string): {
  edits: ReviewSuggestionEditDto[];
  prose: string;
} {
  const edits: ReviewSuggestionEditDto[] = [];
  const proseLines: string[] = [];
  let inFence = false;
  let buf: string[] = [];

  for (const line of opinionText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!inFence) {
      if (trimmed.toLowerCase() === "```mesa-task-edits") {
        inFence = true;
        buf = [];
        continue;
      }
      proseLines.push(line);
    } else if (trimmed === "```") {
      inFence = false;
      try {
        const parsed = JSON.parse(buf.join("\n"));
        if (Array.isArray(parsed)) {
          let allValid = true;
          const batch: ReviewSuggestionEditDto[] = [];
          for (const item of parsed) {
            if (!item || typeof item !== "object") {
              allValid = false;
              break;
            }
            const section =
              typeof item.section === "string"
                ? item.section.replace(/^##\s*/, "").trim()
                : "";
            const op = typeof item.op === "string" ? item.op.trim() : "";
            const reason = typeof item.reason === "string" ? item.reason.trim() : "";
            const before = typeof item.before === "string" ? item.before : null;
            const after = typeof item.after === "string" ? item.after : null;
            if (!section || !reason || !["add", "replace", "remove"].includes(op)) {
              allValid = false;
              break;
            }
            if (op === "add" && (!after || !after.trim())) {
              allValid = false;
              break;
            }
            if (op === "replace" && (!before?.trim() || !after?.trim())) {
              allValid = false;
              break;
            }
            if (op === "remove" && !before?.trim()) {
              allValid = false;
              break;
            }
            batch.push({ section, op: op as ReviewSuggestionEditDto["op"], before, after, reason });
          }
          if (allValid) edits.push(...batch);
        }
      } catch {
        // 非法 JSON 不产出结构化修改，回退为普通文字建议
      }
      buf = [];
    } else {
      buf.push(line);
    }
  }
  return { edits, prose: proseLines.join("\n") };
}

function applyStrictEdit(md: string, edit: ReviewSuggestionEditDto): string {
  const lines = splitLines(md);
  const bounds = locateSection(lines, edit.section);
  if (!bounds) {
    throw new Error(`目标小节「## ${edit.section}」在当前任务书中不存在`);
  }
  const [start, end] = bounds;
  if (edit.op === "add") {
    const afterLines = splitLines(edit.after ?? "");
    let insertAt = end;
    while (insertAt > start + 1 && !lines[insertAt - 1]!.trim()) insertAt -= 1;
    lines.splice(insertAt, 0, ...afterLines);
    return `${lines.join("\n")}\n`;
  }
  const body = lines.slice(start + 1, end).join("\n");
  const beforeNorm = (edit.before ?? "").replace(/\r\n/g, "\n").replace(/\n$/, "");
  const hits = body.split(beforeNorm).length - 1;
  if (hits === 0) {
    throw new Error(`匹配的原文「${beforeNorm}」在当前小节「## ${edit.section}」中已不存在`);
  }
  if (hits > 1) {
    throw new Error(`匹配的原文在当前小节「## ${edit.section}」中出现多次`);
  }
  if (edit.op === "replace") {
    const afterNorm = (edit.after ?? "").replace(/\r\n/g, "\n").replace(/\n$/, "");
    const replaced = body.replace(beforeNorm, afterNorm);
    lines.splice(start + 1, end - (start + 1), ...replaced.split("\n"));
    return `${lines.join("\n")}\n`;
  }
  const bodyLines = lines.slice(start + 1, end);
  const beforeLines = splitLines(beforeNorm);
  const idx = bodyLines.findIndex(
    (_, i) =>
      i + beforeLines.length <= bodyLines.length &&
      beforeLines.every((bl, k) => bodyLines[i + k] === bl),
  );
  if (idx < 0) throw new Error("待删除原文已不存在");
  lines.splice(start + 1 + idx, beforeLines.length);
  return `${lines.join("\n")}\n`;
}

/** 模拟与 Rust `review_writeback.rs` + `task_drafts.rs` + `consult.rs` 行为严格一致的临时目录磁盘后端桩 */
function createT16bDiskHarness(projectRoot: string) {
  const projectCfg = {
    name: "碱性电解水非贵金属催化剂综述",
    kind: "literature-review",
    steps: [
      {
        name: "文献检索",
        workspaceName: "lit-search",
        brief: "检索近十年非贵金属碱性电解水催化剂文献",
        skills: ["lit-search"],
        expectedArtifacts: ["papers/included.json", "papers/screening.md"],
      },
    ],
  };

  const draftRel = ".ccode/drafts/lit-search.md";
  const draftAbs = join(projectRoot, ".ccode", "drafts", "lit-search.md");
  const reviewsAbs = join(projectRoot, ".ccode", "local", "independent-reviews.json");
  const historyDir = join(projectRoot, ".ccode", "local", "task-history", "lit-search");
  const historyIndexAbs = join(historyDir, "index.json");
  const snapsDir = join(historyDir, "snapshots");

  let reviewCounter = 0;

  const readDraft = () => {
    if (!existsSync(draftAbs)) return { relPath: draftRel, text: null, revision: null };
    const text = readFileSync(draftAbs, "utf8");
    return { relPath: draftRel, text, revision: sha256Hex(text) };
  };

  const readHistoryIndex = (): { nextSeq: number; entries: any[] } => {
    if (!existsSync(historyIndexAbs)) return { nextSeq: 1, entries: [] };
    return JSON.parse(readFileSync(historyIndexAbs, "utf8"));
  };

  const appendSnapshot = (
    content: string,
    source: string,
    extra?: {
      proposalReason?: string | null;
      restoredFromSeq?: number | null;
      reviewId?: string | null;
      suggestionIds?: string[];
    },
  ) => {
    mkdirSync(snapsDir, { recursive: true });
    const index = readHistoryIndex();
    const seq = index.nextSeq;
    index.nextSeq = seq + 1;
    const id = String(seq).padStart(6, "0");
    writeFileSync(join(snapsDir, `${id}.md`), content, "utf8");
    index.entries.push({
      id,
      seq,
      createdAt: "2026-12-16T05:00:00Z",
      source,
      revision: sha256Hex(content),
      proposalId: null,
      proposalReason: extra?.proposalReason ?? null,
      restoredFromSeq: extra?.restoredFromSeq ?? null,
      reviewId: extra?.reviewId ?? null,
      suggestionIds: extra?.suggestionIds ?? [],
    });
    writeFileSync(historyIndexAbs, JSON.stringify(index, null, 2), "utf8");
  };

  const ensureDiskBaseline = () => {
    const cur = readDraft();
    if (!cur.text) return;
    const idx = readHistoryIndex();
    if (idx.entries.length === 0) {
      appendSnapshot(cur.text, "seed");
    } else if (idx.entries[idx.entries.length - 1]?.revision !== cur.revision) {
      appendSnapshot(cur.text, "external");
    }
  };

  const buildHistoryDto = () => {
    const cur = readDraft();
    ensureDiskBaseline();
    const idx = readHistoryIndex();
    const latest = idx.entries[idx.entries.length - 1];
    const anchor = latest ? (latest.restoredFromSeq ?? latest.seq) : 0;
    const canUndo = Boolean(latest && idx.entries.some((e) => e.seq < anchor));
    const prevEntry = idx.entries.length >= 2 ? idx.entries[idx.entries.length - 2] : null;
    const previousText =
      prevEntry && existsSync(join(snapsDir, `${prevEntry.id}.md`))
        ? readFileSync(join(snapsDir, `${prevEntry.id}.md`), "utf8")
        : null;
    return {
      entries: [...idx.entries].reverse(),
      canUndo,
      currentRevision: cur.revision,
      previousText,
    };
  };

  const writeDraftExternal = (content: string, source = "manual") => {
    ensureDiskBaseline();
    mkdirSync(join(projectRoot, ".ccode", "drafts"), { recursive: true });
    writeFileSync(draftAbs, content, "utf8");
    appendSnapshot(content, source);
    return readDraft();
  };

  const readReviews = (): IndependentReviewRecordDto[] => {
    if (!existsSync(reviewsAbs)) return [];
    const parsed = JSON.parse(readFileSync(reviewsAbs, "utf8"));
    return Array.isArray(parsed.reviews) ? parsed.reviews : [];
  };

  const writeReviews = (reviews: IndependentReviewRecordDto[]) => {
    mkdirSync(join(projectRoot, ".ccode", "local"), { recursive: true });
    writeFileSync(reviewsAbs, JSON.stringify({ reviews }, null, 2), "utf8");
  };

  const deriveOutcome = (rec: IndependentReviewRecordDto) => {
    const reviewers = rec.members.filter((m) => m.role === "reviewer");
    const submitted = rec.ledger.filter(
      (e) => e.status === "submitted" && Boolean(e.opinionText.trim()),
    );
    const absentReviewers = reviewers
      .filter((m) => {
        const entry = rec.ledger.find((e) => e.slotId === m.slotId);
        return !entry || entry.status !== "submitted";
      })
      .map((m) => ({
        slotId: m.slotId,
        alias: m.alias,
        model: m.model,
        reason: "未在首轮截止前提交正式意见",
      }));
    const isLimited = submitted.length < reviewers.length || absentReviewers.length > 0;
    const suggestions: ReviewSuggestionDto[] = [];

    for (const entry of submitted) {
      const { edits, prose } = parseFencedTaskEdits(entry.opinionText);
      if (edits.length > 0) {
        edits.forEach((ed, idx) => {
          const id = `${rec.reviewId}-${entry.slotId}-edit-${idx + 1}`;
          const adopted = rec.adoptedSuggestions?.find((a) => a.suggestionId === id);
          const opName = ed.op === "add" ? "新增" : ed.op === "replace" ? "替换" : "删除";
          suggestions.push({
            id,
            title: `[## ${ed.section}] ${opName}：${ed.reason}`,
            detail: ed.reason,
            sourceReviewers: [entry.alias],
            evidenceRefs: [],
            edit: ed,
            adoptedRevision: adopted?.adoptedRevision ?? null,
          });
        });
      } else {
        let sIdx = 0;
        for (const rawLine of prose.split(/\r?\n/)) {
          const clean = rawLine.trim().replace(/^[-*•\d.、\s]+/, "").trim();
          if (clean.length < 6 || clean.startsWith("```")) continue;
          sIdx += 1;
          suggestions.push({
            id: `${rec.reviewId}-${entry.slotId}-sug-${sIdx}`,
            title: clean.slice(0, 48),
            detail: clean,
            sourceReviewers: [entry.alias],
            evidenceRefs: [],
            edit: null,
            adoptedRevision: null,
          });
        }
      }
    }

    return {
      isLimitedOpinion: isLimited,
      canClaimConsensus: !isLimited && submitted.length >= 2,
      statusLabel: isLimited ? "有限意见" : "独立会审完成",
      absentReviewers,
      consensus: isLimited ? [] : ["两位只读评审均已完成独立盲审。"],
      divergences: [],
      evidences: [],
      suggestions,
      summaryText: isLimited
        ? "有限意见：仅部分评审提交正式意见。"
        : `已完成独立盲审，整理出 ${suggestions.length} 条建议。`,
      generatedAt: "2026-12-16T05:10:00Z",
    };
  };

  // 旧研讨历史夹具（用于验证「历史研讨记录」→ ConsultPage / ConsultView）
  const legacyConsultRecord = {
    meta: {
      id: "consult-legacy-202611",
      title: "旧研讨：碱性析氢工业电流密度测试时长口径",
      titleSource: "user",
      createdAt: "2026-11-20T09:00:00Z",
      question: "稳定性测试时长门槛定在 100h 还是 500h？",
      materials: [{ path: "TASK.md", range: "" }],
      members: [
        {
          id: "m-claude",
          name: "Claude",
          family: "anthropic",
          agent: "claude-code",
          profileId: "p-cl",
          model: "claude-opus-4-6",
          canReadProject: true,
        },
        {
          id: "m-gpt",
          name: "GPT",
          family: "openai",
          agent: "codex",
          profileId: "p-cx",
          model: "gpt-5.4",
          canReadProject: true,
        },
      ],
      crossRounds: 1,
      relayLimit: 6,
      step: "文献检索",
    },
    messages: [
      {
        id: "cm-1",
        at: "2026-11-20T09:01:00Z",
        role: "member",
        member: "m-claude",
        phase: "r1",
        round: 1,
        text: "主表纳入门槛建议定为 ≥100h，≥500h 单独设工业长寿子集。",
        conclusion: "纳入标准设为 ≥100h，并在提取字段单列 ≥500h 工业耐久性分层",
        refs: [{ raw: "TASK.md:6", path: "TASK.md", loc: "6", state: "ok" }],
        unsure: null,
        pass: false,
        status: "ok",
        error: null,
        mentions: [],
        costUsd: 0.02,
        durationMs: 3200,
      },
      {
        id: "cm-2",
        at: "2026-11-20T09:01:20Z",
        role: "member",
        member: "m-gpt",
        phase: "r1",
        round: 1,
        text: "赞成分层处理，否则只卡 500h 会漏掉早期高活性机理文献。",
        conclusion: "按 ≥100h 纳入、≥500h 标记工业级长时验证",
        refs: [{ raw: "TASK.md:6", path: "TASK.md", loc: "6", state: "ok" }],
        unsure: null,
        pass: false,
        status: "ok",
        error: null,
        mentions: [],
        costUsd: 0.02,
        durationMs: 2800,
      },
    ],
  };

  const evaluatePreviewItems = (
    curText: string | null,
    rec: IndependentReviewRecordDto,
    suggestionIds: string[],
    overrides: Array<{ suggestionId: string; edit: ReviewSuggestionEditDto }>,
  ): { items: ReviewWritebackItemPreviewDto[]; mergedText: string | null } => {
    const ovMap = new Map(overrides.map((o) => [o.suggestionId, o.edit]));
    const sugs = rec.outcome?.suggestions ?? [];
    const baseLines = curText ? splitLines(curText) : [];
    let workingMd = curText ?? "";
    const usedTargets = new Set<string>();
    const items: ReviewWritebackItemPreviewDto[] = [];

    for (const sid of suggestionIds) {
      const sg = sugs.find((s) => s.id === sid);
      if (!sg || !sg.edit) throw new Error(`建议 ${sid} 不存在或无结构化修改`);
      const adopted = rec.adoptedSuggestions?.find((a) => a.suggestionId === sid);
      const eff = ovMap.get(sid) ?? sg.edit;
      const bounds = locateSection(baseLines, eff.section);
      const sectionBody = bounds ? baseLines.slice(bounds[0] + 1, bounds[1]).join("\n").trimEnd() : null;

      if (adopted) {
        items.push({
          suggestionId: sid,
          title: sg.title,
          sourceReviewers: sg.sourceReviewers,
          effectiveEdit: eff,
          isOverridden: ovMap.has(sid),
          status: "already_adopted",
          conflictReason: null,
          adoptedRevision: adopted.adoptedRevision,
          currentSectionBody: sectionBody,
        });
        continue;
      }

      if (!bounds) {
        items.push({
          suggestionId: sid,
          title: sg.title,
          sourceReviewers: sg.sourceReviewers,
          effectiveEdit: eff,
          isOverridden: ovMap.has(sid),
          status: "conflict",
          conflictReason: `目标小节「## ${eff.section}」在当前任务书中不存在`,
          adoptedRevision: null,
          currentSectionBody: null,
        });
        continue;
      }

      if (eff.op === "replace" || eff.op === "remove") {
        const beforeNorm = (eff.before ?? "").trim();
        const targetKey = `${eff.section}::${beforeNorm}`;
        if (!beforeNorm || !(sectionBody ?? "").includes(beforeNorm)) {
          items.push({
            suggestionId: sid,
            title: sg.title,
            sourceReviewers: sg.sourceReviewers,
            effectiveEdit: eff,
            isOverridden: ovMap.has(sid),
            status: "conflict",
            conflictReason: `匹配的原文「${beforeNorm}」在当前小节「## ${eff.section}」中已不存在（任务书可能已被更新）`,
            adoptedRevision: null,
            currentSectionBody: sectionBody,
          });
          continue;
        }
        if (usedTargets.has(targetKey)) {
          items.push({
            suggestionId: sid,
            title: sg.title,
            sourceReviewers: sg.sourceReviewers,
            effectiveEdit: eff,
            isOverridden: ovMap.has(sid),
            status: "conflict",
            conflictReason: `与另一条已选建议修改同一小节「## ${eff.section}」的同一处原文`,
            adoptedRevision: null,
            currentSectionBody: sectionBody,
          });
          continue;
        }
        usedTargets.add(targetKey);
      }

      workingMd = applyStrictEdit(workingMd, eff);
      items.push({
        suggestionId: sid,
        title: sg.title,
        sourceReviewers: sg.sourceReviewers,
        effectiveEdit: eff,
        isOverridden: ovMap.has(sid),
        status: "applicable",
        conflictReason: null,
        adoptedRevision: null,
        currentSectionBody: sectionBody,
      });
    }

    return { items, mergedText: workingMd || null };
  };

  const invokeHandler = async (cmd: string, args: Record<string, any> = {}) => {
    if (cmd === "list_projects") {
      return [{ path: projectRoot, name: projectCfg.name }];
    }
    if (cmd === "read_project_config") {
      return { config: projectCfg, warnings: [] };
    }
    if (cmd === "list_workspaces") {
      return [];
    }
    if (cmd === "list_dir") {
      return [{ name: "TASK.md", path: join(projectRoot, "TASK.md"), isDir: false }];
    }
    if (cmd === "read_task_draft") {
      return readDraft();
    }
    if (cmd === "task_draft_history") {
      return buildHistoryDto();
    }
    if (cmd === "read_task_proposals") {
      const propPath = join(projectRoot, ".ccode", "local", "task-proposals", "lit-search.json");
      if (!existsSync(propPath)) return [];
      return JSON.parse(readFileSync(propPath, "utf8")).map((p: any) => ({
        ...p,
        status: "pending",
      }));
    }
    if (cmd === "undo_task_draft") {
      const cur = readDraft();
      if (cur.revision !== (args.expectedRevision ?? null)) {
        throw new Error("任务书已被修改，请先刷新后再撤销");
      }
      const idx = readHistoryIndex();
      const latest = idx.entries[idx.entries.length - 1];
      const anchor = latest.restoredFromSeq ?? latest.seq;
      const undone = idx.entries.find((e) => e.seq === anchor);
      const target = [...idx.entries].reverse().find((e) => e.seq < anchor);
      if (!target) throw new Error("没有可继续撤销的历史版本");
      const restored = readFileSync(join(snapsDir, `${target.id}.md`), "utf8");
      writeFileSync(draftAbs, restored, "utf8");
      if (undone?.source === "review" && undone.reviewId && Array.isArray(undone.suggestionIds)) {
        const list = readReviews();
        const rec = list.find((r) => r.reviewId === undone.reviewId);
        if (rec && rec.adoptedSuggestions) {
          const rmSet = new Set(undone.suggestionIds);
          rec.adoptedSuggestions = rec.adoptedSuggestions.filter((a) => !rmSet.has(a.suggestionId));
          writeReviews(list);
        }
      }
      appendSnapshot(restored, "undo", {
        restoredFromSeq: target.restoredFromSeq ?? target.seq,
        reviewId: undone?.reviewId ?? null,
        suggestionIds: undone?.suggestionIds ?? [],
      });
      return { draft: readDraft(), history: buildHistoryDto() };
    }
    if (cmd === "independent_review_create") {
      const input = args.input;
      reviewCounter += 1;
      const reviewId = `rev-t16b-${reviewCounter}`;
      const targetStep = input.targetStep?.trim() ? input.targetStep.trim() : null;
      let baselineRevision: string | null = null;
      if (targetStep) {
        ensureDiskBaseline();
        baselineRevision = readDraft().revision;
      }
      const members = input.members.map((m: any) => ({
        ...m,
        permission: m.role === "reviewer" ? "discuss" : (m.permission || "ask"),
        readonlyLocked: m.role === "reviewer",
      }));
      const ledger = members
        .filter((m: any) => m.role === "reviewer")
        .map((m: any) => ({
          slotId: m.slotId,
          tabId: m.tabId,
          runId: m.runId ?? null,
          alias: m.alias,
          agentId: m.agentId,
          model: m.model,
          round: 1,
          status: "pending",
          opinionText: "",
          duplicateIgnoredCount: 0,
        }));
      const rec: IndependentReviewRecordDto = {
        reviewId,
        deskId: input.deskId || `desk-${reviewId}`,
        projectRoot: input.projectRoot,
        question: input.question,
        sharedFiles: input.sharedFiles ?? [],
        maxRounds: input.maxRounds ?? 6,
        budgetUsd: input.budgetUsd ?? null,
        stage: "round1_blind",
        opinionPolicy: "first_valid_wins",
        singleVendorWarning: false,
        targetStep,
        baselineRevision,
        adoptedSuggestions: [],
        members,
        ledger,
        outcome: null,
        createdAt: "2026-12-16T05:00:00Z",
        updatedAt: "2026-12-16T05:00:00Z",
      };
      const all = readReviews();
      writeReviews([rec, ...all]);
      return rec;
    }
    if (cmd === "independent_review_list") {
      return readReviews();
    }
    if (cmd === "independent_review_record_submission") {
      const input = args.input;
      const all = readReviews();
      const rec = all.find((r) => r.reviewId === input.reviewId)!;
      const entry = rec.ledger.find(
        (e) => e.slotId === input.slotId || (input.tabId && e.tabId === input.tabId),
      )!;
      let verdict = "accepted";
      if (entry.status === "submitted") {
        entry.duplicateIgnoredCount += 1;
        verdict = "duplicate_ignored";
      } else if (rec.stage !== "round1_blind") {
        entry.status = "late";
        entry.opinionText = "";
        entry.lateText = input.text ?? "";
        verdict = "marked_late";
      } else {
        entry.status = "submitted";
        entry.opinionText = (input.text ?? "").trim();
      }
      if (rec.stage === "synthesizing" || rec.stage === "completed" || rec.outcome) {
        rec.outcome = deriveOutcome(rec);
      }
      writeReviews(all);
      return { verdict, record: rec };
    }
    if (cmd === "independent_review_advance_stage") {
      const all = readReviews();
      const rec = all.find((r) => r.reviewId === args.reviewId)!;
      rec.stage = args.nextStage;
      if (rec.stage === "completed") {
        for (const e of rec.ledger) {
          if (e.status === "pending") e.status = "absent";
        }
      }
      if (rec.stage === "synthesizing" || rec.stage === "completed") {
        rec.outcome = deriveOutcome(rec);
      }
      writeReviews(all);
      return rec;
    }
    if (cmd === "independent_review_preview_writeback") {
      const input = args.input;
      const all = readReviews();
      const rec = all.find((r) => r.reviewId === input.reviewId)!;
      if (!rec.targetStep) {
        throw new Error("本场会审未针对任务书，不能写回草稿");
      }
      const cur = readDraft();
      const baselineChanged = (rec.baselineRevision ?? null) !== cur.revision;
      const idx = readHistoryIndex();
      const snapEntry = rec.baselineRevision
        ? [...idx.entries].reverse().find((e) => e.revision === rec.baselineRevision)
        : null;
      const baseText =
        snapEntry && existsSync(join(snapsDir, `${snapEntry.id}.md`))
          ? readFileSync(join(snapsDir, `${snapEntry.id}.md`), "utf8")
          : null;

      const baselineDiffLines: Array<{ kind: string; text: string }> = [];
      if (baselineChanged && baseText != null && cur.text != null) {
        const oldSet = new Set(splitLines(baseText));
        const newSet = new Set(splitLines(cur.text));
        for (const l of splitLines(baseText)) {
          if (!newSet.has(l)) baselineDiffLines.push({ kind: "remove", text: l });
        }
        for (const l of splitLines(cur.text)) {
          if (!oldSet.has(l)) baselineDiffLines.push({ kind: "add", text: l });
        }
      }

      const { items, mergedText } = evaluatePreviewItems(
        cur.text,
        rec,
        input.suggestionIds,
        input.overrides ?? [],
      );
      const dto: ReviewWritebackPreviewDto = {
        reviewId: rec.reviewId,
        targetStep: rec.targetStep,
        draftRelPath: cur.relPath,
        baselineRevision: rec.baselineRevision ?? null,
        currentRevision: cur.revision,
        baselineChanged,
        baselineSnapshotFound: baseText != null,
        baselineMissingReason:
          baselineChanged && baseText == null ? "未找到会审发起时的历史快照" : null,
        baselineText: baseText,
        currentText: cur.text,
        baselineDiffLines,
        items,
        mergedPreviewText: mergedText,
      };
      return dto;
    }
    if (cmd === "independent_review_apply_writeback") {
      const input = args.input;
      const all = readReviews();
      const rec = all.find((r) => r.reviewId === input.reviewId)!;
      if (!rec.targetStep) throw new Error("本场会审未针对任务书");
      const cur = readDraft();
      if (cur.revision !== (input.expectedRevision ?? null)) {
        throw new Error(
          "任务书在预览后已被其他会话或程序修改，本次未写入任何内容；请点击「重新预览」核对最新版本与冲突后再确认。",
        );
      }
      const ids = input.confirmedItems.map((it: any) => it.suggestionId);
      const overrides = input.confirmedItems.map((it: any) => ({
        suggestionId: it.suggestionId,
        edit: it.edit,
      }));
      const { items, mergedText } = evaluatePreviewItems(cur.text, rec, ids, overrides);
      const bad = items.find((it) => it.status !== "applicable");
      if (bad) {
        throw new Error(
          `建议 ${bad.suggestionId} 无法应用（${bad.conflictReason || bad.status}），本次未写入任何内容`,
        );
      }
      ensureDiskBaseline();
      writeFileSync(draftAbs, mergedText!, "utf8");
      const nextDraft = readDraft();
      appendSnapshot(mergedText!, "review", {
        proposalReason: `独立会审 ${rec.reviewId} 写回 ${ids.length} 条确认建议`,
        reviewId: rec.reviewId,
        suggestionIds: ids,
      });
      const adoptedList: AdoptedReviewSuggestionDto[] = [...(rec.adoptedSuggestions ?? [])];
      for (const sid of ids) {
        adoptedList.push({
          suggestionId: sid,
          adoptedRevision: nextDraft.revision!,
          adoptedAt: "2026-12-16T05:20:00Z",
        });
      }
      rec.adoptedSuggestions = adoptedList;
      if (rec.outcome) {
        rec.outcome = deriveOutcome(rec);
      }
      writeReviews(all);
      return {
        draft: nextDraft,
        history: buildHistoryDto(),
        review: rec,
        appliedSuggestionIds: ids,
      };
    }
    if (cmd === "unified_delivery_mark_outcome") {
      return { ...(args.fallbackMeta ?? {}), status: args.status, failureReason: args.reason ?? null };
    }
    if (cmd === "list_projects") {
      return [
        {
          id: "proj-her",
          name: "碱性析氢综述",
          path: projectRoot,
          workMode: "research",
          hasPipeline: true,
        },
      ];
    }
    if (cmd === "list_dir") {
      return [];
    }
    if (cmd === "read_project_config") {
      return { exists: true, config: projectCfg };
    }
    if (cmd === "consult_list") {
      return [
        {
          id: legacyConsultRecord.meta.id,
          projectRoot,
          title: legacyConsultRecord.meta.title,
          members: legacyConsultRecord.meta.members,
          createdAt: legacyConsultRecord.meta.createdAt,
          updatedAt: "2026-11-20T09:05:00Z",
          messageCount: legacyConsultRecord.messages.length,
          busy: false,
          step: legacyConsultRecord.meta.step,
        },
      ];
    }
    if (cmd === "consult_read") {
      return {
        consult: legacyConsultRecord,
        running: [],
        busy: false,
      };
    }
    return undefined;
  };

  return {
    projectCfg,
    draftAbs,
    readDraft,
    writeDraftExternal,
    readReviews,
    invokeHandler,
  };
}

async function withDom(
  invokeFn: (cmd: string, args: Record<string, any>) => Promise<any>,
  run: (ctx: {
    w: Window & typeof globalThis;
    doc: Document;
    rootEl: HTMLElement;
    mod: Record<string, any>;
    flush: (cycles?: number) => Promise<void>;
  }) => Promise<void>,
) {
  const dom = new JSDOM('<div id="root"></div>', {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];

  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
    __t16bInvoke: invokeFn,
    __t16bListen: async () => () => {},
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  const mod = loadBundle();
  const rootEl = dom.window.document.getElementById("root")!;
  const flush = async (cycles = 4) => {
    for (let i = 0; i < cycles; i += 1) {
      await mod.act(async () => {
        await new Promise((r) => setTimeout(r, 6));
      });
    }
  };

  try {
    await run({
      w: dom.window as unknown as Window & typeof globalThis,
      doc: dom.window.document,
      rootEl,
      mod,
      flush,
    });
  } finally {
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
}

function setControlValue(
  w: Window & typeof globalThis,
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  val: string,
) {
  const proto =
    el instanceof w.HTMLTextAreaElement
      ? w.HTMLTextAreaElement.prototype
      : el instanceof w.HTMLSelectElement
        ? w.HTMLSelectElement.prototype
        : w.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, val);
  el.dispatchEvent(new w.Event("input", { bubbles: true }));
  el.dispatchEvent(new w.Event("change", { bubbles: true }));
}

test("首轮盲审提示词包含 mesa-task-edits 固定标记代码块规范、五字段说明与最小示例", () => {
  const prompt = buildInitialBlindReviewPrompt({
    question: "评估碱性电解水催化剂检索与纳入排除标准",
    reviewerAlias: "评审 A",
    sharedFiles: [".ccode/drafts/lit-search.md"],
    targetStep: "文献检索",
  });
  assert.ok(prompt.includes("目标任务书：步骤「文献检索」"));
  assert.ok(prompt.includes("```mesa-task-edits"));
  for (const field of ["section", "op", "before", "after", "reason"]) {
    assert.ok(prompt.includes(`"${field}"`) || prompt.includes(field), `提示词应写明字段 ${field}`);
  }
});

test("A36 + 预览后被改 + 非正式意见不解析 + 不针对任务书 + 历史研讨记录完整 UI 验收", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "mesa-t16b-ui-"));
  const projRoot = join(sandbox, "alkaline-her-review");
  mkdirSync(join(projRoot, ".ccode", "drafts"), { recursive: true });
  mkdirSync(join(projRoot, ".ccode", "local", "task-proposals"), { recursive: true });
  writeFileSync(join(projRoot, "TASK.md"), "# 项目总览\n", "utf8");

  // 预置初始任务书草稿（步骤：文献检索）
  const initialDraftText = [
    "# 文献检索 任务书",
    "",
    "## 检索范围",
    "- 年限：近 10 年",
    "- 语种：英文期刊论文",
    "",
    "## 筛选标准",
    "- 电流密度：不限",
    "- 测试时长：未限定",
    "",
  ].join("\n");

  const harness = createT16bDiskHarness(projRoot);
  const seeded = harness.writeDraftExternal(initialDraftText, "seed");

  // 预置模型自己的提议文件，核验会审写回绝不触碰它
  const proposalsFile = join(projRoot, ".ccode", "local", "task-proposals", "lit-search.json");
  const modelProposalsRaw = JSON.stringify([
    {
      id: "prop-model-keep",
      section: "检索范围",
      op: "add",
      after: "- 模型自身提议保持不变",
      reason: "验证会审建议不混写模型提议文件",
      createdAt: "2026-12-16T04:00:00Z",
    },
  ]);
  writeFileSync(proposalsFile, modelProposalsRaw, "utf8");

  try {
    await withDom(harness.invokeHandler, async ({ w, doc, rootEl, mod, flush }) => {
      const { createElement, act, createRoot, useAppStore, ReviewWritebackBench } = mod;

      useAppStore.setState({
        page: "terminal",
        consultOpen: null,
        discussCarryReq: null,
        projectPaths: [projRoot],
        profiles: [
          { id: "p-agy", agent: "agy", name: "Antigravity", models: ["gemini-3.1-pro"], slotMissing: false },
          { id: "p-cl", agent: "claude-code", name: "Claude", models: ["claude-opus-4-6"], slotMissing: false },
          { id: "p-cx", agent: "codex", name: "Codex", models: ["gpt-5.4"], slotMissing: false },
        ],
      });

      const initialTabs = [
        {
          id: "t-main",
          initialCwd: projRoot,
          initialAgentId: "agy",
          initialTitle: "主对话",
          permission: "write_tree",
          reuseKey: `project-main:${projRoot.toLowerCase()}`,
        },
      ];
      let statuses: Record<string, any> = {
        "t-main": { cwd: projRoot, title: "主对话", agentId: "agy", running: true, runId: "run-main" },
      };
      let sessionByTab: Record<string, any> = {
        "t-main": { agentId: "agy", conv: [] },
      };

      const rawSendCalls: Array<{ tabId: string; text: string }> = [];
      const prefillCalls: Array<{ tabId: string; text: string }> = [];
      const benchRef: { current: any } = { current: null };

      const root = createRoot(rootEl);
      const rerender = () =>
        root.render(
          createElement(ReviewWritebackBench, {
            projectRoot: projRoot,
            projectCfg: harness.projectCfg,
            initialTabs,
            initialActiveId: "t-main",
            statuses,
            sessionByTab,
            onSendRawToTab: async (tabId: string, text: string) => {
              rawSendCalls.push({ tabId, text });
              return null;
            },
            onPrefillToTab: (tabId: string, text: string) => {
              prefillCalls.push({ tabId, text });
            },
            exposeRef: benchRef,
          }),
        );

      await act(async () => rerender());
      await flush();

      // =========================================================================
      // 场景 1（A36 + 预览后被改 + 非正式重复回信忽略）：针对「文献检索」任务书发起独立会审
      // =========================================================================
      await act(async () => {
        (doc.querySelector("[data-desk-open-btn='1']") as HTMLButtonElement).click();
      });
      await flush(2);
      const menu = doc.querySelector("[data-collab-menu='1']")!;
      assert.ok(
        menu.querySelector("[data-collab-open-consult-history='1']"),
        "协作菜单次级区必须提供「历史研讨记录」入口",
      );

      await act(async () => {
        (menu.querySelector("[data-collab-action='independent-review']") as HTMLButtonElement).click();
      });
      await flush(4);

      const targetSelect = doc.querySelector("[data-review-target-step-select='1']") as HTMLSelectElement;
      assert.ok(targetSelect, "独立会审弹窗应展示目标任务书选择器");
      assert.equal(targetSelect.value, "文献检索", "默认绑定当前步骤「文献检索」任务书");

      const qInput = doc.querySelector("[data-review-question-input='1']") as HTMLTextAreaElement;
      await act(async () => {
        setControlValue(w, qInput, "评估文献检索年限、工业电流密度与测试时长筛选标准");
      });
      await act(async () => {
        (doc.querySelector("[data-collab-modal-submit='1']") as HTMLButtonElement).click();
      });
      await flush(4);

      const rev1 = benchRef.current.desk.activeReview as IndependentReviewRecordDto;
      assert.ok(rev1);
      assert.equal(rev1.targetStep, "文献检索");
      assert.equal(rev1.baselineRevision, seeded.revision);

      const tabA = "tab-gen-2";
      const tabB = "tab-gen-3";
      // 验证发给两位只读评审的首轮提示词包含 mesa-task-edits 代码块规范
      const sentToReviewers = rawSendCalls.filter((c) => c.tabId === tabA || c.tabId === tabB);
      assert.equal(sentToReviewers.length, 2);
      assert.ok(sentToReviewers[0]!.text.includes("```mesa-task-edits"));

      const makeAssistantMsg = (id: string, text: string) => ({
        id,
        role: "assistant",
        blocks: [{ kind: "text", text }],
      });

      // 评审 A 首次正式意见：产出 2 条结构化修改（建议 1、建议 3），随后发一条带额外修改块的重复回信（必须被忽略）
      const replyA1 = [
        "核心判断：检索年限宜收紧至近 8 年，并排除纯计算无实验文献。",
        "```mesa-task-edits",
        JSON.stringify([
          {
            section: "检索范围",
            op: "replace",
            before: "- 年限：近 10 年",
            after: "- 年限：2018–2026 年（聚焦工业级碱性电解水体系）",
            reason: "收紧年限到近 8 年工业电流密度研究",
          },
          {
            section: "检索范围",
            op: "add",
            after: "- 排除纯 DFT 计算且无电化学实测数据的文献",
            reason: "第 3 条建议（测试用户未勾选时不写入）",
          },
        ]),
        "```",
      ].join("\n");

      const replyADuplicate = [
        "重复回信试图追加第 4 条修改：",
        "```mesa-task-edits",
        JSON.stringify([
          {
            section: "检索范围",
            op: "add",
            after: "- 重复回信偷塞的条目（绝不应出现）",
            reason: "非正式重复回信不应解析",
          },
        ]),
        "```",
      ].join("\n");

      // 评审 B 首次正式意见：产出第 2 条结构化修改（修改 `- 电流密度：不限`）
      const replyB1 = [
        "核心判断：必须限定工业级电流密度门槛。",
        "```mesa-task-edits",
        JSON.stringify([
          {
            section: "筛选标准",
            op: "replace",
            before: "- 电流密度：不限",
            after: "- 电流密度：≥ 500 mA cm-2",
            reason: "限定工业级电流密度门槛",
          },
        ]),
        "```",
      ].join("\n");

      statuses = {
        ...statuses,
        [tabA]: { cwd: projRoot, title: "评审 A", agentId: "claude-code", running: true, runId: "run-a" },
        [tabB]: { cwd: projRoot, title: "评审 B", agentId: "codex", running: true, runId: "run-b" },
      };
      sessionByTab = {
        ...sessionByTab,
        [tabA]: { agentId: "claude-code", conv: [makeAssistantMsg("a-1", replyA1)] },
        [tabB]: { agentId: "codex", conv: [makeAssistantMsg("b-1", replyB1)] },
      };
      await act(async () => rerender());
      await flush(4);

      // 评审 A 发送第二次重复回信 → 台账忽略，不产生第 4 条建议
      sessionByTab = {
        ...sessionByTab,
        [tabA]: {
          agentId: "claude-code",
          conv: [...sessionByTab[tabA].conv, makeAssistantMsg("a-2", replyADuplicate)],
        },
      };
      await act(async () => rerender());
      await flush(4);

      // 打开独立会审面板并点击「授权汇总结果」生成结果卡
      const reviewPill = doc.querySelector(
        `[data-desk-active-review='${rev1.reviewId}']`,
      ) as HTMLButtonElement;
      assert.ok(reviewPill);
      await act(async () => reviewPill.click());
      await flush(2);

      await act(async () => {
        (doc.querySelector("[data-review-advance='synthesizing']") as HTMLButtonElement).click();
      });
      await flush(4);

      const suggestionCards = Array.from(
        doc.querySelectorAll("[data-review-suggestion-id]"),
      ) as HTMLElement[];
      assert.equal(
        suggestionCards.length,
        3,
        "应严格只从两条正式意见解析出 3 条结构化建议（重复回信里的代码块不产出建议）",
      );

      const sug1Id = `${rev1.reviewId}-reviewer_a-edit-1`; // 年限 replace
      const sug3UncheckedId = `${rev1.reviewId}-reviewer_a-edit-2`; // 排除纯 DFT add（不勾选）
      const sug2ConflictId = `${rev1.reviewId}-reviewer_b-edit-1`; // 电流密度 replace（将被外部修改撞冲突）

      // 用户勾选建议 1 和建议 2（不勾建议 3）
      const check1 = doc.querySelector(
        `[data-review-suggestion-check='${sug1Id}']`,
      ) as HTMLInputElement;
      const check2 = doc.querySelector(
        `[data-review-suggestion-check='${sug2ConflictId}']`,
      ) as HTMLInputElement;
      const check3 = doc.querySelector(
        `[data-review-suggestion-check='${sug3UncheckedId}']`,
      ) as HTMLInputElement;
      assert.ok(check1 && check2 && check3);

      await act(async () => check1.click());
      await act(async () => check2.click());
      await flush(2);
      assert.equal(check1.checked, true);
      assert.equal(check2.checked, true);
      assert.equal(check3.checked, false);

      // 此时另一个会话修改了任务书草稿：把 `- 电流密度：不限` 改成了 `- 电流密度：≥ 300 mA cm-2`
      const updatedByOtherText = initialDraftText.replace(
        "- 电流密度：不限",
        "- 电流密度：≥ 300 mA cm-2",
      );
      harness.writeDraftExternal(updatedByOtherText, "external");

      // 点击「预览写回（2）」
      const openWritebackBtn = doc.querySelector(
        "[data-review-open-writeback='1']",
      ) as HTMLButtonElement;
      assert.ok(!openWritebackBtn.disabled);
      await act(async () => openWritebackBtn.click());
      await flush(4);

      // 验证预览弹窗显示「任务书在会审后已被更新」和版本差异
      const baselineBanner = doc.querySelector("[data-writeback-baseline-changed='1']")!;
      assert.ok(baselineBanner, "基线变化时必须显示基线更新提示横幅");
      assert.ok(baselineBanner.textContent?.includes("任务书在会审后已被更新"));
      const diffBox = doc.querySelector("[data-writeback-baseline-diff='1']")!;
      assert.ok(diffBox, "应展示会审开始时版本与当前版本的行级差异");
      assert.ok(diffBox.textContent?.includes("- 电流密度：不限"));
      assert.ok(diffBox.textContent?.includes("- 电流密度：≥ 300 mA cm-2"));

      // 验证 2 条中 1 条可应用、1 条冲突，且冲突未解决前「确认写回任务书」按钮禁用
      const item1Node = doc.querySelector(`[data-writeback-item='${sug1Id}']`)!;
      const item2Node = doc.querySelector(`[data-writeback-item='${sug2ConflictId}']`)!;
      assert.equal(item1Node.getAttribute("data-writeback-status"), "applicable");
      assert.equal(item2Node.getAttribute("data-writeback-status"), "conflict");
      assert.ok(
        doc
          .querySelector(`[data-writeback-conflict-reason='${sug2ConflictId}']`)
          ?.textContent?.includes("已不存在"),
      );
      const applyBtn = doc.querySelector("[data-writeback-apply-btn='1']") as HTMLButtonElement;
      assert.equal(applyBtn.disabled, true, "存在未处理的冲突条目时禁止直接应用");

      // 用户点击冲突条目的「改写」，更新匹配原文与 after 内容，然后点击「重新判定」
      await act(async () => {
        (doc.querySelector(`[data-writeback-edit-btn='${sug2ConflictId}']`) as HTMLButtonElement).click();
      });
      await flush(2);

      const editBefore = doc.querySelector(
        `[data-writeback-edit-before='${sug2ConflictId}']`,
      ) as HTMLTextAreaElement;
      const editAfter = doc.querySelector(
        `[data-writeback-edit-after='${sug2ConflictId}']`,
      ) as HTMLTextAreaElement;
      await act(async () => {
        setControlValue(w, editBefore, "- 电流密度：≥ 300 mA cm-2");
        setControlValue(w, editAfter, "- 电流密度：≥ 500 mA cm-2（兼顾他人 300 mA 修订并上调工业门槛）");
      });

      await act(async () => {
        (doc.querySelector(`[data-writeback-reevaluate='${sug2ConflictId}']`) as HTMLButtonElement).click();
      });
      await flush(4);

      // 重新判定后两条都变为 applicable 且均勾选确认
      assert.equal(
        doc.querySelector(`[data-writeback-item='${sug2ConflictId}']`)?.getAttribute("data-writeback-status"),
        "applicable",
      );
      assert.equal(
        (doc.querySelector(`[data-writeback-confirm-check='${sug1Id}']`) as HTMLInputElement).checked,
        true,
      );
      assert.equal(
        (doc.querySelector(`[data-writeback-confirm-check='${sug2ConflictId}']`) as HTMLInputElement).checked,
        true,
      );
      assert.equal(applyBtn.disabled, false);

      // ===== 验证「预览后被改」：在点确认前草稿又被外部改了一次 → 必须 CAS 拒绝且无任何部分写入 =====
      const concurrentPostPreviewText = updatedByOtherText.replace(
        "- 测试时长：未限定",
        "- 测试时长：≥ 100 h",
      );
      harness.writeDraftExternal(concurrentPostPreviewText, "external");

      await act(async () => applyBtn.click());
      await flush(4);

      const casErrBanner = doc.querySelector("[data-writeback-cas-error='1']")!;
      assert.ok(casErrBanner, "预览后草稿又被改时必须拒绝并展示错误提示");
      assert.ok(casErrBanner.textContent?.includes("重新预览"));
      assert.equal(
        readFileSync(harness.draftAbs, "utf8"),
        concurrentPostPreviewText,
        "CAS 拒绝时草稿绝不能发生任何部分写入",
      );

      // 点击「重新预览最新版本」，核对无冲突后正式确认写回这两条
      await act(async () => {
        (doc.querySelector("[data-writeback-reload-preview='1']") as HTMLButtonElement).click();
      });
      await flush(4);

      const applyBtnAfterReload = doc.querySelector(
        "[data-writeback-apply-btn='1']",
      ) as HTMLButtonElement;
      assert.equal(applyBtnAfterReload.disabled, false);
      await act(async () => applyBtnAfterReload.click());
      await flush(5);

      // 断言写入后的磁盘草稿只含确认的这两条修改，未勾选的第 3 条绝不出现
      const writtenText = readFileSync(harness.draftAbs, "utf8");
      assert.ok(writtenText.includes("- 年限：2018–2026 年（聚焦工业级碱性电解水体系）"));
      assert.ok(writtenText.includes("- 电流密度：≥ 500 mA cm-2（兼顾他人 300 mA 修订并上调工业门槛）"));
      assert.ok(writtenText.includes("- 测试时长：≥ 100 h"), "应保留并发写入的既有内容");
      assert.ok(
        !writtenText.includes("排除纯 DFT 计算"),
        "未勾选的第 3 条建议绝不能写入任务书",
      );
      assert.equal(
        readFileSync(proposalsFile, "utf8"),
        modelProposalsRaw,
        "模型自写的 task-proposals JSON 必须原封不动",
      );

      // 会审结果卡上建议 1、建议 2 已标「已采纳」，再次勾选预览显示「已采纳」且不可重复确认
      assert.ok(doc.querySelector(`[data-review-suggestion-adopted='${sug1Id}']`));
      assert.ok(doc.querySelector(`[data-review-suggestion-adopted='${sug2ConflictId}']`));
      assert.equal(doc.querySelector(`[data-review-suggestion-adopted='${sug3UncheckedId}']`), null);

      await act(async () => {
        (doc.querySelector(`[data-review-suggestion-check='${sug1Id}']`) as HTMLInputElement).click();
      });
      await flush(2);
      await act(async () => {
        (doc.querySelector("[data-review-open-writeback='1']") as HTMLButtonElement).click();
      });
      await flush(4);
      assert.equal(
        doc.querySelector(`[data-writeback-item='${sug1Id}']`)?.getAttribute("data-writeback-status"),
        "already_adopted",
        "已采纳的建议再次预览时必须显示已采纳",
      );
      assert.equal(
        (doc.querySelector("[data-writeback-apply-btn='1']") as HTMLButtonElement).disabled,
        true,
        "仅选已采纳建议时禁止重复写回",
      );

      // 关闭写回预览与会审面板，在右栏任务书中验证 `review` 来源历史快照并点击「撤销」回到写入前
      const modalCloseBtns = Array.from(
        doc.querySelectorAll("button"),
      ).filter((b) => b.textContent?.trim() === "取消" || b.textContent?.trim() === "关闭");
      for (const btn of modalCloseBtns.reverse()) {
        await act(async () => (btn as HTMLButtonElement).click());
        await flush(2);
      }

      const historyToggle = doc.querySelector(
        "[data-taskbook-history-toggle='1']",
      ) as HTMLButtonElement;
      assert.ok(historyToggle, "右栏任务书应展示改动历史折叠按钮");
      await act(async () => historyToggle.click());
      await flush(2);

      const latestHistoryEntry = doc.querySelector("[data-history-source='review']");
      assert.ok(latestHistoryEntry, "任务书改动历史中应有 source='review'（会审写回）快照");
      assert.ok(latestHistoryEntry.textContent?.includes("会审写回"));

      const undoBtn = doc.querySelector("[data-taskbook-undo='1']") as HTMLButtonElement;
      assert.ok(undoBtn);
      await act(async () => undoBtn.click());
      await flush(4);

      assert.equal(
        readFileSync(harness.draftAbs, "utf8"),
        concurrentPostPreviewText,
        "点击撤销后草稿应完整回到会审写回之前的版本",
      );

      // =========================================================================
      // 场景 2：迟到回复不产生建议 + 「不针对任务书」会审仅提供「放进主对话输入框」且不发送
      // =========================================================================
      await act(async () => {
        (doc.querySelector("[data-desk-open-btn='1']") as HTMLButtonElement).click();
      });
      await flush(2);
      await act(async () => {
        (doc.querySelector("[data-collab-action='independent-review']") as HTMLButtonElement).click();
      });
      await flush(4);

      const targetSelect2 = doc.querySelector(
        "[data-review-target-step-select='1']",
      ) as HTMLSelectElement;
      await act(async () => {
        setControlValue(w, targetSelect2, "");
      });
      const qInput2 = doc.querySelector("[data-review-question-input='1']") as HTMLTextAreaElement;
      await act(async () => {
        setControlValue(w, qInput2, "自由讨论综述引言的叙事切入角度（不针对具体任务书）");
      });
      await act(async () => {
        (doc.querySelector("[data-collab-modal-submit='1']") as HTMLButtonElement).click();
      });
      await flush(4);

      const rev2 = benchRef.current.desk.activeReview as IndependentReviewRecordDto;
      assert.equal(rev2.targetStep, null, "选不针对任务书时 targetStep 应为 null");
      const tab2A = "tab-gen-4";
      const tab2B = "tab-gen-5";

      // 评审 A 提交意见（即使包含 mesa-task-edits，因会审不针对任务书，也不提供写回）；评审 B 暂未交
      statuses = {
        ...statuses,
        [tab2A]: { cwd: projRoot, title: "评审 A", agentId: "claude-code", running: true, runId: "run-2a" },
        [tab2B]: { cwd: projRoot, title: "评审 B", agentId: "codex", running: true, runId: "run-2b" },
      };
      sessionByTab = {
        ...sessionByTab,
        [tab2A]: {
          agentId: "claude-code",
          conv: [
            makeAssistantMsg(
              "2a-1",
              "建议从工业电解槽高电流密度欧姆降与气泡脱附矛盾切入引言。",
            ),
          ],
        },
        [tab2B]: { agentId: "codex", conv: [] },
      };
      await act(async () => rerender());
      await flush(4);

      // 打开面板并推进到汇总阶段；推进后评审 B 才迟到交回带 mesa-task-edits 的回复 → 绝不产生建议
      await act(async () => {
        (doc.querySelector(`[data-desk-active-review='${rev2.reviewId}']`) as HTMLButtonElement).click();
      });
      await flush(2);
      await act(async () => {
        (doc.querySelector("[data-review-advance='synthesizing']") as HTMLButtonElement).click();
      });
      await flush(3);

      sessionByTab = {
        ...sessionByTab,
        [tab2B]: {
          agentId: "codex",
          conv: [
            makeAssistantMsg(
              "2b-late",
              [
                "迟到意见：",
                "```mesa-task-edits",
                JSON.stringify([
                  {
                    section: "检索范围",
                    op: "add",
                    after: "- 迟到回复里的修改绝不应成为建议",
                    reason: "迟到不应解析",
                  },
                ]),
                "```",
              ].join("\n"),
            ),
          ],
        },
      };
      await act(async () => rerender());
      await flush(4);

      // 验证：迟到回复未产生任何新建议；不针对任务书时没有勾选框、没有「预览写回」按钮，只有「放进主对话输入框」
      assert.equal(doc.querySelector("[data-review-open-writeback='1']"), null);
      assert.equal(doc.querySelectorAll("[data-review-suggestion-check]").length, 0);
      const rev2SugCards = Array.from(doc.querySelectorAll("[data-review-suggestion-id]"));
      assert.equal(rev2SugCards.length, 1);
      assert.ok(!rev2SugCards[0]!.textContent?.includes("迟到回复"));

      const rawSendCountBeforeInsert = rawSendCalls.length;
      const insertBtn = doc.querySelector(
        "[data-review-insert-composer]",
      ) as HTMLButtonElement;
      assert.ok(insertBtn, "不针对任务书的建议必须提供「放进主对话输入框」按钮");
      await act(async () => insertBtn.click());
      await flush(2);

      assert.equal(prefillCalls.length, 1, "点击后应把建议文字放入主对话输入框");
      assert.equal(prefillCalls[0]!.tabId, "t-main");
      assert.ok(prefillCalls[0]!.text.includes("高电流密度欧姆降"));
      assert.equal(
        rawSendCalls.length,
        rawSendCountBeforeInsert,
        "放进主对话输入框绝不得自动发送消息",
      );

      // 关闭会审面板
      const closePanelBtn = Array.from(doc.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "关闭",
      ) as HTMLButtonElement;
      await act(async () => closePanelBtn.click());
      await flush(2);

      // =========================================================================
      // 场景 3：「协作」菜单次级入口「历史研讨记录」列出旧研讨并打开原 ConsultView
      // =========================================================================
      await act(async () => {
        (doc.querySelector("[data-desk-open-btn='1']") as HTMLButtonElement).click();
      });
      await flush(2);
      const consultHistoryBtn = doc.querySelector(
        "[data-collab-open-consult-history='1']",
      ) as HTMLButtonElement;
      assert.ok(consultHistoryBtn);
      assert.ok(consultHistoryBtn.textContent?.includes("历史研讨记录"));
      await act(async () => consultHistoryBtn.click());
      await flush(4);

      const legacyItemBtn = doc.querySelector(
        "[data-open-legacy-consult='consult-legacy-202611']",
      ) as HTMLButtonElement;
      assert.ok(legacyItemBtn, "历史研讨记录弹窗应列出本项目旧研讨");
      assert.ok(legacyItemBtn.textContent?.includes("碱性析氢工业电流密度测试时长口径"));

      await act(async () => legacyItemBtn.click());
      await flush(5);

      assert.equal(useAppStore.getState().page, "consult");
      assert.equal(useAppStore.getState().consultOpen?.id, "consult-legacy-202611");

      const consultSection = doc.querySelector("[data-t16b-consult-view='1']")!;
      assert.ok(consultSection, "点开旧研讨后应进入原 ConsultPage / ConsultView");
      assert.ok(
        consultSection.textContent?.includes("纳入标准设为 ≥100h"),
        "旧研讨记录结论应完整可读",
      );
      const carryBackBtn = Array.from(consultSection.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("带回商量"),
      ) as HTMLButtonElement | undefined;
      assert.ok(carryBackBtn, "原 ConsultView 中的「带回商量」动作照旧可用");
      await act(async () => carryBackBtn.click());
      await flush(2);
      assert.ok(
        useAppStore.getState().discussCarryReq?.text.includes("≥100h") ||
          prefillCalls.some((p) => p.text.includes("≥100h")),
        "点击「带回商量」应将结论带回主对话右栏任务书并预填商量输入框",
      );

      await act(async () => {
        useAppStore.setState({ page: "terminal", consultOpen: null });
        root.unmount();
      });
      await flush(2);
    });
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
