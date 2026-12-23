import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  CheckCircle2,
  Edit3,
  FileDiff,
  History,
  MessageSquare,
  RefreshCw,
  Trash2,
} from "lucide-react";
import type { ConsultListItem } from "../consult";
import { IS_WINDOWS } from "../hotkeys";
import {
  applyIndependentReviewWriteback,
  previewIndependentReviewWriteback,
  summarizeReviewWritebackSelection,
  type IndependentReviewRecordDto,
  type ReviewSuggestionEditDto,
  type ReviewWritebackItemPreviewDto,
  type ReviewWritebackOverrideDto,
  type ReviewWritebackPreviewDto,
} from "../independent-review";
import { samePath } from "../path-utils";
import { useAppStore } from "../store";
import { notifyTaskDraftChanged } from "../task-draft-ops";
import { Modal } from "./Modal";
import { TaskDraftSideBySideTable } from "./TaskDraftConflictCompare";
import Select from "./Select";

function opLabel(op: string): string {
  if (op === "add") return "新增";
  if (op === "replace") return "替换";
  if (op === "remove") return "删除";
  return op;
}

function shortRev(rev: string | null | undefined): string {
  const clean = (rev ?? "").trim();
  return clean ? clean.slice(0, 8) : "尚未建档";
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err ?? "操作失败");
}

/**
 * 独立会审结构化建议写回预览、基线变更差异对照、冲突改写重判与单次 CAS 确认弹窗（T16b，验收 A36）：
 * - 所有可应用 / 冲突 / 已采纳状态与基线版本差异均以 Rust `independent_review_preview_writeback` 返回为准；
 * - 冲突条目不可直接勾选应用，须由用户改写（可编辑 `after` 及匹配 `before` / `op` / `section`）并重新判定通过，或点击「放弃此条」；
 * - 确认写回携带预览时的 `currentRevision` 执行单次 CAS 写入，预览后草稿被改时整体拒绝并引导重新预览。
 */
