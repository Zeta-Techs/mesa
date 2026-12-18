/**
 * 发回修改前核对与防重面板（T12，验收 A28）：
 * - 明确展示三样核对信息：① 目标会话（默认原执行会话，可切为新开会话并选模型连接）；
 *   ② 要发送的意见清单（条数，每条附文件相对路径、文件版本短哈希与定位片段）；③ 当前候选版本（v 号）；
 * - 草稿隔离：`original` 与 `fresh` 各自维护独立附言草稿，来回切换目标不串稿；
 * - 选新会话时说明会自动附带最小交接简报（复用 `relay_prepare`）；
 * - 已对当前目标与当前候选投递过的同一批意见明确提示已发送并防重复投递。
 */
import { AlertTriangle, CheckCircle2, FileText, GitCommitHorizontal, Send } from "lucide-react";
import { reviewerOptionKey, type ReviewerOption } from "../cross-review";
import {
  REVIEW_ANNOTATION_SOURCE_LABEL,
  REVIEW_ANNOTATION_STATUS_LABEL,
  type ReviewAnnotation,
  type ReviewSendTargetKind,
} from "../review-annotations";
import { formatReviewingHeaderTitle, type SignoffTargetLock } from "../review-lock";
import { AGENTS } from "../types";
import AgentModelPicker from "./AgentModelPicker";
import { InlineNotice, primaryActionClass, secondaryActionClass } from "./PageFrame";
import { Modal } from "./Modal";

const agentLabelOf = (id: string) => AGENTS.find((a) => a.id === id)?.label ?? id;

