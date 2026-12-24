import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { RotateCcw, X } from "lucide-react";
import {
  checkpointActionMeta,
  formatRestoreSummary,
  type CheckpointEntry,
  type CheckpointFailedFile,
  type CheckpointPreview,
  type CheckpointRestoreOptions,
  type CheckpointRestoreResult,
} from "../turn-checkpoints";
import type { ChatMessageDto } from "../types";

export interface CheckpointRewindController {
  modalState: {
    checkpoint: CheckpointEntry;
    userText: string;
    loading: boolean;
    preview: CheckpointPreview | null;
    selectedPaths: string[];
    error: string | null;
    partialFailures: CheckpointFailedFile[];
    lastBackupId: string | null;
    restoring: boolean;
    restoreToComposer: boolean;
    /** 对话也退回到这一句之前；done = 已经退了、文件还没恢复；null = 这家退不了 */
    conversation: boolean | "done" | null;
  } | null;
  notice: string | null;
  clearNotice: () => void;
  openDialog: (checkpoint: CheckpointEntry, userText: string, message?: ChatMessageDto) => void;
  refreshPreview: () => void;
  toggleSelectPath: (path: string) => void;
  toggleSelectAll: () => void;
  setRestoreToComposer: (checked: boolean) => void;
  setConversation: (checked: boolean) => void;
  confirmRewind: () => Promise<void>;
  closeDialog: () => void;
}

/** 后面还有几句一模一样的提问：会话记录里按它认是哪一句 */
export function laterSamePrompts(messages: readonly ChatMessageDto[], message: ChatMessageDto): number {
  const said = (m: ChatMessageDto) => userMessageText(m).replace(/\s+/g, "");
  const want = said(message);
  return messages.slice(messages.indexOf(message) + 1).filter((m) => m.role === "user" && said(m) === want).length;
}

function userMessageText(m: ChatMessageDto): string {
  return m.blocks.filter((b) => b.kind === "text").map((b) => b.text).join("\n");
}

