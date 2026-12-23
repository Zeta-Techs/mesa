import { useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  EyeOff,
  FileDiff,
  FileSearch,
  Lock,
  MessageSquarePlus,
  Scale,
  Send,
  X,
  XCircle,
} from "lucide-react";
import { Modal } from "./Modal";
import ReviewWritebackModal from "./ReviewWritebackModal";
import { resolvePendingReviewFollowup } from "./ReviewReplyCard";
import {
  buildOfflineReviewReconciler,
  deliveryStatusLabel,
  evaluateBlindReviewIntegrity,
  evaluateOpinionLedgerSummary,
  formatReviewSuggestionForComposer,
  ledgerStatusBadge,
  listRetryableReviewSeats,
  reviewStageLabel,
  sanitizeLimitedOpinionText,
  sanitizeNonStrictBlindText,
  type IndependentReviewRecordDto,
  type ReviewOutcomeInputDto,
  type UnifiedMessageRecordDto,
} from "../independent-review";
import { appendOpinionToMainComposerDraft, draftKeyFor } from "../composer-drafts";
import {
  lookupIndependentReviewAssociations,
  type ReviewLaunchAssociationDto,
} from "../review-launch-guard";
import {
  reconcileIndependentReviewExecution,
  retryFailedIndependentReviewSeat,
  type ReviewReconciliationReportDto,
} from "../review-reconciliation";
import { createReviewOriginReturnRouter } from "../review-return-routing";
import Select from "./Select";

const panelOriginReturnRouter = createReviewOriginReturnRouter();

/**
 * 协作桌 / 主对话顶部醒目的「未送达」提示横幅：
 * 跨会话消息送达失败时明确写出接收方、唯一通道与失败原因，不自动改走另一通道重发。
 */
