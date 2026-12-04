import { useEffect } from "react";
import { RotateCcw, X } from "lucide-react";
import {
  checkpointActionMeta,
  type CheckpointEntry,
  type CheckpointPreview,
} from "../turn-checkpoints";

/**
 * 聊天回合检查点回退确认弹窗（Topic 7 / P2-C）：
 * 先展示将要恢复 / 找回 / 删除的文件清单，再由用户显式确认回退，
 * 同时可选择把该轮提问放回输入框修改重发；明确声明不改写各家 CLI 原始对话记录。
 */
export default function CheckpointRewindDialog({
  checkpoint,
  userText,
  loading,
  preview,
  error,
  restoring,
  generating,
  restoreToComposer,
  onToggleRestoreToComposer,
  onConfirm,
  onClose,
}: {
  checkpoint: CheckpointEntry;
  userText: string;
  loading: boolean;
  preview: CheckpointPreview | null;
  error: string | null;
  restoring: boolean;
  generating: boolean;
  restoreToComposer: boolean;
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
  const noFileDiff = preview !== null && files.length === 0;
  const canConfirm =
    !loading &&
    !restoring &&
    !error &&
    (!generating || noFileDiff) &&
    (!noFileDiff || restoreToComposer);

  const confirmLabel = restoring
    ? "正在回退…"
    : noFileDiff && restoreToComposer
      ? "把这句放回输入框"
      : "确认回退文件";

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
            仅恢复工作区文件，不改写各家 CLI 的原始对话记录，也不会改动你的 Git 暂存区、分支或提交历史。
          </p>

          {generating && !noFileDiff && (
            <p role="alert" className="rounded-md border border-warn-text/30 bg-warn px-2.5 py-1.5 text-caution-text">
              AI 正在回复中，请先停止当前回合，再执行文件回退。
            </p>
          )}

          {loading ? (
            <div className="rounded-lg border border-hairline bg-canvas px-3 py-5 text-center text-l3">
              正在比对当前工作区文件…
            </div>
          ) : error ? (
            <div role="alert" className="rounded-lg border border-warn-text/30 bg-warn px-3 py-3 text-warn-text">
              {error}
            </div>
          ) : noFileDiff ? (
            <div className="rounded-lg border border-hairline bg-canvas px-3 py-4 text-center text-l3">
              工作区文件与发送这一句之前完全一致，无需改动文件
              {preview && preview.unchangedCount > 0 ? `（已核对 ${preview.unchangedCount} 个文件）` : ""}。
            </div>
          ) : (
            <div className="overflow-hidden rounded-lg border border-hairline bg-canvas">
              <div className="flex items-center justify-between border-b border-hairline px-3 py-1.5 text-micro text-l3">
                <span>以下 {files.length} 个文件将被恢复或清理</span>
                {preview && preview.unchangedCount > 0 && (
                  <span className="text-l4">{preview.unchangedCount} 个文件未变动</span>
                )}
              </div>
              <ul className="max-h-56 divide-y divide-hairline/60 overflow-auto">
                {files.map((f) => {
                  const meta = checkpointActionMeta(f.action);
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