export function useCheckpointRewind({
  generating,
  conversation = null,
  onPreviewCheckpoint,
  onRestoreCheckpoint,
  onRestoreTextToComposer,
}: {
  generating: boolean;
  /** 能连对话一起退回时给（chat-channel.ts supportsConversationRewind） */
  conversation?: { tabId: string; messages: readonly ChatMessageDto[] } | null;
  onPreviewCheckpoint?: (cp: CheckpointEntry) => Promise<CheckpointPreview>;
  onRestoreCheckpoint?: (
    cp: CheckpointEntry,
    options?: CheckpointRestoreOptions,
  ) => Promise<CheckpointRestoreResult>;
  onRestoreTextToComposer: (userText: string) => void;
}): CheckpointRewindController {
  const [modalState, setModalState] = useState<CheckpointRewindController["modalState"]>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const targetRef = useRef<ChatMessageDto | null>(null);
  const canConversation = Boolean(conversation);

  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(t);
  }, [notice]);

  const loadPreviewFor = useCallback(
    (checkpoint: CheckpointEntry) => {
      const loader = onPreviewCheckpoint
        ? onPreviewCheckpoint(checkpoint)
        : invoke<CheckpointPreview>("checkpoint_preview", {
            sessionKey: checkpoint.sessionKey,
            checkpointId: checkpoint.id,
          });
      void loader
        .then((preview) => {
          setModalState((cur) =>
            cur && cur.checkpoint.id === checkpoint.id
              ? {
                  ...cur,
                  loading: false,
                  preview,
                  selectedPaths: preview.files.map((f) => f.path),
                  error: null,
                  partialFailures: [],
                }
              : cur,
          );
        })
        .catch((err) => {
          setModalState((cur) =>
            cur && cur.checkpoint.id === checkpoint.id
              ? { ...cur, loading: false, error: `无法预览检查点差异：${String(err)}` }
              : cur,
          );
        });
    },
    [onPreviewCheckpoint],
  );

  const openDialog = useCallback(
    (checkpoint: CheckpointEntry, userText: string, message?: ChatMessageDto) => {
      targetRef.current = message ?? null;
      setModalState({
        checkpoint,
        userText,
        loading: true,
        preview: null,
        selectedPaths: [],
        error: null,
        partialFailures: [],
        lastBackupId: null,
        restoring: false,
        restoreToComposer: true,
        conversation: canConversation && message ? false : null,
      });
      loadPreviewFor(checkpoint);
    },
    [loadPreviewFor, canConversation],
  );

  const refreshPreview = useCallback(() => {
    setModalState((cur) => {
      if (!cur || cur.restoring) return cur;
      loadPreviewFor(cur.checkpoint);
      return {
        ...cur,
        loading: true,
        error: null,
        partialFailures: [],
      };
    });
  }, [loadPreviewFor]);

  const toggleSelectPath = useCallback((path: string) => {
    setModalState((cur) => {
      if (!cur || !cur.preview) return cur;
      const exists = cur.selectedPaths.includes(path);
      const next = exists
        ? cur.selectedPaths.filter((p) => p !== path)
        : [...cur.selectedPaths, path];
      return { ...cur, selectedPaths: next };
    });
  }, []);

  const toggleSelectAll = useCallback(() => {
    setModalState((cur) => {
      if (!cur || !cur.preview) return cur;
      const all = cur.preview.files.map((f) => f.path);
      const next = cur.selectedPaths.length === all.length ? [] : all;
      return { ...cur, selectedPaths: next };
    });
  }, []);

  const setRestoreToComposer = useCallback((checked: boolean) => {
    setModalState((cur) => (cur ? { ...cur, restoreToComposer: checked } : null));
  }, []);

  const setConversation = useCallback((checked: boolean) => {
    setModalState((cur) => (cur && typeof cur.conversation === "boolean" ? { ...cur, conversation: checked } : cur));
  }, []);

  const closeDialog = useCallback(() => {
    setModalState(null);
  }, []);

  const confirmRewind = useCallback(async () => {
    if (!modalState || modalState.loading || modalState.restoring) return;
    const { checkpoint, userText, preview, selectedPaths, restoreToComposer } = modalState;
    if (!preview) return;
    const hasFileDiff = preview.files.length > 0 && selectedPaths.length > 0;
    const target = targetRef.current;
    const back = modalState.conversation === true && conversation && target ? { ...conversation, target } : null;
    if ((hasFileDiff || back) && generating) return;
    if (!hasFileDiff && !restoreToComposer && !back) return;

    setModalState((cur) => (cur ? { ...cur, restoring: true, error: null } : null));
    let backed = false;
    try {
      let summary = "";
      // 先退对话：没退成就什么都不动
      if (back) {
        await invoke("chat_channel_rewind", {
          tabId: back.tabId,
          text: userMessageText(back.target),
          messageId: back.target.id ?? null,
          laterSame: laterSamePrompts(back.messages, back.target),
        });
        backed = true;
        summary = "对话已退回到这一句之前";
        setModalState((cur) => (cur ? { ...cur, conversation: "done" } : null));
      }
      if (hasFileDiff) {
        const options: CheckpointRestoreOptions = {
          expectedPreview: preview,
          selectedPaths,
        };
        const res = onRestoreCheckpoint
          ? await onRestoreCheckpoint(checkpoint, options)
          : await invoke<CheckpointRestoreResult>("checkpoint_restore", {
              sessionKey: checkpoint.sessionKey,
              checkpointId: checkpoint.id,
              options,
            });
        summary = [summary, formatRestoreSummary(res)].filter(Boolean).join("；");
        if (res.failedPaths && res.failedPaths.length > 0) {
          setModalState((cur) =>
            cur
              ? {
                  ...cur,
                  restoring: false,
                  partialFailures: res.failedPaths ?? [],
                  lastBackupId: res.backupId ?? null,
                  error: `${summary}；请检查下方未完成项或重新预览`,
                }
              : null,
          );
          return;
        }
      }
      if (restoreToComposer && userText) {
        onRestoreTextToComposer(userText);
      }
      setModalState(null);
      if (summary) setNotice(summary);
    } catch (err) {
      setModalState((cur) =>
        cur
          ? {
              ...cur,
              restoring: false,
              error: backed ? `对话已经退回，文件没有恢复：${String(err)}` : back ? String(err) : `回退工作区文件失败：${String(err)}`,
            }
          : null,
      );
    }
  }, [modalState, generating, conversation, onRestoreCheckpoint, onRestoreTextToComposer]);

  return {
    modalState,
    notice,
    clearNotice: () => setNotice(null),
    openDialog,
    refreshPreview,
    toggleSelectPath,
    toggleSelectAll,
    setRestoreToComposer,
    setConversation,
    confirmRewind,
    closeDialog,
  };
}

/**
 * 聊天回合检查点回退确认弹窗（Topic 7 / P2-C / R03）：
 * 先展示将要恢复 / 找回 / 删除的文件清单（支持按文件勾选子集），再绑定预览文件指纹确认回退；
 * 有接口的几家还能把对话一起退回（默认不勾，退掉的几轮模型不再看得到）；
 * 预览后磁盘若发生外部改动则停止覆盖并引导「重新预览最新差异」。
 */
