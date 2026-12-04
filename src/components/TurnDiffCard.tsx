import { useEffect, useRef, useState } from "react";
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
import { turnFileDiffPath, type TurnDiffSummary, type TurnFileChange } from "../turn-diff";
import { formatReviewAnnotations, type ReviewAnnotation } from "../inline-review";
import { IS_WINDOWS } from "../hotkeys";
import { createImeLock } from "../ime-guard";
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
  const imeRef = useRef(createImeLock());
  useEffect(() => () => imeRef.current.dispose(), []);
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
      className={`mt-2.5 mb-1.5 overflow-hidden border transition-[width,background-color,border-color] duration-150 ${
        open
          ? "ccode-well w-full rounded-xl border-hairline shadow-[inset_0_1px_0_rgb(255_255_255/0.035)]"
          : "w-fit min-w-[14.5rem] max-w-full rounded-lg border-hairline/80 bg-l1/[0.032]"
      }`}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`flex w-full items-center gap-2 text-left ccode-chat-meta text-l2 transition-colors hover:bg-hover/40 hover:text-l1 ${
          open ? "px-3.5 py-2" : "px-2.5 py-1.5"
        }`}
      >
        {open ? <ChevronDown size={13} aria-hidden="true" className="shrink-0 text-l4" /> : <ChevronRight size={13} aria-hidden="true" className="shrink-0 text-l4" />}
        <FileDiff size={13} strokeWidth={1.5} aria-hidden="true" className="shrink-0 text-cta-pill-text" />
        <span className="font-medium">本轮改动 · {summary.files.length} 个文件</span>
        <span className="ml-auto flex shrink-0 items-center gap-2 pl-3">
          {annotations.length > 0 && (
            <span className="rounded-full border border-cta/30 bg-cta/12 px-1.5 py-0.5 text-micro text-cta-pill-text">
              {annotations.length} 条批注
            </span>
          )}
          {(summary.totalAdded > 0 || summary.totalRemoved > 0) && (
            <span className="flex items-center gap-1.5 font-mono text-micro tabular-nums">
              {summary.totalAdded > 0 && <span className="text-ok-text">+{summary.totalAdded}</span>}
              {summary.totalRemoved > 0 && <span className="text-err-text">−{summary.totalRemoved}</span>}
            </span>
          )}
        </span>
      </button>

      {open && (
        <div className="divide-y divide-hairline/60 border-t border-hairline">
          {summary.files.map((file) => {
            const fileOpen = openFiles.has(file.key);
            const badge = KIND_BADGE[file.kind];
            const diffRelPath = turnFileDiffPath(file, cwd ?? null, IS_WINDOWS);
            const hasDiff = Boolean(file.diff && file.diff.length > 0);
            const hasPreview = Boolean(onOpenFile && file.preview);
            const hasDiffPanel = Boolean(diffRelPath && cwd);
            return (
              <div
                key={file.key}
                data-turn-diff-file={file.name}
                className="px-3 py-1.5 transition-colors hover:bg-hover/35"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <button
                    type="button"
                    disabled={!hasDiff}
                    onClick={() => hasDiff && toggleFile(file.key)}
                    className={`flex min-w-0 flex-1 items-center gap-2 text-left ${
                      hasDiff ? "cursor-pointer hover:text-l1" : "cursor-default"
                    }`}
                  >
                    {hasDiff ? (
                      fileOpen ? (
                        <ChevronDown size={12} aria-hidden="true" className="shrink-0 text-l4" />
                      ) : (
                        <ChevronRight size={12} aria-hidden="true" className="shrink-0 text-l4" />
                      )
                    ) : (
                      <span className="w-3 shrink-0" aria-hidden="true" />
                    )}
                    <span className={`shrink-0 text-micro font-medium leading-none ${badge.cls}`}>{badge.label}</span>
                    <span className="truncate font-mono ccode-chat-code text-l1">{file.name}</span>
                    {file.dir && <span className="min-w-0 truncate text-micro text-l4">{file.dir}</span>}
                    {file.edits > 1 && <span className="shrink-0 font-mono text-micro tabular-nums text-l4">×{file.edits}</span>}
                  </button>
                  {(file.added > 0 || file.removed > 0) && (
                    <span className="flex shrink-0 items-center gap-1 font-mono text-micro tabular-nums">
                      {file.added > 0 && <span className="text-ok-text">+{file.added}</span>}
                      {file.removed > 0 && <span className="text-err-text">−{file.removed}</span>}
                    </span>
                  )}
                  {(hasPreview || hasDiffPanel) && (
                    <div className="flex shrink-0 items-center gap-0.5 border-l border-hairline/80 pl-2">
                      {hasPreview && (
                        <button
                          type="button"
                          title="在右侧预览打开"
                          aria-label={`预览 ${file.name}`}
                          onClick={() => onOpenFile!(file.preview!)}
                          className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
                        >
                          <Eye size={12} aria-hidden="true" />
                          <span>预览</span>
                        </button>
                      )}
                      {hasDiffPanel && (
                        <button
                          type="button"
                          title="在右侧改动面板查看完整 diff"
                          aria-label={`在改动里查看 ${file.name}`}
                          onClick={() => setDiffFocusReq({ cwd: cwd!, path: diffRelPath! })}
                          className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
                        >
                          <GitCompare size={12} aria-hidden="true" />
                          <span>改动</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {fileOpen && file.diff && (
                  <div
                    data-turn-diff-hunk={file.name}
                    className="mt-1.5 max-h-64 overflow-auto rounded-lg border border-hairline bg-canvas py-1 font-mono text-micro leading-[18px]"
                  >
                    {file.diff.map((line, idx) => {
                      const isSelecting = activeLine?.fileKey === file.key && activeLine.lineIdx === idx;
                      const annotatable = Boolean(onInsertReview && line.op !== "~");
                      return (
                        <div key={idx}>
                          <div
                            className={`group/dl flex items-start gap-1.5 px-2 ${
                              line.op === "+"
                                ? "bg-diff-add-bg text-ok-text"
                                : line.op === "-"
                                  ? "bg-diff-del-bg text-err-text"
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
                              className="flex items-center gap-1.5 border-y border-hairline bg-composer px-2 py-1 font-sans"
                            >
                              <input
                                autoFocus
                                value={draftComment}
                                onChange={(e) => setDraftComment(e.target.value)}
                                onCompositionStart={imeRef.current.onCompositionStart}
                                onCompositionEnd={imeRef.current.onCompositionEnd}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" && imeRef.current.blocksKey(e)) {
                                    e.preventDefault();
                                  }
                                }}
                                aria-label="输入行内批注"
                                placeholder="写下对这一行的修改意见…"
                                className="h-7 min-w-0 flex-1 bg-transparent text-xs text-l1 caret-cta outline-none placeholder:text-l4"
                              />
                              <button
                                type="submit"
                                disabled={!draftComment.trim()}
                                className="inline-flex h-6 items-center gap-1 rounded-md border border-cta-bd bg-cta px-2 text-micro font-medium text-cta-text shadow-[inset_0_1px_0_rgb(255_255_255/0.16)] hover:brightness-105 disabled:opacity-40"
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
            <div className="px-3 py-2">
              <div
                data-turn-diff-annotations="1"
                className="rounded-lg border border-cta/30 bg-canvas px-3 py-2 text-xs"
              >
                <div className="mb-1.5 flex items-center gap-2">
                  <span className="font-medium text-l1">待回传批注（{annotations.length}）</span>
                  <button
                    type="button"
                    onClick={sendAnnotationsToComposer}
                    className="ml-auto rounded-md border border-cta-bd bg-cta px-2.5 py-1 text-micro font-medium text-cta-text shadow-[inset_0_1px_0_rgb(255_255_255/0.16)] hover:brightness-105"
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
            </div>
          )}
        </div>
      )}
    </div>
  );
}
