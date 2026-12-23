/**
 * R4 T16a 独立会审本体与统一送达验收测试
 * （对应 docs/design-research-main-chat.md §04 S06、§06 E、§09 T16、§11 A35）：
 * 1. 前后端共读夹具对账（tests/fixtures/independent-review-cases.json）：
 *    意见计数（去重、迟到、缺席、有限意见与禁声称共识）及跨会话唯一通道选择 100% 对齐。
 * 2. 「协作」菜单三个主动作收敛与项目隔离：
 *    主动作仅有「加入已有对话 / 邀请新模型 / 独立会审」，预设与常用桌位于次级入口；
 *    默认锚定当前主对话，候选只列本项目对话、不预勾其他项目；独立会审默认 1 主持 + 2 固定只读评审。
 * 3. A35 完整流程验收：
 *    - 首轮评审 A 在交意见前试图读 B 被拒，主持在首轮结束前试图转发同伴意见被拒，评审改档为可写被拒；
 *    - B 重复回信两次，只计首次正式意见（duplicateIgnoredCount = 1）；
 *    - 用户授权推进到汇总阶段后 A 才回复，标「迟到」（late），不计入本轮结论；
 *    - 再开一场：一位评审中途中断（带半截残留文字），另一位正常提交 → 中断者标「缺席」（absent）并丢弃半截文字，
 *      结果标「有限意见」、列出缺席者，界面与落盘记录均无「达成共识」，重开窗口仍可查看。
 * 4. 统一送达（单消息单通道、messageId 去重、失败不改道）：
 *    同一协作桌且同一项目的两段会话之间发一句，只走桌内通道投递 1 次（项目内传话 0 次，重复 messageId 不重投）；
 *    送达失败时界面明确显示「未送达」及原因，绝不自动改走项目内传话重发。
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import {
  clampIndependentReviewRounds,
  evaluateOpinionLedgerSummary,
  filterProjectCandidateTabs,
  MAX_INDEPENDENT_REVIEW_ROUNDS,
  sanitizeLimitedOpinionText,
  selectUnifiedDeliveryChannel,
  type IndependentReviewOutcomeDto,
  type IndependentReviewRecordDto,
  type UnifiedMessageRecordDto,
} from "../src/independent-review.ts";
import { computeSpaceLayout } from "../src/space-layout.ts";
import { readOptions } from "./select-menu.ts";

const TAURI_STUB = `
  export async function invoke(cmd, args = {}) {
    if (typeof globalThis.__t16aInvoke === "function") {
      const res = await globalThis.__t16aInvoke(cmd, args);
      if (res !== undefined) return res;
    }
    if (cmd === "home_dir") return "/Users/u";
    if (cmd === "cli_default_permission") return { tier: null };
    if (cmd === "combo_surface") return {};
    if (cmd === "git_status") return { isRepo: true, files: [] };
    if (cmd === "desk_sync_state") return { active: Boolean(args?.state?.active), paneBranches: {}, paneStats: {}, costUsd: null };
    if (/exist|list|files|refs|paths|search|inspect|discover|acceptances|preflight|updates/i.test(cmd)) return [];
    return null;
  }
  export function convertFileSrc(s) { return s; }
  export async function openPath() {}
  export async function openUrl() {}
  export async function revealItemInDir() {}
  export async function listen(event, handler) {
    if (typeof globalThis.__t16aListen === "function") {
      return globalThis.__t16aListen(event, handler);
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
      import { sanitizeDeskPaneIds } from "./src/collab-desk";
      import { computeSpaceLayout } from "./src/space-layout";
      import CollabMenuButton from "./src/components/CollabMenuButton";
      import { useCollabDesk } from "./src/components/useCollabDesk";

      export function IndependentReviewBench({
        initialTabs,
        initialActiveId,
        statuses,
        sessionByTab,
        onSendRawToTab,
        onInterruptTab,
        exposeRef,
      }) {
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
        const activeCwd = statuses[focusedId]?.cwd ?? focusedTab?.initialCwd ?? "~";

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
          onInterruptPane: (tid) => onInterruptTab?.(tid),
          addTab,
          setActiveId,
          setExtraPaneIds,
          setFocusedPaneId,
          setChatSurfaceForTabs: () => {},
          sendRawToTab: async (tid, text) => {
            if (onSendRawToTab) return await onSendRawToTab(tid, text);
            return null;
          },
          prefillToTab: () => {},
          toast: (msg, tone) => setToasts((prev) => [...prev, { msg, tone }]),
        });

        if (exposeRef) {
          exposeRef.current = {
            tabs,
            activeId,
            focusedId,
            visiblePaneIds,
            toasts,
            desk,
          };
        }

        return React.createElement(
          "div",
          { "data-bench-root": "1" },
          React.createElement(
            "header",
            { "data-bench-topbar": "1" },
            React.createElement(CollabMenuButton, {
              inCurrentScope: desk.inCurrentScope,
              visiblePaneCount: visiblePaneIds.length,
              memberCount: desk.memberPaneIds.length,
              maxVisiblePanes: computeSpaceLayout({
                viewportWidth: 1440,
                rightPaneOpen: false,
                memberCount: Math.max(1, desk.memberPaneIds.length),
              }).maxVisiblePanes,
              reviewRecordCount: desk.reviewRecordCount,
              activeReviewStageLabel: desk.activeReviewStageLabel,
              onOpenPrimaryAction: desk.openPrimaryActionModal,
              onOpenPresetsLauncher: () => setLauncherOpen(true),
              onOpenReviewPanel: desk.openReviewPanel,
              onExitDesk: desk.requestExitDesk,
            }),
          ),
          desk.barNode,
          desk.launcherNode,
          React.createElement(
            "div",
            { "data-bench-panes": "1" },
            visiblePaneIds.map((tid, idx) =>
              React.createElement(
                "div",
                { key: tid, "data-pane-col": tid },
                desk.inCurrentScope ? desk.renderPaneHead(tid, idx, tid === focusedId) : null,
              ),
            ),
          ),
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
      name: "t16a-ui-stubs",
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

/** 模拟与 Rust `desk_broker/review.rs` + `unified_delivery.rs` 行为一致的临时目录持久化后端桩 */
function createDiskBackedReviewAndDeliveryHarness(projectARoot: string) {
  const reviewsPath = join(projectARoot, ".ccode", "local", "independent-reviews.json");
  const deliveryMap = new Map<string, UnifiedMessageRecordDto>();
  const mailSentCalls: Array<{ toRun: string; text: string }> = [];
  let latestDeskSnapshot: any = null;
  let emitEventFn: ((event: string, payload: any) => void) | null = null;

  const readReviews = (): IndependentReviewRecordDto[] => {
    if (!existsSync(reviewsPath)) return [];
    const parsed = JSON.parse(readFileSync(reviewsPath, "utf8"));
    return Array.isArray(parsed.reviews) ? parsed.reviews : [];
  };

  const writeReviews = (reviews: IndependentReviewRecordDto[]) => {
    mkdirSync(join(projectARoot, ".ccode", "local"), { recursive: true });
    writeFileSync(reviewsPath, JSON.stringify({ reviews }, null, 2), "utf8");
  };

  const computeOutcome = (
    rec: IndependentReviewRecordDto,
    custom?: { consensus?: string[]; divergences?: string[]; summaryText?: string },
  ): IndependentReviewOutcomeDto => {
    const reviewers = rec.members.filter((m) => m.role === "reviewer");
    const submitted = rec.ledger.filter((e) => e.status === "submitted" && e.opinionText.trim());
    const absentReviewers = reviewers
      .filter((m) => {
        const entry = rec.ledger.find((e) => e.slotId === m.slotId);
        return !entry || entry.status !== "submitted";
      })
      .map((m) => {
        const entry = rec.ledger.find((e) => e.slotId === m.slotId);
        const reason =
          entry?.status === "absent"
            ? entry.absentReason || "会话中断"
            : entry?.status === "late"
              ? "迟到（未在首轮截止前提交，不计入本轮结论）"
              : "未提交正式意见";
        return { slotId: m.slotId, alias: m.alias, model: m.model, reason };
      });
    const isLimited = submitted.length < reviewers.length || reviewers.length < 2 || absentReviewers.length > 0;
    const clean = (s: string) => (isLimited ? sanitizeLimitedOpinionText(s) : s);
    const suggestions = submitted.map((e, i) => ({
      id: `${rec.reviewId}-sug-${i + 1}`,
      title: clean(e.opinionText.slice(0, 36)),
      detail: clean(e.opinionText),
      sourceReviewers: [e.alias],
      evidenceRefs: rec.sharedFiles.slice(0, 1),
    }));
    const rawSum =
      custom?.summaryText?.trim() ||
      (isLimited
        ? `有限意见：仅收到 ${submitted.length} 位评审有效意见，缺席者：${absentReviewers.map((a) => a.alias).join("、")}`
        : `已完成 ${submitted.length} 位评审独立盲审对照`);
    return {
      isLimitedOpinion: isLimited,
      canClaimConsensus: !isLimited && submitted.length >= 2,
      statusLabel: isLimited ? "有限意见" : "独立会审完成",
      absentReviewers,
      consensus: isLimited ? [] : (custom?.consensus ?? ["两位评审均支持核心纳入边界"]),
      divergences: (custom?.divergences ?? []).map(clean),
      evidences: submitted.map((e) => ({
        reviewerAlias: e.alias,
        file: rec.sharedFiles[0] ?? "TASK.md",
        location: "第 14 行",
        excerpt: clean(e.opinionText.slice(0, 80)),
      })),
      suggestions,
      summaryText: clean(rawSum),
      generatedAt: new Date().toISOString(),
    };
  };

  const checkPeerReadAllowed = (callerTabId: string, targetTabId: string) => {
    const reviews = readReviews();
    const active = reviews.find(
      (r) =>
        r.stage === "round1_blind" &&
        r.members.some((m) => m.tabId === callerTabId) &&
        r.members.some((m) => m.tabId === targetTabId),
    );
    if (active && callerTabId !== targetTabId) {
      throw new Error("独立会审首轮隔离屏障：用户点击授权进入质疑或汇总阶段前，任何人不得查看其他席位的首轮意见");
    }
    return { ok: true };
  };

  const invokeHandler = async (cmd: string, args: any = {}) => {
    if (cmd === "list_dir") {
      const p = String(args.path ?? "");
      if (p.replace(/\\/g, "/") === projectARoot.replace(/\\/g, "/")) {
        return [
          { name: "TASK.md", path: join(projectARoot, "TASK.md"), isDir: false },
          { name: "papers", path: join(projectARoot, "papers"), isDir: true },
        ];
      }
      if (p.endsWith("papers")) {
        return [
          { name: "screening.md", path: join(projectARoot, "papers", "screening.md"), isDir: false },
          { name: "included.md", path: join(projectARoot, "papers", "included.md"), isDir: false },
        ];
      }
      return [];
    }

    if (cmd === "desk_sync_state") {
      latestDeskSnapshot = args.state;
      return { active: Boolean(args?.state?.active), paneBranches: {}, paneStats: {}, costUsd: 0.18 };
    }

    if (cmd === "desk_adjudicate_tier_change") {
      const req = args.req;
      const reviews = readReviews();
      const isLockedReviewer = reviews.some((r) =>
        r.members.some((m) => m.role === "reviewer" && m.tabId === req.tabId),
      );
      if (isLockedReviewer && req.requestedTier !== "discuss") {
        return {
          accepted: false,
          requested: req.requestedTier,
          approved: null,
          effective: "discuss",
          rejectionReason: "独立会审的评审席固定为只读权限，禁止改为可写",
          cacheImpact: "partial",
          cacheNote: "",
          newGrantRevision: req.expectedGrantRevision,
        };
      }
      return {
        accepted: true,
        requested: req.requestedTier,
        approved: req.requestedTier,
        effective: req.requestedTier,
        rejectionReason: null,
        cacheImpact: "none",
        cacheNote: "",
        newGrantRevision: req.expectedGrantRevision + 1,
      };
    }

    if (cmd === "independent_review_create") {
      const input = args.input;
      for (const m of input.members) {
        if (m.role === "reviewer" && m.permission && m.permission !== "discuss") {
          throw new Error("评审席权限固定为只读（discuss）");
        }
      }
      const reviews = readReviews();
      const revId = `rev-test-${reviews.length + 1}`;
      const reviewers = input.members.filter((m: any) => m.role === "reviewer");
      const vendors = new Set(reviewers.map((r: any) => String(r.agentId).toLowerCase()));
      const now = new Date().toISOString();
      const rec: IndependentReviewRecordDto = {
        reviewId: revId,
        deskId: input.deskId || `desk-${revId}`,
        projectRoot: input.projectRoot,
        question: input.question,
        sharedFiles: input.sharedFiles ?? [],
        maxRounds: clampIndependentReviewRounds(input.maxRounds ?? 6),
        budgetUsd: input.budgetUsd ?? null,
        stage: "round1_blind",
        opinionPolicy: "first_valid_wins",
        singleVendorWarning: vendors.size < 2,
        members: input.members.map((m: any) => ({
          ...m,
          permission: m.role === "reviewer" ? "discuss" : (m.permission || "ask"),
          readonlyLocked: m.role === "reviewer",
        })),
        ledger: reviewers.map((r: any) => ({
          slotId: r.slotId,
          tabId: r.tabId,
          runId: r.runId ?? null,
          alias: r.alias,
          agentId: r.agentId,
          model: r.model ?? "",
          round: 1,
          status: "pending",
          opinionText: "",
          lateText: null,
          absentReason: null,
          submittedAt: null,
          duplicateIgnoredCount: 0,
        })),
        outcome: null,
        createdAt: now,
        updatedAt: now,
      };
      reviews.unshift(rec);
      writeReviews(reviews);
      return rec;
    }

    if (cmd === "independent_review_list") {
      return readReviews();
    }

    if (cmd === "independent_review_check_forward") {
      const reviews = readReviews();
      const active = reviews.find(
        (r) =>
          r.stage === "round1_blind" &&
          (r.deskId === args.deskId ||
            r.members.some((m) => m.tabId === args.targetTabId || m.tabId === args.fromTabId)),
      );
      if (active) {
        throw new Error(
          "独立会审首轮隔离屏障：首轮盲审结束并由用户点击授权前，主持不得把一位评审的意见转发给另一位",
        );
      }
      return null;
    }

    if (cmd === "independent_review_record_submission") {
      const input = args.input;
      const reviews = readReviews();
      const rec = reviews.find((r) => r.reviewId === input.reviewId);
      assert.ok(rec, `未找到会审记录 ${input.reviewId}`);
      const entry = rec.ledger.find(
        (e) =>
          (input.slotId && e.slotId === input.slotId) ||
          (input.tabId && e.tabId === input.tabId),
      );
      assert.ok(entry, "未找到对应评审台账席位");

      let verdict = "accepted";
      if (input.kind === "interrupted" || input.kind === "timeout" || input.kind === "failed") {
        if (entry.status !== "submitted") {
          entry.status = "absent";
          entry.opinionText = "";
          entry.absentReason = input.reason || "会话中断";
          verdict = "marked_absent";
        } else {
          verdict = "duplicate_ignored";
        }
      } else if (input.kind === "reply") {
        if (entry.status === "submitted") {
          entry.duplicateIgnoredCount += 1;
          verdict = "duplicate_ignored";
        } else if (entry.status === "absent") {
          entry.lateText = input.text ?? "";
          verdict = "marked_absent";
        } else if (rec.stage !== "round1_blind") {
          entry.status = "late";
          entry.opinionText = "";
          entry.lateText = input.text ?? "";
          verdict = "marked_late";
        } else {
          entry.status = "submitted";
          entry.opinionText = (input.text ?? "").trim();
          entry.submittedAt = new Date().toISOString();
          verdict = "accepted";
        }
      }
      rec.updatedAt = new Date().toISOString();
      if (rec.stage === "synthesizing" || rec.stage === "completed" || rec.outcome) {
        rec.outcome = computeOutcome(rec);
      }
      writeReviews(reviews);
      return { verdict, record: rec };
    }

    if (cmd === "independent_review_advance_stage") {
      const reviews = readReviews();
      const rec = reviews.find((r) => r.reviewId === args.reviewId)!;
      rec.stage = args.nextStage;
      if (args.nextStage === "completed") {
        for (const e of rec.ledger) {
          if (e.status === "pending") {
            e.status = "absent";
            e.opinionText = "";
            e.absentReason = "会审结束前未提交";
          }
        }
      }
      if (args.nextStage === "synthesizing" || args.nextStage === "completed") {
        rec.outcome = computeOutcome(rec);
      }
      rec.updatedAt = new Date().toISOString();
      writeReviews(reviews);
      return rec;
    }

    if (cmd === "independent_review_save_outcome") {
      const reviews = readReviews();
      const rec = reviews.find((r) => r.reviewId === args.reviewId)!;
      if (args.markCompleted) {
        rec.stage = "completed";
        for (const e of rec.ledger) {
          if (e.status === "pending") {
            e.status = "absent";
            e.opinionText = "";
            e.absentReason = "会审结束前未提交";
          }
        }
      }
      rec.outcome = computeOutcome(rec, args.outcome);
      rec.updatedAt = new Date().toISOString();
      writeReviews(reviews);
      return rec;
    }

    if (cmd === "mail_send") {
      mailSentCalls.push({ toRun: args.toRun, text: args.text });
      return `mail-${mailSentCalls.length}`;
    }

    if (cmd === "unified_delivery_send") {
      const input = args.input;
      const existing = deliveryMap.get(input.messageId);
      if (existing) {
        return { duplicateIgnored: true, record: existing };
      }
      const deskActive = Boolean(latestDeskSnapshot?.active || input.deskActiveHint);
      const memberTabs: string[] = [
        ...(latestDeskSnapshot?.panes?.map((p: any) => p.tabId) ?? []),
        ...(input.deskMemberTabIdsHint ?? []),
      ];
      const memberRuns: string[] = [
        ...(latestDeskSnapshot?.panes?.map((p: any) => p.runId).filter(Boolean) ?? []),
        ...(input.deskMemberRunIdsHint ?? []),
      ];
      const channel = selectUnifiedDeliveryChannel({
        deskActive,
        deskMemberTabIds: memberTabs,
        deskMemberRunIds: memberRuns,
        senderTabId: input.fromTabId,
        senderRunId: input.fromRunId,
        recipientTabId: input.toTabId,
        recipientRunId: input.toRunId,
        sameProject: Boolean(input.sameProject ?? input.projectRoot),
      });
      const now = new Date().toISOString();
      if (!channel) {
        const failedRec: UnifiedMessageRecordDto = {
          messageId: input.messageId,
          projectRoot: input.projectRoot ?? null,
          deskId: input.deskIdHint ?? null,
          fromSession: input.fromTabId || input.fromRunId || "you",
          fromTabId: input.fromTabId ?? null,
          fromRunId: input.fromRunId ?? null,
          fromLabel: input.fromLabel || "发送方",
          toSession: input.toTabId || input.toRunId || "",
          toTabId: input.toTabId ?? null,
          toRunId: input.toRunId ?? null,
          toLabel: input.toLabel || "接收方",
          channel: "none",
          status: "undelivered",
          failureReason: "无可用通道",
          textPreview: String(input.text).slice(0, 120),
          createdAt: now,
          updatedAt: now,
        };
        deliveryMap.set(input.messageId, failedRec);
        return { duplicateIgnored: false, record: failedRec };
      }

      const rec: UnifiedMessageRecordDto = {
        messageId: input.messageId,
        projectRoot: input.projectRoot ?? null,
        deskId: latestDeskSnapshot?.deskId ?? input.deskIdHint ?? null,
        fromSession: input.fromTabId || input.fromRunId || "you",
        fromTabId: input.fromTabId ?? null,
        fromRunId: input.fromRunId ?? null,
        fromLabel: input.fromLabel || "主对话",
        toSession: input.toTabId || input.toRunId || "",
        toTabId: input.toTabId ?? null,
        toRunId: input.toRunId ?? null,
        toLabel: input.toLabel || "目标会话",
        channel,
        status: channel === "desk" ? "delivered" : "pending_approval",
        failureReason: null,
        textPreview: String(input.text).slice(0, 120),
        createdAt: now,
        updatedAt: now,
      };
      deliveryMap.set(input.messageId, rec);

      if (channel === "desk") {
        emitEventFn?.("desk:deliver", {
          deliveryId: input.messageId,
          messageId: input.messageId,
          deskId: rec.deskId || "desk-live",
          fromTabId: input.fromTabId,
          fromAlias: rec.fromLabel,
          targetTabId: input.toTabId,
          targetAlias: rec.toLabel,
          message: input.text,
          roundNumber: 1,
          maxRounds: 20,
          wait: false,
          notifyOnFinish: true,
        });
      } else {
        mailSentCalls.push({ toRun: input.toRunId, text: input.text });
      }
      return { duplicateIgnored: false, record: rec };
    }

    if (cmd === "unified_delivery_mark_outcome") {
      const prev = deliveryMap.get(args.messageId) ?? args.fallbackMeta;
      const updated: UnifiedMessageRecordDto = {
        ...prev,
        messageId: args.messageId,
        status: args.status,
        failureReason: args.reason ?? null,
        updatedAt: new Date().toISOString(),
      };
      deliveryMap.set(args.messageId, updated);
      return updated;
    }

    if (cmd === "unified_delivery_withdraw") {
      const prev = deliveryMap.get(args.messageId);
      assert.ok(prev, "未找到待撤回消息");
      const updated: UnifiedMessageRecordDto = {
        ...prev,
        status: "withdrawn",
        updatedAt: new Date().toISOString(),
      };
      deliveryMap.set(args.messageId, updated);
      return updated;
    }

    if (cmd === "unified_delivery_list") {
      return [...deliveryMap.values()];
    }

    if (cmd === "consult_list") {
      return [
        {
          id: "consult-legacy-01",
          topic: "旧研讨历史议题：析氧反应速率控制步",
          stage: "concluded",
          createdAt: "2026-12-01T08:00:00Z",
        },
      ];
    }

    return undefined;
  };

  return {
    reviewsPath,
    readReviews,
    mailSentCalls,
    deliveryMap,
    checkPeerReadAllowed,
    setEmitter: (fn: ((event: string, payload: any) => void) | null) => {
      emitEventFn = fn;
    },
    invokeHandler,
  };
}

