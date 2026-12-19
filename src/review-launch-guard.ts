/**
 * 独立会审批准令牌绑定、版本与范围隔离校验、持久关联先行落盘及跨端单次启动守卫（R50，验收 V50A / V50B，关闭 M02 / M04 / M05，夹具 I08–I10）：
 * - 批准严格绑定 `(proposalId, revision, originConversationId, inputVersions, seats, accessScope, maxCalls, budgetBoundary)`；
 * - 指定工作区消失（`M02`）、材料换版（`I10`，如表 2 `v3 -> v4`）、仅摘录范围在整项目连接上无法隔离（`I09`）、
 *   花费护栏输入无效/超限（`M04`）、连接提交状态未知（`M05`，绝不自动静默换连接）或关联记录写入失败（`V50B`）时硬阻断，
 *   `extraExpertCalls === 0`、`formalWrites === 0`；
 * - 桌面连点或桌面与手机工作台同时提交同一 `(proposalId, revision)` 时，严格只创建 1 场会审与首轮每席 1 次请求（`I08`），
 *   且先落盘 `(originConversationId, operationId, reviewId)` 关联记录供双向反查。
 */

import { invoke } from "@tauri-apps/api/core";
import type { IndependentReviewRecordDto } from "./independent-review.ts";
import type {
  EditableReviewProposalState,
  ReviewAccessScope,
} from "./main-chat-review-proposal.ts";

export interface ReviewMaterialVersionDto {
  path: string;
  range?: string | null;
  approvedVersion: string;
  currentVersion?: string | null;
  approvedSha256?: string | null;
}

export interface ReviewMaterialDiffDto {
  path: string;
  approvedVersion: string;
  currentVersion: string;
  reason: string;
}

export interface ReviewLaunchSeatDto {
  slotId: string;
  role: "host" | "reviewer";
  alias: string;
  tabId?: string;
  runId?: string | null;
  profileId?: string | null;
  agentId: string;
  model: string;
  permission?: string;
  canReadWholeProject: boolean;
  supportsExcerptIsolation: boolean;
  connectionSubmitState?: "ready" | "unknown" | "pending_verify" | "offline" | null;
}

export interface ReviewBudgetBoundaryDto {
  budgetEnabled: boolean;
  budgetUsd?: number | null;
  rawBudgetInput?: string | null;
  estimatedRound1Usd?: number | null;
}

export interface ReviewLaunchApprovalInputDto {
  projectRoot: string;
  workspaceDir?: string | null;
  proposalId: string;
  revision: number;
  originConversationId: string;
  originTurnId?: string | null;
  source: "desktop" | "phone" | "im" | "pet";
  question: string;
  accessScope: ReviewAccessScope;
  inputVersions: ReviewMaterialVersionDto[];
  seats: ReviewLaunchSeatDto[];
  maxRounds?: number | null;
  maxCalls: number;
  budgetBoundary: ReviewBudgetBoundaryDto;
  targetStep?: string | null;
}

export interface ReviewLaunchAssociationDto {
  operationId: string;
  reviewId: string;
  projectRoot: string;
  originConversationId: string;
  originTurnId?: string | null;
  proposalId: string;
  revision: number;
  source: string;
  accessScope: string;
  approvedMaterials: ReviewMaterialVersionDto[];
  reviewerCount: number;
  maxCalls: number;
  budgetUsd?: number | null;
  state: "claimed" | "launched" | "pending_verify" | string;
  createdAt: string;
  updatedAt: string;
}

export interface ReviewLaunchOutcomeDto {
  acquired: boolean;
  blocked: boolean;
  code: string;
  message: string;
  firstRoundCallsToDispatch: number;
  extraExpertCalls: number;
  formalWrites: number;
  materialDiffs: ReviewMaterialDiffDto[];
  association?: ReviewLaunchAssociationDto | null;
  review?: IndependentReviewRecordDto | null;
}

export interface ManualReviewPreviewDto {
  approvalDigest: string;
  materials: ReviewMaterialVersionDto[];
  connections: { seatId: string; model: string; official: boolean; quotedUsdPerCall: number | null }[];
}

export interface ReviewAssociationLookupQueryDto {
  projectRoot: string;
  originConversationId?: string | null;
  operationId?: string | null;
  reviewId?: string | null;
  proposalId?: string | null;
}

