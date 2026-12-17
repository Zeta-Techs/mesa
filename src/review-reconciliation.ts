/**
 * 独立会审执行状态重读对账、跨重启盲审恢复、结果落盘核验与按尝试号（`attempt`）门控单席重试
 * （R51，验收 V51A / V51B，关闭 M05 / M08，夹具 I11–I13）：
 * - 事件（`done / idle`、重复或乱序事件、应用重启）触发重读真实持久化记录，区分调度结束、结果真实落盘、回执丢失未知与单席明确失败；
 * - 断线或回执丢失并重启时，保留已落盘席位的正式意见并维持首轮两席互不可见，仅将未决席标为「结果待核对」，重启零自动补发（`I11`）；
 * - 仅允许对已明确失败的单个席位递增 `attempt`（`1 -> 2`）新增 1 次请求，已成功席位保持不变，且 `attempt < currentAttempt` 的迟到旧失败事件一律丢弃不覆盖新回复（`I12`）；
 * - 结果写入失败或记录残缺重读不到结果时，即使收到 `done` 与 `idle` 也强制标「结果待核对」、不宣称全员完成、不自动重跑计费（`I13`）。
 */

import { invoke } from "@tauri-apps/api/core";
import type { IndependentReviewRecordDto } from "./independent-review.ts";
import type { ReviewLaunchAssociationDto } from "./review-launch-guard.ts";

export type ReconciledSeatState =
  | "persisted_submitted"
  | "confirmed_failed"
  | "running"
  | "pending_verify"
  | "late";

export interface ReconciledReviewSeatDto {
  slotId: string;
  alias: string;
  attempt: number;
  reconciledState: ReconciledSeatState | string;
  hasPersistedOpinion: boolean;
  canRetrySingleSeat: boolean;
  detail?: string | null;
}

export interface ReviewReconciliationInputDto {
  projectRoot: string;
  reviewId: string;
  schedulerSignal: "running" | "done" | "idle" | "restarted" | "write_failed";
  liveRunningSlotIds?: string[];
  persistenceFailedSlotIds?: string[];
}

export interface ReviewReconciliationReportDto {
  reviewId: string;
  overallState: "running" | "awaiting_judgment" | "partial_failed" | "pending_verify" | string;
  statusBadge: string;
  canClaimAllCompleted: boolean;
  round1BlindIsolated: boolean;
  autoRerunCalls: number;
  seats: ReconciledReviewSeatDto[];
  association?: ReviewLaunchAssociationDto | null;
  record?: IndependentReviewRecordDto | null;
}

export interface AttemptGatedReviewEventInputDto {
  projectRoot: string;
  reviewId: string;
  slotId: string;
  attempt: number;
  kind: "reply" | "failed" | "timeout" | "interrupted";
  text?: string;
  reason?: string | null;
}

export interface AttemptGatedReviewEventResultDto {
  verdict:
    | "accepted"
    | "marked_absent"
    | "duplicate_ignored"
    | "stale_attempt_ignored"
    | "marked_late"
    | string;
  currentAttempt: number;
  record: IndependentReviewRecordDto;
}

export interface SingleSeatRetryInputDto {
  projectRoot: string;
  reviewId: string;
  slotId: string;
}

export interface SingleSeatRetryOutcomeDto {
  armed: boolean;
  slotId: string;
  newAttempt: number;
  additionalExpertCalls: number;
  message: string;
  record: IndependentReviewRecordDto;
}

export async function reconcileIndependentReviewExecution(
  input: ReviewReconciliationInputDto,
): Promise<ReviewReconciliationReportDto> {
  return invoke<ReviewReconciliationReportDto>("independent_review_reconcile_execution", {
    input: {
      ...input,
      liveRunningSlotIds: input.liveRunningSlotIds ?? [],
      persistenceFailedSlotIds: input.persistenceFailedSlotIds ?? [],
    },
  });
}

export async function recordAttemptGatedReviewEvent(
  input: AttemptGatedReviewEventInputDto,
): Promise<AttemptGatedReviewEventResultDto> {
  return invoke<AttemptGatedReviewEventResultDto>("independent_review_record_attempt_event", {
    input: {
      ...input,
      text: input.text ?? "",
      reason: input.reason ?? null,
    },
  });
}

export async function retryFailedIndependentReviewSeat(
  input: SingleSeatRetryInputDto,
): Promise<SingleSeatRetryOutcomeDto> {
  return invoke<SingleSeatRetryOutcomeDto>("independent_review_retry_seat", { input });
}

interface PersistedSeatRow {
  slotId: string;
  alias: string;
  attempt: number;
  status: "pending" | "submitted" | "absent" | "late";
  opinionText: string;
  absentReason: string | null;
  duplicateIgnoredCount: number;
}

