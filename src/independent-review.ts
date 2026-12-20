/**
 * 独立会审本体、首轮盲审台账展示规则与跨会话统一送达纯逻辑（T16a，验收 A35）。
 *
 * 与 Rust `src-tauri/src/desk_broker/review.rs`、`src-tauri/src/unified_delivery.rs` 共读
 * `tests/fixtures/independent-review-cases.json`，权威判定以 Rust 返回结果为准。
 */

import { invoke } from "@tauri-apps/api/core";
import { pathWithin, samePath } from "./path-utils.ts";
import {
  chatEligibleModelsForProfile,
  isProfileChatCandidate,
  type ChatCandidateFilterOptions,
} from "./chat-model-eligibility.ts";
import {
  createReviewExecutionReconciler,
  recordAttemptGatedReviewEvent,
} from "./review-reconciliation.ts";
import type { TaskDraftHistoryDto } from "./task-draft-ops.ts";
import type { Profile, TaskDraftDto } from "./types.ts";

export const MAX_INDEPENDENT_REVIEW_ROUNDS = 20;
export const DEFAULT_INDEPENDENT_REVIEW_ROUNDS = 6;

export type IndependentReviewStage =
  | "round1_blind"
  | "cross_challenge"
  | "synthesizing"
  | "completed";

export type ReviewerLedgerStatus = "pending" | "submitted" | "late" | "absent";

export type UnifiedDeliveryChannel = "desk" | "project_mail";

export type UnifiedDeliveryStatus =
  | "pending_approval"
  | "delivered"
  | "undelivered"
  | "withdrawn";

export interface ReviewMemberInputDto {
  slotId: string;
  role: "host" | "reviewer";
  alias: string;
  tabId: string;
  runId?: string | null;
  agentId: string;
  profileId?: string | null;
  model: string;
  permission: string;
}

export interface ReviewMemberDto {
  slotId: string;
  role: "host" | "reviewer" | string;
  alias: string;
  tabId: string;
  runId?: string | null;
  agentId: string;
  profileId?: string | null;
  model: string;
  permission: string;
  readonlyLocked: boolean;
}

export interface ReviewerLedgerEntryDto {
  slotId: string;
  tabId: string;
  runId?: string | null;
  alias: string;
  agentId: string;
  model: string;
  round: number;
  attempt?: number;
  status: ReviewerLedgerStatus | string;
  opinionText: string;
  lateText?: string | null;
  absentReason?: string | null;
  submittedAt?: string | null;
  duplicateIgnoredCount: number;
}

export interface AbsentReviewerDto {
  slotId: string;
  alias: string;
  model: string;
  reason: string;
}

export interface ReviewerEvidenceDto {
  reviewerAlias: string;
  file: string;
  location: string;
  excerpt: string;
}

export interface ReviewSuggestionEditDto {
  section: string;
  op: "add" | "replace" | "remove";
  before?: string | null;
  after?: string | null;
  reason: string;
}

export interface AdoptedReviewSuggestionDto {
  suggestionId: string;
  adoptedRevision: string;
  adoptedAt: string;
}

export interface ReviewSuggestionDto {
  id: string;
  title: string;
  detail: string;
  sourceReviewers: string[];
  evidenceRefs: string[];
  edit?: ReviewSuggestionEditDto | null;
  adoptedRevision?: string | null;
}

export interface BlindReviewIntegrityDto {
  integrityLevel: "strict_blind" | "ordinary_review_shared_context" | string;
  canClaimStrictBlind: boolean;
  statusBadge: string;
  downgradeReasons: string[];
}

export interface IndependentReviewOutcomeDto {
  isLimitedOpinion: boolean;
  canClaimConsensus: boolean;
  statusLabel: string;
  partialOpinionLabel?: string | null;
  absentReviewers: AbsentReviewerDto[];
  consensus: string[];
  divergences: string[];
  evidences: ReviewerEvidenceDto[];
  suggestions: ReviewSuggestionDto[];
  summaryText: string;
  generatedAt: string;
}