export function UndeliveredMessagesBanner({
  records,
  onDismiss,
}: {
  records: readonly UnifiedMessageRecordDto[];
  onDismiss?: (messageId: string) => void;
}) {
  const failed = records.filter((r) => r.status === "undelivered");
  if (failed.length === 0) return null;
  return (
    <div
      role="alert"
      data-unified-undelivered-banner="1"
      className="space-y-1 border-b border-warn-text/30 bg-warn/40 px-3 py-1.5 text-micro text-l1"
    >
      {failed.slice(0, 3).map((item) => (
        <div
          key={item.messageId}
          data-undelivered-item={item.messageId}
          className="flex flex-wrap items-center gap-2"
        >
          <XCircle size={12} strokeWidth={1.9} className="shrink-0 text-warn-text" />
          <span className="font-medium text-warn-text">未送达</span>
          <span className="min-w-0 flex-1 truncate text-l2">
            {item.fromLabel} → {item.toLabel}（通道：
            {item.channel === "desk"
              ? "协作桌投递"
              : item.channel === "project_mail"
                ? "项目内传话"
                : "无可用通道"}
            ）：{item.failureReason || "目标会话未能接收，未改道重发"}
          </span>
          {onDismiss && (
            <button
              type="button"
              data-dismiss-undelivered={item.messageId}
              onClick={() => onDismiss(item.messageId)}
              className="rounded px-1.5 py-0.5 text-l3 hover:bg-hover hover:text-l1"
              aria-label={`关闭未送达提醒 ${item.messageId}`}
            >
              <X size={11} strokeWidth={2} />
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

/**
 * 独立会审意见台账、阶段授权、结构化结果卡与统一送达记录查看面板（T16a）：
 * - 首轮盲审（`round1_blind`）期间隐藏各评审意见正文，防止未经授权提前交叉泄露；
 * - 用户点击授权才推进到质疑（`cross_challenge`）或汇总（`synthesizing`）；
 * - 任一评审缺席或仅一方提交时，强制展示「有限意见」与缺席者名单，绝不展示「达成共识」；
 * - 建议修改条目带稳定 `id` 并持久化至 `.ccode/local/independent-reviews.json`，关闭重开窗口仍可查看（本任务只展示与保存，不写任务书）。
 */
export default function IndependentReviewPanel({
  open,
  projectRoot = null,
  records,
  selectedReviewId,
  deliveries = [],
  onSelectReview,
  onClose,
  onAuthorizeStage,
  onSaveOutcome,
  onWithdrawDelivery,
  onInsertToMainComposer,
  onReviewUpdated,
  onRetrySeat,
}: {
  open: boolean;
  projectRoot?: string | null;
  records: readonly IndependentReviewRecordDto[];
  selectedReviewId: string | null;
  deliveries?: readonly UnifiedMessageRecordDto[];
  onSelectReview: (reviewId: string) => void;
  onClose: () => void;
  onAuthorizeStage: (
    reviewId: string,
    nextStage: "cross_challenge" | "synthesizing" | "completed",
  ) => Promise<void> | void;
  onSaveOutcome: (
    reviewId: string,
    outcome: ReviewOutcomeInputDto,
    markCompleted: boolean,
  ) => Promise<void> | void;
  onWithdrawDelivery?: (messageId: string) => Promise<void> | void;
  onInsertToMainComposer?: (review: IndependentReviewRecordDto, text: string) => void;
  onReviewUpdated?: (updated: IndependentReviewRecordDto) => void;
  onRetrySeat?: (reviewId: string, slotId: string) => Promise<void> | void;
}) {
  const active =
    records.find((r) => r.reviewId === selectedReviewId) ?? records[0] ?? null;

  const [busy, setBusy] = useState(false);
  const [summaryDraft, setSummaryDraft] = useState("");
  const [divergenceDraft, setDivergenceDraft] = useState("");
  const [checkedSuggestionIds, setCheckedSuggestionIds] = useState<string[]>([]);
  const [writebackOpen, setWritebackOpen] = useState(false);

  useEffect(() => {
    setCheckedSuggestionIds([]);
    setWritebackOpen(false);
  }, [active?.reviewId]);

  useEffect(() => {
    if (!active?.outcome) {
      setSummaryDraft("");
      setDivergenceDraft("");
      return;
    }
    setSummaryDraft(active.outcome.summaryText);
    setDivergenceDraft(active.outcome.divergences.join("\n"));
  }, [active?.reviewId, active?.outcome]);

  const [launchAssoc, setLaunchAssoc] = useState<ReviewLaunchAssociationDto | null>(null);

  useEffect(() => {
    let alive = true;
    if (!open || !active?.projectRoot || !active.reviewId) {
      setLaunchAssoc(null);
      return;
    }
    void lookupIndependentReviewAssociations({
      projectRoot: active.projectRoot,
      reviewId: active.reviewId,
    })
      .then((rows) => {
        if (!alive) return;
        const first = rows[0] ?? null;
        setLaunchAssoc(first);
        if (first) {
          panelOriginReturnRouter.registerOriginCard(
            {
              projectId: active.projectRoot,
              projectName: active.projectRoot,
              projectRoot: active.projectRoot,
              originConversationId: first.originConversationId,
              reviewId: active.reviewId,
            },
            active.ledger.map((e) => e.slotId),
          );
        }
      })
      .catch(() => {
        if (alive) setLaunchAssoc(null);
      });
    return () => {
      alive = false;
    };
  }, [open, active?.projectRoot, active?.reviewId]);

  const [reconcileReport, setReconcileReport] = useState<ReviewReconciliationReportDto | null>(
    null,
  );

  useEffect(() => {
    let alive = true;
    if (!open || !active?.projectRoot || !active.reviewId) {
      setReconcileReport(null);
      return;
    }
    void reconcileIndependentReviewExecution({
      projectRoot: active.projectRoot,
      reviewId: active.reviewId,
      schedulerSignal: "idle",
    })
      .then((rep) => {
        if (alive) setReconcileReport(rep ?? null);
      })
      .catch(() => {
        if (alive) {
          const hasUnpersistedSubmitted = active.ledger.some(
            (e) => e.status === "submitted" && !e.opinionText.trim(),
          );
          setReconcileReport(
            hasUnpersistedSubmitted
              ? buildOfflineReviewReconciler(active).reconciler.reconcile("write_failed")
              : null,
          );
        }
      });
    return () => {
      alive = false;
    };
  }, [open, active?.projectRoot, active?.reviewId, active?.updatedAt]);

  if (!open) return null;

  const outcome = active?.outcome ?? null;
  const fallbackEval = active
    ? evaluateOpinionLedgerSummary({
        reviewerSlots: active.members
          .filter((m) => m.role === "reviewer")
          .map((m) => ({ slotId: m.slotId, alias: m.alias, model: m.model })),
        ledger: active.ledger,
        rawSummaryDraft: outcome?.summaryText ?? "",
      })
    : null;
  const isLimited = outcome ? outcome.isLimitedOpinion : Boolean(fallbackEval?.isLimitedOpinion);
  const submittedCount = active
    ? active.ledger.filter((e) => e.status === "submitted").length
    : 0;
  const reviewerTotal = active
    ? active.members.filter((m) => m.role === "reviewer").length
    : 0;
  const hasTargetTaskbook = Boolean(active?.targetStep && active.targetStep.trim());
  const blindIntegrity = active
    ? (active.blindIntegrity ?? evaluateBlindReviewIntegrity(active.members))
    : null;
  const canClaimStrictBlind = blindIntegrity ? blindIntegrity.canClaimStrictBlind : true;
  const retryableSeatIds = new Set(
    active ? listRetryableReviewSeats(active.ledger).map((s) => s.slotId) : [],
  );
  const partialOpinionBadge =
    outcome?.partialOpinionLabel ??
    (isLimited && submittedCount > 0 && submittedCount < reviewerTotal
      ? `部分意见（仅 ${submittedCount}/${reviewerTotal} 席返回）`
      : null);

  function toggleSuggestionCheck(suggestionId: string) {
    setCheckedSuggestionIds((prev) =>
      prev.includes(suggestionId)
        ? prev.filter((id) => id !== suggestionId)
        : [...prev, suggestionId],
    );
  }

  async function runAction(fn: () => Promise<void> | void) {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={
        <span className="inline-flex items-center gap-2">
          <Scale size={15} strokeWidth={1.8} className="text-cta" />
          <span>独立会审台账与结果</span>
          {active && (
            <span
              data-review-stage-pill={active.stage}
              className="rounded-full bg-cta/12 px-2 py-0.5 text-micro font-medium text-cta"
            >
              {reviewStageLabel(active.stage)}
            </span>
          )}
        </span>
      }
      description="意见台账由后端维护：同一评审每轮只计首条正式意见，截止后到达标迟到，中断标缺席；缺席或仅一方完成时标为有限意见。"
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-micro text-l4">
            记录保存在本项目 .ccode/local/independent-reviews.json，重开窗口仍可查阅
          </span>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-hairline px-3 py-1.5 text-xs text-l2 hover:bg-hover hover:text-l1"
          >
            关闭
          </button>
        </div>
      }
    >
      {!active ? (
        <p className="py-8 text-center text-xs text-l4">当前项目暂无独立会审记录。</p>
      ) : (
        <div className="space-y-4" data-independent-review-panel={active.reviewId}>
          {/* 历史场次切换 */}
          {records.length > 1 && (
            <div className="flex items-center gap-2">
              <span className="text-micro text-l3">切换会审场次：</span>
              <Select
                data-review-history-select="1"
                value={active.reviewId}
                onChange={(e) => onSelectReview(e.target.value)}
                className="h-7 flex-1 rounded-md border border-field bg-canvas px-2 text-xs text-l1 outline-none focus:border-cta"
              >
                {records.map((r) => (
                  <option key={r.reviewId} value={r.reviewId}>
                    {r.question.slice(0, 42)} · {reviewStageLabel(r.stage)}
                  </option>
                ))}
              </Select>
            </div>
          )}

          {/* 会审问题与共享材料摘要 */}
          <div className="rounded-xl border border-hairline bg-inset/40 p-3 text-xs">
            <div className="font-medium text-l1">会审问题：{active.question}</div>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-micro text-l3">
              <span>轮数上限：{active.maxRounds} 轮</span>
              {active.budgetUsd != null && active.budgetUsd > 0 && (
                <span>花费上限：${active.budgetUsd}</span>
              )}
              <span>
                共享材料：
                {active.sharedFiles.length > 0 ? active.sharedFiles.join("、") : "仅问题正文"}
              </span>
              <span
                data-review-target-badge={hasTargetTaskbook ? active.targetStep! : "none"}
                className="rounded bg-canvas px-1.5 py-0.5 font-medium text-l2"
              >
                {hasTargetTaskbook
                  ? `目标任务书：${active.targetStep}${
                      active.baselineRevision ? `（基线 ${active.baselineRevision.slice(0, 8)}）` : ""
                    }`
                  : "不针对任务书"}
              </span>
              {launchAssoc && (
                <span
                  data-review-launch-association={launchAssoc.operationId}
                  className="rounded bg-canvas px-1.5 py-0.5 text-l3"
                >
                  来源会话：{launchAssoc.originConversationId} · 操作号：{launchAssoc.operationId}
                </span>
              )}
              {reconcileReport && reconcileReport.overallState === "pending_verify" && (
                <span
                  data-review-reconcile-badge={reconcileReport.overallState}
                  className="rounded bg-warn/60 px-1.5 py-0.5 font-medium text-warn-text"
                >
                  {reconcileReport.statusBadge}（未宣称全员完成 · 不自动补发计费）
                </span>
              )}
            </div>
            {blindIntegrity && (
              <div
                data-review-blind-integrity={blindIntegrity.integrityLevel}
                className={`mt-1.5 flex flex-wrap items-center gap-1.5 text-micro ${
                  blindIntegrity.canClaimStrictBlind ? "text-done" : "text-warn-text"
                }`}
              >
                {!blindIntegrity.canClaimStrictBlind && (
                  <AlertTriangle size={11.5} strokeWidth={1.9} />
                )}
                <span className="font-medium">{blindIntegrity.statusBadge}</span>
                {blindIntegrity.downgradeReasons.length > 0 && (
                  <span>· {blindIntegrity.downgradeReasons.join("；")}</span>
                )}
              </div>
            )}
          </div>

          {/* 意见台账列表 */}
          <div className="space-y-2" data-review-ledger-list="1">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-l1">
                评审意见台账（有效正式意见 {submittedCount}/{reviewerTotal}）
              </span>
              <span className="inline-flex items-center gap-1 text-micro text-l4">
                <Lock size={11} />
                <span>评审席固定只读 · 重复回信仅计首次正式提交</span>
              </span>
            </div>

            {active.ledger.map((entry) => {
              const badge = ledgerStatusBadge(entry.status);
              const blindLocked = active.stage === "round1_blind";
              return (
                <div
                  key={entry.slotId}
                  data-review-ledger-slot={entry.slotId}
                  data-review-ledger-status={entry.status}
                  className="rounded-xl border border-hairline bg-canvas/80 p-3 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-l1">{entry.alias}</span>
                      <span className="rounded bg-inset px-1.5 py-0.5 font-mono text-micro text-l4">
                        {entry.model || entry.agentId}
                      </span>
                      {(entry.attempt ?? 1) > 1 && (
                        <span
                          data-review-attempt-badge={String(entry.attempt)}
                          className="rounded bg-cta-pill px-1.5 py-0.5 text-micro font-medium text-cta-pill-text"
                        >
                          尝试 #{entry.attempt}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      {entry.duplicateIgnoredCount > 0 && (
                        <span
                          data-review-dup-badge={entry.slotId}
                          className="rounded-full border border-hairline bg-inset px-2 py-0.5 text-micro text-l3"
                        >
                          重复回信已忽略 ×{entry.duplicateIgnoredCount}（只计 1 次）
                        </span>
                      )}
                      <span
                        className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-micro font-medium ${
                          badge.tone === "ok"
                            ? "bg-done/15 text-done"
                            : badge.tone === "warn"
                              ? "bg-warn/60 text-warn-text"
                              : "bg-cta/12 text-cta"
                        }`}
                      >
                        {entry.status === "submitted" ? (
                          <CheckCircle2 size={11} />
                        ) : entry.status === "late" ? (
                          <Clock size={11} />
                        ) : entry.status === "absent" ? (
                          <AlertTriangle size={11} />
                        ) : null}
                        <span>{badge.label}</span>
                      </span>
                      {(onRetrySeat || onReviewUpdated) && retryableSeatIds.has(entry.slotId) && (
                        <button
                          type="button"
                          disabled={busy}
                          data-review-retry-seat={entry.slotId}
                          onClick={() =>
                            void runAction(async () => {
                              if (onRetrySeat) {
                                await onRetrySeat(active.reviewId, entry.slotId);
                                return;
                              }
                              const out = await retryFailedIndependentReviewSeat({
                                projectRoot: active.projectRoot,
                                reviewId: active.reviewId,
                                slotId: entry.slotId,
                              });
                              onReviewUpdated?.(out.record);
                            })
                          }
                          className="rounded border border-hairline bg-canvas px-2 py-0.5 text-micro text-l2 hover:bg-hover hover:text-l1 disabled:opacity-45"
                        >
                          仅重试此席
                        </button>
                      )}
                    </div>
                  </div>

                  {blindLocked ? (
                    <p className="mt-2 flex items-center gap-1.5 text-micro text-l4">
                      <EyeOff size={12} className="shrink-0" />
                      <span>
                        {entry.status === "submitted"
                          ? "已收到首轮独立意见（首轮盲审隔离中，点击下方授权按钮后揭晓内容）"
                          : entry.status === "absent"
                            ? `缺席原因：${entry.absentReason || "会话中断"}`
                            : "等待首轮独立评审回复…"}
                      </span>
                    </p>
                  ) : entry.status === "submitted" ? (
                    <p className="mt-2 whitespace-pre-wrap text-xs text-l2">{entry.opinionText}</p>
                  ) : entry.status === "late" ? (
                    <p className="mt-2 text-micro text-warn-text">
                      该回复在首轮截止推进后才到达，已标为「迟到」，不计入本轮会审结论。
                    </p>
                  ) : entry.status === "absent" ? (
                    <p className="mt-2 text-micro text-warn-text">
                      缺席原因：{entry.absentReason || "中途中断或未完成"}（未使用任何半截残留内容）。
                    </p>
                  ) : (
                    <p className="mt-2 text-micro text-l4">尚未提交正式意见。</p>
                  )}

                  {!blindLocked && (active.followups?.filter((f) => f.slotId === entry.slotId) ?? []).length > 0 && (
                    <div
                      data-review-seat-followups={entry.slotId}
                      className="mt-2.5 space-y-2 border-t border-hairline/70 pt-2"
                    >
                      <div className="text-micro font-medium text-l3">单席追问记录</div>
                      {(active.followups ?? [])
                        .filter((f) => f.slotId === entry.slotId)
                        .map((item) => (
                          <div
                            key={item.id}
                            className="space-y-1 border-l-2 border-hairline pl-2.5 text-xs"
                          >
                            <div className="whitespace-pre-wrap break-words font-medium text-l1">
                              追问：{item.question}
                            </div>
                            <div className="whitespace-pre-wrap break-words text-l2">
                              {item.reply ||
                                (item.status === "pending_verify" ? "结果待核对" : "追问未完成")}
                            </div>
                            {item.reason && (
                              <div className="break-words text-micro text-l3">{item.reason}</div>
                            )}
                            {item.status === "pending_verify" && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                  void runAction(async () => {
                                    const updated = await resolvePendingReviewFollowup(
                                      active.projectRoot,
                                      active.reviewId,
                                      item.id,
                                    );
                                    if (updated) onReviewUpdated?.(updated);
                                  })
                                }
                                className="rounded border border-hairline bg-canvas px-2 py-0.5 text-micro text-l2 hover:bg-hover hover:text-l1 disabled:opacity-45"
                              >
                                标为未收到
                              </button>
                            )}
                          </div>
                        ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* 阶段授权推进操作区 */}
          {active.stage === "round1_blind" && (
            <div
              data-review-auth-bar="1"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-cta/35 bg-cta/8 p-3 text-xs"
            >
              <span className="text-l2">
                首轮盲审隔离生效中：点击授权前，评审与主持均不可跨栏读取或转发首轮意见。
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={busy}
                  data-review-advance="cross_challenge"
                  onClick={() =>
                    void runAction(() => onAuthorizeStage(active.reviewId, "cross_challenge"))
                  }
                  className="rounded-md border border-field bg-canvas px-2.5 py-1.5 text-xs font-medium text-l1 hover:bg-hover disabled:opacity-45"
                >
                  授权进入质疑
                </button>
                <button
                  type="button"
                  disabled={busy}
                  data-review-advance="synthesizing"
                  onClick={() =>
                    void runAction(() => onAuthorizeStage(active.reviewId, "synthesizing"))
                  }
                  className="rounded-md border border-cta-bd bg-cta px-3 py-1.5 text-xs font-medium text-cta-text hover:brightness-105 disabled:opacity-45"
                >
                  授权汇总结果
                </button>
              </div>
            </div>
          )}

          {active.stage === "cross_challenge" && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-hairline bg-inset/40 p-3 text-xs">
              <span className="text-l2">已授权开放交叉质疑；讨论充分后可定格并汇总会审结果。</span>
              <button
                type="button"
                disabled={busy}
                data-review-advance="synthesizing"
                onClick={() =>
                  void runAction(() => onAuthorizeStage(active.reviewId, "synthesizing"))
                }
                className="rounded-md border border-cta-bd bg-cta px-3 py-1.5 text-xs font-medium text-cta-text hover:brightness-105 disabled:opacity-45"
              >
                进入汇总结果
              </button>
            </div>
          )}

          {/* 会审结构化结果卡 */}
          {outcome && (
            <div
              data-independent-review-outcome="1"
              className="space-y-3 rounded-xl border border-field bg-canvas p-3.5 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-l1">会审结果</span>
                  {isLimited ? (
                    <>
                      <span
                        data-review-limited-badge="1"
                        className="inline-flex items-center gap-1 rounded-full border border-warn-text/30 bg-warn/60 px-2.5 py-0.5 text-micro font-semibold text-warn-text"
                      >
                        <AlertTriangle size={11} />
                        <span>有限意见</span>
                      </span>
                      {partialOpinionBadge && (
                        <span
                          data-review-partial-opinion="1"
                          className="rounded-full border border-warn-text/30 bg-warn/35 px-2 py-0.5 text-micro font-medium text-warn-text"
                        >
                          {partialOpinionBadge}
                        </span>
                      )}
                    </>
                  ) : (
                    <span className="rounded-full bg-done/15 px-2.5 py-0.5 text-micro font-medium text-done">
                      {sanitizeNonStrictBlindText(outcome.statusLabel, canClaimStrictBlind)}
                    </span>
                  )}
                </div>
              </div>

              {/* 缺席者列表（有限意见必现） */}
              {outcome.absentReviewers.length > 0 && (
                <div
                  data-review-absent-list="1"
                  className="rounded-lg border border-warn-text/30 bg-warn/30 px-3 py-2 text-micro text-warn-text"
                >
                  <span className="font-medium">缺席 / 未计入本轮结论评审：</span>
                  {outcome.absentReviewers
                    .map((a) => `${a.alias}（${a.reason}）`)
                    .join("、")}
                </div>
              )}

              {/* 总结（有限意见下二次强制剥离「达成共识」，非严格盲审下剥离冒称字样） */}
              <p className="whitespace-pre-wrap text-xs text-l2">
                {sanitizeNonStrictBlindText(
                  isLimited
                    ? sanitizeLimitedOpinionText(outcome.summaryText)
                    : outcome.summaryText,
                  canClaimStrictBlind,
                )}
              </p>

              {/* 共识：仅在非有限意见且 canClaimConsensus 时才允许展示 */}
              {!isLimited && outcome.canClaimConsensus && outcome.consensus.length > 0 && (
                <div data-review-consensus-section="1" className="space-y-1">
                  <div className="font-medium text-l1">共识</div>
                  <ul className="list-disc space-y-0.5 pl-4 text-l2">
                    {outcome.consensus.map((c, idx) => (
                      <li key={idx}>{c}</li>
                    ))}
                  </ul>
                </div>
              )}

              {/* 分歧 */}
              {outcome.divergences.length > 0 && (
                <div data-review-divergence-section="1" className="space-y-1">
                  <div className="font-medium text-l1">分歧与不同视角</div>
                  <ul className="list-disc space-y-0.5 pl-4 text-l2">
                    {outcome.divergences.map((d, idx) => (
                      <li key={idx}>
                        {isLimited ? sanitizeLimitedOpinionText(d) : d}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* 各自证据（文件与位置） */}
              <div data-review-evidence-section="1" className="space-y-1">
                <div className="inline-flex items-center gap-1 font-medium text-l1">
                  <FileSearch size={12.5} />
                  <span>引用证据（文件与位置）</span>
                </div>
                {outcome.evidences.length === 0 ? (
                  <p className="text-micro text-l4">本轮意见中未提取到显式文件行号定位。</p>
                ) : (
                  <div className="space-y-1">
                    {outcome.evidences.map((ev, idx) => (
                      <div
                        key={idx}
                        className="rounded-md border border-hairline bg-inset/35 px-2.5 py-1.5 text-micro"
                      >
                        <span className="font-medium text-l1">{ev.reviewerAlias}</span>
                        <span className="mx-1.5 font-mono text-cta">
                          {ev.file} · {ev.location}
                        </span>
                        <span className="text-l3">
                          {isLimited ? sanitizeLimitedOpinionText(ev.excerpt) : ev.excerpt}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 建议修改（逐条稳定 ID：带 edit 且绑定目标任务书时支持勾选预览写回；其余支持放进主对话输入框） */}
              <div data-review-suggestions-section="1" className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-l1">
                    建议修改（共 {outcome.suggestions.length} 条）
                  </span>
                  {hasTargetTaskbook && outcome.suggestions.some((s) => Boolean(s.edit)) ? (
                    <button
                      type="button"
                      data-review-open-writeback="1"
                      disabled={checkedSuggestionIds.length === 0}
                      onClick={() => setWritebackOpen(true)}
                      className="inline-flex items-center gap-1 rounded-md border border-cta-bd bg-cta px-2.5 py-1 text-micro font-medium text-cta-text hover:brightness-105 disabled:opacity-45"
                    >
                      <FileDiff size={11.5} />
                      <span>预览写回（{checkedSuggestionIds.length}）</span>
                    </button>
                  ) : (
                    <span className="text-micro text-l4">
                      {hasTargetTaskbook
                        ? "当前建议无结构化修改块，可放进主对话输入框讨论"
                        : "不针对任务书：建议仅支持放进主对话输入框（不自动发送）"}
                    </span>
                  )}
                </div>

                {outcome.suggestions.length === 0 ? (
                  <p className="text-micro text-l4">暂无修改建议条目。</p>
                ) : (
                  <div className="space-y-1.5">
                    {outcome.suggestions.map((sg) => {
                      const adoptedEntry = active.adoptedSuggestions?.find(
                        (a) => a.suggestionId === sg.id,
                      );
                      const adoptedRev = adoptedEntry?.adoptedRevision ?? sg.adoptedRevision ?? null;
                      const canWriteback = hasTargetTaskbook && Boolean(sg.edit);
                      const checked = canWriteback && checkedSuggestionIds.includes(sg.id);

                      return (
                        <div
                          key={sg.id}
                          data-review-suggestion-id={sg.id}
                          className="space-y-1 rounded-lg border border-hairline bg-inset/30 px-2.5 py-2"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-1 items-center gap-2">
                              {canWriteback && (
                                <input
                                  type="checkbox"
                                  data-review-suggestion-check={sg.id}
                                  checked={checked}
                                  onChange={() => toggleSuggestionCheck(sg.id)}
                                  aria-label={`勾选写回建议 ${sg.id}`}
                                  className="accent-cta"
                                />
                              )}
                              <span className="truncate font-medium text-l1">
                                {isLimited ? sanitizeLimitedOpinionText(sg.title) : sg.title}
                              </span>
                            </div>

                            <div className="flex shrink-0 items-center gap-1.5">
                              {sg.edit && (
                                <span className="rounded bg-canvas px-1.5 py-0.5 font-mono text-micro text-l3">
                                  ## {sg.edit.section} ·{" "}
                                  {sg.edit.op === "add"
                                    ? "新增"
                                    : sg.edit.op === "replace"
                                      ? "替换"
                                      : "删除"}
                                </span>
                              )}
                              {adoptedRev && (
                                <span
                                  data-review-suggestion-adopted={sg.id}
                                  className="rounded-full bg-done/15 px-2 py-0.5 text-micro font-medium text-done"
                                >
                                  已采纳（{adoptedRev.slice(0, 8)}）
                                </span>
                              )}
                              {onInsertToMainComposer && (
                                <button
                                  type="button"
                                  data-review-insert-composer={sg.id}
                                  onClick={() => {
                                    const formatted = formatReviewSuggestionForComposer(
                                      active.question,
                                      sg,
                                    );
                                    if (launchAssoc?.originConversationId) {
                                      const dKey = draftKeyFor({
                                        tabId: launchAssoc.originConversationId,
                                      });
                                      if (dKey) {
                                        appendOpinionToMainComposerDraft({
                                          draftKey: dKey,
                                          projectRoot: active.projectRoot,
                                          sourceLabel:
                                            sg.sourceReviewers.join("、") || "独立会审",
                                          opinionText: formatted,
                                        });
                                      }
                                    }
                                    onInsertToMainComposer(active, formatted);
                                  }}
                                  className="inline-flex items-center gap-1 rounded border border-hairline bg-canvas px-2 py-0.5 text-micro text-l2 hover:bg-hover hover:text-l1"
                                >
                                  <MessageSquarePlus size={10.5} />
                                  <span>放进主对话输入框</span>
                                </button>
                              )}
                              <span className="rounded bg-canvas px-1.5 py-0.5 font-mono text-micro text-l4">
                                #{sg.id}
                              </span>
                            </div>
                          </div>

                          <p className="text-micro text-l2">
                            {isLimited ? sanitizeLimitedOpinionText(sg.detail) : sg.detail}
                          </p>
                          {sg.edit?.after && (
                            <p className="truncate rounded bg-canvas/80 px-2 py-1 font-mono text-micro text-l3">
                              建议内容：{sg.edit.after}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {active.stage !== "completed" && (
                <div className="space-y-2 border-t border-hairline pt-2.5">
                  <label className="block space-y-1">
                    <span className="text-micro text-l3">补充或修订汇总说明（保存进会审记录）</span>
                    <textarea
                      rows={2}
                      data-review-summary-input="1"
                      value={summaryDraft}
                      onChange={(e) => setSummaryDraft(e.target.value)}
                      className="w-full rounded-md border border-field bg-canvas px-2 py-1 text-xs text-l1 outline-none focus:border-cta"
                    />
                  </label>
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={busy}
                      data-review-complete-save="1"
                      onClick={() =>
                        void runAction(() =>
                          onSaveOutcome(
                            active.reviewId,
                            {
                              consensus: isLimited ? [] : outcome.consensus,
                              divergences: divergenceDraft
                                .split("\n")
                                .map((s) => s.trim())
                                .filter(Boolean),
                              evidences: outcome.evidences,
                              suggestions: outcome.suggestions,
                              summaryText: summaryDraft,
                            },
                            true,
                          ),
                        )
                      }
                      className="rounded-md border border-cta-bd bg-cta px-3 py-1.5 text-xs font-medium text-cta-text hover:brightness-105 disabled:opacity-45"
                    >
                      完结并保存会审记录
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 跨会话统一送达记录列表 */}
          {deliveries.length > 0 && (
            <div
              data-unified-delivery-section="1"
              className="space-y-1.5 rounded-xl border border-hairline bg-inset/30 p-3 text-micro"
            >
              <div className="flex items-center gap-1.5 text-xs font-medium text-l1">
                <Send size={12} />
                <span>跨会话消息送达状态（单消息单通道）</span>
              </div>
              <div className="space-y-1">
                {deliveries.slice(0, 8).map((d) => (
                  <div
                    key={d.messageId}
                    data-unified-delivery-row={d.messageId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-hairline bg-canvas/80 px-2.5 py-1.5"
                  >
                    <span className="min-w-0 flex-1 truncate text-l2">
                      <strong>{d.fromLabel}</strong> → <strong>{d.toLabel}</strong> ·{" "}
                      {d.channel === "desk" ? "桌内投递" : "项目内传话"} · {d.textPreview}
                      {d.status === "undelivered" && d.failureReason
                        ? `（原因：${d.failureReason}）`
                        : ""}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <span
                        data-unified-delivery-status={d.status}
                        className={`rounded px-1.5 py-0.5 font-medium ${
                          d.status === "undelivered"
                            ? "bg-warn/60 text-warn-text"
                            : d.status === "delivered"
                              ? "bg-done/15 text-done"
                              : "bg-inset text-l3"
                        }`}
                      >
                        {deliveryStatusLabel(d.status)}
                      </span>
                      {d.status === "pending_approval" && onWithdrawDelivery && (
                        <button
                          type="button"
                          data-withdraw-delivery={d.messageId}
                          onClick={() => void onWithdrawDelivery(d.messageId)}
                          className="rounded border border-hairline px-1.5 py-0.5 text-l3 hover:bg-hover hover:text-warn-text"
                        >
                          撤回
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
          <ReviewWritebackModal
            open={writebackOpen}
            projectRoot={(projectRoot || active.projectRoot || "").trim()}
            review={active}
            initialSuggestionIds={checkedSuggestionIds}
            onClose={() => setWritebackOpen(false)}
            onApplied={(updated, appliedIds) => {
              onReviewUpdated?.(updated);
              setCheckedSuggestionIds((prev) => prev.filter((id) => !appliedIds.includes(id)));
              setWritebackOpen(false);
            }}
          />
        </div>
      )}
    </Modal>
  );
}
