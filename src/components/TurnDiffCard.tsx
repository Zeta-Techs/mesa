import { useEffect, useRef, useState } from "react";
import {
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

const KIND_BADGE: Record<TurnFileChange["kind"], { short: string; label: string; cls: string }> = {
  edit: { short: "改", label: "修改", cls: "bg-l1/[0.06] text-l3" },
  write: { short: "新", label: "新建", cls: "bg-ok text-ok-text" },
  delete: { short: "删", label: "删除", cls: "bg-err text-err-text" },
};

/**
 * 每轮改动摘要卡（Turn Diff Card，Topic 4 / P1-B）：
 * 挂在已完成助手回答下方，默认折叠成一行「本轮改动 · N 个文件 +X −Y」；
 * 展开可逐文件查看行内差异、跳转右侧预览/改动面板，并支持点击任意差异行添加行内批注、一键打包带入输入框。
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

  const hasAnyAdded = summary.totalAdded > 0;
  const hasAnyRemoved = summary.totalRemoved > 0;
  const hasAnyStats = hasAnyAdded || hasAnyRemoved;
  // 按本轮总增删位数锁定等宽列宽，让顶栏与每行 + / − 纵向严丝合缝对齐
  const addedCh = hasAnyAdded ? Math.max(2, String(summary.totalAdded).length + 1) : 0;
  const removedCh = hasAnyRemoved ? Math.max(2, String(summary.totalRemoved).length + 1) : 0;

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

  function renderAlignedStats(added: number, removed: number) {
    if (!hasAnyStats) return null;
    return (
      <span className="flex shrink-0 items-center gap-2 font-mono text-micro tabular-nums">
        {hasAnyAdded && (
          <span
            className="inline-block text-right text-ok-text"
            style={{ minWidth: `${addedCh}ch` }}
            aria-hidden={added === 0 || undefined}
          >
            {added > 0 ? `+${added}` : ""}
          </span>
        )}
        {hasAnyRemoved && (
          <span
            className="inline-block text-right text-err-text"
            style={{ minWidth: `${removedCh}ch` }}
            aria-hidden={removed === 0 || undefined}
          >
            {removed > 0 ? `−${removed}` : ""}
          </span>
        )}
      </span>
    );
  }

  return (
    <div
      data-turn-diff-card="1"
      className={`mt-2.5 mb-1.5 overflow-hidden rounded-[10px] border transition-colors duration-150 ${
        open
          ? "ccode-well w-full border-hairline shadow-[inset_0_1px_0_rgb(255_255_255/0.035)]"
          : "w-fit min-w-[14.5rem] max-w-full border-hairline/80 bg-l1/[0.032]"
      }`}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`group/head flex w-full items-center gap-2 text-left ccode-chat-meta transition-colors hover:bg-hover/40 active:bg-hover/65 ${
          open ? "pl-3 pr-4 py-2 text-l1" : "px-3 py-1.5 text-l2 hover:text-l1"
        }`}
      >
        <ChevronRight
          size={13}
          aria-hidden="true"
          className={`shrink-0 text-l3 transition-transform duration-150 group-hover/head:text-l1 ${
            open ? "rotate-90" : ""
          }`}
        />
        <FileDiff size={13} strokeWidth={1.5} aria-hidden="true" className="shrink-0 text-cta-pill-text" />
        <span className="font-medium">本轮改动 · {summary.files.length} 个文件</span>
        <span className="ml-auto flex shrink-0 items-center gap-2 pl-3">
          {annotations.length > 0 && (
            <span className="rounded-full border border-cta/30 bg-cta/12 px-1.5 py-0.5 text-micro text-cta-pill-text">
              {annotations.length} 条批注
            </span>
          )}
          {hasAnyStats &&
            (open ? (
              renderAlignedStats(summary.totalAdded, summary.totalRemoved)
            ) : (
              <span className="flex items-center gap-1.5 font-mono text-micro tabular-nums">
                {hasAnyAdded && <span className="text-ok-text">+{summary.totalAdded}</span>}
                {hasAnyRemoved && <span className="text-err-text">−{summary.totalRemoved}</span>}
              </span>
            ))}
        </span>
      </button>

      {open && (
        <div className="border-t border-hairline/75">
          <div
            className={`space-y-0.5 px-1.5 py-1.5 ${
              summary.files.length > 12 ? "max-h-[26rem] overflow-y-auto" : ""
            }`}
          >
            {summary.files.map((file) => {
              const fileOpen = openFiles.has(file.key);
              const badge = KIND_BADGE[file.kind];
              const diffRelPath = turnFileDiffPath(file, cwd ?? null, IS_WINDOWS);
              const hasDiff = Boolean(file.diff && file.diff.length > 0);
              const hasPreview = Boolean(onOpenFile && file.preview);
              const hasDiffPanel = Boolean(diffRelPath && cwd);
              const fullPath = file.dir ? `${file.dir}${file.name}` : file.name;
              const rowTitle = `${fullPath}${file.edits > 1 ? `（本轮编辑 ${file.edits} 次）` : ""}${
                hasDiff ? (fileOpen ? " · 点击收起差异" : " · 点击查看差异") : ""
              }`;
              return (
                <div key={file.key} data-turn-diff-file={file.name}>
                  <div
                    className={`group/row relative flex min-w-0 items-center gap-2 rounded-lg px-2.5 py-1.5 transition-colors ${
                      fileOpen ? "bg-hover/35" : "hover:bg-hover/45"
                    }`}
                  >
                    <button
                      type="button"
                      data-row-toggle="1"
                      disabled={!hasDiff}
                      aria-expanded={hasDiff ? fileOpen : undefined}
                      aria-label={`${fileOpen ? "收起" : "展开"} ${fullPath} 的改动详情`}
                      title={rowTitle}
                      onClick={() => hasDiff && toggleFile(file.key)}
                      className={`absolute inset-0 rounded-lg transition-colors focus-visible:z-10 ${
                        hasDiff ? "cursor-pointer active:bg-hover/70" : "cursor-default"
                      }`}
                    />

                    <div className="pointer-events-none relative flex min-w-0 flex-1 items-center gap-2">
                      {hasDiff ? (
                        <ChevronRight
                          size={12}
                          aria-hidden="true"
                          className={`shrink-0 text-l3 transition-transform duration-150 group-hover/row:text-l1 ${
                            fileOpen ? "rotate-90 text-l2" : ""
                          }`}
                        />
                      ) : (
                        <span className="w-3 shrink-0" aria-hidden="true" />
                      )}
                      <span
                        aria-label={badge.label}
                        className={`inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded text-micro font-medium leading-none ${badge.cls}`}
                      >
                        {badge.short}
                      </span>
                      <span className="max-w-[65%] shrink-0 truncate font-mono ccode-chat-code font-medium text-l1">
                        {file.name}
                      </span>
                      {file.dir && (
                        <span className="min-w-0 truncate font-mono text-micro text-l3">{file.dir}</span>
                      )}
                      {file.edits > 1 && (
                        <span className="shrink-0 rounded bg-l1/[0.06] px-1 py-px font-mono text-micro leading-tight tabular-nums text-l3">
                          ×{file.edits}
                        </span>
                      )}

                      {(hasPreview || hasDiffPanel) && (
                        <div
                          className={`absolute right-0 top-1/2 z-10 flex -translate-y-1/2 items-center gap-1 rounded-md border border-hairline/80 bg-inset/95 p-0.5 transition-opacity duration-100 ${
                            fileOpen
                              ? "pointer-events-auto opacity-100"
                              : "pointer-events-none opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100"
                          }`}
                        >
                          {hasPreview && (
                            <button
                              type="button"
                              title="在右侧预览打开"
                              aria-label={`预览 ${file.name}`}
                              onClick={() => onOpenFile!(file.preview!)}
                              className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-micro text-l2 transition-colors hover:bg-hover hover:text-l1 active:bg-seg-sel/60"
                            >
                              <Eye size={12} aria-hidden="true" />
                              <span>预览</span>
                            </button>
                          )}
                          {hasDiffPanel && (
                            <button
                              type="button"
                              title="在右侧改动面板查看完整差异"
                              aria-label={`在改动里对比 ${file.name}`}
                              onClick={() => setDiffFocusReq({ cwd: cwd!, path: diffRelPath! })}
                              className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-micro text-l2 transition-colors hover:bg-hover hover:text-l1 active:bg-seg-sel/60"
                            >
                              <GitCompare size={12} aria-hidden="true" />
                              <span>对比</span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>

                    {hasAnyStats && (
                      <div className="pointer-events-none relative shrink-0">
                        {renderAlignedStats(file.added, file.removed)}
                      </div>
                    )}
                  </div>

                  {fileOpen && file.diff && (
                    <div
                      data-turn-diff-hunk={file.name}
                      className="mx-2 mb-1.5 mt-1 max-h-64 overflow-auto rounded-lg border border-hairline/80 bg-canvas py-1 font-mono text-micro leading-[19px]"
                    >
                      {file.diff.map((line, idx) => {
                        const isSelecting = activeLine?.fileKey === file.key && activeLine.lineIdx === idx;
                        const annotatable = Boolean(onInsertReview && line.op !== "~");
                        return (
                          <div key={idx}>
                            <div
                              className={`group/dl flex items-start gap-1.5 px-2 ${
                                line.op === "+"
                                  ? "bg-diff-add-bg"
                                  : line.op === "-"
                                    ? "bg-diff-del-bg"
                                    : ""
                              }`}
                            >
                              <span
                                className={`w-3 shrink-0 select-none ${
                                  line.op === "+"
                                    ? "text-ok-text"
                                    : line.op === "-"
                                      ? "text-err-text"
                                      : "text-l3"
                                }`}
                              >
                                {line.op === "~" ? "…" : line.op}
                              </span>
                              <span
                                className={`min-w-0 flex-1 whitespace-pre-wrap break-all ${
                                  line.op === "~" ? "text-l3" : "text-l2"
                                }`}
                              >
                                {line.text}
                              </span>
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
                                  className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-l3 opacity-0 transition-opacity hover:bg-hover hover:text-l1 active:bg-seg-sel/60 group-hover/dl:opacity-100 focus-visible:opacity-100"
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
                                  className="h-7 min-w-0 flex-1 bg-transparent text-xs text-l1 caret-l1 outline-none placeholder:text-l3"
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
                                  className="inline-flex h-6 w-6 items-center justify-center rounded text-l3 hover:bg-hover hover:text-l1"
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
          </div>

          {annotations.length > 0 && onInsertReview && (
            <div className="border-t border-hairline/75 px-2.5 py-2">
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
                    className="rounded px-1.5 py-1 text-micro text-l3 hover:bg-hover hover:text-l1"
                  >
                    清空
                  </button>
                </div>
                <ul className="space-y-1">
                  {annotations.map((a) => (
                    <li key={a.id} className="flex items-start gap-1.5 text-micro text-l2">
                      <span className="min-w-0 flex-1">
                        <span className="font-mono text-l3">{a.source}</span>
                        {a.lineRef ? <span className="text-l3"> · {a.lineRef}</span> : null}：{a.comment}
                      </span>
                      <button
                        type="button"
                        aria-label="删除这条批注"
                        onClick={() => removeAnnotation(a.id)}
                        className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-l3 hover:bg-hover hover:text-l1"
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