/** 从主对话可编辑建议卡构建绑定当前修订号、材料版本、席位只读隔离与预算边界的批准请求。 */
export function buildReviewLaunchApprovalFromProposal(
  proposal: EditableReviewProposalState,
  opts: {
    projectRoot: string;
    workspaceDir?: string | null;
    source?: "desktop" | "phone" | "im" | "pet";
    budgetEnabled?: boolean;
    budgetUsd?: number | null;
    rawBudgetInput?: string | null;
    targetStep?: string | null;
    currentMaterialVersions?: Readonly<Record<string, string>>;
  },
): ReviewLaunchApprovalInputDto {
  const selectedMaterials = proposal.materials.filter((m) => m.selected);
  const inputVersions: ReviewMaterialVersionDto[] = selectedMaterials.map((m) => ({
    path: m.path,
    range: m.range,
    approvedVersion: m.version,
    currentVersion: opts.currentMaterialVersions?.[m.path] ?? m.version,
    approvedSha256: null,
  }));
  const seats: ReviewLaunchSeatDto[] = proposal.seats.map((s) => ({
    slotId: s.id,
    role: "reviewer",
    alias: s.alias,
    profileId: s.profileId || null,
    agentId: s.agentId,
    model: s.model,
    permission: "discuss",
    canReadWholeProject: s.canReadWholeProject,
    supportsExcerptIsolation: s.supportsExcerptIsolation,
    connectionSubmitState: "ready",
  }));

  return {
    projectRoot: opts.projectRoot,
    workspaceDir: opts.workspaceDir ?? null,
    proposalId: proposal.proposalId,
    revision: proposal.revision,
    originConversationId: proposal.originConversationId,
    originTurnId: proposal.originTurnId || null,
    source: opts.source ?? "desktop",
    question: proposal.question,
    accessScope: proposal.accessScope,
    inputVersions,
    seats,
    maxRounds: 1 + Math.max(0, proposal.crossRounds),
    maxCalls: proposal.costSummary.maxCalls,
    budgetBoundary: {
      budgetEnabled: Boolean(opts.budgetEnabled),
      budgetUsd: opts.budgetUsd ?? null,
      rawBudgetInput: opts.rawBudgetInput ?? null,
      estimatedRound1Usd: proposal.costSummary.unknownSeatCount > 0 ? null : proposal.costSummary.knownUsdTotal,
    },
    targetStep: opts.targetStep ?? null,
  };
}