export interface IndependentReviewRecordDto {
  reviewId: string;
  deskId: string;
  projectRoot: string;
  question: string;
  sharedFiles: string[];
  maxRounds: number;
  budgetUsd?: number | null;
  stage: IndependentReviewStage | string;
  opinionPolicy: string;
  singleVendorWarning: boolean;
  blindIntegrity?: BlindReviewIntegrityDto | null;
  targetStep?: string | null;
  baselineRevision?: string | null;
  adoptedSuggestions?: AdoptedReviewSuggestionDto[];
  members: ReviewMemberDto[];
  ledger: ReviewerLedgerEntryDto[];
  followups?: { id: string; slotId: string; question: string; status: string; reply?: string | null; reason?: string | null }[];
  outcome?: IndependentReviewOutcomeDto | null;
  createdAt: string;
  updatedAt: string;
}

export interface IndependentReviewCreateInputDto {
  projectRoot: string;
  deskId?: string | null;
  question: string;
  sharedFiles: string[];
  maxRounds?: number;
  budgetUsd?: number | null;
  targetStep?: string | null;
  members: ReviewMemberInputDto[];
}

export interface ReviewWritebackOverrideDto {
  suggestionId: string;
  edit: ReviewSuggestionEditDto;
}

export interface ReviewWritebackPreviewInputDto {
  projectRoot: string;
  reviewId: string;
  suggestionIds: string[];
  overrides?: ReviewWritebackOverrideDto[];
}

export interface WritebackDiffLineDto {
  kind: "context" | "add" | "remove" | string;
  text: string;
}

export interface ReviewWritebackItemPreviewDto {
  suggestionId: string;
  title: string;
  sourceReviewers: string[];
  effectiveEdit: ReviewSuggestionEditDto;
  isOverridden: boolean;
  status: "applicable" | "conflict" | "already_adopted" | string;
  conflictReason?: string | null;
  adoptedRevision?: string | null;
  currentSectionBody?: string | null;
}

export interface ReviewWritebackPreviewDto {
  reviewId: string;
  targetStep: string;
  draftRelPath: string;
  baselineRevision: string | null;
  currentRevision: string | null;
  baselineChanged: boolean;
  baselineSnapshotFound: boolean;
  baselineMissingReason?: string | null;
  baselineText?: string | null;
  currentText?: string | null;
  baselineDiffLines: WritebackDiffLineDto[];
  items: ReviewWritebackItemPreviewDto[];
  mergedPreviewText?: string | null;
}

export interface ReviewWritebackConfirmItemDto {
  suggestionId: string;
  edit: ReviewSuggestionEditDto;
}

export interface ReviewWritebackApplyInputDto {
  projectRoot: string;
  reviewId: string;
  expectedRevision: string | null;
  confirmedItems: ReviewWritebackConfirmItemDto[];
}

export interface ReviewWritebackApplyResultDto {
  draft: TaskDraftDto;
  history: TaskDraftHistoryDto;
  review: IndependentReviewRecordDto;
  appliedSuggestionIds: string[];
}

export interface ReviewSubmissionInputDto {
  projectRoot: string;
  reviewId: string;
  slotId?: string | null;
  tabId?: string | null;
  runId?: string | null;
  kind: "reply" | "interrupted" | "timeout" | "failed" | "retry_reset";
  text?: string;
  reason?: string | null;
}

export interface ReviewSubmissionResultDto {
  verdict: "accepted" | "duplicate_ignored" | "marked_late" | "marked_absent" | string;
  record: IndependentReviewRecordDto;
}

export interface ReviewOutcomeInputDto {
  consensus: string[];
  divergences: string[];
  evidences: ReviewerEvidenceDto[];
  suggestions: ReviewSuggestionDto[];
  summaryText: string;
}

export interface ChannelSelectionInput {
  deskActive: boolean;
  deskMemberTabIds: readonly string[];
  deskMemberRunIds: readonly string[];
  senderTabId?: string | null;
  senderRunId?: string | null;
  recipientTabId?: string | null;
  recipientRunId?: string | null;
  sameProject: boolean;
}

export interface UnifiedMessageRecordDto {
  messageId: string;
  projectRoot?: string | null;
  deskId?: string | null;
  fromSession: string;
  fromTabId?: string | null;
  fromRunId?: string | null;
  fromLabel: string;
  toSession: string;
  toTabId?: string | null;
  toRunId?: string | null;
  toLabel: string;
  channel: UnifiedDeliveryChannel | string;
  status: UnifiedDeliveryStatus | string;
  failureReason?: string | null;
  textPreview: string;
  createdAt: string;
  updatedAt: string;
}

