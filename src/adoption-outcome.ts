/**
 * 科研候选采纳三态分类、幂等回执生成、S11 下一步邀请持久化协调与上游正式版本播种纯逻辑
 * （T13，对应 docs/design-research-main-chat.md §04 S10/S11、§06 D5/D6、§09 T13、§11 A29/A30）：
 * - 三态判定（纯函数 `classifyAdoptionOutcome` / `classifyAdoptionError`）：
 *   1. `succeeded`：仅当 `merged && ledgerWritten && versionId` 同时成立（且 `failedPhase !== "state"`）才判定为成功，展示「已保存」并生成下一步邀请；
 *   2. `partial`：已合入（`merged === true`）但验收台账或合并状态未写下，展示「文件已进入项目，验收记录未写下」及三段恢复点（已完成 / 未完成 / 点哪里重试）；
 *   3. `failed`：`!merged` 或前置校验拒绝，按 `failedPhase` / 错误码细分核验阻断、候选已过期、主仓合并冲突、主仓有未提交修改等具体原因；
 * - 三态均写入 T11 主对话回执台账（`adopted` / `adopt_partial` / `adopt_failed`），同一次采纳结果按稳定幂等键只记 1 张；
 * - 只有 `succeeded` 且项目流程存在后续未保存步骤时才在 `.ccode/local/adoption-invites.json` 登记待处理邀请，
 *   支持关窗重开还原、重开时重读清单计数并显式提示「保存后清单有变化」（绝不静默篡改保存时数字）、点任意动作后标记已处理不再弹出，
 *   并将正式版本接入 `appendUpstreamAcceptance` 的 `resultVersion` 一路带进下一步任务书。
 */
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { mergeAdmissionText, shortVersionId } from "./acceptance-log.ts";
import { IS_WINDOWS } from "./hotkeys.ts";
import {
  buildReceiptIdempotencyKey,
  type MainChatReceiptDto,
  type MainChatReceiptInputDto,
} from "./main-chat-followup.ts";
import { searchPdfProbes, searchProgress } from "./notes-progress.ts";
import { samePath } from "./path-utils.ts";
import type { UpstreamAcceptance } from "./research-acceptance.ts";
import {
  findLiteratureSearchStep,
  isBenignMissingLedgerError,
  resolveSearchStepWorkspace,
  validateIncludedJsonSyntax,
} from "./research-checklist.ts";
import { notifyResearchImpactChanged } from "./research-impact.ts";
import { deriveStepAdoptionDisplay } from "./research-signoff.ts";
import {
  isToFetchSkipped,
  missingToFetchCount,
  parseToFetchItems,
  readToFetchSkipped,
  toFetchItemKey,
  toFetchSkippedCount,
} from "./step-flow.ts";
import {
  nextActionStepSlug,
  parseStepNextActions,
  readNextActionChecks,
  stepAfterSaveLabels,
  summarizePostSaveFollowup,
  type PostSaveFollowupSummary,
} from "./step-next-actions.ts";
import type {
  ProjectConfigDto,
  ProjectConfigReadDto,
  ProjectStepDto,
  WorkspaceDto,
  WorkspaceMergeResultDto,
} from "./types.ts";

export type AdoptionSalvageReport = NonNullable<WorkspaceMergeResultDto["salvage"]>;

export type AdoptionInvoke = <T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<T>;

/** 兼容 camelCase DTO 与测试桩可能传入的 snake_case 字段 */
export interface AdoptionMergeResultInput {
  merged: boolean;
  archived?: boolean;
  failedPhase?: string | null;
  failed_phase?: string | null;
  message?: string | null;
  output?: string | null;
  versionId?: string | null;
  version_id?: string | null;
  reviewedSha?: string | null;
  reviewed_sha?: string | null;
  ledgerWritten?: boolean | null;
  ledger_written?: boolean | null;
  salvage?: AdoptionSalvageReport | null;
}

export type AdoptionFailCategory =
  | "verify_blocked"
  | "candidate_stale"
  | "conflict"
  | "main_dirty"
  | "protected_path"
  | "precheck"
  | "unknown";

export interface AdoptionRecoveryPoint {
  /** 哪一步已经完成 */
  completedStep: string;
  /** 哪一步尚未完成 */
  pendingStep: string;
  /** 点哪里重试或核对 */
  retryInstruction: string;
  /** 后端 `merge_workspace` 支持不传 expect 走 `delivery_pending` / `is-ancestor` 幂等补写验收记录 */
  canRetryIdempotently: boolean;
}

export type AdoptionOutcome =
  | {
      status: "succeeded";
      versionId: string;
      shortVersion: string;
      archived: boolean;
      headline: string;
      detail: string;
      salvage: AdoptionSalvageReport | null;
    }
  | {
      status: "partial";
      versionId: string | null;
      shortVersion: string | null;
      failedPhase: string;
      headline: string;
      detail: string;
      recovery: AdoptionRecoveryPoint;
      salvage: AdoptionSalvageReport | null;
    }
  | {
      status: "failed";
      failedPhase: string;
      category: AdoptionFailCategory;
      categoryLabel: string;
      headline: string;
      reason: string;
    };

export interface AdoptionSavedFactsDto {
  kind: "search" | "artifacts";
  includedCount?: number | null;
  fulltextCount?: number | null;
  abstractOnlyCount?: number | null;
  missingFulltextCount?: number | null;
  abstractOnlyTitles: string[];
  artifactFacts: string[];
}

export interface AdoptionInviteInputDto {
  inviteId: string;
  versionId: string;
  versionNumber?: number | null;
  savedAt?: string | null;
  savedStepName: string;
  savedWorkspaceName?: string | null;
  nextStepName?: string | null;
  nextWorkspaceName?: string | null;
  facts: AdoptionSavedFactsDto;
}