export default function ReviewSendBackPanel({
  open,
  lock,
  stepName,
  versionNumber,
  targetKind,
  onChangeTargetKind,
  reviewerChoices,
  selectedFreshOption,
  selectedFreshKey,
  onChangeFreshKey,
  originalSessionSummary,
  annotationsToSend,
  alreadySentToTarget,
  overallNotes,
  draftForCurrentTarget,
  onChangeDraft,
  alreadyDispatchedSameBatch,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  open: boolean;
  lock: SignoffTargetLock | null;
  stepName: string;
  versionNumber: number;
  targetKind: ReviewSendTargetKind;
  onChangeTargetKind: (kind: ReviewSendTargetKind) => void;
  reviewerChoices: ReviewerOption[];
  selectedFreshOption: ReviewerOption | null;
  selectedFreshKey: string;
  onChangeFreshKey: (key: string) => void;
  originalSessionSummary: string | null;
  annotationsToSend: readonly ReviewAnnotation[];
  alreadySentToTarget: readonly ReviewAnnotation[];
  overallNotes: string;
  draftForCurrentTarget: string;
  onChangeDraft: (text: string) => void;
  alreadyDispatchedSameBatch: boolean;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onClose: () => void;
}) {
  if (!open) return null;

  const candShort =
    lock?.candidateId?.slice(0, 12) || lock?.headCommit?.slice(0, 8) || "待核验";
  const hasOverall = overallNotes.trim().length > 0;
  const hasDraft = draftForCurrentTarget.trim().length > 0;
  const hasAnyContent = annotationsToSend.length > 0 || hasOverall || hasDraft;
  const freshMissingConnection = targetKind === "fresh" && !selectedFreshOption;
  const canConfirm =
    !busy && hasAnyContent && !freshMissingConnection && !alreadyDispatchedSameBatch;

  return (
    <Modal
      open={open}
      size="lg"
      layer="overlay"
      title="核对并发回修改"
      description={
        <span className="inline-flex flex-wrap items-center gap-2 text-xs text-l3">
          <span className="font-medium text-l1">
            {formatReviewingHeaderTitle(stepName, versionNumber)}
          </span>
          <span>·</span>
          <span className="inline-flex items-center gap-1 font-mono text-micro text-l4">
            <GitCommitHorizontal size={12} aria-hidden="true" />
            候选 {candShort}
          </span>
        </span>
      }
      dismissOnBackdrop={!busy}
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className={secondaryActionClass}
          >
            取消
          </button>
          <button
            type="button"
            disabled={!canConfirm}
            onClick={onConfirm}
            className={`inline-flex items-center gap-1.5 ${primaryActionClass}`}
          >
            <Send size={13} aria-hidden="true" />
            {busy
              ? "发回中…"
              : alreadyDispatchedSameBatch
                ? "本批意见已发送"
                : targetKind === "fresh"
                  ? `发给新会话修改（${annotationsToSend.length} 条）`
                  : `发回原执行会话（${annotationsToSend.length} 条）`}
          </button>
        </>
      }
    >
      <div data-review-sendback-panel className="space-y-3.5 text-xs">
        {/* 1. 目标会话核对 */}
        <section aria-label="目标会话选择" className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="font-medium text-l1">1. 目标会话</span>
            <span className="text-micro text-l4">当前候选版本：v{versionNumber}</span>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <button
              type="button"
              role="radio"
              aria-checked={targetKind === "original"}
              onClick={() => onChangeTargetKind("original")}
              className={`flex flex-col items-start gap-1 rounded-md border p-2.5 text-left transition-colors ${
                targetKind === "original"
                  ? "border-cta bg-cta-pill/40 text-l1"
                  : "border-hairline bg-canvas text-l2 hover:bg-hover"
              }`}
            >
              <span className="font-medium text-l1">原执行会话（推荐）</span>
              <span className="text-micro text-l3">
                {originalSessionSummary || "接回本工作区原来的执行会话继续修改"}
              </span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={targetKind === "fresh"}
              onClick={() => onChangeTargetKind("fresh")}
              className={`flex flex-col items-start gap-1 rounded-md border p-2.5 text-left transition-colors ${
                targetKind === "fresh"
                  ? "border-cta bg-cta-pill/40 text-l1"
                  : "border-hairline bg-canvas text-l2 hover:bg-hover"
              }`}
            >
              <span className="font-medium text-l1">新开会话</span>
              <span className="text-micro text-l3">
                另起干净对话并自动附带最小交接简报，在现稿上按批注修改
              </span>
            </button>
          </div>

          {targetKind === "fresh" && (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-hairline bg-inset/60 px-2.5 py-2">
              <span className="shrink-0 text-micro text-l3">选择连接与模型：</span>
              {reviewerChoices.length > 0 ? (
                <AgentModelPicker
                  options={reviewerChoices.map((o) => ({ ...o, key: reviewerOptionKey(o) }))}
                  selectedKey={
                    selectedFreshKey ||
                    (selectedFreshOption ? reviewerOptionKey(selectedFreshOption) : null)
                  }
                  onPick={(o) => onChangeFreshKey(o.key)}
                  title="选择新会话使用的连接与模型"
                  hint="Mesa 会复用接力简报生成最小交接资料，连同本次审阅意见一起交给新会话。"
                  ariaLabel="新会话连接与模型"
                  triggerTitle="选择新开会话使用的 Agent 连接与模型"
                  triggerClassName="rounded border border-field bg-canvas px-2 py-1 text-left text-xs font-medium text-l1 hover:bg-hover"
                >
                  {selectedFreshOption
                    ? `${agentLabelOf(selectedFreshOption.agentId)} · ${selectedFreshOption.model || selectedFreshOption.profileName}`
                    : "请选择连接与模型"}
                </AgentModelPicker>
              ) : (
                <span className="text-micro text-warn-text">
                  暂无可用连接，请先在连接页配置模型连接，或改回原执行会话。
                </span>
              )}
              <span className="ml-auto text-micro text-l4">
                自动附带最小交接简报（已脱敏）
              </span>
            </div>
          )}
        </section>

        {/* 2. 要发送的意见清单 */}
        <section aria-label="本次发送意见清单" className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="font-medium text-l1">
              2. 要发的意见（{annotationsToSend.length} 条行级批注
              {hasOverall ? " + 总体意见" : ""}）
            </span>
            {alreadySentToTarget.length > 0 && (
              <span className="inline-flex items-center gap-1 text-micro text-ok-text">
                <CheckCircle2 size={11} aria-hidden="true" />
                另有 {alreadySentToTarget.length} 条本版已发给该目标
              </span>
            )}
          </div>

          {annotationsToSend.length === 0 ? (
            <div className="rounded-md border border-dashed border-hairline px-3 py-2.5 text-micro text-l3">
              {alreadySentToTarget.length > 0
                ? "当前候选下的行级批注均已发给此目标会话，不会重复投递；如需换另一段新会话接手，请上方切换到「新开会话」。"
                : hasOverall
                  ? "本次没有待发送的行级批注，将按总体意见发回修改。"
                  : "当前还没有待发送的批注或总体意见。"}
            </div>
          ) : (
            <ul className="max-h-56 space-y-1.5 overflow-y-auto rounded-md border border-hairline bg-inset/30 p-2">
              {annotationsToSend.map((ann, idx) => (
                <li
                  key={ann.id}
                  className="space-y-1 rounded border border-hairline bg-canvas px-2.5 py-1.5"
                >
                  <div className="flex flex-wrap items-center gap-1.5 text-micro">
                    <span className="font-mono text-l4">#{idx + 1}</span>
                    <span className="rounded bg-inset px-1.5 py-px text-l3">
                      {REVIEW_ANNOTATION_SOURCE_LABEL[ann.source]}
                    </span>
                    {ann.filePath && (
                      <span className="inline-flex items-center gap-1 font-mono text-l1">
                        <FileText size={10} aria-hidden="true" className="text-l4" />
                        {ann.filePath}
                        {ann.anchor.line ? `:${ann.anchor.line}` : ""}
                      </span>
                    )}
                    {ann.fileVersion && (
                      <span
                        title={`写批注时的文件版本哈希：${ann.fileVersion}`}
                        className="rounded bg-inset px-1.5 py-px font-mono text-l4"
                      >
                        版本 {ann.fileVersion.slice(0, 8)}
                      </span>
                    )}
                    {ann.status === "needs_relocate" && (
                      <span className="inline-flex items-center gap-0.5 rounded bg-warn px-1.5 py-px text-warn-text">
                        <AlertTriangle size={10} aria-hidden="true" />
                        {REVIEW_ANNOTATION_STATUS_LABEL[ann.status]}
                      </span>
                    )}
                  </div>
                  {ann.anchor.quote.trim() && (
                    <p className="line-clamp-2 border-l-2 border-cta-bd/60 pl-2 text-micro text-l3">
                      「{ann.anchor.quote.replace(/\s+/g, " ").trim()}」
                    </p>
                  )}
                  <p className="break-words text-xs text-l1">{ann.comment}</p>
                </li>
              ))}
            </ul>
          )}

          {hasOverall && (
            <div className="rounded-md border border-hairline bg-canvas px-2.5 py-2">
              <p className="mb-1 text-micro font-medium text-l3">总体意见（一并写入退回文件）：</p>
              <p className="line-clamp-3 whitespace-pre-wrap text-xs text-l2">
                {overallNotes.trim()}
              </p>
            </div>
          )}
        </section>

        {/* 3. 按目标隔离的附言草稿 */}
        <section aria-label="目标会话附言草稿" className="space-y-1">
          <label className="block">
            <span className="mb-1 flex items-center justify-between">
              <span className="font-medium text-l1">
                3. 给{targetKind === "fresh" ? "新开会话" : "原执行会话"}的补充附言（选填）
              </span>
              <span className="text-micro text-l4">两个目标草稿独立保存，切换不串</span>
            </span>
            <textarea
              aria-label={targetKind === "fresh" ? "新会话补充附言" : "原会话补充附言"}
              rows={2}
              value={draftForCurrentTarget}
              onChange={(e) => onChangeDraft(e.target.value)}
              disabled={busy}
              placeholder={
                targetKind === "fresh"
                  ? "给新开会话的额外说明（例如：重点先改第 3 节实验对比表，其余不动）…"
                  : "给原执行会话的额外说明（可选）…"
              }
              className="w-full rounded-md border border-field bg-canvas px-2.5 py-1.5 text-xs text-l1 outline-none placeholder:text-l4 focus:border-l3 disabled:opacity-50"
            />
          </label>
        </section>

        {alreadyDispatchedSameBatch && (
          <InlineNotice tone="warn">
            当前候选（v{versionNumber}）下的这批意见已投递给所选目标会话，已自动防重；如需交给另一段新会话，请上方切换到「新开会话」。
          </InlineNotice>
        )}

        {error && <InlineNotice tone="err">{error}</InlineNotice>}
      </div>
    </Modal>
  );
}