export interface UnifiedDeliverySendInputDto {
  messageId: string;
  projectRoot?: string | null;
  fromTabId?: string | null;
  fromRunId?: string | null;
  fromLabel?: string | null;
  toTabId?: string | null;
  toRunId?: string | null;
  toLabel?: string | null;
  text: string;
  sameProject?: boolean;
  isInitialReviewPrompt?: boolean;
  deskActiveHint?: boolean;
  deskIdHint?: string | null;
  deskMemberTabIdsHint?: readonly string[];
  deskMemberRunIdsHint?: readonly string[];
}

export interface UnifiedDeliverySendResultDto {
  duplicateIgnored: boolean;
  record: UnifiedMessageRecordDto;
}

export interface CollabCandidateTabRow {
  id: string;
  title: string;
  agentId?: string | null;
  cwd?: string | null;
  runId?: string | null;
  reuseKey?: string | null;
}

export interface PickedReviewerDraft {
  alias: string;
  agentId: string;
  profileId: string;
  model: string;
}

/** 将独立会审/协作邀请轮数钳制在 1～20 轮硬上限内 */
export function clampIndependentReviewRounds(rounds: number): number {
  if (!Number.isFinite(rounds)) return DEFAULT_INDEPENDENT_REVIEW_ROUNDS;
  return Math.max(1, Math.min(MAX_INDEPENDENT_REVIEW_ROUNDS, Math.round(rounds)));
}

/**
 * 筛选「协作」菜单候选对话：
 * - 默认锚定当前主对话（或当前焦点对话），排在首位；
 * - 有明确项目目录时，**只列本项目的对话**，绝不带入或预勾其他项目的对话；
 * - 无项目目录时，只保留与锚点同目录的对话。
 */
export function filterProjectCandidateTabs(
  openTabs: readonly CollabCandidateTabRow[],
  projectRoot: string | null | undefined,
  anchorTabId: string | null | undefined,
  isWindows: boolean,
): CollabCandidateTabRow[] {
  const cleanRoot = (projectRoot ?? "").trim();
  const hasRoot = Boolean(cleanRoot && cleanRoot !== "~");
  const anchor = openTabs.find((t) => t.id === anchorTabId) ?? null;
  const fallbackDir = !hasRoot ? (anchor?.cwd ?? "").trim() : "";

  const matched = openTabs.filter((t) => {
    if (anchor && t.id === anchor.id) return true;
    const cwd = (t.cwd ?? "").trim();
    if (!cwd || cwd === "~") return false;
    if (hasRoot) {
      return samePath(cwd, cleanRoot, isWindows) || pathWithin(cwd, cleanRoot, isWindows);
    }
    if (fallbackDir && fallbackDir !== "~") {
      return samePath(cwd, fallbackDir, isWindows) || pathWithin(cwd, fallbackDir, isWindows);
    }
    return false;
  });

  if (!anchor) return matched;
  return [anchor, ...matched.filter((t) => t.id !== anchor.id)];
}

/** 判断两位评审是否落在同一家 CLI 厂商（需给出单模型降级提醒） */
export function isSingleVendorReviewers(
  agentA: string | null | undefined,
  agentB: string | null | undefined,
): boolean {
  const a = (agentA ?? "").trim().toLowerCase();
  const b = (agentB ?? "").trim().toLowerCase();
  if (!a || !b) return true;
  return a === b;
}

/** 筛出独立会审与协作邀请可复用的可对话连接（与主聊、侧聊、交叉复核同源：V12A / V12B / M09） */
export function eligibleIndependentReviewProfiles<
  P extends Pick<Profile, "id" | "agent" | "name" | "models"> & {
    accountType?: "api" | "official" | string;
    hasKey?: boolean;
    noAuth?: boolean;
    slotMissing?: boolean;
    connectionStatus?: string;
    modelSyncStatus?: string;
  },
>(profiles: readonly P[], opts?: ChatCandidateFilterOptions): P[] {
  return profiles.filter((p) => isProfileChatCandidate(p, opts));
}

/**
 * 为独立会审挑选默认两位只读评审模型：
 * 优先跨不同厂商且尽量避开主持厂商，统一排除仅出图/向量连接与不可启动连接，首项取首个可对话模型。
 */