async function withTestDom(
  invokeFn: (cmd: string, args?: any) => Promise<any>,
  run: (ctx: {
    w: Window & typeof globalThis;
    doc: Document;
    rootEl: HTMLElement;
    mod: Record<string, any>;
    emitTauriEvent: (event: string, payload: any) => void;
    flush: (cycles?: number) => Promise<void>;
  }) => Promise<void>,
) {
  const dom = new JSDOM('<div id="root"></div>', {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const listeners = new Map<string, Set<(e: { payload: any }) => void>>();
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
    __t16aInvoke: invokeFn,
    __t16aListen: async (event: string, handler: (e: { payload: any }) => void) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(handler);
      return () => set?.delete(handler);
    },
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  const mod = loadBundle();
  const rootEl = dom.window.document.getElementById("root")!;
  const emitTauriEvent = (event: string, payload: any) => {
    for (const h of listeners.get(event) ?? []) {
      h({ payload });
    }
  };
  const flush = async (cycles = 3) => {
    for (let i = 0; i < cycles; i += 1) {
      await mod.act(async () => {
        await new Promise((r) => setTimeout(r, 5));
      });
    }
  };

  try {
    await run({
      w: dom.window as unknown as Window & typeof globalThis,
      doc: dom.window.document,
      rootEl,
      mod,
      emitTauriEvent,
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

function setInputValue(
  w: Window & typeof globalThis,
  el: HTMLInputElement | HTMLTextAreaElement,
  val: string,
) {
  const proto =
    el instanceof w.HTMLTextAreaElement
      ? w.HTMLTextAreaElement.prototype
      : w.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, val);
  el.dispatchEvent(new w.Event("input", { bubbles: true }));
  el.dispatchEvent(new w.Event("change", { bubbles: true }));
}

test("前后端共读夹具对账：意见台账（去重、迟到、缺席、有限意见）与唯一通道选择完全对齐", () => {
  const fixture = JSON.parse(
    readFileSync("tests/fixtures/independent-review-cases.json", "utf8"),
  );
  assert.equal(fixture.maxReviewRounds, MAX_INDEPENDENT_REVIEW_ROUNDS);

  for (const c of fixture.opinionLedgerCases) {
    let stage = "round1_blind";
    const ledger = c.reviewerSlots.map((s: any) => ({
      slotId: s.slotId,
      status: "pending",
      opinionText: "",
      absentReason: null as string | null,
      duplicateIgnoredCount: 0,
    }));

    for (const ev of c.events) {
      stage = ev.stage;
      const entry = ledger.find((e: any) => e.slotId === ev.slotId)!;
      if (ev.kind === "interrupted" || ev.kind === "timeout" || ev.kind === "failed") {
        if (entry.status !== "submitted") {
          entry.status = "absent";
          entry.opinionText = "";
          entry.absentReason = ev.reason ?? "会话中断";
        }
      } else if (ev.kind === "reply") {
        if (entry.status === "submitted") {
          entry.duplicateIgnoredCount += 1;
        } else if (entry.status !== "absent") {
          if (stage !== "round1_blind") {
            entry.status = "late";
            entry.opinionText = "";
          } else {
            entry.status = "submitted";
            entry.opinionText = ev.text;
          }
        }
      }
    }
    stage = c.advanceTo;
    if (stage === "completed") {
      for (const e of ledger) {
        if (e.status === "pending") e.status = "absent";
      }
    }

    const summary = evaluateOpinionLedgerSummary({
      reviewerSlots: c.reviewerSlots,
      ledger,
      rawSummaryDraft: c.rawSummaryDraft,
    });
    assert.equal(summary.submittedCount, c.expected.submittedCount, c.id);
    assert.equal(summary.isLimitedOpinion, c.expected.isLimitedOpinion, c.id);
    assert.equal(summary.canClaimConsensus, c.expected.canClaimConsensus, c.id);
    assert.equal(summary.statusLabel, c.expected.statusLabel, c.id);
    assert.deepEqual(summary.absentAliases, c.expected.absentAliases, c.id);
    if (c.expected.summaryMustNotContainConsensus) {
      assert.ok(!summary.safeSummaryText.includes("达成共识"), `${c.id}: ${summary.safeSummaryText}`);
    }
  }

  for (const ch of fixture.unifiedChannelCases) {
    const actual = selectUnifiedDeliveryChannel({
      deskActive: ch.deskActive,
      deskMemberTabIds: ch.deskMemberTabIds,
      deskMemberRunIds: ch.deskMemberRunIds,
      senderTabId: ch.senderTabId,
      senderRunId: ch.senderRunId,
      recipientTabId: ch.recipientTabId,
      recipientRunId: ch.recipientRunId,
      sameProject: ch.sameProject,
    });
    assert.equal(actual, ch.expectedChannel, ch.id);
  }

  // 验证项目候选过滤：锚定当前主对话，只列本项目对话，剔除其他项目
  const candidates = filterProjectCandidateTabs(
    [
      { id: "t-b1", title: "其他项目对话", cwd: "/work/proj-b" },
      { id: "t-a2", title: "本项目文献检索", cwd: "/work/proj-a/worktrees/lit-search" },
      { id: "t-a1", title: "本项目主对话", cwd: "/work/proj-a" },
    ],
    "/work/proj-a",
    "t-a1",
    false,
  );
  assert.deepEqual(
    candidates.map((t) => t.id),
    ["t-a1", "t-a2"],
  );
  assert.ok(computeSpaceLayout({ viewportWidth: 1440, rightPaneOpen: false, memberCount: 3 }).maxVisiblePanes === 3);
});

test("A35 与统一送达 UI 完整验收：协作菜单三主动作、盲审隔离、重复回信去重、迟到、中断缺席与有限意见禁声称共识、单通道一次送达与失败不改道", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "mesa-t16a-ui-"));
  const projA = join(sandbox, "alkaline-her-review");
  const projB = join(sandbox, "other-fund-project");
  mkdirSync(join(projA, "papers"), { recursive: true });
  mkdirSync(projB, { recursive: true });
  writeFileSync(join(projA, "TASK.md"), "# 综述任务书\n第 14 行：工业电流密度稳定性范围\n", "utf8");
  writeFileSync(join(projA, "papers", "screening.md"), "# 筛选报告\n", "utf8");

  const harness = createDiskBackedReviewAndDeliveryHarness(projA);

  try {
    await withTestDom(harness.invokeHandler, async ({ w, doc, rootEl, mod, emitTauriEvent, flush }) => {
      harness.setEmitter(emitTauriEvent);
      const { createElement, act, createRoot, useAppStore, IndependentReviewBench } = mod;

      useAppStore.setState({
        projectPaths: [projA, projB],
        profiles: [
          { id: "p-agy", agent: "agy", name: "Antigravity", models: ["gemini-3.1-pro"], slotMissing: false },
          { id: "p-cl", agent: "claude-code", name: "Claude", models: ["claude-opus-4-6"], slotMissing: false },
          { id: "p-cx", agent: "codex", name: "Codex", models: ["gpt-5.4"], slotMissing: false },
        ],
      });

      const initialTabs = [
        { id: "t-main", initialCwd: projA, initialAgentId: "agy", initialTitle: "主对话", permission: "write_tree" },
        { id: "t-step", initialCwd: projA, initialAgentId: "claude-code", initialTitle: "机理讨论", permission: "discuss" },
        { id: "t-proj-b", initialCwd: projB, initialAgentId: "codex", initialTitle: "基金本子对话", permission: "write_tree" },
      ];

      let statuses: Record<string, any> = {
        "t-main": { cwd: projA, title: "主对话", agentId: "agy", running: true, runId: "run-main" },
        "t-step": { cwd: projA, title: "机理讨论", agentId: "claude-code", running: true, runId: "run-step" },
        "t-proj-b": { cwd: projB, title: "基金本子对话", agentId: "codex", running: true, runId: "run-proj-b" },
      };
      let sessionByTab: Record<string, any> = {
        "t-main": { agentId: "agy", conv: [] },
        "t-step": { agentId: "claude-code", conv: [] },
        "t-proj-b": { agentId: "codex", conv: [] },
      };

      const rawSendCalls: Array<{ tabId: string; text: string }> = [];
      let failNextRawSendReason: string | null = null;
      const interruptedTabs: string[] = [];
      const benchRef: { current: any } = { current: null };

      const root = createRoot(rootEl);
      const rerender = () =>
        root.render(
          createElement(IndependentReviewBench, {
            initialTabs,
            initialActiveId: "t-main",
            statuses,
            sessionByTab,
            onSendRawToTab: async (tabId: string, text: string) => {
              if (failNextRawSendReason) {
                const err = failNextRawSendReason;
                failNextRawSendReason = null;
                return err;
              }
              rawSendCalls.push({ tabId, text });
              return null;
            },
            onInterruptTab: (tabId: string) => interruptedTabs.push(tabId),
            exposeRef: benchRef,
          }),
        );

      await act(async () => rerender());
      await flush();

      // 1. 打开顶栏「协作」菜单：验证只有三个主动作，且次级保留「预设与常用桌…」
      await act(async () => {
        (doc.querySelector("[data-desk-open-btn='1']") as HTMLButtonElement).click();
      });
      const menu = doc.querySelector("[data-collab-menu='1']")!;
      assert.ok(menu, "应展开协作下拉菜单");
      const primaryItems = Array.from(
        menu.querySelectorAll("[data-collab-primary-actions='1'] [role='menuitem']"),
      );
      assert.equal(primaryItems.length, 3, "协作菜单主动作必须严格为 3 项");
      assert.ok(primaryItems[0]!.textContent?.includes("加入已有对话"));
      assert.ok(primaryItems[1]!.textContent?.includes("邀请新模型"));
      assert.ok(primaryItems[2]!.textContent?.includes("独立会审"));
      assert.ok(
        menu.querySelector("[data-collab-secondary='1'] [data-collab-open-presets='1']"),
        "次级位置必须保留预设与常用桌入口",
      );

      // 2. 点「加入已有对话」：验证只列项目 A 的两段对话，绝不列项目 B
      await act(async () => {
        (menu.querySelector("[data-collab-action='join-existing']") as HTMLButtonElement).click();
      });
      await flush();
      const candidateButtons = Array.from(
        doc.querySelectorAll("[data-collab-candidate-tab]"),
      ) as HTMLButtonElement[];
      assert.deepEqual(
        candidateButtons.map((b) => b.getAttribute("data-collab-candidate-tab")),
        ["t-main", "t-step"],
        "只列本项目对话，项目 B 的 t-proj-b 不得出现或预勾",
      );

      // 3. 切到「独立会审」主动作：验证默认主持为当前主对话、两位评审固定只读、共享文件可勾选
      await act(async () => {
        (doc.querySelector("[data-collab-tab='independent-review']") as HTMLButtonElement).click();
      });
      await flush();
      const hostSelect = doc.querySelector("[data-review-host-select='1']") as HTMLButtonElement;
      assert.equal(hostSelect.value, "t-main", "默认主持必须锚定当前主对话");
      assert.deepEqual(
        (await readOptions(act, hostSelect)).map((o) => o.value),
        ["t-main", "t-step"],
        "主持下拉框只列本项目对话",
      );
      assert.ok(
        doc.querySelector("[data-review-readonly-lock='A']")?.textContent?.includes("固定只读"),
      );
      assert.ok(
        doc.querySelector("[data-review-readonly-lock='B']")?.textContent?.includes("固定只读"),
      );
      const maxRoundsInput = doc.querySelector("[data-review-max-rounds='1']") as HTMLInputElement;
      assert.equal(maxRoundsInput.max, "20", "受 20 轮上限约束");

      // 填写会审问题并启动第一场独立会审
      const qInput = doc.querySelector("[data-review-question-input='1']") as HTMLTextAreaElement;
      await act(async () => {
        setInputValue(w, qInput, "独立评估碱性电解水非贵金属催化剂的工业电流密度长期稳定性纳入标准");
      });
      await act(async () => {
        (doc.querySelector("[data-collab-modal-submit='1']") as HTMLButtonElement).click();
      });
      await flush(4);

      // 断言新建了两位固定只读评审标签（tab-gen-4 = 评审 A，tab-gen-5 = 评审 B），并各自收到首轮盲审提示词
      const tabRevA = "tab-gen-4";
      const tabRevB = "tab-gen-5";
      const createdTabs = benchRef.current.tabs.filter((t: any) => t.id === tabRevA || t.id === tabRevB);
      assert.equal(createdTabs.length, 2);
      assert.ok(createdTabs.every((t: any) => t.permission === "discuss" && t.readonly === true));
      assert.deepEqual(benchRef.current.desk.memberPaneIds, ["t-main", tabRevA, tabRevB]);
      const rev1 = benchRef.current.desk.activeReview as IndependentReviewRecordDto;
      assert.ok(rev1 && rev1.reviewId.startsWith("rev-"), "每场会审必须有独立 reviewId");
      assert.notEqual(rev1.reviewId, rev1.deskId, "不再拿 deskId 当盲审轮次 id");
      assert.equal(rawSendCalls.filter((c) => c.tabId === tabRevA || c.tabId === tabRevB).length, 2);

      // 补齐新标签状态与会话映射
      statuses = {
        ...statuses,
        [tabRevA]: { cwd: projA, title: "评审 A", agentId: "claude-code", running: true, runId: "run-rev-a" },
        [tabRevB]: { cwd: projA, title: "评审 B", agentId: "codex", running: true, runId: "run-rev-b" },
      };
      sessionByTab = {
        ...sessionByTab,
        [tabRevA]: { agentId: "claude-code", conv: [] },
        [tabRevB]: { agentId: "codex", conv: [] },
      };
      await act(async () => rerender());
      await flush();

      // ===== A35-1：首轮隔离校验 =====
      // 评审 A 在交意见前试图读 B → 被后端屏障拒绝
      assert.throws(
        () => harness.checkPeerReadAllowed(tabRevA, tabRevB),
        /首轮隔离屏障/,
        "首轮评审 A 在交意见前试图读 B 必须被拒",
      );

      // 尝试将评审 A 权限档升级为可写 auto → 被后端拒绝，保持只读
      const tierAccepted = await benchRef.current.desk.adjudicatePaneTierChange(tabRevA, "auto");
      assert.equal(tierAccepted, false, "评审改档为可写必须被拒");

      // 评审 B 完成第一次首轮回复
      const makeAssistantMsg = (id: string, text: string) => ({
        id,
        role: "assistant",
        blocks: [{ kind: "text", text }],
      });
      sessionByTab = {
        ...sessionByTab,
        [tabRevB]: {
          agentId: "codex",
          conv: [
            makeAssistantMsg(
              "m-b1",
              "评审 B 首次正式意见：必须限定电流密度 >= 500 mA/cm2 且时长 >= 500h（TASK.md:14）。",
            ),
          ],
        },
      };
      await act(async () => rerender());
      await flush(4);

      // 主持试图在首轮结束前将 B 的意见手动转发给 A → 被后端首轮隔离屏障拦截
      await assert.rejects(
        () =>
          harness.invokeHandler("independent_review_check_forward", {
            deskId: rev1.deskId,
            fromTabId: tabRevB,
            targetTabId: tabRevA,
            message: "转发评审 B 意见",
          }),
        /首轮隔离屏障/,
      );

      // ===== A35-2：评审 B 重复回信两次，只计一次 =====
      sessionByTab = {
        ...sessionByTab,
        [tabRevB]: {
          agentId: "codex",
          conv: [
            ...sessionByTab[tabRevB].conv,
            makeAssistantMsg("m-b2", "评审 B 第二次重复回信：试图覆盖或刷第二条意见。"),
          ],
        },
      };
      await act(async () => rerender());
      await flush(4);

      // 点击协作桌顶条上的独立会审胶囊打开台账面板
      const barReviewPill = doc.querySelector(
        `[data-desk-active-review='${rev1.reviewId}']`,
      ) as HTMLButtonElement;
      assert.ok(barReviewPill, "协作桌顶条应展示权威独立会审状态胶囊");
      assert.ok(barReviewPill.textContent?.includes("1/2"), "B 重复回信两次后有效意见仍只计 1/2");
      await act(async () => barReviewPill.click());
      await flush();

      const panel1 = doc.querySelector(`[data-independent-review-panel='${rev1.reviewId}']`)!;
      assert.ok(panel1);
      assert.ok(
        panel1.querySelector("[data-review-dup-badge='reviewer_b']")?.textContent?.includes("只计 1 次"),
        "台账面板应明确标注重复回信已忽略、只计 1 次",
      );
      assert.ok(
        !panel1.textContent?.includes("必须限定电流密度 >= 500"),
        "首轮用户点击授权前界面必须遮蔽意见正文防泄露",
      );

      // ===== A35-3：用户推进到汇总后，评审 A 才回复 → 标「迟到」，不进本轮结论 =====
      await act(async () => {
        (doc.querySelector("[data-review-advance='synthesizing']") as HTMLButtonElement).click();
      });
      await flush(3);

      // 此时评审 A 姗姗来迟发回回复
      sessionByTab = {
        ...sessionByTab,
        [tabRevA]: {
          agentId: "claude-code",
          conv: [makeAssistantMsg("m-a-late", "评审 A 迟到的回复：建议把质子交换膜电解水也纳入。")],
        },
      };
      await act(async () => rerender());
      await flush(4);

      const slotANode = doc.querySelector("[data-review-ledger-slot='reviewer_a']")!;
      assert.equal(slotANode.getAttribute("data-review-ledger-status"), "late", "汇总后到达必须标为 late");
      assert.ok(slotANode.textContent?.includes("迟到"));

      const outcomeNode1 = doc.querySelector("[data-independent-review-outcome='1']")!;
      assert.ok(outcomeNode1.querySelector("[data-review-limited-badge='1']"), "仅一方按时交卷必须标有限意见");
      assert.ok(
        outcomeNode1.querySelector("[data-review-absent-list='1']")?.textContent?.includes("评审 A"),
        "结果卡必须列出未计入/缺席的评审 A",
      );
      assert.ok(
        !outcomeNode1.textContent?.includes("质子交换膜电解水"),
        "迟到回复不得混入本轮结论与修改建议",
      );
      assert.ok(!outcomeNode1.textContent?.includes("达成共识"), "有限意见结果卡绝不得出现达成共识");

      // 关闭台账面板
      await act(async () => {
        Array.from(doc.querySelectorAll("button"))
          .find((b) => b.textContent?.trim() === "关闭")!
          .click();
      });
      await flush();

      // ===== 统一送达验证：同一协作桌且同一项目的两段对话发一句 → 只走桌内投递 1 次，失败显示「未送达」且不改道 =====
      rawSendCalls.length = 0;
      harness.mailSentCalls.length = 0;

      const umsg1 = await benchRef.current.desk.sendUnifiedMessage({
        messageId: "umsg-once-001",
        projectRoot: projA,
        fromTabId: "t-main",
        fromRunId: "run-main",
        fromLabel: "主对话",
        toTabId: tabRevB,
        toRunId: "run-rev-b",
        toLabel: "评审 B",
        text: "请补充说明 500h 门槛在近期文献中的样本覆盖率。",
        sameProject: true,
      });
      // 模拟同一 messageId 重复请求 + 重复收到 desk:deliver 事件
      const umsg1Dup = await benchRef.current.desk.sendUnifiedMessage({
        messageId: "umsg-once-001",
        projectRoot: projA,
        fromTabId: "t-main",
        fromRunId: "run-main",
        fromLabel: "主对话",
        toTabId: tabRevB,
        toRunId: "run-rev-b",
        toLabel: "评审 B",
        text: "重复投递测试",
        sameProject: true,
      });
      emitTauriEvent("desk:deliver", {
        deliveryId: "umsg-once-001",
        messageId: "umsg-once-001",
        deskId: rev1.deskId,
        fromTabId: "t-main",
        fromAlias: "主对话",
        targetTabId: tabRevB,
        targetAlias: "评审 B",
        message: "重复事件测试",
        roundNumber: 2,
        maxRounds: 20,
        wait: false,
      });
      await flush(3);

      assert.equal(umsg1.record.channel, "desk", "同桌且同项目必须唯一选定 desk 通道");
      assert.equal(umsg1Dup.duplicateIgnored, true, "重复 messageId 必须被后端去重");
      assert.equal(
        rawSendCalls.filter((c) => c.tabId === tabRevB).length,
        1,
        "目标会话必须只收到 1 次投递",
      );
      assert.equal(harness.mailSentCalls.length, 0, "绝不得同时往项目内传话再送一次");

      // 模拟下一次桌内送达失败 → 明确显示「未送达」及原因，且不改道走 project_mail
      failNextRawSendReason = "评审会话连接已断开";
      await benchRef.current.desk.sendUnifiedMessage({
        messageId: "umsg-fail-002",
        projectRoot: projA,
        fromTabId: "t-main",
        fromRunId: "run-main",
        fromLabel: "主对话",
        toTabId: tabRevB,
        toRunId: "run-rev-b",
        toLabel: "评审 B",
        text: "这条消息会触发投递失败",
        sameProject: true,
      });
      await flush(4);

      const undeliveredBanner = doc.querySelector("[data-unified-undelivered-banner='1']")!;
      assert.ok(undeliveredBanner, "送达失败必须在界面上明确展示未送达横幅");
      assert.ok(undeliveredBanner.textContent?.includes("未送达"));
      assert.ok(undeliveredBanner.textContent?.includes("评审会话连接已断开"));
      assert.equal(harness.mailSentCalls.length, 0, "送达失败绝不得自动改道走项目内传话重发");

      // ===== A35-4：再做一场独立会审 → 一位评审中断（带半截残留），另一位正常交 → 标「有限意见」、列缺席者、无「达成共识」 =====
      await act(async () => {
        (doc.querySelector("[data-desk-open-btn='1']") as HTMLButtonElement).click();
      });
      await act(async () => {
        (doc.querySelector("[data-collab-action='independent-review']") as HTMLButtonElement).click();
      });
      await flush();

      const qInput2 = doc.querySelector("[data-review-question-input='1']") as HTMLTextAreaElement;
      await act(async () => {
        setInputValue(w, qInput2, "第二场会审：核查析氢过电位与法拉第效率报告完整性门槛");
      });
      await act(async () => {
        (doc.querySelector("[data-collab-modal-submit='1']") as HTMLButtonElement).click();
      });
      await flush(4);

      const tab2A = "tab-gen-6";
      const tab2B = "tab-gen-7";
      const rev2 = benchRef.current.desk.activeReview as IndependentReviewRecordDto;
      assert.notEqual(rev2.reviewId, rev1.reviewId, "第二场会审必须拥有全新独立 reviewId");

      // 评审 2A 正在输出半截残留文字时被中断（模拟 turn.status = cancelled 及点击停止任务）
      statuses = {
        ...statuses,
        [tab2A]: { cwd: projA, title: "评审 A", agentId: "claude-code", running: true, attention: "working", runId: "run-2a" },
        [tab2B]: { cwd: projA, title: "评审 B", agentId: "codex", running: true, runId: "run-2b" },
      };
      sessionByTab = {
        ...sessionByTab,
        [tab2A]: {
          agentId: "claude-code",
          pendingReply: true,
          channel: { kind: "claude-native", turn: { status: "running" } },
          conv: [makeAssistantMsg("m-half", "半截未完成的残留输出不应被当成正式意见")],
        },
        [tab2B]: { agentId: "codex", conv: [] },
      };
      await act(async () => rerender());
      await flush(2);

      // 中断评审 2A，同时评审 2B 正常提交完整意见
      await act(async () => {
        benchRef.current.desk.interruptPane(tab2A);
      });
      statuses = {
        ...statuses,
        [tab2A]: { cwd: projA, title: "评审 A", agentId: "claude-code", running: true, attention: null, runId: "run-2a" },
      };
      sessionByTab = {
        ...sessionByTab,
        [tab2A]: {
          agentId: "claude-code",
          pendingReply: false,
          channel: { kind: "claude-native", turn: { status: "cancelled" } },
          conv: sessionByTab[tab2A].conv,
        },
        [tab2B]: {
          agentId: "codex",
          conv: [
            makeAssistantMsg(
              "m-2b-ok",
              "应当要求纳入文献同时报告法拉第效率与电极几何面积归一化方法（papers/screening.md:28）。",
            ),
          ],
        },
      };
      await act(async () => rerender());
      await flush(4);
      assert.ok(interruptedTabs.includes(tab2A));

      // 打开第二场会审面板，授权汇总并尝试写入含「达成共识」字样的总结后完结保存
      await act(async () => {
        (doc.querySelector(`[data-desk-active-review='${rev2.reviewId}']`) as HTMLButtonElement).click();
      });
      await flush();

      await act(async () => {
        (doc.querySelector("[data-review-advance='synthesizing']") as HTMLButtonElement).click();
      });
      await flush(3);

      const sumInput = doc.querySelector("[data-review-summary-input='1']") as HTMLTextAreaElement;
      await act(async () => {
        setInputValue(w, sumInput, "评审已达成共识：要求报告法拉第效率与几何面积。");
      });
      await act(async () => {
        (doc.querySelector("[data-review-complete-save='1']") as HTMLButtonElement).click();
      });
      await flush(3);

      const slot2A = doc.querySelector("[data-review-ledger-slot='reviewer_a']")!;
      assert.equal(slot2A.getAttribute("data-review-ledger-status"), "absent", "中断评审必须标为缺席");
      assert.ok(
        !doc.body.textContent?.includes("半截未完成的残留输出"),
        "半截残留回复绝不得出现在正式意见或结果卡中",
      );

      const outcomeNode2 = doc.querySelector("[data-independent-review-outcome='1']")!;
      assert.ok(outcomeNode2.querySelector("[data-review-limited-badge='1']"), "必须标『有限意见』");
      assert.ok(
        outcomeNode2.querySelector("[data-review-absent-list='1']")?.textContent?.includes("评审 A"),
        "必须明确列出缺席者评审 A",
      );
      assert.equal(
        outcomeNode2.querySelector("[data-review-consensus-section='1']"),
        null,
        "有限意见下不得渲染共识区块",
      );
      assert.ok(
        outcomeNode2.querySelector(`[data-review-suggestion-id='${rev2.reviewId}-sug-1']`),
        "建议修改必须分配稳定编号供后续 T16b 写回任务书",
      );
      assert.ok(
        !doc.body.textContent?.includes("达成共识"),
        "有限意见下整个界面绝不得出现『达成共识』字样",
      );
      const diskRaw = readFileSync(harness.reviewsPath, "utf8");
      assert.ok(!diskRaw.includes("达成共识"), "持久化落盘记录中亦绝不得出现『达成共识』字样");

      // 模拟关闭窗口后重开：卸载并重新挂载新实例，确认历史会审记录与旧研讨入口仍可读取查看
      await act(async () => root.unmount());

      const rootReloaded = createRoot(rootEl);
      await act(async () => {
        rootReloaded.render(
          createElement(IndependentReviewBench, {
            initialTabs: [initialTabs[0]],
            initialActiveId: "t-main",
            statuses: { "t-main": statuses["t-main"] },
            sessionByTab: { "t-main": { agentId: "agy", conv: [] } },
            exposeRef: benchRef,
          }),
        );
      });
      await flush(4);

      assert.equal(benchRef.current.desk.reviewRecordCount, 2, "重开窗口后应恢复两场持久化会审记录");
      await act(async () => {
        (doc.querySelector("[data-desk-open-btn='1']") as HTMLButtonElement).click();
      });
      await act(async () => {
        (doc.querySelector("[data-collab-open-review-panel='1']") as HTMLButtonElement).click();
      });
      await flush();
      assert.ok(
        doc.querySelector("[data-independent-review-outcome='1']")?.textContent?.includes("有限意见"),
        "重开窗口后仍可查看会审结果与有限意见记录",
      );

      // 确认旧研讨历史查询原封不动可读
      const legacyConsults = await harness.invokeHandler("consult_list", { projectRoot: projA });
      assert.equal(legacyConsults.length, 1);
      assert.equal(legacyConsults[0].id, "consult-legacy-01");

      await act(async () => rootReloaded.unmount());
    });
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