export type AdoptionInviteHandledAction = "discuss" | "kickoff" | "later";

export interface AdoptionInviteDto {
  inviteId: string;
  versionId: string;
  versionNumber?: number | null;
  savedAt: string;
  savedStepName: string;
  savedWorkspaceName?: string | null;
  nextStepName?: string | null;
  nextWorkspaceName?: string | null;
  facts: AdoptionSavedFactsDto;
  handledAction?: AdoptionInviteHandledAction | string | null;
  handledAt?: string | null;
}

// ===== 进程内邀请变更订阅总线（保存成功或处理收起后立即同步主对话卡片） =====

const inviteListeners = new Set<(projectRoot: string) => void>();

export function notifyAdoptionInviteChanged(projectRoot: string): void {
  for (const fn of inviteListeners) {
    fn(projectRoot);
  }
}

export function subscribeAdoptionInviteChanged(
  listener: (projectRoot: string) => void,
): () => void {
  inviteListeners.add(listener);
  return () => {
    inviteListeners.delete(listener);
  };
}

// ===== 1. 保存结果三态纯函数（A29） =====

function pickFailedPhase(raw: AdoptionMergeResultInput): string {
  return (raw.failedPhase ?? raw.failed_phase ?? "").trim();
}

function pickVersionId(raw: AdoptionMergeResultInput): string {
  return (raw.versionId ?? raw.version_id ?? "").trim();
}

function pickLedgerWritten(raw: AdoptionMergeResultInput): boolean {
  if (typeof raw.ledgerWritten === "boolean") return raw.ledgerWritten;
  if (typeof raw.ledger_written === "boolean") return raw.ledger_written;
  return false;
}

function classifyFailureDetail(
  rawPhase: string,
  rawMessage: string,
): {
  failedPhase: string;
  category: AdoptionFailCategory;
  categoryLabel: string;
  reason: string;
} {
  const phase = rawPhase.trim();
  const phaseLower = phase.toLowerCase();
  const msg = rawMessage.trim();

  if (
    /stale|reviewed_sha|delivery_token|expired/.test(phaseLower) ||
    /CANDIDATE_STALE|你看过之后|提交已变|候选已变化|候选身份已变化|过期|不一致.*重新/.test(msg)
  ) {
    return {
      failedPhase: phase || "candidate_stale",
      category: "candidate_stale",
      categoryLabel: "候选已过期",
      reason: msg || "审阅后工作区提交或非 Git 产物已发生变化，旧凭据不能直接采纳，请重新核验。",
    };
  }

  if (
    /candidate|verify|check|block|receipt/.test(phaseLower) ||
    /CANDIDATE_BLOCKED|CANDIDATE_UNVERIFIED|CANDIDATE_RECEIPT_MISSING|核验|拦下|收据|阻塞/.test(msg)
  ) {
    return {
      failedPhase: phase || "verify_blocked",
      category: "verify_blocked",
      categoryLabel: "核验阻断",
      reason: msg || "当前候选未通过独立核验或仍存在阻塞项，尚未写入项目。",
    };
  }

  if (
    /conflict|merge/.test(phaseLower) ||
    /冲突|CONFLICT|已自动回退|MERGE_HEAD/i.test(msg)
  ) {
    return {
      failedPhase: phase || "conflict",
      category: "conflict",
      categoryLabel: "主仓合并冲突",
      reason: msg || "隔离工作区与项目主分支存在合并冲突，已自动回退并保持主仓原样，请先解决冲突。",
    };
  }

  if (
    /dirty|uncommitted/.test(phaseLower) ||
    /没保存的改动|未提交|main_dirty/.test(msg)
  ) {
    return {
      failedPhase: phase || "main_dirty",
      category: "main_dirty",
      categoryLabel: "主仓有未提交修改",
      reason: msg || "项目主目录存在与本次保存重叠的未提交修改，未执行合并，你的本地修改保持原样。",
    };
  }

  if (/protect/.test(phaseLower) || /保护路径/.test(msg)) {
    return {
      failedPhase: phase || "protected_path",
      category: "protected_path",
      categoryLabel: "触及保护路径",
      reason: msg || "任务分支改动了受保护路径下的文件，已拒绝合并以保护主仓原文件。",
    };
  }

  if (phase) {
    return {
      failedPhase: phase,
      category: "precheck",
      categoryLabel: `保存受阻（${phase}）`,
      reason: msg || `合并在 ${phase} 阶段未通过检查，未写入项目。`,
    };
  }

  return {
    failedPhase: "unknown",
    category: "unknown",
    categoryLabel: "保存未完成",
    reason: msg || "保存前置检查或合并未通过，项目主目录保持原样。",
  };
}

/**
 * 将 `merge_workspace` 返回的 `WorkspaceMergeResultDto` 严格划分为三态：
 * - `succeeded`：仅当 `merged && ledgerWritten && versionId` 同时满足（且 `failedPhase !== "state"`）；
 * - `partial`：`merged === true`，但 `ledgerWritten === false`、缺少 `versionId` 或 `failedPhase === "state"`；
 * - `failed`：`!merged`。
 */