export function pickDefaultIndependentReviewers(
  profiles: readonly Profile[],
  hostAgentId?: string | null,
  filterOpts?: ChatCandidateFilterOptions,
): {
  reviewerA: PickedReviewerDraft;
  reviewerB: PickedReviewerDraft;
  singleVendorWarning: boolean;
} {
  const usable = eligibleIndependentReviewProfiles(profiles, filterOpts);
  const hostNorm = (hostAgentId ?? "").trim().toLowerCase();

  const pickFirst = (excludeAgents: ReadonlySet<string>, fallbackIdx: number): Profile | null => {
    const distinct = usable.find((p) => !excludeAgents.has(p.agent.trim().toLowerCase()));
    if (distinct) return distinct;
    return usable[fallbackIdx % Math.max(1, usable.length)] ?? null;
  };

  const profA =
    pickFirst(hostNorm ? new Set([hostNorm]) : new Set(), 0) ?? usable[0] ?? null;
  const usedForB = new Set<string>();
  if (profA) usedForB.add(profA.agent.trim().toLowerCase());
  if (hostNorm) usedForB.add(hostNorm);
  const profB =
    pickFirst(usedForB, 1) ??
    (profA ? pickFirst(new Set([profA.agent.trim().toLowerCase()]), 1) : null) ??
    usable[0] ??
    null;

  const agentA = profA?.agent ?? "claude-code";
  const agentB = profB?.agent ?? (agentA === "claude-code" ? "codex" : "claude-code");
  return {
    reviewerA: {
      alias: "评审 A",
      agentId: agentA,
      profileId: profA?.id ?? "",
      model: profA ? (chatEligibleModelsForProfile(profA).models[0] ?? "") : "",
    },
    reviewerB: {
      alias: "评审 B",
      agentId: agentB,
      profileId: profB?.id ?? "",
      model: profB ? (chatEligibleModelsForProfile(profB).models[0] ?? "") : "",
    },
    singleVendorWarning: isSingleVendorReviewers(agentA, agentB),
  };
}

/** 构造独立会审首轮盲审独立提示词（只含问题与授权共享材料，严守只读与首轮隔离，并约定末尾 `mesa-task-edits` 结构化修改块） */
export function buildInitialBlindReviewPrompt(input: {
  question: string;
  reviewerAlias: string;
  sharedFiles: readonly string[];
  targetStep?: string | null;
}): string {
  const filesBlock =
    input.sharedFiles.length > 0
      ? `可查阅的项目共享材料（仅限以下文件，只读核查）：\n${input.sharedFiles.map((f) => `- ${f}`).join("\n")}`
      : "可查阅材料：仅基于以下问题与任务范围做独立评估（未额外勾选共享文件）。";
  const targetStepLine = input.targetStep?.trim()
    ? `目标任务书：步骤「${input.targetStep.trim()}」（你提出的任务书条目修改将供用户逐条勾选核对后写回该步草稿）`
    : null;
  return [
    `【独立会审 · 首轮盲审（${input.reviewerAlias} · 只读权限）】`,
    `会审问题：${input.question.trim()}`,
    ...(targetStepLine ? [targetStepLine] : []),
    filesBlock,
    "评审要求：",
    "1. 当前处于第一轮盲审隔离阶段，请独立给出你的审阅判断，不要尝试读取其他评审席位的内容，也不要修改任何项目文件；",
    "2. 指出问题或提出修改建议时，请明确标注依据所在的文件与行号/段落位置（例如 `TASK.md:14`）；",
    "3. 请按「核心判断」「具体证据」「逐条修改建议」简明作答；",
    "4. 若你有针对任务书二级标题（`## 小节名`）的具体修改建议，请在回复最末尾附上固定标记代码块 `mesa-task-edits`（JSON 数组，每项字段为 `section / op / before / after / reason`，其中 `op` 取 `add`、`replace` 或 `remove`；若无结构化修改可省略该代码块）。最小示例：",
    "```mesa-task-edits",
    "[",
    '  {',
    '    "section": "检索范围",',
    '    "op": "replace",',
    '    "before": "- 年限：近 10 年",',
    '    "after": "- 年限：2018–2026 年",',
    '    "reason": "聚焦近 8 年工业电流密度体系"',
    '  }',
    "]",
    "```",
  ].join("\n");
}

