/**
 * 终端 ⋯ 菜单的「回退到某一步…」：终端画面上没有气泡可点，先选一句提问，再进和聊天界面同一个回退弹窗。
 * 只恢复文件；对话要退回去，得用那家 CLI 自己的命令。
 */
import { useEffect, useRef } from "react";
import { RotateCcw, X } from "lucide-react";
import { shortWhen } from "../rel-time";
import { rewindTurns, type CheckpointEntry } from "../turn-checkpoints";
import type { ChatMessageDto } from "../types";
import CheckpointRewindDialog, { useCheckpointRewind } from "./CheckpointRewindDialog";

export default function TerminalRewind({
  messages,
  checkpoints,
  paginated,
  generating,
  onInsertText,
  onClose,
  onNotice,
}: {
  messages: readonly ChatMessageDto[];
  checkpoints: readonly CheckpointEntry[];
  /** 更早的对话还没读进来 */
  paginated: boolean;
  generating: boolean;
  onInsertText: (text: string) => void;
  onClose: () => void;
  onNotice: (text: string) => void;
}) {
  const inserted = useRef(false);
  const rewind = useCheckpointRewind({
    generating,
    onRestoreTextToComposer: (text) => {
      inserted.current = true;
      onInsertText(text);
    },
  });
  const { modalState: step, notice } = rewind;

  // 退完就收起；在弹窗里点取消则回到选提问这一步
  useEffect(() => {
    if (step || (!notice && !inserted.current)) return;
    if (notice) onNotice(notice);
    onClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, notice]);

  useEffect(() => {
    if (step) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [step, onClose]);

  if (step) {
    return (
      <CheckpointRewindDialog
        checkpoint={step.checkpoint}
        userText={step.userText}
        loading={step.loading}
        preview={step.preview}
        selectedPaths={step.selectedPaths}
        error={step.error}
        partialFailures={step.partialFailures}
        lastBackupId={step.lastBackupId}
        restoring={step.restoring}
        generating={generating}
        restoreToComposer={step.restoreToComposer}
        onToggleSelectPath={rewind.toggleSelectPath}
        onToggleSelectAll={rewind.toggleSelectAll}
        onRefreshPreview={rewind.refreshPreview}
        onToggleRestoreToComposer={rewind.setRestoreToComposer}
        onConfirm={() => void rewind.confirmRewind()}
        onClose={rewind.closeDialog}
      />
    );
  }

  const turns = rewindTurns(messages, checkpoints, paginated);
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="回退到某一步"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-lg overflow-hidden rounded-xl border border-hairline bg-composer shadow-xl">
        <div className="flex items-start gap-2.5 border-b border-hairline px-4 py-3">
          <RotateCcw size={14} strokeWidth={2} aria-hidden="true" className="mt-0.5 shrink-0 text-l3" />
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-medium text-l1">回退到某一步</h2>
            <p className="mt-0.5 text-xs text-l3">选一句提问，把文件恢复到发出它之前。下一步先看会改哪些文件，再确认。</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-l3 hover:bg-hover hover:text-l1"
          >
            <X size={14} />
          </button>
        </div>
        {turns.length > 0 ? (
          <ul className="max-h-80 divide-y divide-hairline/60 overflow-auto">
            {turns.map(({ checkpoint, text, message }) => (
              <li key={checkpoint.id}>
                <button
                  type="button"
                  data-rewind-turn={checkpoint.id}
                  onClick={() => rewind.openDialog(checkpoint, text, message)}
                  className="flex w-full items-baseline gap-3 px-4 py-2 text-left hover:bg-hover"
                >
                  <span className="min-w-0 flex-1 truncate text-xs text-l1" title={text}>
                    {text || checkpoint.label}
                  </span>
                  <span className="shrink-0 text-micro text-l4">
                    {shortWhen(new Date(checkpoint.createdAtMs).toISOString())}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="px-4 py-6 text-center text-xs text-l3">
            还没有能退回的一步。每次发出一句话，Mesa 会先记下当时的文件；太大的目录和只讨论的对话不记。
          </p>
        )}
      </div>
    </div>
  );
}