export default function ReviewWritebackModal({
  open,
  projectRoot,
  review,
  initialSuggestionIds,
  onClose,
  onApplied,
}: {
  open: boolean;
  projectRoot: string;
  review: IndependentReviewRecordDto | null;
  initialSuggestionIds: readonly string[];
  onClose: () => void;
  onApplied: (updatedReview: IndependentReviewRecordDto, appliedIds: string[]) => void;
}) {
  const [activeIds, setActiveIds] = useState<string[]>([]);
  const [overrides, setOverrides] = useState<Record<string, ReviewSuggestionEditDto>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDrafts, setEditDrafts] = useState<Record<string, ReviewSuggestionEditDto>>({});
  const [confirmedIds, setConfirmedIds] = useState<Set<string>>(() => new Set());
  const [preview, setPreview] = useState<ReviewWritebackPreviewDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);

  const runPreview = useCallback(
    async (
      targetIds: readonly string[],
      nextOverrides: Record<string, ReviewSuggestionEditDto>,
    ) => {
      if (!review || !projectRoot || targetIds.length === 0) {
        setPreview(null);
        return;
      }
      setLoading(true);
      setLoadError(null);
      setApplyError(null);
      try {
        const overrideList: ReviewWritebackOverrideDto[] = targetIds
          .filter((id) => Boolean(nextOverrides[id]))
          .map((id) => ({ suggestionId: id, edit: nextOverrides[id]! }));
        const res = await previewIndependentReviewWriteback({
          projectRoot,
          reviewId: review.reviewId,
          suggestionIds: [...targetIds],
          overrides: overrideList,
        });
        setPreview(res);
        setConfirmedIds((prev) => {
          const next = new Set<string>();
          for (const item of res.items) {
            if (item.status === "applicable") {
              // 初次加载或刚从冲突改写通过的条目默认勾选待确认，用户可随时取消任意一条
              if (prev.size === 0 || prev.has(item.suggestionId) || Boolean(nextOverrides[item.suggestionId])) {
                next.add(item.suggestionId);
              }
            }
          }
          // 若上轮已全取消而本轮有可应用项且并非用户主动全清，保底勾选可应用项
          if (next.size === 0) {
            for (const item of res.items) {
              if (item.status === "applicable") next.add(item.suggestionId);
            }
          }
          return next;
        });
        setEditDrafts((prev) => {
          const next = { ...prev };
          for (const item of res.items) {
            if (!next[item.suggestionId]) {
              next[item.suggestionId] = { ...item.effectiveEdit };
            }
          }
          return next;
        });
      } catch (e) {
        setLoadError(formatError(e));
      } finally {
        setLoading(false);
      }
    },
    [projectRoot, review],
  );

  useEffect(() => {
    if (!open || !review) return;
    const seedIds = [...initialSuggestionIds];
    setActiveIds(seedIds);
    setOverrides({});
    setEditingId(null);
    setEditDrafts({});
    setConfirmedIds(new Set());
    setPreview(null);
    setLoadError(null);
    setApplyError(null);
    void runPreview(seedIds, {});
    // 仅在打开弹窗时按勾选列表初始化一次预览
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, review?.reviewId]);

  if (!open || !review) return null;

  const items = preview?.items ?? [];
  const unresolvedConflicts = items.filter((it) => it.status === "conflict");
  const confirmedItems = items.filter(
    (it) => it.status === "applicable" && confirmedIds.has(it.suggestionId),
  );
  const selectionScope = summarizeReviewWritebackSelection(review, activeIds);

  function toggleConfirmItem(suggestionId: string, status: string) {
    if (status !== "applicable") return;
    setConfirmedIds((prev) => {
      const next = new Set(prev);
      if (next.has(suggestionId)) next.delete(suggestionId);
      else next.add(suggestionId);
      return next;
    });
  }

  function openEditorFor(item: ReviewWritebackItemPreviewDto) {
    setEditDrafts((prev) => ({
      ...prev,
      [item.suggestionId]: prev[item.suggestionId] ?? { ...item.effectiveEdit },
    }));
    setEditingId(item.suggestionId);
  }

  function updateEditDraft(
    suggestionId: string,
    patch: Partial<ReviewSuggestionEditDto>,
    fallback: ReviewSuggestionEditDto,
  ) {
    setEditDrafts((prev) => ({
      ...prev,
      [suggestionId]: { ...(prev[suggestionId] ?? fallback), ...patch },
    }));
  }

  async function handleReevaluateItem(suggestionId: string, fallback: ReviewSuggestionEditDto) {
    const draft = editDrafts[suggestionId] ?? fallback;
    const normalized: ReviewSuggestionEditDto = {
      section: draft.section.trim(),
      op: draft.op,
      before: draft.op === "add" ? null : (draft.before ?? ""),
      after: draft.op === "remove" ? null : (draft.after ?? ""),
      reason: draft.reason.trim() || fallback.reason,
    };
    const nextOverrides = { ...overrides, [suggestionId]: normalized };
    setOverrides(nextOverrides);
    setEditingId(null);
    await runPreview(activeIds, nextOverrides);
  }

  async function handleAbandonItem(suggestionId: string) {
    const remaining = activeIds.filter((id) => id !== suggestionId);
    setActiveIds(remaining);
    const nextOverrides = { ...overrides };
    delete nextOverrides[suggestionId];
    setOverrides(nextOverrides);
    setConfirmedIds((prev) => {
      const next = new Set(prev);
      next.delete(suggestionId);
      return next;
    });
    if (editingId === suggestionId) setEditingId(null);
    if (remaining.length === 0) {
      setPreview(null);
      return;
    }
    await runPreview(remaining, nextOverrides);
  }

  async function handleConfirmApply() {
    if (!review || !preview || applying || confirmedItems.length === 0 || unresolvedConflicts.length > 0) {
      return;
    }
    setApplying(true);
    setApplyError(null);
    try {
      const res = await applyIndependentReviewWriteback({
        projectRoot,
        reviewId: review.reviewId,
        expectedRevision: preview.currentRevision,
        confirmedItems: confirmedItems.map((it) => ({
          suggestionId: it.suggestionId,
          edit: it.effectiveEdit,
        })),
      });
      notifyTaskDraftChanged(projectRoot, preview.targetStep);
      onApplied(res.review, res.appliedSuggestionIds);
    } catch (e) {
      setApplyError(formatError(e));
    } finally {
      setApplying(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={
        <span className="inline-flex items-center gap-2">
          <FileDiff size={15} strokeWidth={1.8} className="text-cta" />
          <span>预览写回任务书 · {review.targetStep || "未指定步骤"}</span>
        </span>
      }
      description="仅将你最终确认的建议通过单次版本校验写回任务书草稿；存在冲突的建议需先改写重新判定或放弃。"
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-micro text-l4">
            {unresolvedConflicts.length > 0
              ? `仍有 ${unresolvedConflicts.length} 条冲突待改写重判或点击「放弃此条」`
              : preview
                ? `目标草稿：${preview.draftRelPath}（版本 ${shortRev(preview.currentRevision)}）`
                : "等待加载写回预览"}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-writeback-repreview="1"
              disabled={loading || applying || activeIds.length === 0}
              onClick={() => void runPreview(activeIds, overrides)}
              className="inline-flex items-center gap-1 rounded-md border border-hairline px-2.5 py-1.5 text-xs text-l2 hover:bg-hover hover:text-l1 disabled:opacity-45"
            >
              <RefreshCw size={12} />
              <span>重新预览</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-hairline px-3 py-1.5 text-xs text-l2 hover:bg-hover hover:text-l1"
            >
              取消
            </button>
            <button
              type="button"
              data-writeback-apply-btn="1"
              disabled={
                loading ||
                applying ||
                !preview ||
                confirmedItems.length === 0 ||
                unresolvedConflicts.length > 0
              }
              onClick={() => void handleConfirmApply()}
              className="rounded-md border border-cta-bd bg-cta px-3.5 py-1.5 text-xs font-medium text-cta-text hover:brightness-105 disabled:opacity-45"
            >
              {applying ? "正在写回…" : `确认写回任务书（${confirmedItems.length} 条）`}
            </button>
          </div>
        </div>
      }
    >
      <div className="space-y-3.5" data-review-writeback-modal={review.reviewId}>
        {activeIds.length === 0 ? (
          <p className="py-8 text-center text-xs text-l4">
            当前没有待写回的建议条目，请返回会审结果卡勾选结构化修改建议。
          </p>
        ) : loading && !preview ? (
          <p className="py-8 text-center text-xs text-l3">正在核对当前任务书版本与冲突状态…</p>
        ) : loadError ? (
          <div
            role="alert"
            data-writeback-load-error="1"
            className="rounded-xl border border-err-text/30 bg-err/35 p-3 text-xs text-err-text"
          >
            <div>{loadError}</div>
          </div>
        ) : (
          preview && (
            <>
              <div
                data-writeback-selection-scope="1"
                className="rounded-lg border border-hairline bg-inset/35 px-3 py-1.5 text-micro text-l2"
              >
                {selectionScope.summaryLabel}
              </div>

              {/* 写入期 CAS 版本漂移或冲突拦截提示 */}
              {applyError && (
                <div
                  role="alert"
                  data-writeback-cas-error="1"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-err-text/30 bg-err/40 p-3 text-xs text-err-text"
                >
                  <span className="min-w-0 flex-1">{applyError}</span>
                  <button
                    type="button"
                    data-writeback-reload-preview="1"
                    disabled={loading}
                    onClick={() => void runPreview(activeIds, overrides)}
                    className="shrink-0 rounded-md border border-err-text/30 bg-canvas px-2.5 py-1 text-micro font-medium text-l1 hover:bg-hover"
                  >
                    重新预览最新版本
                  </button>
                </div>
              )}

              {/* 基线已变提示与会审开始时版本 vs 当前版本差异 */}
              {preview.baselineChanged && (
                <div
                  role="status"
                  data-writeback-baseline-changed="1"
                  className="space-y-2 rounded-xl border border-warn-text/30 bg-warn/35 p-3 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-warn-text">
                      <AlertTriangle size={13.5} strokeWidth={1.9} />
                      <span>任务书在会审后已被更新</span>
                    </span>
                    <span className="font-mono text-micro text-l3">
                      会审开始时版本 {shortRev(preview.baselineRevision)} → 当前版本{" "}
                      {shortRev(preview.currentRevision)}
                    </span>
                  </div>

                  {preview.baselineSnapshotFound && preview.baselineDiffLines.length > 0 ? (
                    <div
                      data-writeback-baseline-diff="1"
                      className="max-h-36 space-y-0.5 overflow-y-auto rounded-lg border border-hairline bg-canvas/90 p-2 font-mono text-micro leading-5"
                    >
                      {preview.baselineDiffLines.map((line, idx) => (
                        <div
                          key={idx}
                          data-baseline-diff-kind={line.kind}
                          className={
                            line.kind === "add"
                              ? "rounded-xs bg-done/12 px-1.5 text-l1"
                              : line.kind === "remove"
                                ? "rounded-xs bg-warn/55 px-1.5 text-l3 line-through"
                                : "px-1.5 text-l4"
                          }
                        >
                          {line.kind === "add" ? "+ " : line.kind === "remove" ? "- " : "  "}
                          {line.text}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p
                      data-writeback-baseline-missing="1"
                      className="rounded-lg border border-hairline bg-canvas/80 px-2.5 py-1.5 text-micro text-l2"
                    >
                      {preview.baselineMissingReason ||
                        "未找到会审开始时的历史快照版本，无法展示逐行差异，请直接核对下方各条修改与当前任务书正文。"}
                    </p>
                  )}
                </div>
              )}

              {/* 逐条判定与最终确认卡片 */}
              <div className="space-y-2.5" data-writeback-items="1">
                {items.map((item) => {
                  const ed = item.effectiveEdit;
                  const isEditing = editingId === item.suggestionId;
                  const draft = editDrafts[item.suggestionId] ?? ed;
                  const isChecked =
                    item.status === "applicable" && confirmedIds.has(item.suggestionId);

                  return (
                    <div
                      key={item.suggestionId}
                      data-writeback-item={item.suggestionId}
                      data-writeback-status={item.status}
                      className="space-y-2 rounded-xl border border-field bg-canvas p-3 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label className="inline-flex cursor-pointer items-center gap-2">
                          <input
                            type="checkbox"
                            data-writeback-confirm-check={item.suggestionId}
                            disabled={item.status !== "applicable"}
                            checked={isChecked}
                            onChange={() => toggleConfirmItem(item.suggestionId, item.status)}
                            className="accent-cta"
                          />
                          <span className="rounded bg-inset px-1.5 py-0.5 font-mono text-micro text-l2">
                            ## {ed.section}
                          </span>
                          <span className="rounded bg-inset px-1.5 py-0.5 text-micro text-l3">
                            {opLabel(ed.op)}
                          </span>
                          {item.isOverridden && (
                            <span className="rounded bg-cta/12 px-1.5 py-0.5 text-micro text-cta">
                              已改写
                            </span>
                          )}
                        </label>

                        <div className="flex items-center gap-1.5">
                          {item.status === "applicable" ? (
                            <span
                              data-writeback-badge="applicable"
                              className="inline-flex items-center gap-1 rounded-full bg-done/15 px-2 py-0.5 text-micro font-medium text-done"
                            >
                              <CheckCircle2 size={11} />
                              <span>可应用</span>
                            </span>
                          ) : item.status === "already_adopted" ? (
                            <span
                              data-writeback-badge="already_adopted"
                              className="inline-flex items-center gap-1 rounded-full bg-inset px-2 py-0.5 text-micro font-medium text-l3"
                            >
                              <CheckCircle2 size={11} />
                              <span>
                                已采纳
                                {item.adoptedRevision
                                  ? `（${shortRev(item.adoptedRevision)}）`
                                  : ""}
                              </span>
                            </span>
                          ) : (
                            <span
                              data-writeback-badge="conflict"
                              className="inline-flex items-center gap-1 rounded-full bg-warn/65 px-2 py-0.5 text-micro font-semibold text-warn-text"
                            >
                              <AlertTriangle size={11} />
                              <span>冲突</span>
                            </span>
                          )}

                          {item.status !== "already_adopted" && (
                            <>
                              <button
                                type="button"
                                data-writeback-edit-btn={item.suggestionId}
                                onClick={() =>
                                  isEditing ? setEditingId(null) : openEditorFor(item)
                                }
                                className="inline-flex items-center gap-1 rounded border border-hairline px-2 py-0.5 text-micro text-l2 hover:bg-hover hover:text-l1"
                              >
                                <Edit3 size={10.5} />
                                <span>{isEditing ? "收起改写" : "改写"}</span>
                              </button>
                              <button
                                type="button"
                                data-writeback-abandon-btn={item.suggestionId}
                                onClick={() => void handleAbandonItem(item.suggestionId)}
                                className="inline-flex items-center gap-1 rounded border border-hairline px-2 py-0.5 text-micro text-l3 hover:bg-warn/40 hover:text-warn-text"
                              >
                                <Trash2 size={10.5} />
                                <span>放弃此条</span>
                              </button>
                            </>
                          )}
                        </div>
                      </div>

                      <div className="text-micro text-l2">
                        理由：{ed.reason}
                        {item.sourceReviewers.length > 0 && (
                          <span className="ml-1.5 text-l4">
                            （来源：{item.sourceReviewers.join("、")}）
                          </span>
                        )}
                      </div>

                      {item.status === "conflict" && item.conflictReason && (
                        <div
                          data-writeback-conflict-reason={item.suggestionId}
                          className="rounded-lg border border-warn-text/30 bg-warn/35 px-2.5 py-1.5 text-micro text-warn-text"
                        >
                          冲突原因：{item.conflictReason}
                        </div>
                      )}

                      {isEditing ? (
                        <div
                          data-writeback-editor={item.suggestionId}
                          className="space-y-2 rounded-lg border border-cta/35 bg-inset/35 p-2.5"
                        >
                          {item.currentSectionBody != null && (
                            <div className="space-y-1">
                              <div className="flex items-center justify-between text-micro">
                                <span className="text-l3">
                                  当前任务书「## {ed.section}」小节现有内容：
                                </span>
                                {draft.op !== "add" && (
                                  <button
                                    type="button"
                                    data-writeback-use-section-body={item.suggestionId}
                                    onClick={() =>
                                      updateEditDraft(
                                        item.suggestionId,
                                        { before: item.currentSectionBody ?? "" },
                                        ed,
                                      )
                                    }
                                    className="text-cta underline hover:brightness-110"
                                  >
                                    填入作为匹配原文
                                  </button>
                                )}
                              </div>
                              <pre className="max-h-24 overflow-y-auto whitespace-pre-wrap rounded border border-hairline bg-canvas p-1.5 font-mono text-micro text-l2">
                                {item.currentSectionBody || "（该小节当前无正文行）"}
                              </pre>
                            </div>
                          )}

                          <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                            <label className="space-y-0.5 sm:col-span-8">
                              <span className="block text-micro text-l3">目标二级标题小节</span>
                              <input
                                type="text"
                                data-writeback-edit-section={item.suggestionId}
                                value={draft.section}
                                onChange={(e) =>
                                  updateEditDraft(
                                    item.suggestionId,
                                    { section: e.target.value },
                                    ed,
                                  )
                                }
                                className="h-7 w-full rounded border border-field bg-canvas px-2 text-xs text-l1 outline-none focus:border-cta"
                              />
                            </label>
                            <label className="space-y-0.5 sm:col-span-4">
                              <span className="block text-micro text-l3">操作方式</span>
                              <Select
                                data-writeback-edit-op={item.suggestionId}
                                value={draft.op}
                                onChange={(e) =>
                                  updateEditDraft(
                                    item.suggestionId,
                                    { op: e.target.value as ReviewSuggestionEditDto["op"] },
                                    ed,
                                  )
                                }
                                className="h-7 w-full rounded border border-field bg-canvas px-2 text-xs text-l1 outline-none focus:border-cta"
                              >
                                <option value="replace">替换（replace）</option>
                                <option value="add">新增（add）</option>
                                <option value="remove">删除（remove）</option>
                              </Select>
                            </label>
                          </div>

                          {draft.op !== "add" && (
                            <label className="block space-y-0.5">
                              <span className="block text-micro text-l3">
                                匹配的当前原文（before）
                              </span>
                              <textarea
                                rows={2}
                                data-writeback-edit-before={item.suggestionId}
                                value={draft.before ?? ""}
                                onChange={(e) =>
                                  updateEditDraft(
                                    item.suggestionId,
                                    { before: e.target.value },
                                    ed,
                                  )
                                }
                                className="w-full rounded border border-field bg-canvas px-2 py-1 font-mono text-micro text-l1 outline-none focus:border-cta"
                              />
                            </label>
                          )}

                          {draft.op !== "remove" && (
                            <label className="block space-y-0.5">
                              <span className="block text-micro text-l3">
                                改写后的写入内容（after）
                              </span>
                              <textarea
                                rows={2}
                                data-writeback-edit-after={item.suggestionId}
                                value={draft.after ?? ""}
                                onChange={(e) =>
                                  updateEditDraft(
                                    item.suggestionId,
                                    { after: e.target.value },
                                    ed,
                                  )
                                }
                                className="w-full rounded border border-field bg-canvas px-2 py-1 font-mono text-micro text-l1 outline-none focus:border-cta"
                              />
                            </label>
                          )}

                          <div className="flex justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => setEditingId(null)}
                              className="rounded border border-hairline px-2.5 py-1 text-micro text-l3 hover:bg-hover hover:text-l1"
                            >
                              取消改写
                            </button>
                            <button
                              type="button"
                              data-writeback-reevaluate={item.suggestionId}
                              disabled={loading}
                              onClick={() =>
                                void handleReevaluateItem(item.suggestionId, ed)
                              }
                              className="rounded border border-cta-bd bg-cta px-2.5 py-1 text-micro font-medium text-cta-text hover:brightness-105 disabled:opacity-45"
                            >
                              重新判定
                            </button>
                          </div>
                        </div>
                      ) : (
                        <TaskDraftSideBySideTable
                          leftText={ed.before ?? ""}
                          rightText={ed.after ?? ""}
                          leftTitle="匹配原文"
                          rightTitle="建议写入"
                          rightMissingLabel={ed.op === "remove" ? "删除此段" : null}
                          maxHeightClass="max-h-32"
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )
        )}
      </div>
    </Modal>
  );
}

/**
 * 「协作」菜单次级入口「历史研讨记录」查看弹窗（T16b）：
 * 复用 `consult_list` 列出本项目旧研讨记录，点击即通过 `showConsult` 打开原 `ConsultView`（记录可读、「带回商量」照旧可用）。
 */
export function LegacyConsultHistoryModal({
  open,
  projectRoot,
  onClose,
}: {
  open: boolean;
  projectRoot: string | null;
  onClose: () => void;
}) {
  const [items, setItems] = useState<ConsultListItem[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    const cleanRoot = (projectRoot ?? "").trim();
    if (!cleanRoot || cleanRoot === "~") {
      setItems([]);
      return;
    }
    let alive = true;
    setLoading(true);
    void invoke<ConsultListItem[]>("consult_list", { projectRoots: [cleanRoot] })
      .then((list) => {
        if (!alive) return;
        const matched = Array.isArray(list)
          ? list
              .filter(
                (c) => !c.projectRoot || samePath(c.projectRoot, cleanRoot, IS_WINDOWS),
              )
              .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
          : [];
        setItems(matched);
      })
      .catch(() => {
        if (alive) setItems([]);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, projectRoot]);

  if (!open) return null;

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="md"
      title={
        <span className="inline-flex items-center gap-2">
          <History size={15} strokeWidth={1.8} className="text-cta" />
          <span>历史研讨记录</span>
        </span>
      }
      description="查看本项目过往的多模型研讨记录；点击任意一场可打开原研讨页面阅读全文或使用「带回商量」。"
      footer={
        <div className="flex justify-end">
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
      <div data-legacy-consult-modal="1" className="space-y-2">
        {!projectRoot || projectRoot === "~" ? (
          <p className="py-6 text-center text-xs text-l4">
            请先进入具体项目对话后查看该项目的历史研讨记录。
          </p>
        ) : loading ? (
          <p className="py-6 text-center text-xs text-l3">正在加载历史研讨记录…</p>
        ) : items.length === 0 ? (
          <p className="py-6 text-center text-xs text-l4">当前项目暂无历史研讨记录。</p>
        ) : (
          <div
            data-legacy-consult-list="1"
            className="max-h-80 space-y-1.5 overflow-y-auto pr-0.5"
          >
            {items.map((item) => (
              <button
                key={item.id}
                type="button"
                data-open-legacy-consult={item.id}
                onClick={() => {
                  const targetRoot = item.projectRoot || projectRoot;
                  onClose();
                  useAppStore.getState().showConsult(targetRoot, item.id);
                }}
                className="flex w-full items-start justify-between gap-2 rounded-xl border border-hairline bg-canvas/80 px-3 py-2.5 text-left text-xs transition-colors hover:bg-hover"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-1.5">
                    <MessageSquare size={12.5} className="shrink-0 text-cta" />
                    <span className="truncate font-medium text-l1">{item.title}</span>
                    {item.step && (
                      <span className="shrink-0 rounded bg-inset px-1.5 py-0.5 text-micro text-l3">
                        {item.step}
                      </span>
                    )}
                  </div>
                  <div className="truncate text-micro text-l4">
                    参与：
                    {item.members?.length > 0
                      ? item.members.map((m) => m.name).join("、")
                      : "多模型研讨"}{" "}
                    · {item.messageCount} 条发言
                  </div>
                </div>
                <span className="shrink-0 rounded bg-cta/12 px-2 py-0.5 text-micro font-medium text-cta">
                  打开记录
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}