/** 将单条会审建议格式化为可放进主对话输入框讨论（不自动发送）的文本 */
export function formatReviewSuggestionForComposer(
  question: string,
  sg: ReviewSuggestionDto,
): string {
  const who = sg.sourceReviewers.length > 0 ? sg.sourceReviewers.join("、") : "会审评审";
  const refs = sg.evidenceRefs.length > 0 ? `\n依据：${sg.evidenceRefs.join("；")}` : "";
  if (sg.edit) {
    const opLabel =
      sg.edit.op === "add" ? "新增" : sg.edit.op === "replace" ? "替换" : "删除";
    return [
      `独立会审（${question.trim().slice(0, 48)}）中 ${who} 的建议（[## ${sg.edit.section}] ${opLabel}）：${sg.edit.reason}`,
      ...(sg.edit.before ? [`原文：${sg.edit.before}`] : []),
      ...(sg.edit.after ? [`建议改为：${sg.edit.after}`] : []),
    ].join("\n") + refs;
  }
  return `独立会审（${question.trim().slice(0, 48)}）中 ${who} 的建议：${sg.detail.trim()}${refs}`;
}

/** 构造「邀请新模型」首条协作说明（列明问题、可共享材料、读写范围、轮数与停止条件，不强制编程角色） */
export function buildModelInvitePrompt(input: {
  question: string;
  alias: string;
  sharedFiles: readonly string[];
  readonly: boolean;
  maxRounds: number;
  budgetUsd: number | null;
  stopCondition: string;
}): string {
  const permLabel = input.readonly ? "只读（不改动项目文件）" : "可按授权范围协助编辑";
  const budgetLabel =
    input.budgetUsd && input.budgetUsd > 0 ? `，花费上限 $${input.budgetUsd}` : "";
  const filesLine =
    input.sharedFiles.length > 0
      ? `可共享材料：${input.sharedFiles.join("、")}`
      : "可共享材料：按当前对话交代的问题直接讨论";
  return [
    `【协作邀请 · ${input.alias}】`,
    `讨论问题：${input.question.trim()}`,
    filesLine,
    `读写范围：${permLabel}；协作上限：最多 ${clampIndependentReviewRounds(input.maxRounds)} 轮${budgetLabel}。`,
    `停止条件：${input.stopCondition.trim() || "回答完上述问题并给出明确依据后即停下汇报"}。`,
  ].join("\n");
}

/** 有限意见文本清洗护栏（与 Rust `sanitize_limited_opinion_text` 同口径） */
export function sanitizeLimitedOpinionText(text: string): string {
  let out = text;
  for (const forbidden of [
    "已达成一致共识",
    "达成一致共识",
    "已达成共识",
    "达成共识",
    "一致共识",
    "形成共识",
  ]) {
    if (out.includes(forbidden)) {
      out = out.split(forbidden).join("形成单方有限意见");
    }
  }
  return out;
}

function inferReviewModelFamily(agentId: string, model: string): string {
  const m = (model ?? "").trim().toLowerCase();
  const a = (agentId ?? "").trim().toLowerCase();
  if (m.includes("claude") || m.includes("sonnet") || m.includes("opus") || m.includes("haiku")) {
    return "anthropic";
  }
  if (
    m.includes("gpt-") ||
    m.startsWith("gpt") ||
    m.startsWith("o1") ||
    m.startsWith("o3") ||
    m.startsWith("o4") ||
    m.includes("codex")
  ) {
    return "openai";
  }
  if (m.includes("gemini")) return "gemini";
  if (m.includes("kimi") || m.includes("moonshot")) return "kimi";
  if (m.includes("qwen")) return "alibaba";
  if (m.includes("deepseek")) return "deepseek";
  if (m.includes("grok")) return "xai";
  if (m.includes("glm")) return "zhipu";
  if (a === "claude-code") return "anthropic";
  if (a === "codex") return "openai";
  if (a === "gemini" || a === "agy") return "gemini";
  if (a === "kimi") return "kimi";
  if (a === "qwen") return "alibaba";
  if (a === "grok") return "xai";
  return a || "unknown";
}

/**
 * R25 · V25B 核验本场会审是否具备声称「严格盲审」的真实隔离前提：
 * 存在共享会话历史、共享可写目录、通道无法硬隔离或底层同模型族时，必须诚实降级为普通会审并写明原因。
 */
