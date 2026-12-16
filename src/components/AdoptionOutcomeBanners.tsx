/**
 * 科研采纳结果横幅与审阅页合入后状态栏：
 * - `AdoptionPartialRecoveryBanner`：`WorkspaceReviewView`（科研工作区）与 `RightPaneResearchSignoff` 共用部分成功恢复点（已完成 / 未完成 / 点哪里重试 + 幂等「补记验收记录」+「打开项目文件夹」）；
 * - `WorkspaceReviewPostMergeBar`：合入后状态与下一步备注栏（编程工作区行为不变，科研工作区仅在三态 `succeeded` 时显示「已保存」）。
 */
import type { FormEvent } from "react";
import { openPath } from "@tauri-apps/plugin-opener";
import {
  AlertTriangle,
  ArrowRight,
  CircleCheck,
  CircleX,
  FolderOpen,
  RefreshCw,
  StickyNote,
} from "lucide-react";
import { mergeAdmissionText, shortVersionId } from "../acceptance-log";
import type { AdoptionOutcome } from "../adoption-outcome";
import { REVIEW_SAVE } from "../review-save-copy";
import type { PostSaveFollowupSummary } from "../step-next-actions";
import { compactPrimaryActionClass, secondaryActionClass } from "./PageFrame";

export type PartialAdoptionOutcome = Extract<AdoptionOutcome, { status: "partial" }>;