export default function CheckpointRewindDialog({
  checkpoint,
  userText,
  loading,
  preview,
  selectedPaths,
  error,
  partialFailures = [],
  lastBackupId = null,
  restoring,
  generating,
  restoreToComposer,
  conversation = null,
  onToggleConversation,
  onToggleSelectPath,
  onToggleSelectAll,
  onRefreshPreview,
  onToggleRestoreToComposer,
  onConfirm,
  onClose,
}: {
  checkpoint: CheckpointEntry;
  userText: string;
  loading: boolean;
  preview: CheckpointPreview | null;
  selectedPaths?: readonly string[];
  error: string | null;
  partialFailures?: readonly CheckpointFailedFile[];
  lastBackupId?: string | null;
  restoring: boolean;
  generating: boolean;
  restoreToComposer: boolean;
  /** done = 对话已经退回；null = 这家不能连对话一起退回 */
  conversation?: boolean | "done" | null;
  onToggleConversation?: (checked: boolean) => void;
  onToggleSelectPath?: (path: string) => void;
  onToggleSelectAll?: () => void;
  onRefreshPreview?: () => void;
  onToggleRestoreToComposer: (checked: boolean) => void;
  onConfirm: () => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !restoring) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [restoring, onClose]);

  const files = preview?.files ?? [];
  const effectiveSelected = selectedPaths ?? files.map((f) => f.path);
  const selectedSet = new Set(effectiveSelected);
  const noFileDiff = preview !== null && files.length === 0;
  const noSelectedFiles = preview !== null && files.length > 0 && selectedSet.size === 0;
  const canConfirm =
    !loading &&
    !restoring &&
    !error &&
    preview !== null &&
    (!generating || (conversation !== true && (noFileDiff || noSelectedFiles))) &&
    ((files.length > 0 && selectedSet.size > 0) || restoreToComposer || conversation === true);

  const confirmLabel = restoring
    ? "正在回退…"
    : conversation === true
      ? noFileDiff || noSelectedFiles
        ? "确认退回对话"
        : `确认退回对话和文件（${selectedSet.size}）`
      : (noFileDiff || noSelectedFiles) && restoreToComposer
      ? "把这句放回输入框"
      : `确认回退文件（${selectedSet.size}）`;

  return (
    <div
      data-checkpoint-dialog="1"
      role="dialog"
      aria-modal="true"
      aria-label="回退工作区文件到此步之前"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !restoring) onClose();
      }}
    >
      <div className="w-full max-w-lg overflow-hidden rounded-xl border border-hairline bg-composer shadow-xl">
        <div className="flex items-start gap-2.5 border-b border-hairline px-4 py-3">
          <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md border border-cta/30 bg-cta/12 text-cta-pill-text">
            <RotateCcw size={14} strokeWidth={2} aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-medium text-l1">回退工作区文件到此步之前</h2>
              <span className="rounded border border-hairline bg-canvas px-1.5 py-px text-micro text-l3">
                {checkpoint.kind === "git" ? "Git 快照" : "文件快照"}
              </span>
            </div>
            <p className="mt-0.5 truncate text-xs text-l3" title={userText}>
              目标提问：{userText || checkpoint.label || `第 ${checkpoint.turnIndex + 1} 轮`}
            </p>
          </div>
          <button
            type="button"
            disabled={restoring}
            onClick={onClose}
            aria-label="关闭"
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-l3 hover:bg-hover hover:text-l1 disabled:opacity-40"
          >
            <X size={14} />
          </button>
        </div>

        <div className="space-y-3 px-4 py-3 text-xs">
          <p className="rounded-md border border-hairline bg-inset px-2.5 py-1.5 text-l3">
            恢复文件前自动留存备份，不改动 Git 暂存区、分支或提交历史。
            {conversation === null ? "对话记录保持不变。" : conversation === "done" ? "对话已经退回。" : "对话默认不动，需要时在下面勾选。"}
          </p>

          {generating && (conversation === true || (!noFileDiff && !noSelectedFiles)) && (
            <p role="alert" className="rounded-md border border-warn-text/30 bg-warn px-2.5 py-1.5 text-caution-text">
              AI 正在回复中，请先停止当前回合，再回退。
            </p>
          )}

          {loading ? (
            <div className="rounded-lg border border-hairline bg-canvas px-3 py-5 text-center text-l3">
              正在比对当前工作区文件…
            </div>
          ) : (
            <>
              {error && (
                <div role="alert" className="space-y-2 rounded-lg border border-warn-text/30 bg-warn px-3 py-2.5 text-warn-text">
                  <div>{error}</div>
                  {lastBackupId && (
                    <div className="font-mono text-micro text-l3">可恢复备份凭据：{lastBackupId}</div>
                  )}
                  {partialFailures.length > 0 && (
                    <ul className="list-inside list-disc space-y-0.5 text-micro">
                      {partialFailures.map((f) => (
                        <li key={f.path}>
                          {f.path}：{f.error}
                        </li>
                      ))}
                    </ul>
                  )}
                  {onRefreshPreview && (
                    <button
                      type="button"
                      data-checkpoint-refresh="1"
                      onClick={onRefreshPreview}
                      className="rounded border border-field bg-canvas px-2.5 py-1 text-micro font-medium text-l1 hover:bg-hover"
                    >
                      重新预览最新差异
                    </button>
                  )}
                </div>
              )}

              {noFileDiff ? (
                <div className="rounded-lg border border-hairline bg-canvas px-3 py-4 text-center text-l3">
                  工作区文件与发送这一句之前完全一致，无需改动文件
                  {preview && preview.unchangedCount > 0 ? `（已核对 ${preview.unchangedCount} 个文件）` : ""}。
                </div>
              ) : preview ? (
                <div className="overflow-hidden rounded-lg border border-hairline bg-canvas">
                  <div className="flex items-center justify-between border-b border-hairline px-3 py-1.5 text-micro text-l3">
                    <span>
                      已选 {selectedSet.size} / {files.length} 个文件将被恢复或清理
                    </span>
                    <div className="flex items-center gap-2">
                      {preview.unchangedCount > 0 && (
                        <span className="text-l4">{preview.unchangedCount} 个文件未变动</span>
                      )}
                      {onToggleSelectAll && (
                        <button
                          type="button"
                          onClick={onToggleSelectAll}
                          className="text-cta hover:underline"
                        >
                          {selectedSet.size === files.length ? "清空选择" : "全选"}
                        </button>
                      )}
                    </div>
                  </div>
                  <ul className="max-h-56 divide-y divide-hairline/60 overflow-auto">
                    {files.map((f) => {
                      const meta = checkpointActionMeta(f.action);
                      const checked = selectedSet.has(f.path);
                      const badgeCls =
                        meta.tone === "delete"
                          ? "bg-err text-err-text border-err-text/30"
                          : meta.tone === "create"
                            ? "bg-ok text-ok-text border-ok-text/30"
                            : "bg-warn text-caution-text border-warn-text/30";
                      return (
                        <li
                          key={`${f.action}:${f.path}`}
                          data-checkpoint-file={f.path}
                          className="flex items-center gap-2 px-3 py-1.5"
                        >
                          {onToggleSelectPath && (
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={restoring}
                              aria-label={`选择 ${f.path}`}
                              onChange={() => onToggleSelectPath(f.path)}
                              className="size-3.5 shrink-0 rounded border-field accent-cta"
                            />
                          )}
                          <span className={`shrink-0 rounded border px-1.5 py-px text-micro ${badgeCls}`}>
                            {meta.label}
                          </span>
                          <span className="min-w-0 flex-1 truncate font-mono text-xs text-l2" title={f.path}>
                            {f.path}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ) : null}
            </>
          )}

          {typeof conversation === "boolean" && onToggleConversation && (
            <label className="flex cursor-pointer items-start gap-2 text-xs text-l2 select-none">
              <input
                type="checkbox"
                checked={conversation}
                disabled={restoring}
                onChange={(e) => onToggleConversation(e.target.checked)}
                className="mt-0.5 size-3.5 rounded border-field accent-cta"
              />
              <span>
                对话一起退回
                <span className="block text-micro leading-4 text-l4">这一句和它后面的内容，AI 不再看得到；退回后不能撤销</span>
              </span>
            </label>
          )}

          <label className="flex cursor-pointer items-center gap-2 text-xs text-l2 select-none">
            <input
              type="checkbox"
              checked={restoreToComposer}
              disabled={restoring}
              onChange={(e) => onToggleRestoreToComposer(e.target.checked)}
              className="size-3.5 rounded border-field accent-cta"
            />
            <span>同时把这句放回输入框，方便修改后重发</span>
          </label>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-hairline px-4 py-2.5">
          <button
            type="button"
            disabled={restoring}
            onClick={onClose}
            className="rounded-md border border-field bg-canvas px-3 py-1.5 text-xs text-l2 hover:bg-hover hover:text-l1 disabled:opacity-40"
          >
            取消
          </button>
          <button
            type="button"
            disabled={!canConfirm}
            onClick={onConfirm}
            className="rounded-md border border-cta-bd bg-cta px-3 py-1.5 text-xs font-medium text-cta-text shadow-[inset_0_1px_0_rgb(255_255_255/0.18)] hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