export function evaluateBlindReviewIntegrity(
  members: readonly Pick<
    ReviewMemberDto,
    "role" | "tabId" | "runId" | "agentId" | "model" | "permission" | "readonlyLocked"
  >[],
  hints?: {
    sharedHistory?: boolean;
    sharedWritableDir?: boolean;
    cannotIsolateContext?: boolean;
  },
): BlindReviewIntegrityDto {
  const reviewers = members.filter((m) => m.role === "reviewer");
  const reasons: string[] = [];

  const seenTabs = new Set<string>();
  const seenRuns = new Set<string>();
  let dupIdentity = false;
  for (const m of members) {
    const tid = (m.tabId ?? "").trim();
    if (tid && seenTabs.has(tid)) dupIdentity = true;
    if (tid) seenTabs.add(tid);
    const rid = (m.runId ?? "").trim();
    if (rid && seenRuns.has(rid)) dupIdentity = true;
    if (rid) seenRuns.add(rid);
  }
  if (dupIdentity || hints?.sharedHistory) {
    reasons.push("存在席位共享同一会话或历史上下文，不满足首轮独立盲审前提");
  }

  const anyWritable = reviewers.some((r) => {
    const p = (r.permission ?? "").trim().toLowerCase();
    return !r.readonlyLocked || (Boolean(p) && p !== "discuss" && p !== "readonly");
  });
  if (anyWritable || hints?.sharedWritableDir) {
    reasons.push("存在共享可写目录或非只读席位风险，未形成严格读写隔离");
  }

  if (hints?.cannotIsolateContext) {
    reasons.push("存在通道仅支持提示词软约束或无法限制可读范围，不能承诺严格物理隔离");
  }

  if (reviewers.length < 2) {
    reasons.push("有效独立评审席不足 2 位，不构成多方盲审对照");
  } else {
    const vendors = new Set(
      reviewers.map((r) => (r.agentId ?? "").trim().toLowerCase()).filter(Boolean),
    );
    const families = new Set(reviewers.map((r) => inferReviewModelFamily(r.agentId, r.model)));
    if (vendors.size < 2 || families.size < 2) {
      reasons.push("评审席使用同一 CLI 或同一模型族，意见存在同源相关性");
    }
  }

  const canClaimStrictBlind = reasons.length === 0;
  return {
    integrityLevel: canClaimStrictBlind ? "strict_blind" : "ordinary_review_shared_context",
    canClaimStrictBlind,
    statusBadge: canClaimStrictBlind ? "独立盲审隔离" : "普通会审（受限隔离）",
    downgradeReasons: reasons,
  };
}

/** 当不满足严格盲审条件时，机械剥离任何冒称「严格盲审 / 双盲审」的字样（R25 · V25B） */
export function sanitizeNonStrictBlindText(text: string, canClaimStrictBlind: boolean): string {
  if (canClaimStrictBlind) return text;
  let out = text;
  for (const forbidden of ["严格双盲审", "严格盲审", "双盲审"]) {
    if (out.includes(forbidden)) {
      out = out.split(forbidden).join("受限独立会审");
    }
  }
  return out;
}

/** 列出当前仅允许单席重试的失败/缺席评审席位（已提交正式意见的席位严禁重复请求） */
export function listRetryableReviewSeats(
  ledger: readonly Pick<ReviewerLedgerEntryDto, "slotId" | "alias" | "status" | "attempt">[],
): Array<{ slotId: string; alias: string; nextAttempt: number }> {
  return ledger
    .filter((e) => e.status === "absent")
    .map((e) => ({
      slotId: e.slotId,
      alias: e.alias,
      nextAttempt: Math.max(1, e.attempt ?? 1) + 1,
    }));
}

/** R25 · V25A 局部勾选写回范围说明：显式统计本次选中与未选排除的结构化建议数 */
export function summarizeReviewWritebackSelection(
  review: Pick<IndependentReviewRecordDto, "outcome"> | null | undefined,
  selectedIds: readonly string[],
): {
  totalStructuredCount: number;
  selectedCount: number;
  excludedCount: number;
  summaryLabel: string;
} {
  const structured = (review?.outcome?.suggestions ?? []).filter((s) => Boolean(s.edit));
  const pickedSet = new Set(selectedIds.map((s) => s.trim()).filter(Boolean));
  const selectedCount = structured.filter((s) => pickedSet.has(s.id)).length;
  const excludedCount = Math.max(0, structured.length - selectedCount);
  const summaryLabel =
    excludedCount > 0
      ? `本次仅写回已选 ${selectedCount} / ${structured.length} 条建议；其余 ${excludedCount} 条未勾选建议不会写入任务书`
      : `本次共选定 ${selectedCount} / ${structured.length} 条结构化建议待写回`;
  return {
    totalStructuredCount: structured.length,
    selectedCount,
    excludedCount,
    summaryLabel,
  };
}