/**
 * 确定性执行状态重读对账与单席尝试号门控器（与后端 `desk_broker/review_reconcile.rs` 语义对齐，供 UI 离线兜底与 I11–I13 夹具对账）：
 * - 只有真实写入持久化存储（`persistedDisk`）的正式意见才算完成，内存调度信号 `done / idle` 绝不能绕过落盘重读；
 * - 任何超时、断线、重启或写入失败均不触发自动重跑（`autoRerunCalls === 0`）；
 * - 单席重试只对已确认失败席递增 `attempt` 并加 1 次调用，迟到的旧 `attempt` 事件严格丢弃。
 */
export class ReviewExecutionReconciler {
  private readonly reviewId: string;
  private readonly originConversationId: string;
  private stage: "round1_blind" | "cross_challenge" | "synthesizing" | "completed" = "round1_blind";
  private persistedSeats: PersistedSeatRow[];
  private liveRunning = new Set<string>();
  private persistenceFailed = new Set<string>();
  private totalExpertCallsDispatched = 0;

  constructor(opts: {
    reviewId: string;
    originConversationId: string;
    seats: readonly { slotId: string; alias: string }[];
  }) {
    this.reviewId = opts.reviewId;
    this.originConversationId = opts.originConversationId;
    this.persistedSeats = opts.seats.map((s) => ({
      slotId: s.slotId,
      alias: s.alias,
      attempt: 1,
      status: "pending",
      opinionText: "",
      absentReason: null,
      duplicateIgnoredCount: 0,
    }));
  }

  dispatchRound1(): { extraExpertCalls: number; round1BlindIsolated: boolean } {
    for (const s of this.persistedSeats) {
      this.liveRunning.add(s.slotId);
    }
    this.totalExpertCallsDispatched += this.persistedSeats.length;
    return {
      extraExpertCalls: this.totalExpertCallsDispatched,
      round1BlindIsolated: this.stage === "round1_blind",
    };
  }

  canSeatReadPeerDuringRound1(fromSlotId: string, targetSlotId: string): boolean {
    if (fromSlotId === targetSlotId) return true;
    return this.stage !== "round1_blind";
  }

  receiveSeatEvent(
    event: {
      slotId: string;
      attempt: number;
      kind: "reply" | "failed" | "timeout";
      text?: string;
      reason?: string;
    },
    opts?: { simulatePersistFailure?: boolean },
  ): {
    verdict: "accepted" | "marked_absent" | "duplicate_ignored" | "stale_attempt_ignored" | "persist_failed";
    extraExpertCalls: number;
    formalWrites: 0;
  } {
    const seat = this.persistedSeats.find((s) => s.slotId === event.slotId);
    if (!seat) {
      throw new Error(`未知评审席位：${event.slotId}`);
    }
    if (event.attempt < seat.attempt) {
      return {
        verdict: "stale_attempt_ignored",
        extraExpertCalls: this.totalExpertCallsDispatched,
        formalWrites: 0,
      };
    }

    this.liveRunning.delete(seat.slotId);

    if (opts?.simulatePersistFailure) {
      this.persistenceFailed.add(seat.slotId);
      return {
        verdict: "persist_failed",
        extraExpertCalls: this.totalExpertCallsDispatched,
        formalWrites: 0,
      };
    }

    if (event.kind === "failed" || event.kind === "timeout") {
      if (seat.status === "submitted") {
        return {
          verdict: "duplicate_ignored",
          extraExpertCalls: this.totalExpertCallsDispatched,
          formalWrites: 0,
        };
      }
      seat.status = "absent";
      seat.opinionText = "";
      seat.absentReason = event.reason ?? (event.kind === "timeout" ? "评审超时" : "评审失败");
      return {
        verdict: "marked_absent",
        extraExpertCalls: this.totalExpertCallsDispatched,
        formalWrites: 0,
      };
    }

    if (seat.status === "submitted") {
      seat.duplicateIgnoredCount += 1;
      return {
        verdict: "duplicate_ignored",
        extraExpertCalls: this.totalExpertCallsDispatched,
        formalWrites: 0,
      };
    }
    seat.status = "submitted";
    seat.opinionText = (event.text ?? "").trim();
    this.persistenceFailed.delete(seat.slotId);
    return {
      verdict: "accepted",
      extraExpertCalls: this.totalExpertCallsDispatched,
      formalWrites: 0,
    };
  }

  simulateRestart(): ReviewReconciliationReportDto {
    // 重启清空进程内活动运行表，从持久化座位状态重读对账，绝不自动补发
    this.liveRunning.clear();
    return this.reconcile("restarted");
  }

  approveSingleSeatRetry(slotId: string): {
    armed: boolean;
    newAttempt: number;
    extraExpertCalls: number;
    formalWrites: 0;
  } {
    const seat = this.persistedSeats.find((s) => s.slotId === slotId);
    if (!seat) {
      throw new Error(`找不到评审席位：${slotId}`);
    }
    if (seat.status === "submitted") {
      throw new Error(`席位 ${seat.alias} 已保存结果，不重复请求`);
    }
    if (seat.status !== "absent") {
      throw new Error(`席位 ${seat.alias} 尚未确认失败，须先核对状态`);
    }
    seat.attempt += 1;
    seat.status = "pending";
    seat.opinionText = "";
    seat.absentReason = null;
    this.persistenceFailed.delete(seat.slotId);
    this.liveRunning.add(seat.slotId);
    this.totalExpertCallsDispatched += 1;
    return {
      armed: true,
      newAttempt: seat.attempt,
      extraExpertCalls: this.totalExpertCallsDispatched,
      formalWrites: 0,
    };
  }