export function classifyAdoptionOutcome(raw: AdoptionMergeResultInput): AdoptionOutcome {
  const phase = pickFailedPhase(raw);
  const versionId = pickVersionId(raw);
  const ledgerWritten = pickLedgerWritten(raw);
  const message = (raw.message ?? "").trim();
  const salvage = raw.salvage ?? null;

  if (!raw.merged) {
    const fail = classifyFailureDetail(phase, message);
    return {
      status: "failed",
      failedPhase: fail.failedPhase,
      category: fail.category,
      categoryLabel: fail.categoryLabel,
      headline: `未保存进项目 · ${fail.categoryLabel}`,
      reason: fail.reason,
    };
  }

  const shortVer = shortVersionId(versionId) || null;
  if (!ledgerWritten || !versionId || phase === "state") {
    const headline = mergeAdmissionText({ ledgerWritten: false });
    const copiedCount = salvage?.copied?.length ?? 0;
    const failedFiles = salvage?.failed ?? [];
    const completedStep = `Git 提交已合入项目主分支${shortVer ? `（${shortVer}）` : ""}${
      copiedCount > 0 ? `，已接收 ${copiedCount} 份非 Git 产物` : ""
    }`;
    const pendingStep =
      failedFiles.length > 0
        ? `非 Git 产物尚未完整接收（${failedFiles.join("、")}），且项目验收记录（.ccode/acceptance-log.jsonl）未写下`
        : phase === "state"
          ? "工作区合并状态尚未写入本地记录，正式版本尚未完成登记"
          : !versionId
            ? "合入后的正式版本号与验收记录尚未完成登记"
            : "项目验收记录（.ccode/acceptance-log.jsonl）尚未写下，正式版本尚未切换";
    const retryInstruction =
      "点击「补记验收记录」按原合并版本幂等补写登记（不会重复合并 Git 提交），或点击「打开项目文件夹」核对现场文件";
    const effectivePhase =
      phase || (failedFiles.length > 0 ? "deliverables" : !ledgerWritten ? "ledger" : "version");
    return {
      status: "partial",
      versionId: versionId || null,
      shortVersion: shortVer,
      failedPhase: effectivePhase,
      headline,
      detail: message || `${headline}。${retryInstruction}`,
      recovery: {
        completedStep,
        pendingStep,
        retryInstruction,
        canRetryIdempotently: true,
      },
      salvage,
    };
  }

  const shortVersion = shortVersionId(versionId);
  return {
    status: "succeeded",
    versionId,
    shortVersion,
    archived: Boolean(raw.archived),
    headline: shortVersion ? `已保存 · ${shortVersion}` : "已保存",
    detail: message || mergeAdmissionText({ ledgerWritten: true, versionId }),
    salvage,
  };
}

/** 将 `merge_workspace` 抛出的后端拒绝错误或健康预检错误统一归一为 `failed` 分支 */
export function classifyAdoptionError(
  error: unknown,
  fallbackPhase = "",
): Extract<AdoptionOutcome, { status: "failed" }> {
  const rawMsg = error instanceof Error ? error.message : String(error ?? "");
  const cleanMsg = rawMsg.replace(/^Error:\s*/i, "").trim();
  const fail = classifyFailureDetail(fallbackPhase, cleanMsg);
  return {
    status: "failed",
    failedPhase: fail.failedPhase,
    category: fail.category,
    categoryLabel: fail.categoryLabel,
    headline: `未保存进项目 · ${fail.categoryLabel}`,
    reason: fail.reason,
  };
}

// ===== 2. T11 回执幂等构造（A29：三态入账，同一次结果只记一张） =====

export function formatFormalVersionBadge(input: {
  versionId: string;
  versionNumber?: number | null;
  savedAt?: string | null;
}): string {
  const parts: string[] = [];
  if (typeof input.versionNumber === "number" && Number.isFinite(input.versionNumber) && input.versionNumber >= 1) {
    parts.push(`v${Math.trunc(input.versionNumber)}`);
  }
  const short = shortVersionId(input.versionId);
  if (short) parts.push(short);
  if (input.savedAt) {
    const clock = formatSavedClock(input.savedAt);
    if (clock) parts.push(clock);
  }
  return parts.join(" · ");
}