/**
 * 权威台账摘要镜像计算（与 Rust `derive_outcome_from_ledger` 共读夹具对齐，供前端渲染兜底校验）：
 * 仅 `status === "submitted"` 且有正文的评审计入有效意见，少于总评审席位时必标「有限意见」且禁声称共识。
 */
export function evaluateOpinionLedgerSummary(input: {
  reviewerSlots: readonly { slotId: string; alias: string; model: string }[];
  ledger: readonly Pick<
    ReviewerLedgerEntryDto,
    "slotId" | "status" | "opinionText" | "absentReason" | "duplicateIgnoredCount"
  >[];
  rawSummaryDraft?: string;
}): {
  submittedCount: number;
  isLimitedOpinion: boolean;
  canClaimConsensus: boolean;
  statusLabel: string;
  absentAliases: string[];
  safeSummaryText: string;
} {
  const submitted = input.ledger.filter(
    (e) => e.status === "submitted" && Boolean(e.opinionText.trim()),
  );
  const absentAliases: string[] = [];
  for (const slot of input.reviewerSlots) {
    const entry = input.ledger.find((e) => e.slotId === slot.slotId);
    if (!entry || entry.status !== "submitted" || !entry.opinionText.trim()) {
      absentAliases.push(slot.alias);
    }
  }
  const isLimitedOpinion =
    submitted.length < input.reviewerSlots.length ||
    input.reviewerSlots.length < 2 ||
    absentAliases.length > 0;
  const canClaimConsensus = !isLimitedOpinion && submitted.length >= 2;
  const statusLabel = isLimitedOpinion ? "有限意见" : "独立会审完成";
  const raw = (input.rawSummaryDraft ?? "").trim();
  const safeSummaryText = isLimitedOpinion ? sanitizeLimitedOpinionText(raw) : raw;
  return {
    submittedCount: submitted.length,
    isLimitedOpinion,
    canClaimConsensus,
    statusLabel,
    absentAliases,
    safeSummaryText,
  };
}

/**
 * 跨会话消息唯一通道选择纯函数（与 Rust `unified_delivery::select_delivery_channel` 共读夹具对齐）：
 * 双方同为活跃协作桌成员走 `desk`，否则同项目走 `project_mail`，其余不投递。
 */
export function selectUnifiedDeliveryChannel(
  input: ChannelSelectionInput,
): UnifiedDeliveryChannel | null {
  const sTab = (input.senderTabId ?? "").trim() || null;
  const sRun = (input.senderRunId ?? "").trim() || null;
  const rTab = (input.recipientTabId ?? "").trim() || null;
  const rRun = (input.recipientRunId ?? "").trim() || null;

  if ((sTab && sTab === rTab) || (sRun && sRun !== "you" && sRun === rRun)) {
    return null;
  }
  if (input.deskActive) {
    const senderOnDesk =
      (sTab !== null && input.deskMemberTabIds.includes(sTab)) ||
      (sRun !== null && input.deskMemberRunIds.includes(sRun));
    const recipientOnDesk =
      (rTab !== null && input.deskMemberTabIds.includes(rTab)) ||
      (rRun !== null && input.deskMemberRunIds.includes(rRun));
    if (senderOnDesk && recipientOnDesk) {
      return "desk";
    }
  }
  if (input.sameProject) {
    return "project_mail";
  }
  return null;
}

export function reviewStageLabel(stage: string): string {
  switch (stage) {
    case "round1_blind":
      return "首轮盲审隔离中";
    case "cross_challenge":
      return "交叉质疑阶段";
    case "synthesizing":
      return "汇总意见阶段";
    case "completed":
      return "会审已完成";
    default:
      return stage;
  }
}

export function ledgerStatusBadge(status: string): {
  label: string;
  tone: "pending" | "ok" | "warn" | "muted";
} {
  switch (status) {
    case "submitted":
      return { label: "已提交正式意见", tone: "ok" };
    case "late":
      return { label: "迟到（不计入本轮结论）", tone: "warn" };
    case "absent":
      return { label: "缺席", tone: "warn" };
    default:
      return { label: "独立评审中", tone: "pending" };
  }
}