/** 前端零副作用快速预校验（与后端 Rust 权威校验同语义，用于在调用命令前即刻反馈差异；后端仍做终局裁决）。 */
export function precheckReviewLaunchApproval(
  input: ReviewLaunchApprovalInputDto,
  opts?: { workspaceExists?: boolean },
): ReviewLaunchOutcomeDto | null {
  const fail = (
    code: string,
    message: string,
    materialDiffs: ReviewMaterialDiffDto[] = [],
  ): ReviewLaunchOutcomeDto => ({
    acquired: false,
    blocked: true,
    code,
    message,
    firstRoundCallsToDispatch: 0,
    extraExpertCalls: 0,
    formalWrites: 0,
    materialDiffs,
    association: null,
    review: null,
  });

  if (input.workspaceDir?.trim() && opts?.workspaceExists === false) {
    return fail(
      "workspace_missing",
      `指定工作区目录「${input.workspaceDir.trim()}」已消失，已暂停启动且不回退共享目录`,
    );
  }
  if (!input.proposalId.trim() || input.revision < 1 || !input.originConversationId.trim()) {
    return fail("invalid_approval_token", "会审批准缺少提议编号、有效修订号或原会话标识");
  }
  if (input.budgetBoundary.budgetEnabled) {
    const raw = input.budgetBoundary.rawBudgetInput;
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      const parsed = Number(trimmed);
      if (!trimmed || !Number.isFinite(parsed) || parsed <= 0 || Math.round(parsed * 100) < 1) {
        return fail(
          "invalid_budget_guard",
          `预算限额输入「${trimmed || "空"}」无效，未解除花费护栏，已停止启动`,
        );
      }
    }
    const usd = input.budgetBoundary.budgetUsd;
    if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0 || Math.round(usd * 100) < 1) {
      return fail("invalid_budget_guard", "已启用花费护栏但未提供有效金额（须 ≥ $0.01）");
    }
    const est = input.budgetBoundary.estimatedRound1Usd;
    if (typeof est === "number" && Number.isFinite(est) && est > usd + 1e-9) {
      return fail(
        "budget_exceeded",
        `首轮预计花费（$${est.toFixed(2)}）超出已批准预算上限（$${usd.toFixed(2)}）`,
      );
    }
  }

  const reviewers = input.seats.filter((s) => s.role === "reviewer");
  if (reviewers.length < 2) {
    return fail("insufficient_reviewers", "独立会审至少需要 2 位独立只读评审席位");
  }
  for (const s of reviewers) {
    const perm = (s.permission ?? "discuss").trim().toLowerCase();
    if (perm && perm !== "discuss" && perm !== "readonly") {
      return fail(
        "seat_permission_not_readonly",
        `评审席「${s.alias}」请求了非只读权限（${s.permission}），已拒绝启动`,
      );
    }
    if (
      s.connectionSubmitState === "unknown" ||
      s.connectionSubmitState === "pending_verify" ||
      s.connectionSubmitState === "offline"
    ) {
      return fail(
        "unknown_connection_state",
        `评审席「${s.alias}」连接或提交状态为「${s.connectionSubmitState}」，已暂停启动且不自动切换其他连接`,
      );
    }
    if (
      input.accessScope === "selected_excerpts" &&
      s.canReadWholeProject &&
      !s.supportsExcerptIsolation
    ) {
      return fail(
        "scope_cannot_isolate",
        `批准仅限选段摘录，但席位「${s.alias}」当前通道会读取整项目且无法隔离；已暂停启动，请更换通道（不自动扩大权限）`,
      );
    }
  }

  const diffs: ReviewMaterialDiffDto[] = [];
  for (const m of input.inputVersions) {
    const cur = m.currentVersion?.trim();
    const app = m.approvedVersion.trim();
    if (cur && cur !== app) {
      diffs.push({
        path: m.path,
        approvedVersion: app,
        currentVersion: cur,
        reason: `材料版本已由批准时的 ${app} 变更为 ${cur}，旧批准已失效`,
      });
    }
  }
  if (diffs.length > 0) {
    return fail(
      "material_version_changed",
      "材料在开工前已更新，旧批准不执行，请核对材料差异后重新选择",
      diffs,
    );
  }
  return null;
}

const inflightLaunchByKey = new Map<string, Promise<ReviewLaunchOutcomeDto>>();

/** 调用后端持锁原子领取、先落盘原会话↔操作号↔会审关联记录再创建独立会审（同进程并发请求自动合并）。 */
export async function claimAndPrepareIndependentReviewLaunch(
  input: ReviewLaunchApprovalInputDto,
  expectedApprovalDigest: string,
): Promise<ReviewLaunchOutcomeDto> {
  const key = `${input.projectRoot.trim()}::${input.proposalId.trim()}::r${input.revision}`;
  const existing = inflightLaunchByKey.get(key);
  if (existing) {
    const winner = await existing;
    return {
      ...winner,
      acquired: false,
      code: winner.blocked ? winner.code : "already_claimed",
      firstRoundCallsToDispatch: 0,
      extraExpertCalls: 0,
    };
  }

  const task = invoke<ReviewLaunchOutcomeDto>("independent_review_claim_and_launch", { input, expectedApprovalDigest });
  inflightLaunchByKey.set(key, task);
  try {
    return await task;
  } finally {
    inflightLaunchByKey.delete(key);
  }
}

/** 双向反查原会话、操作号、提议号与会审 ID 的持久化关联记录（V50A）。 */
export async function lookupIndependentReviewAssociations(
  query: ReviewAssociationLookupQueryDto,
): Promise<ReviewLaunchAssociationDto[]> {
  const rows = await invoke<ReviewLaunchAssociationDto[]>("independent_review_lookup_association", {
    query,
  });
  return Array.isArray(rows) ? rows : [];
}

/**
 * 确定性跨端单次启动协调器（供桌面/手机桥及 I08–I10 交互夹具对账）：
 * 严格遵循「预检版本/范围/工作区/预算 -> 先写持久关联（写失败零调用）-> 唯一胜出方派发首轮每席 1 次调用」。
 */