export function formatSavedClock(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.trim();
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${month} 月 ${day} 日 ${hh}:${mm}`;
}

export function formatSavedFactsBrief(facts: AdoptionSavedFactsDto | null | undefined): string {
  if (!facts) return "本轮结果已合并并完成验收登记";
  if (facts.kind === "search" && (facts.includedCount ?? 0) > 0) {
    const inc = facts.includedCount ?? 0;
    const ft = facts.fulltextCount ?? 0;
    const abs = facts.abstractOnlyCount ?? 0;
    const parts = [`纳入 ${inc} 篇`, `有全文 ${ft} 篇`];
    if (abs > 0) parts.push(`仅摘要 ${abs} 篇`);
    return parts.join(" · ");
  }
  if (facts.artifactFacts.length > 0) {
    return facts.artifactFacts.join(" · ");
  }
  return "本轮结果已合并并完成验收登记";
}

export function buildAdoptionReceiptInput(input: {
  projectRoot: string;
  stepName: string;
  workspaceName?: string | null;
  worktreePath?: string | null;
  runId?: string | null;
  outcome: AdoptionOutcome;
  versionNumber?: number | null;
  facts?: AdoptionSavedFactsDto | null;
  attemptStamp: string;
  occurredAt?: string;
  isWindows?: boolean;
}): MainChatReceiptInputDto {
  const isWin = input.isWindows ?? IS_WINDOWS;
  const stepLabel = input.stepName.trim() || input.workspaceName?.trim() || "当前步骤";
  const wsKey = input.workspaceName?.trim() || stepLabel;
  const taskKey = `ws:${wsKey}`;
  const occurredAt = input.occurredAt ?? input.attemptStamp;
  const { outcome } = input;

  if (outcome.status === "succeeded") {
    const badge = formatFormalVersionBadge({
      versionId: outcome.versionId,
      versionNumber: input.versionNumber,
    });
    return {
      idempotencyKey: buildReceiptIdempotencyKey({
        projectRoot: input.projectRoot,
        taskKey,
        kind: "adopted",
        sourceVersion: `ver:${outcome.versionId}`,
        isWindows: isWin,
      }),
      kind: "adopted",
      taskLabel: stepLabel,
      workspaceName: input.workspaceName ?? null,
      worktreePath: input.worktreePath ?? null,
      runId: input.runId ?? null,
      sourceKind: "workspace",
      sourceRef: input.worktreePath ?? input.projectRoot,
      title: `「${stepLabel}」已保存${badge ? ` · ${badge}` : ""}`,
      summary: formatSavedFactsBrief(input.facts),
      occurredAt,
    };
  }

  if (outcome.status === "partial") {
    const sourceVer = outcome.versionId
      ? `partial:${outcome.versionId}:${outcome.failedPhase}`
      : `partial:${outcome.failedPhase}:${input.attemptStamp}`;
    return {
      idempotencyKey: buildReceiptIdempotencyKey({
        projectRoot: input.projectRoot,
        taskKey,
        kind: "adopt_partial",
        sourceVersion: sourceVer,
        isWindows: isWin,
      }),
      kind: "adopt_partial",
      taskLabel: stepLabel,
      workspaceName: input.workspaceName ?? null,
      worktreePath: input.worktreePath ?? null,
      runId: input.runId ?? null,
      sourceKind: "workspace",
      sourceRef: input.worktreePath ?? input.projectRoot,
      title: `「${stepLabel}」${outcome.headline}`,
      summary: `已完成：${outcome.recovery.completedStep}；未完成：${outcome.recovery.pendingStep}。${outcome.recovery.retryInstruction}`,
      occurredAt,
    };
  }

  return {
    idempotencyKey: buildReceiptIdempotencyKey({
      projectRoot: input.projectRoot,
      taskKey,
      kind: "adopt_failed",
      sourceVersion: `fail:${outcome.failedPhase}:${input.attemptStamp}`,
      isWindows: isWin,
    }),
    kind: "adopt_failed",
    taskLabel: stepLabel,
    workspaceName: input.workspaceName ?? null,
    worktreePath: input.worktreePath ?? null,
    runId: input.runId ?? null,
    sourceKind: "workspace",
    sourceRef: input.worktreePath ?? input.projectRoot,
    title: `「${stepLabel}」${outcome.headline}`,
    summary: outcome.reason,
    occurredAt,
  };
}

// ===== 3. 流程下一步定位、S11 邀请文案、重开计数比对与上游版本播种（A30） =====

export interface NextWorkflowStepMatch {
  step: ProjectStepDto;
  stepIndex: number;
  savedIndex: number;
}

/**
 * 按项目配置的步骤顺序定位本步保存后的下一步（精读 → 大纲 → 初稿 → 定稿等，绝不硬编码名称）：
 * - 在 `savedStep` 之后顺序寻找第一个尚未正式采纳保存进项目根（`deriveStepAdoptionDisplay !== "adopted"`）的步骤；
 * - 若当前已是最后一步或后续步骤全部已采纳保存，返回 `null`（只显示「已保存」，不出下一步邀请）。
 */
export function resolveNextWorkflowStep(input: {
  steps: readonly ProjectStepDto[];
  savedStepName?: string | null;
  savedWorkspaceName?: string | null;
  workspaces?: readonly WorkspaceDto[];
  projectRoot: string;
  isWindows?: boolean;
}): NextWorkflowStepMatch | null {
  const { steps } = input;
  if (steps.length === 0) return null;
  const isWin = input.isWindows ?? IS_WINDOWS;
  const wsName = input.savedWorkspaceName?.trim() ?? "";
  const stName = input.savedStepName?.trim() ?? "";

  let savedIndex = -1;
  if (wsName) {
    savedIndex = steps.findIndex((s) => s.workspaceName === wsName);
  }
  if (savedIndex < 0 && stName) {
    savedIndex = steps.findIndex((s) => s.name === stName);
  }
  if (savedIndex < 0 || savedIndex >= steps.length - 1) {
    return null;
  }

  const workspaces = input.workspaces ?? [];
  for (let i = savedIndex + 1; i < steps.length; i += 1) {
    const candidate = steps[i]!;
    const ws = resolveSearchStepWorkspace(candidate, workspaces, input.projectRoot, isWin);
    const adoption = deriveStepAdoptionDisplay({
      seedComplete: candidate.seedComplete,
      workspaceStatus: ws?.status ?? null,
      mergedAt: ws?.mergedAt ?? null,
    });
    if (adoption !== "adopted") {
      return { step: candidate, stepIndex: i, savedIndex };
    }
  }
  return null;
}

export function buildAdoptionInviteId(savedStepName: string, versionId: string): string {
  return `${savedStepName.trim() || "step"}::${versionId.trim()}`;
}

export function formatAdoptionInviteHeadline(invite: AdoptionInviteDto): string {
  const nextName = invite.nextStepName?.trim() || "下一步";
  if (invite.facts.kind === "search" && (invite.facts.includedCount ?? 0) > 0) {
    const inc = invite.facts.includedCount ?? 0;
    const ft = invite.facts.fulltextCount ?? 0;
    return `已保存 ${inc} 篇，其中 ${ft} 篇有全文。是否讨论「${nextName}」任务书？`;
  }
  return `「${invite.savedStepName}」已保存。是否讨论「${nextName}」任务书？`;
}

export function formatAbstractOnlyBoundaryLead(count: number): string {
  return `以下 ${count} 篇只有摘要，只能引用摘要层面的结论`;
}

export interface AdoptionFactsDriftCheck {
  changed: boolean;
  notice: string;
}

/**
 * 关窗重开时重读项目根当前清单计数并与保存快照比对（A30）：
 * - 一致时 `changed: false`；
 * - 不一致时显式报告「保存后清单有变化」及当前数字，绝不悄悄把邀请卡上的保存快照数字篡改为新数。
 */
export function compareAdoptionLiveFacts(
  saved: AdoptionSavedFactsDto,
  live: AdoptionSavedFactsDto | null | undefined,
): AdoptionFactsDriftCheck {
  if (!live || saved.kind !== "search" || live.kind !== "search") {
    return { changed: false, notice: "" };
  }
  const incChanged = (saved.includedCount ?? 0) !== (live.includedCount ?? 0);
  const ftChanged = (saved.fulltextCount ?? 0) !== (live.fulltextCount ?? 0);
  const absChanged = (saved.abstractOnlyCount ?? 0) !== (live.abstractOnlyCount ?? 0);
  const missChanged = (saved.missingFulltextCount ?? 0) !== (live.missingFulltextCount ?? 0);
  const savedTitlesSig = [...saved.abstractOnlyTitles].sort().join("\n");
  const liveTitlesSig = [...live.abstractOnlyTitles].sort().join("\n");
  const titlesChanged = savedTitlesSig !== liveTitlesSig;

  if (!incChanged && !ftChanged && !absChanged && !missChanged && !titlesChanged) {
    return { changed: false, notice: "" };
  }

  const liveParts = [
    `纳入 ${live.includedCount ?? 0} 篇`,
    `有全文 ${live.fulltextCount ?? 0} 篇`,
    `仅摘要 ${live.abstractOnlyCount ?? 0} 篇`,
  ];
  if ((live.missingFulltextCount ?? 0) > 0) {
    liveParts.push(`缺全文 ${live.missingFulltextCount ?? 0} 篇`);
  }
  return {
    changed: true,
    notice: `保存后清单有变化（当前项目根：${liveParts.join(" · ")}；卡片保留保存时的正式版本快照）`,
  };
}

export function formatAdoptionResultVersion(invite: {
  versionId: string;
  versionNumber?: number | null;
}): string {
  if (typeof invite.versionNumber === "number" && Number.isFinite(invite.versionNumber) && invite.versionNumber >= 1) {
    return `v${Math.trunc(invite.versionNumber)} · ${invite.versionId}`;
  }
  return invite.versionId;
}

export function formatAdoptionUpstreamScope(invite: AdoptionInviteDto): string {
  const { facts } = invite;
  if (facts.kind === "search" && (facts.includedCount ?? 0) > 0) {
    const inc = facts.includedCount ?? 0;
    const ft = facts.fulltextCount ?? 0;
    const abs = facts.abstractOnlyCount ?? 0;
    let scope = `正式版本已保存：纳入 ${inc} 篇，其中 ${ft} 篇有全文`;
    if (abs > 0) {
      scope += `、${abs} 篇仅摘要；${formatAbstractOnlyBoundaryLead(abs)}`;
      if (facts.abstractOnlyTitles.length > 0) {
        scope += `（${facts.abstractOnlyTitles.join("；")}）`;
      }
    }
    return scope;
  }
  if (facts.artifactFacts.length > 0) {
    return `正式版本已保存：${facts.artifactFacts.join("；")}`;
  }
  return "正式版本已保存进项目";
}

/** 构造接入 `appendUpstreamAcceptance` 的 `UpstreamAcceptance` 记录（携带 `resultVersion`） */
export function buildAdoptionUpstreamAcceptance(invite: AdoptionInviteDto): UpstreamAcceptance {
  return {
    stepName: invite.savedStepName,
    verdict: "accept",
    source: "saved_only",
    conclusionScope: formatAdoptionUpstreamScope(invite),
    openBlockers: [],
    createdAt: invite.savedAt,
    resultVersion: formatAdoptionResultVersion(invite),
    valid: true,
    changedFiles: [],
  };
}

/**
 * 在播种下一步任务书草稿时写入「上游正式输入与可用边界」段落（幂等替换）：
 * 明列上游正式版本、成果计数与仅摘要篇目的引用边界，与底部 `appendUpstreamAcceptance` 的 `resultVersion` 互相印证。
 */
export function injectUpstreamAdoptionSection(markdown: string, invite: AdoptionInviteDto): string {
  const start = "<!-- mesa-adoption-input-boundary -->";
  const end = "<!-- /mesa-adoption-input-boundary -->";
  let base = markdown;
  const at = base.indexOf(start);
  const tail = base.indexOf(end, at);
  if (at >= 0 && tail >= at) {
    base = `${base.slice(0, at).trimEnd()}${base.slice(tail + end.length)}`;
  }

  const badge = formatFormalVersionBadge({
    versionId: invite.versionId,
    versionNumber: invite.versionNumber,
    savedAt: invite.savedAt,
  });
  const lines: string[] = [
    start,
    "## 上游正式输入与可用边界",
    `- 上游步骤：${invite.savedStepName}（正式版本：${badge || shortVersionId(invite.versionId)}；完整版本标识：${invite.versionId}）`,
  ];

  if (invite.facts.kind === "search" && (invite.facts.includedCount ?? 0) > 0) {
    const inc = invite.facts.includedCount ?? 0;
    const ft = invite.facts.fulltextCount ?? 0;
    const abs = invite.facts.abstractOnlyCount ?? 0;
    lines.push(`- 成果计数：已保存纳入 ${inc} 篇，其中 ${ft} 篇有全文，${abs} 篇仅摘要`);
    if (abs > 0) {
      lines.push(`- 仅摘要边界：${formatAbstractOnlyBoundaryLead(abs)}：`);
      for (const title of invite.facts.abstractOnlyTitles) {
        lines.push(`  - ${title}`);
      }
    }
  } else if (invite.facts.artifactFacts.length > 0) {
    for (const fact of invite.facts.artifactFacts) {
      lines.push(`- ${fact}`);
    }
  }

  lines.push(end);
  return `${base.trimEnd()}\n\n${lines.join("\n")}\n`;
}

// ===== 4. 台账与产物事实采集（复用 T05 统一口径） =====

interface LedgerPreviewDto {
  text: string;
  truncated?: boolean;
  readOnlyReason?: string | null;
}

async function tryReadLedgerText(
  roots: readonly string[],
  relPath: string,
  invokeFn: AdoptionInvoke,
): Promise<string | null> {
  for (const root of roots) {
    const cleanRoot = root.replace(/[\\/]+$/, "");
    try {
      const res = await invokeFn<LedgerPreviewDto | null>("read_research_ledger", {
        root,
        path: `${cleanRoot}/${relPath}`,
      });
      if (res && typeof res.text === "string" && !res.truncated && !res.readOnlyReason) {
        return res.text;
      }
    } catch (err) {
      if (!isBenignMissingLedgerError(err)) {
        return null;
      }
    }
  }
  return null;
}

export async function readSearchFactsFromRoots(
  projectRoot: string,
  roots: readonly string[],
  invokeFn: AdoptionInvoke = tauriInvoke,
): Promise<AdoptionSavedFactsDto | null> {
  const [includedJsonText, toFetchText] = await Promise.all([
    tryReadLedgerText(roots, "papers/included.json", invokeFn),
    tryReadLedgerText(roots, "papers/to-fetch.md", invokeFn),
  ]);
  if (includedJsonText == null) return null;
  if (validateIncludedJsonSyntax(includedJsonText)) return null;

  const parsedToFetch = toFetchText != null ? parseToFetchItems(toFetchText) : [];
  const unchecked = parsedToFetch.filter((it) => !it.done);
  const incProbes = searchPdfProbes(includedJsonText);

  const probeItems: { title: string; url: string }[] = [];
  const keyToIdx = new Map<string, number>();
  const registerProbe = (item: { title: string; url: string }): number => {
    const k = toFetchItemKey(item) || `raw:${item.title}\0${item.url}`;
    const hit = keyToIdx.get(k);
    if (hit !== undefined) return hit;
    const idx = probeItems.length;
    keyToIdx.set(k, idx);
    probeItems.push({ title: item.title, url: item.url });
    return idx;
  };

  const uncheckedIdx = unchecked.map(registerProbe);
  const incProbeIdx = incProbes.map(registerProbe);

  const doneByLine: Record<number, string> = {};
  const foundIncludedIds = new Set<string>();
  const matchedToFetchKeys = new Set<string>();

  if (probeItems.length > 0) {
    const probed = await invokeFn<(string | null)[] | null>("to_fetch_progress_readonly", {
      projectRoot,
      items: probeItems,
    }).catch(() => null);
    const safeProbed = Array.isArray(probed) ? probed : [];
    unchecked.forEach((it, i) => {
      const hit = safeProbed[uncheckedIdx[i]!];
      if (hit) {
        doneByLine[it.line] = hit;
        const k = toFetchItemKey(it);
        if (k) matchedToFetchKeys.add(k);
      }
    });
    incProbes.forEach((p, i) => {
      const hit = safeProbed[incProbeIdx[i]!];
      const k = toFetchItemKey(p);
      if (hit || (k && matchedToFetchKeys.has(k))) {
        foundIncludedIds.add(p.id);
      }
    });
  }

  const prog = searchProgress(includedJsonText, foundIncludedIds);
  const skippedKeys = readToFetchSkipped(projectRoot);
  const abstractOnlyCount =
    toFetchText != null ? toFetchSkippedCount(parsedToFetch, doneByLine, skippedKeys) : 0;
  const missingFulltextCount =
    toFetchText != null ? missingToFetchCount(toFetchText, doneByLine, skippedKeys) : 0;
  const abstractOnlyTitles = parsedToFetch
    .filter((it) => !it.done && !doneByLine[it.line] && isToFetchSkipped(it, skippedKeys))
    .map((it) => it.title);

  return {
    kind: "search",
    includedCount: prog?.included ?? 0,
    fulltextCount: prog?.withPdf ?? 0,
    abstractOnlyCount,
    missingFulltextCount,
    abstractOnlyTitles,
    artifactFacts: [],
  };
}

async function collectNonSearchArtifactFacts(
  projectRoot: string,
  step: ProjectStepDto | null,
  invokeFn: AdoptionInvoke,
): Promise<AdoptionSavedFactsDto> {
  const artifactFacts: string[] = [];
  if (!step) {
    return { kind: "artifacts", abstractOnlyTitles: [], artifactFacts };
  }

  const cleanRoot = projectRoot.replace(/[\\/]+$/, "");
  const expectsNotesIndex =
    step.skills?.includes("lit-notes") || step.expectedArtifacts?.includes("notes/index.json");
  if (expectsNotesIndex) {
    const rawIdx = await invokeFn<{ text?: string } | null>("read_file_preview", {
      path: `${cleanRoot}/notes/index.json`,
      root: projectRoot,
    }).catch(() => null);
    if (rawIdx?.text) {
      try {
        const rows = JSON.parse(rawIdx.text);
        if (Array.isArray(rows) && rows.length > 0) {
          let reviewed = 0;
          let skimmed = 0;
          for (const r of rows) {
            if (r && typeof r === "object") {
              const rec = r as Record<string, unknown>;
              if (rec.reviewStatus === "reviewed") reviewed += 1;
              else if (rec.skimmed === true) skimmed += 1;
            }
          }
          const parts = [
            reviewed > 0 ? `精读笔记 ${reviewed} 篇` : "",
            skimmed > 0 ? `速读 ${skimmed} 篇` : "",
          ].filter(Boolean);
          if (parts.length > 0) artifactFacts.push(parts.join("、"));
        }
      } catch {
        /* 索引不可解析时不编造数字 */
      }
    }
  }

  if ((step.expectedArtifacts?.length ?? 0) > 0) {
    const existing = await invokeFn<string[] | null>("consult_existing_files", {
      root: projectRoot,
      paths: step.expectedArtifacts,
    }).catch(() => null);
    const safeExisting = Array.isArray(existing) ? existing.filter(Boolean) : [];
    if (safeExisting.length > 0) {
      const preview = safeExisting.slice(0, 3).join("、");
      const suffix = safeExisting.length > 3 ? ` 等 ${safeExisting.length} 份产物` : "";
      artifactFacts.push(`已入库产物：${preview}${suffix}`);
    }
  }

  return {
    kind: "artifacts",
    abstractOnlyTitles: [],
    artifactFacts,
  };
}

export interface FinalizeResearchAdoptionParams {
  projectRoot: string;
  stepName: string;
  workspaceId: string;
  workspaceName?: string | null;
  worktreePath?: string | null;
  runId?: string | null;
  versionNumber?: number | null;
  mergeResult?: AdoptionMergeResultInput | null;
  mergeError?: unknown;
  fallbackPhase?: string;
  attemptStamp?: string;
  invoke?: AdoptionInvoke;
  isWindows?: boolean;
}

export interface FinalizeResearchAdoptionReport {
  outcome: AdoptionOutcome;
  receipt: MainChatReceiptDto | null;
  invite: AdoptionInviteDto | null;
  nextStep: ProjectStepDto | null;
}

/**
 * `WorkspaceReviewView` 与 `RightPaneResearchSignoff` 共用的科研采纳收尾协调器：
 * 1. 统一走 `classifyAdoptionOutcome` / `classifyAdoptionError` 产出三态；
 * 2. 三态均按幂等键写入 T11 回执台账（`adopted` / `adopt_partial` / `adopt_failed`，同一次结果只记 1 张）；
 * 3. 仅当 `outcome.status === "succeeded"` 时采集正式成果计数、定位流程下一步并持久化 `.ccode/local/adoption-invites.json`；
 * 4. `partial` 与 `failed` 绝不生成下一步邀请、绝不触发开工相关命令。
 */
export async function finalizeResearchAdoption(
  params: FinalizeResearchAdoptionParams,
): Promise<FinalizeResearchAdoptionReport> {
  const invokeFn: AdoptionInvoke = params.invoke ?? tauriInvoke;
  const isWin = params.isWindows ?? IS_WINDOWS;
  const attemptStamp = params.attemptStamp ?? new Date().toISOString();

  const outcome: AdoptionOutcome = params.mergeResult
    ? classifyAdoptionOutcome(params.mergeResult)
    : classifyAdoptionError(params.mergeError, params.fallbackPhase);

  let facts: AdoptionSavedFactsDto | null = null;
  let nextMatch: NextWorkflowStepMatch | null = null;
  let resolvedStepObj: ProjectStepDto | null = null;

  if (outcome.status === "succeeded") {
    const [cfgRead, rawWorkspaces] = await Promise.all([
      invokeFn<ProjectConfigReadDto | null>("read_project_config", {
        path: params.projectRoot,
      }).catch(() => null),
      invokeFn<WorkspaceDto[] | null>("list_workspaces").catch(() => null),
    ]);
    const steps = cfgRead?.config?.steps ?? [];
    const workspaces = Array.isArray(rawWorkspaces) ? rawWorkspaces : [];
    resolvedStepObj =
      steps.find(
        (s) =>
          (params.workspaceName && s.workspaceName === params.workspaceName) ||
          s.name === params.stepName,
      ) ?? null;

    nextMatch = resolveNextWorkflowStep({
      steps,
      savedStepName: resolvedStepObj?.name ?? params.stepName,
      savedWorkspaceName: resolvedStepObj?.workspaceName ?? params.workspaceName ?? null,
      workspaces,
      projectRoot: params.projectRoot,
      isWindows: isWin,
    });

    const searchStepMatch = findLiteratureSearchStep(steps);
    const isSearchStep = Boolean(
      (searchStepMatch &&
        (searchStepMatch.step.name === (resolvedStepObj?.name ?? params.stepName) ||
          (params.workspaceName &&
            searchStepMatch.step.workspaceName === params.workspaceName))) ||
        resolvedStepObj?.skills?.includes("lit-search") ||
        resolvedStepObj?.expectedArtifacts?.includes("papers/included.json"),
    );

    if (isSearchStep) {
      const candidateRoots = params.worktreePath && !samePath(params.worktreePath, params.projectRoot, isWin)
        ? [params.projectRoot, params.worktreePath]
        : [params.projectRoot];
      facts = await readSearchFactsFromRoots(params.projectRoot, candidateRoots, invokeFn);
    }
    if (!facts) {
      facts = await collectNonSearchArtifactFacts(params.projectRoot, resolvedStepObj, invokeFn);
    }
  }

  const savedStepLabel = resolvedStepObj?.name || params.stepName;
  const savedWsName = resolvedStepObj?.workspaceName ?? params.workspaceName ?? null;

  const receiptInput = buildAdoptionReceiptInput({
    projectRoot: params.projectRoot,
    stepName: savedStepLabel,
    workspaceName: savedWsName,
    worktreePath: params.worktreePath ?? null,
    runId: params.runId ?? null,
    outcome,
    versionNumber: params.versionNumber ?? null,
    facts,
    attemptStamp,
    occurredAt: attemptStamp,
    isWindows: isWin,
  });

  const recordedList = await invokeFn<MainChatReceiptDto[] | null>("record_main_chat_receipts", {
    projectRoot: params.projectRoot,
    items: [receiptInput],
  }).catch(() => null);
  const receipt = Array.isArray(recordedList) && recordedList.length > 0 ? recordedList[0]! : null;

  let invite: AdoptionInviteDto | null = null;
  if (outcome.status === "succeeded" && facts) {
    const inviteInput: AdoptionInviteInputDto = {
      inviteId: buildAdoptionInviteId(savedStepLabel, outcome.versionId),
      versionId: outcome.versionId,
      versionNumber: params.versionNumber ?? null,
      savedAt: attemptStamp,
      savedStepName: savedStepLabel,
      savedWorkspaceName: savedWsName,
      nextStepName: nextMatch?.step.name ?? null,
      nextWorkspaceName: nextMatch?.step.workspaceName ?? null,
      facts,
    };
    invite = await invokeFn<AdoptionInviteDto | null>("record_adoption_invite", {
      projectRoot: params.projectRoot,
      invite: inviteInput,
    }).catch(() => null);
    notifyAdoptionInviteChanged(params.projectRoot);
    notifyResearchImpactChanged(params.projectRoot);
  }

  return {
    outcome,
    receipt,
    invite: nextMatch ? invite : null,
    nextStep: nextMatch?.step ?? null,
  };
}

/**
 * 幂等重试部分成功的验收登记（不传 `expect*`，走后端 `workspaces.rs` `delivery_pending` / `git_is_ancestor` 补账分支）：
 * - 补记成功后进入 `succeeded` 分支，写入 `adopted` 回执并创建下一步邀请；
 * - 仍未成功则保持 `partial` / `failed` 状态，绝不重复合并 Git 提交。
 */
export async function retryResearchAdoptionLedger(params: {
  projectRoot: string;
  stepName: string;
  workspaceId: string;
  workspaceName?: string | null;
  worktreePath?: string | null;
  runId?: string | null;
  versionNumber?: number | null;
  /** 当初采纳时核验过的候选：补记若落到正常合并路径（合入后工作区又有新提交），后端据此拒收未核验内容 */
  expectCandidateId?: string | null;
  invoke?: AdoptionInvoke;
  isWindows?: boolean;
}): Promise<FinalizeResearchAdoptionReport> {
  const { expectCandidateId, ...meta } = params;
  const invokeFn: AdoptionInvoke = meta.invoke ?? tauriInvoke;
  const candidate = expectCandidateId?.trim();
  try {
    const retried = await invokeFn<WorkspaceMergeResultDto>("merge_workspace", {
      id: meta.workspaceId,
      archive: false,
      ...(candidate ? { expectCandidateId: candidate } : {}),
    });
    return await finalizeResearchAdoption({
      ...meta,
      mergeResult: retried,
      invoke: invokeFn,
    });
  } catch (err) {
    return await finalizeResearchAdoption({
      ...meta,
      mergeError: err,
      fallbackPhase: "ledger_retry",
      invoke: invokeFn,
    });
  }
}

export interface PostMergeNextAndFollowupResult {
  nextStep: {
    step: ProjectStepDto;
    stepIndex: number;
    cfg: ProjectConfigDto;
    projectPath: string;
  } | null;
  followup: {
    stepIndex: number;
    projectPath: string;
    summary: PostSaveFollowupSummary;
  } | null;
}

/** `WorkspaceReviewView` 合并成功后加载流程下一步与本步未处理「后续建议 / 保存后可做」摘要 */
export async function loadPostMergeNextAndFollowup(input: {
  workspaceId: string;
  skillProvides?: Record<string, string[]>;
  readFile: (root: string, rel: string) => Promise<{ text: string }>;
  invoke?: AdoptionInvoke;
  isWindows?: boolean;
}): Promise<PostMergeNextAndFollowupResult> {
  const invokeFn: AdoptionInvoke = input.invoke ?? tauriInvoke;
  const isWin = input.isWindows ?? IS_WINDOWS;
  const list = await invokeFn<WorkspaceDto[]>("list_workspaces");
  const current = list.find((w) => w.id === input.workspaceId);
  if (!current) throw new Error("工作区记录缺失");
  const read = await invokeFn<ProjectConfigReadDto>("read_project_config", {
    path: current.repoPath,
  });
  const steps = read.config.steps;
  const index = steps.findIndex((s) => s.workspaceName === current.name);
  const nextMatch = resolveNextWorkflowStep({
    steps,
    savedWorkspaceName: current.name,
    workspaces: list,
    projectRoot: current.repoPath,
    isWindows: isWin,
  });
  let followup: PostMergeNextAndFollowupResult["followup"] = null;
  if (index >= 0) {
    const savedStep = steps[index]!;
    const slug = nextActionStepSlug(savedStep.workspaceName || current.name || savedStep.name);
    let parsed = null;
    const candidates = [
      ...(slug ? [{ root: current.repoPath, rel: `.ccode/step-next/${slug}.json` }] : []),
      { root: current.worktreePath, rel: ".ccode/next-actions.json" },
    ];
    for (const c of candidates) {
      try {
        const res = await input.readFile(c.root, c.rel);
        parsed = parseStepNextActions(res.text);
        if (parsed) break;
      } catch {
        /* 无此文件继续试下一路 */
      }
    }
    const summary = summarizePostSaveFollowup({
      stepName: savedStep.name,
      nextActions: parsed,
      doneIds: readNextActionChecks(current.repoPath, savedStep.name),
      afterSaveLabels: stepAfterSaveLabels(savedStep, input.skillProvides),
    });
    if (summary) {
      followup = { stepIndex: index, projectPath: current.repoPath, summary };
    }
  }
  return {
    nextStep: nextMatch
      ? {
          step: nextMatch.step,
          stepIndex: nextMatch.stepIndex,
          cfg: read.config,
          projectPath: current.repoPath,
        }
      : null,
    followup,
  };
}