export function AdoptionPartialRecoveryBanner({
  projectRoot,
  outcome,
  busy = false,
  retryError = null,
  compact = false,
  onRetry,
}: {
  projectRoot: string;
  outcome: PartialAdoptionOutcome;
  busy?: boolean;
  retryError?: string | null;
  compact?: boolean;
  onRetry: () => void;
}) {
  return (
    <div
      data-adoption-partial-recovery="1"
      role="alert"
      className={`shrink-0 border-b border-warn-border bg-warn-bg/30 ${
        compact ? "rounded-md border px-2.5 py-2 text-micro" : "px-3.5 py-2.5 text-xs"
      } text-l1`}
    >
      <div className="flex items-start gap-2">
        <AlertTriangle size={14} className="mt-0.5 shrink-0 text-warn-text" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-medium text-warn-text">{outcome.headline}</p>
          <p data-recovery-completed="1" className="break-words text-l2">
            <span className="font-medium text-l1">已完成：</span>
            {outcome.recovery.completedStep}
          </p>
          <p data-recovery-pending="1" className="break-words text-l2">
            <span className="font-medium text-l1">未完成：</span>
            {outcome.recovery.pendingStep}
          </p>
          <p data-recovery-how="1" className="break-words text-l3">
            <span className="font-medium text-l2">恢复点：</span>
            {outcome.recovery.retryInstruction}
          </p>
          {retryError && (
            <p role="status" className="break-words text-err-text">
              补记未完成：{retryError}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              data-adoption-retry-ledger="1"
              disabled={busy}
              onClick={onRetry}
              className={compactPrimaryActionClass}
            >
              <RefreshCw size={11} className={`mr-1 ${busy ? "animate-spin" : ""}`} aria-hidden="true" />
              {busy ? "补记中…" : "补记验收记录"}
            </button>
            <button
              type="button"
              data-adoption-open-folder="1"
              onClick={() => {
                void openPath(projectRoot).catch(() => {});
              }}
              className={secondaryActionClass}
            >
              <FolderOpen size={12} className="mr-1" aria-hidden="true" />
              打开项目文件夹
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function WorkspaceReviewPostMergeBar({
  isResearchReview,
  projectRoot,
  partialOutcome,
  partialRetryBusy,
  partialRetryError,
  onRetryPartialLedger,
  ledgerPending,
  hasDiff,
  onCodingRetryLedger,
  result,
  mergeDone,
  mergeVersionId,
  savedFollowup,
  onGoSavedStepFollowup,
  nextStepName,
  onGoNextStep,
  distillOpen,
  onToggleDistill,
  distillText,
  onChangeDistillText,
  distillBusy,
  distillError,
  distillMsg,
  onSaveDistillNote,
  onSubmitDistill,
  onCloseDistill,
  isMac,
}: {
  isResearchReview: boolean;
  projectRoot: string;
  partialOutcome: PartialAdoptionOutcome | null;
  partialRetryBusy: boolean;
  partialRetryError: string | null;
  onRetryPartialLedger: () => void;
  ledgerPending: boolean;
  hasDiff: boolean;
  onCodingRetryLedger: () => void;
  result: string | null;
  mergeDone: boolean;
  mergeVersionId: string | null;
  savedFollowup: { summary: PostSaveFollowupSummary } | null;
  onGoSavedStepFollowup: () => void;
  nextStepName: string | null;
  onGoNextStep: () => void;
  distillOpen: boolean;
  onToggleDistill: () => void;
  distillText: string;
  onChangeDistillText: (next: string) => void;
  distillBusy: boolean;
  distillError: string | null;
  distillMsg: string | null;
  onSaveDistillNote: (andGoNext: boolean) => void;
  onSubmitDistill: (e: FormEvent) => void;
  onCloseDistill: () => void;
  isMac: boolean;
}) {
  const shortVer = shortVersionId(mergeVersionId);
  const successLabel = mergeDone
    ? isResearchReview
      ? shortVer
        ? `已保存 · ${shortVer}`
        : "已保存"
      : mergeAdmissionText({ ledgerWritten: true, versionId: mergeVersionId })
    : (result ?? "");

  return (
    <>
      {isResearchReview && partialOutcome ? (
        <AdoptionPartialRecoveryBanner
          projectRoot={projectRoot}
          outcome={partialOutcome}
          busy={partialRetryBusy}
          retryError={partialRetryError}
          onRetry={onRetryPartialLedger}
        />
      ) : (
        ledgerPending &&
        hasDiff && (
          <div className="flex shrink-0 items-center gap-2 border-b border-hairline bg-inset px-3 py-1.5 text-xs text-err-text">
            <span className="min-w-0 truncate">✗ {REVIEW_SAVE.ledgerPending}</span>
            <button type="button" className={secondaryActionClass} onClick={onCodingRetryLedger}>
              继续接收 / 补记验收
            </button>
          </div>
        )
      )}

      {result && !ledgerPending && !partialOutcome && (
        <div className="shrink-0 border-b border-hairline bg-inset px-3 py-1.5 text-xs text-l2">
          <div className="flex flex-wrap items-center gap-2">
            <CircleCheck size={13} strokeWidth={1.9} className="shrink-0 text-ok-text" aria-hidden="true" />
            <span className="min-w-0 truncate" title={mergeDone ? result : undefined}>
              {successLabel}
            </span>
            {mergeDone && savedFollowup && (
              <button
                type="button"
                onClick={onGoSavedStepFollowup}
                title={`回到「${savedFollowup.summary.stepName}」查看：${savedFollowup.summary.summaryText}`}
                className="inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-md border border-field bg-surface px-2.5 text-xs font-medium text-l1 transition-colors hover:bg-hover"
              >
                先看本步收尾（{savedFollowup.summary.totalCount}）
              </button>
            )}
            {mergeDone && nextStepName && (
              <button
                type="button"
                disabled={distillBusy}
                onClick={onGoNextStep}
                title={`到项目页看「${nextStepName}」这一步，准备好了点「开始」`}
                className="inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-md border border-cta-bd bg-cta px-2.5 text-xs font-medium text-cta-text hover:brightness-110 disabled:opacity-50"
              >
                <ArrowRight size={13} strokeWidth={2} aria-hidden="true" />
                {distillText.trim()
                  ? `保存备注并去下一步：${nextStepName}`
                  : `去下一步：${nextStepName}`}
              </button>
            )}
            {mergeDone && nextStepName && (
              <button
                type="button"
                aria-expanded={distillOpen}
                onClick={onToggleDistill}
                title={`给「${nextStepName}」留几句嘱咐（选填），会附进下一步任务书`}
                className={`inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-md border px-2.5 text-xs transition-colors ${
                  distillOpen
                    ? "border-field bg-seg-sel text-l1"
                    : "border-transparent text-l2 hover:bg-hover hover:text-l1"
                }`}
              >
                <StickyNote size={13} strokeWidth={1.8} aria-hidden="true" />
                {distillOpen ? "收起备注" : distillMsg ? "再补一条备注" : "给下一步留备注"}
              </button>
            )}
          </div>
          {mergeDone && savedFollowup && (
            <p className="mt-1 pl-[21px] text-micro text-l3">
              「{savedFollowup.summary.stepName}」{savedFollowup.summary.summaryText}
              ；即使先去下一步，顶部也会保留回看入口。
            </p>
          )}
        </div>
      )}

      {distillOpen && mergeDone && nextStepName && (
        <form
          onSubmit={onSubmitDistill}
          className="shrink-0 border-b border-hairline bg-inset px-3 py-2.5"
        >
          <div className="max-w-3xl rounded-lg border border-hairline bg-canvas/70 p-2.5">
            <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-xs font-medium text-l1">
                写给「{nextStepName}」的备注（选填）
              </span>
              <span className="text-micro text-l4">会附进下一步任务书；没有可直接去下一步</span>
            </div>
            {distillError && (
              <p role="alert" className="mb-1.5 flex items-center gap-1.5 text-xs text-err-text">
                <CircleX size={13} strokeWidth={1.9} className="shrink-0" aria-hidden="true" />
                <span>{distillError}</span>
              </p>
            )}
            <textarea
              className="w-full rounded-md border border-field bg-canvas px-2.5 py-2 text-xs leading-relaxed text-l1 outline-none placeholder:text-l4 focus:border-cta-bd"
              rows={3}
              placeholder="例如：优先精读哪几篇、哪些边缘文献仅作对照、需要注意的实验条件或口径…"
              value={distillText}
              onChange={(e) => onChangeDistillText(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  onSaveDistillNote(true);
                }
              }}
              autoFocus
            />
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={distillBusy || !distillText.trim()}
                className="inline-flex h-7 items-center justify-center gap-1 rounded-md border border-cta-bd bg-cta px-2.5 text-xs font-medium text-cta-text hover:brightness-110 disabled:opacity-50"
              >
                <ArrowRight size={13} strokeWidth={2} aria-hidden="true" />
                {distillBusy ? "保存中…" : "保存并去下一步"}
              </button>
              <button
                type="button"
                disabled={distillBusy || !distillText.trim()}
                onClick={() => onSaveDistillNote(false)}
                className="inline-flex h-7 items-center justify-center rounded-md border border-field bg-surface px-2.5 text-xs text-l2 hover:bg-hover hover:text-l1 disabled:opacity-50"
              >
                仅保存
              </button>
              <button
                type="button"
                disabled={distillBusy}
                onClick={onCloseDistill}
                className="inline-flex h-7 items-center justify-center rounded-md px-2 text-xs text-l3 hover:bg-hover hover:text-l1 disabled:opacity-50"
              >
                取消
              </button>
              <span className="ml-auto hidden text-micro text-l4 sm:inline">
                {isMac ? "⌘" : "Ctrl"} + Enter 保存并去下一步
              </span>
            </div>
          </div>
        </form>
      )}

      {distillMsg && (
        <div className="flex shrink-0 items-center gap-2 border-b border-hairline bg-inset px-3 py-1.5 text-xs text-l2">
          <CircleCheck size={13} strokeWidth={1.9} className="shrink-0 text-ok-text" aria-hidden="true" />
          <span className="min-w-0 truncate" title={distillMsg}>
            {distillMsg}
          </span>
        </div>
      )}
    </>
  );
}