export class ReviewLaunchCoordinator {
  private readonly associations: ReviewLaunchAssociationDto[] = [];
  private opSeq = 0;

  submitApproval(
    input: ReviewLaunchApprovalInputDto,
    opts?: {
      workspaceExists?: boolean;
      persistAssociation?: (assoc: ReviewLaunchAssociationDto) => void;
    },
  ): ReviewLaunchOutcomeDto {
    const preBlocked = precheckReviewLaunchApproval(input, {
      workspaceExists: opts?.workspaceExists,
    });
    if (preBlocked) return preBlocked;

    const newer = this.associations.find(
      (a) =>
        a.projectRoot === input.projectRoot &&
        a.proposalId === input.proposalId &&
        a.revision > input.revision,
    );
    if (newer) {
      return {
        acquired: false,
        blocked: true,
        code: "stale_revision",
        message: `提议 ${input.proposalId} 已有更新修订 r${newer.revision}，旧修订 r${input.revision} 不再执行`,
        firstRoundCallsToDispatch: 0,
        extraExpertCalls: 0,
        formalWrites: 0,
        materialDiffs: [],
        association: null,
        review: null,
      };
    }

    const hit = this.associations.find(
      (a) =>
        a.projectRoot === input.projectRoot &&
        a.proposalId === input.proposalId &&
        a.revision === input.revision,
    );
    if (hit) {
      return {
        acquired: false,
        blocked: false,
        code: "already_claimed",
        message: `该批准已由 ${hit.source} 受理（${hit.operationId} -> ${hit.reviewId}），未重复发起`,
        firstRoundCallsToDispatch: 0,
        extraExpertCalls: 0,
        formalWrites: 0,
        materialDiffs: [],
        association: hit,
        review: null,
      };
    }

    this.opSeq += 1;
    const reviewerCount = input.seats.filter((s) => s.role === "reviewer").length;
    const now = new Date().toISOString();
    const assoc: ReviewLaunchAssociationDto = {
      operationId: `rop-${this.opSeq}`,
      reviewId: `rev-${input.proposalId}-r${input.revision}`,
      projectRoot: input.projectRoot,
      originConversationId: input.originConversationId,
      originTurnId: input.originTurnId ?? null,
      proposalId: input.proposalId,
      revision: input.revision,
      source: input.source,
      accessScope: input.accessScope,
      approvedMaterials: [...input.inputVersions],
      reviewerCount,
      maxCalls: input.maxCalls,
      budgetUsd: input.budgetBoundary.budgetEnabled ? (input.budgetBoundary.budgetUsd ?? null) : null,
      state: "launched",
      createdAt: now,
      updatedAt: now,
    };

    try {
      opts?.persistAssociation?.(assoc);
    } catch (err) {
      return {
        acquired: false,
        blocked: true,
        code: "ledger_write_failed",
        message: `持久化关联记录失败，未发起任何专家请求：${err instanceof Error ? err.message : String(err)}`,
        firstRoundCallsToDispatch: 0,
        extraExpertCalls: 0,
        formalWrites: 0,
        materialDiffs: [],
        association: null,
        review: null,
      };
    }

    this.associations.push(assoc);
    return {
      acquired: true,
      blocked: false,
      code: "launched",
      message: `已创建会审 ${assoc.reviewId}（操作号 ${assoc.operationId}），派发首轮 ${reviewerCount} 席请求`,
      firstRoundCallsToDispatch: reviewerCount,
      extraExpertCalls: reviewerCount,
      formalWrites: 0,
      materialDiffs: [],
      association: assoc,
      review: null,
    };
  }

  lookupAssociations(query: ReviewAssociationLookupQueryDto): ReviewLaunchAssociationDto[] {
    return this.associations.filter(
      (a) =>
        a.projectRoot === query.projectRoot &&
        (!query.originConversationId || a.originConversationId === query.originConversationId) &&
        (!query.operationId || a.operationId === query.operationId) &&
        (!query.reviewId || a.reviewId === query.reviewId) &&
        (!query.proposalId || a.proposalId === query.proposalId),
    );
  }
}

export function createReviewLaunchCoordinator(): ReviewLaunchCoordinator {
  return new ReviewLaunchCoordinator();
}

