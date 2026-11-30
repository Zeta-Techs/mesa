import { useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  CornerDownLeft,
  Eye,
  FileDiff,
  GitCompare,
  MessageSquarePlus,
  X,
} from "lucide-react";
import type { TurnDiffSummary, TurnFileChange } from "../turn-diff";
import { formatReviewAnnotations, type ReviewAnnotation } from "../inline-review";
import { pathWithin } from "../path-utils";
import { IS_WINDOWS } from "../hotkeys";
import { useAppStore } from "../store";

const KIND_BADGE: Record<TurnFileChange["kind"], { label: string; cls: string }> = {
  edit: { label: "修改", cls: "text-l3" },
  write: { label: "新建", cls: "text-ok-text" },
  delete: { label: "删除", cls: "text-err-text" },
};

/**
 * 每轮改动摘要卡（Turn Diff Card，Topic 4 / P1-B）：
 * 挂在已完成助手回答下方，默认折叠成一行「本轮改动 · N 个文件 +X −Y」；
 * 展开可逐文件查看红绿行内差异、跳转右侧预览/改动面板，并支持点击任意差异行添加行内批注、一键打包带入输入框。
 */
export default function TurnDiffCard({
  summary,
  cwd,
  onOpenFile,
  onInsertReview,
}: {
  summary: TurnDiffSummary;
  cwd?: string | null;
  onOpenFile?: (file: { path: string; root: string; line: number | null }) => void;
  onInsertReview?: (text: string) => void;
}) {
  const setDiffFocusReq = useAppStore((s) => s.setDiffFocusReq);
  const [open, setOpen] = useState(false);
  const [openFiles, setOpenFiles] = useState<Set<string>>(() => new Set());
  const [activeLine, setActiveLine] = useState<{ fileKey: string; lineIdx: number; label: string; text: string } | null>(
    null,
  );
  const [draftComment, setDraftComment] = useState("");
  const [annotations, setAnnotations] = useState<ReviewAnnotation[]>([]);

  function toggleFile(key: string) {
    setOpenFiles((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function addAnnotation(file: TurnFileChange) {
    if (!activeLine || !draftComment.trim()) return;
    const item: ReviewAnnotation = {
      id: `${file.key}:${activeLine.lineIdx}:${Date.now()}`,
      source: file.dir ? `${file.dir}${file.name}` : file.name,
      lineRef: activeLine.label,
      excerpt: activeLine.text,
      comment: draftComment.trim(),
    };
    setAnnotations((prev) => [...prev, item]);
    setDraftComment("");
    setActiveLine(null);
  }

  function removeAnnotation(id: string) {
    setAnnotations((prev) => prev.filter((a) => a.id !== id));
  }

  function sendAnnotationsToComposer() {
    if (!onInsertReview) return;
    const text = formatReviewAnnotations(annotations, "请按以下改动批注调整代码：");
    if (!text) return;
    onInsertReview(text);
    setAnnotations([]);
  }

  return (
    <div
      data-turn-diff-card="1"
      className="mt-2.5 rounded-lg border border-hairline bg-raised/40 px-3 py-1.5"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 py-0.5 text-left text-xs text-l2 hover:text-l1"
      >
        {open ? <ChevronDown size={13} aria-hidden="true" className="shrink-0 text-l4" /> : <ChevronRight size={13} aria-hidden="true" className="shrink-0 text-l4" />}
        <FileDiff size={13} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
        <span className="font-medium">本轮改动 · {summary.files.length} 个文件</span>
        {(summary.totalAdded > 0 || summary.totalRemoved > 0) && (
          <span className="ml-1 flex items-center gap-1.5 font-mono text-micro tabular-nums">
            {summary.totalAdded > 0 && <span className="text-ok-text">+{summary.totalAdded}</span>}
            {summary.totalRemoved > 0 && <span className="text-err-text">−{summary.totalRemoved}</span>}
          </span>
        )}
        {annotations.length > 0 && (
          <span className="ml-auto rounded-full bg-mesa-amber/15 px-1.5 py-0.5 text-micro text-mesa-amber">
            {annotations.length} 条批注
          </span>
        )}
      </button>

      {open && (
        <div className="mt-1.5 space-y-1 border-t border-hairline pt-1.5">
          {summary.files.map((file) => {
            const fileOpen = openFiles.has(file.key);
            const badge = KIND_BADGE[file.kind];
            const inCwd = Boolean(cwd && file.path && pathWithin(file.path, cwd, IS_WINDOWS));
            const hasDiff = Boolean(file.diff && file.diff.length > 0);
            return (
              <div key={file.key} data-turn-diff-file={file.name} className="rounded-md bg-canvas/50 px-2 py-1">
                <div className="flex min-w-0 items-center gap-1.5 text-xs">
                  <button
                    type="button"
                    disabled={!hasDiff}
                    onClick={() => hasDiff && toggleFile(file.key)}
                    className={`flex min-w-0 flex-1 items-baseline gap-1.5 text-left ${
                      hasDiff ? "cursor-pointer hover:text-l1" : "cursor-default"
                    }`}
                  >
                    {hasDiff &&
                      (fileOpen ? (
                        <ChevronDown size={12} aria-hidden="true" className="shrink-0 self-center text-l4" />
                      ) : (
                        <ChevronRight size={12} aria-hidden="true" className="shrink-0 self-center text-l4" />
                      ))}
                    <span className={`shrink-0 text-micro ${badge.cls}`}>{badge.label}</span>
                    <span className="truncate font-mono text-xs text-l1">{file.name}</span>
                    {file.dir && <span className="min-w-0 truncate text-micro text-l4">{file.dir}</span>}
                    {file.edits > 1 && <span className="shrink-0 text-micro text-l4">×{file.edits}</span>}
                  </button>
                  <span className="flex shrink-0 items-center gap-1 font-mono text-micro tabular-nums">
                    {file.added > 0 && <span className="text-ok-text">+{file.added}</span>}
                    {file.removed > 0 && <span className="text-err-text">−{file.removed}</span>}
                  </span>
                  {onOpenFile && file.preview && (
                    <button
                      type="button"
                      title="在右侧预览打开"
                      aria-label={`预览 ${file.name}`}
                      onClick={() => onOpenFile(file.preview!)}
                      className="inline-flex h-6 items-center gap-0.5 rounded px-1.5 text-micro text-l3 hover:bg-hover hover:text-l1"
                    >
                      <Eye size={11} aria-hidden="true" />
                      <span>预览</span>
                    </button>
                  )}
                  {inCwd && cwd && (
                    <button
                      type="button"
                      title="在右侧改动面板查看完整 diff"
                      aria-label={`在改动里查看 ${file.name}`}
                      onClick={() => setDiffFocusReq({ cwd, path: file.path })}
                      className="inline-flex h-6 items-center gap-0.5 rounded px-1.5 text-micro text-l3 hover:bg-hover hover:text-l1"
                    >
                      <GitCompare size={11} aria-hidden="true" />
                      <span>改动</span>
                    </button>
                  )}
                </div>

                {fileOpen && file.diff && (
                  <div
                    data-turn-diff-hunk={file.name}
                    className="mt-1.5 max-h-64 overflow-auto rounded border border-hairline bg-inset/50 py-1 font-mono text-micro leading-[18px]"
                  >
                    {file.diff.map((line, idx) => {
                      const isSelecting = activeLine?.fileKey === file.key && activeLine.lineIdx === idx;
                      const annotatable = Boolean(onInsertReview && line.op !== "~");
                      return (
                        <div key={idx}>
                          <div
                            className={`group/dl flex items-start gap-1.5 px-2 ${
                              line.op === "+"
                                ? "bg-ok-soft/40 text-ok-text"
                                : line.op === "-"
                                  ? "bg-err-soft/40 text-err-text"
                                  : line.op === "~"
                                    ? "text-l4"
                                    : "text-l3"
                            }`}
                          >
                            <span className="w-3 shrink-0 select-none opacity-70">{line.op === "~" ? "…" : line.op}</span>
                            <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">{line.text}</span>
                            {annotatable && (
                              <button
                                type="button"
                                aria-label={`批注第 ${idx + 1} 行`}
                                title="给这一行写批注"
                                onClick={() => {
                                  setActiveLine({
                                    fileKey: file.key,
                                    lineIdx: idx,
                                    label: `${line.op === "+" ? "新增" : line.op === "-" ? "删除" : "上下文"}第 ${idx + 1} 行`,
                                    text: `${line.op} ${line.text}`,
                                  });
                                  setDraftComment("");
                                }}
                                className="shrink-0 rounded px-1 text-micro text-l4 opacity-0 transition-opacity hover:bg-hover hover:text-l1 group-hover/dl:opacity-100 focus-visible:opacity-100"
                              >
                                <MessageSquarePlus size={12} aria-hidden="true" />
                              </button>
                            )}
                          </div>
                          {isSelecting && (
                            <form
                              onSubmit={(e) => {
                                e.preventDefault();
                                addAnnotation(file);
                              }}
                              className="flex items-center gap-1.5 border-y border-hairline bg-raised px-2 py-1 font-sans"
                            >
                              <input
                                autoFocus
                                value={draftComment}
                                onChange={(e) => setDraftComment(e.target.value)}
                                aria-label="输入行内批注"
                                placeholder="写下对这一行的修改意见…"
                                className="h-7 min-w-0 flex-1 bg-transparent text-xs text-l1 outline-none placeholder:text-l4"
                              />
                              <button
                                type="submit"
                                disabled={!draftComment.trim()}
                                className="inline-flex h-6 items-center gap-1 rounded bg-mesa-amber px-2 text-micro font-medium text-mesa-amber-ink disabled:opacity-40"
                              >
                                <CornerDownLeft size={11} aria-hidden="true" />
                                添加批注
                              </button>
                              <button
                                type="button"
                                aria-label="取消批注"
                                onClick={() => setActiveLine(null)}
                                className="rounded p-1 text-l4 hover:bg-hover hover:text-l1"
                              >
                                <X size={12} aria-hidden="true" />
                              </button>
                            </form>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}

          {annotations.length > 0 && onInsertReview && (
            <div
              data-turn-diff-annotations="1"
              className="mt-1.5 rounded-md border border-mesa-amber/30 bg-mesa-amber/5 px-2.5 py-2 text-xs"
            >
              <div className="mb-1.5 flex items-center gap-2">
                <span className="font-medium text-l1">待回传批注（{annotations.length}）</span>
                <button
                  type="button"
                  onClick={sendAnnotationsToComposer}
                  className="ml-auto rounded-md bg-mesa-amber px-2.5 py-1 text-micro font-medium text-mesa-amber-ink hover:brightness-105"
                >
                  带入输入框
                </button>
                <button
                  type="button"
                  onClick={() => setAnnotations([])}
                  className="rounded px-1.5 py-1 text-micro text-l4 hover:bg-hover hover:text-l2"
                >
                  清空
                </button>
              </div>
              <ul className="space-y-1">
                {annotations.map((a) => (
                  <li key={a.id} className="flex items-start gap-1.5 text-micro text-l2">
                    <span className="min-w-0 flex-1">
                      <span className="font-mono text-l3">{a.source}</span>
                      {a.lineRef ? <span className="text-l4"> · {a.lineRef}</span> : null}：{a.comment}
                    </span>
                    <button
                      type="button"
                      aria-label="删除这条批注"
                      onClick={() => removeAnnotation(a.id)}
                      className="shrink-0 rounded p-0.5 text-l4 hover:bg-hover hover:text-l1"
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