export function deliveryStatusLabel(status: string): string {
  switch (status) {
    case "pending_approval":
      return "待放行";
    case "delivered":
      return "已送达";
    case "undelivered":
      return "未送达";
    case "withdrawn":
      return "已撤回";
    default:
      return status;
  }
}

// ===== Tauri 权威命令封装 =====

export async function createIndependentReviewRecord(
  input: IndependentReviewCreateInputDto,
): Promise<IndependentReviewRecordDto> {
  return invoke<IndependentReviewRecordDto>("independent_review_create", { input });
}

export async function listIndependentReviewRecords(
  projectRoot: string,
): Promise<IndependentReviewRecordDto[]> {
  return invoke<IndependentReviewRecordDto[]>("independent_review_list", { projectRoot });
}

export async function recordIndependentReviewSubmission(
  input: ReviewSubmissionInputDto,
): Promise<ReviewSubmissionResultDto> {
  return invoke<ReviewSubmissionResultDto>("independent_review_record_submission", { input });
}

export async function advanceIndependentReviewStage(
  projectRoot: string,
  reviewId: string,
  nextStage: Exclude<IndependentReviewStage, "round1_blind">,
): Promise<IndependentReviewRecordDto> {
  return invoke<IndependentReviewRecordDto>("independent_review_advance_stage", {
    projectRoot,
    reviewId,
    nextStage,
  });
}

export async function saveIndependentReviewOutcome(
  projectRoot: string,
  reviewId: string,
  outcome: ReviewOutcomeInputDto,
  markCompleted: boolean,
): Promise<IndependentReviewRecordDto> {
  return invoke<IndependentReviewRecordDto>("independent_review_save_outcome", {
    projectRoot,
    reviewId,
    outcome,
    markCompleted,
  });
}

export async function checkIndependentReviewForwardAllowed(
  deskId: string,
  fromTabId: string,
  targetTabId: string,
  message: string,
): Promise<void> {
  await invoke("independent_review_check_forward", {
    deskId,
    fromTabId,
    targetTabId,
    message,
  });
}

export async function sendUnifiedCrossSessionMessage(
  input: UnifiedDeliverySendInputDto,
): Promise<UnifiedDeliverySendResultDto> {
  return invoke<UnifiedDeliverySendResultDto>("unified_delivery_send", { input });
}

export async function markUnifiedDeliveryOutcome(
  messageId: string,
  status: UnifiedDeliveryStatus,
  reason?: string | null,
  fallbackMeta?: UnifiedMessageRecordDto | null,
): Promise<UnifiedMessageRecordDto> {
  return invoke<UnifiedMessageRecordDto>("unified_delivery_mark_outcome", {
    messageId,
    status,
    reason: reason ?? null,
    fallbackMeta: fallbackMeta ?? null,
  });
}

export async function withdrawUnifiedDelivery(
  messageId: string,
): Promise<UnifiedMessageRecordDto> {
  return invoke<UnifiedMessageRecordDto>("unified_delivery_withdraw", { messageId });
}

export async function listUnifiedDeliveries(
  projectRoot?: string | null,
  deskId?: string | null,
): Promise<UnifiedMessageRecordDto[]> {
  return invoke<UnifiedMessageRecordDto[]>("unified_delivery_list", {
    projectRoot: projectRoot ?? null,
    deskId: deskId ?? null,
  });
}

export async function previewIndependentReviewWriteback(
  input: ReviewWritebackPreviewInputDto,
): Promise<ReviewWritebackPreviewDto> {
  return invoke<ReviewWritebackPreviewDto>("independent_review_preview_writeback", { input });
}

export async function applyIndependentReviewWriteback(
  input: ReviewWritebackApplyInputDto,
): Promise<ReviewWritebackApplyResultDto> {
  return invoke<ReviewWritebackApplyResultDto>("independent_review_apply_writeback", { input });
}

/** 构造离线重读对账器（当命令尚未就绪或离线测试时按持久化台账复算席位状态，并支持 attempt 门控事件写回）。 */
export function buildOfflineReviewReconciler(record: IndependentReviewRecordDto) {
  const reconciler = createReviewExecutionReconciler({
    reviewId: record.reviewId,
    originConversationId: record.deskId,
    seats: record.ledger.map((e) => ({ slotId: e.slotId, alias: e.alias })),
  });
  return {
    reconciler,
    persistEvent: recordAttemptGatedReviewEvent,
  };
}