  reconcile(
    schedulerSignal: "running" | "done" | "idle" | "restarted" | "write_failed",
    opts?: { simulateCorruptedRecord?: boolean },
  ): ReviewReconciliationReportDto {
    if (opts?.simulateCorruptedRecord) {
      return {
        reviewId: this.reviewId,
        overallState: "pending_verify",
        statusBadge: "结果待核对",
        canClaimAllCompleted: false,
        round1BlindIsolated: this.stage === "round1_blind",
        autoRerunCalls: 0,
        seats: [],
        association: null,
        record: null,
      };
    }

    const finishedSignal =
      schedulerSignal === "done" ||
      schedulerSignal === "idle" ||
      schedulerSignal === "restarted" ||
      schedulerSignal === "write_failed";

    let persistedCount = 0;
    let hasPendingVerify = false;
    let hasFailed = false;
    let hasRunning = false;

    const seats: ReconciledReviewSeatDto[] = this.persistedSeats.map((s) => {
      const writeFailed = this.persistenceFailed.has(s.slotId);
      const isLive = this.liveRunning.has(s.slotId);
      const persistedOk = s.status === "submitted" && s.opinionText.length > 0 && !writeFailed;

      if (persistedOk) {
        persistedCount += 1;
        return {
          slotId: s.slotId,
          alias: s.alias,
          attempt: s.attempt,
          reconciledState: "persisted_submitted",
          hasPersistedOpinion: true,
          canRetrySingleSeat: false,
          detail: "结果已持久化",
        };
      }
      if (writeFailed) {
        hasPendingVerify = true;
        return {
          slotId: s.slotId,
          alias: s.alias,
          attempt: s.attempt,
          reconciledState: "pending_verify",
          hasPersistedOpinion: false,
          canRetrySingleSeat: false,
          detail: "结果无法持久化，重读不到结果，标结果待核对",
        };
      }
      if (s.status === "absent") {
        hasFailed = true;
        return {
          slotId: s.slotId,
          alias: s.alias,
          attempt: s.attempt,
          reconciledState: "confirmed_failed",
          hasPersistedOpinion: false,
          canRetrySingleSeat: this.stage === "round1_blind",
          detail: s.absentReason,
        };
      }
      if (isLive && !finishedSignal) {
        hasRunning = true;
        return {
          slotId: s.slotId,
          alias: s.alias,
          attempt: s.attempt,
          reconciledState: "running",
          hasPersistedOpinion: false,
          canRetrySingleSeat: false,
          detail: "首轮独立执行中",
        };
      }
      hasPendingVerify = true;
      return {
        slotId: s.slotId,
        alias: s.alias,
        attempt: s.attempt,
        reconciledState: "pending_verify",
        hasPersistedOpinion: false,
        canRetrySingleSeat: false,
        detail: "回执丢失或状态未决，只核对未决席，不自动补发",
      };
    });

    const allCompleted =
      this.persistedSeats.length >= 2 &&
      persistedCount === this.persistedSeats.length &&
      !hasPendingVerify;

    const overallState = hasPendingVerify
      ? "pending_verify"
      : hasRunning
        ? "running"
        : allCompleted
          ? "awaiting_judgment"
          : hasFailed
            ? "partial_failed"
            : "pending_verify";

    const statusBadge =
      overallState === "pending_verify"
        ? "结果待核对"
        : overallState === "running"
          ? "首轮盲审进行中"
          : overallState === "awaiting_judgment"
            ? "首轮全部落盘 · 待你裁决"
            : "单席失败 · 可单独重试失败席";

    return {
      reviewId: this.reviewId,
      overallState,
      statusBadge,
      canClaimAllCompleted: allCompleted,
      round1BlindIsolated: this.stage === "round1_blind",
      autoRerunCalls: 0,
      seats,
      association: {
        operationId: `rop-${this.reviewId}`,
        reviewId: this.reviewId,
        projectRoot: "",
        originConversationId: this.originConversationId,
        proposalId: this.reviewId,
        revision: 1,
        source: "desktop",
        accessScope: "selected_excerpts",
        approvedMaterials: [],
        reviewerCount: this.persistedSeats.length,
        maxCalls: this.persistedSeats.length * 2,
        state: "launched",
        createdAt: "",
        updatedAt: "",
      },
      record: null,
    };
  }

  getTotalExpertCalls(): number {
    return this.totalExpertCallsDispatched;
  }
}

export function createReviewExecutionReconciler(opts: {
  reviewId: string;
  originConversationId: string;
  seats: readonly { slotId: string; alias: string }[];
}): ReviewExecutionReconciler {
  return new ReviewExecutionReconciler(opts);
}
