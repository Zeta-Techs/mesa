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
import { FileSymbolMark } from "./FileTypeMark";

/** 新建 / 删除用轻标签提示；常规修改不再每行重复贴「改」字块 */
const KIND_TAG: Partial<Record<TurnFileChange["kind"], { label: string; cls: string }>> = {
  write: { label: "新建", cls: "bg-ok text-ok-text" },
  delete: { label: "删除", cls: "bg-err text-err-text" },
};

/**
 * 每轮改动摘要卡（Turn Diff Card，Topic 4 / P1-B）：
 * 挂在已完成助手回答下方，默认折叠成一行「本轮改动 · N 个文件 +X −Y ›」；
 * 展开为简洁文件清单（类型图标 + 文件名 + 目录 + 右对齐增删数，顶栏右侧提供一键「审阅」），
 * 点击任意行可展开行内差异并逐行添加批注，悬停行浮出快捷「预览 / 对比」。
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

  const hasAnyStats = summary.totalAdded > 0 || summary.totalRemoved > 0;
  // 按本轮最大位数锁定两列等宽槽位，让右侧 +N / −M 纵向齐整不左右乱跳
  const maxAdded = summary.files.reduce((m, f) => Math.max(m, f.added), 0);
  const maxRemoved = summary.files.reduce((m, f) => Math.max(m, f.removed), 0);
  const addedCh = Math.max(2, String(maxAdded).length + 1);
  const removedCh = Math.max(2, String(maxRemoved).length + 1);

  // 顶栏「审阅」：有工作目录时一律打开右侧改动面板审阅本轮全部改动（已提交/非 Git 也能看）；无目录时才回退预览
  let firstPreview: NonNullable<TurnFileChange["preview"]> | null = null;
  for (const file of summary.files) {
    if (!firstPreview && onOpenFile && file.preview) {
      firstPreview = file.preview;
      break;
    }
  }
  const canReviewDiff = Boolean(cwd && summary.files.length > 0);
  const canHeaderReview = canReviewDiff || Boolean(firstPreview && onOpenFile);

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

  function handleHeaderReview() {
    if (canReviewDiff) {
      setDiffFocusReq({ cwd: cwd!, turnSummary: summary });
    } else if (firstPreview && onOpenFile) {
      onOpenFile(firstPreview);
    }
  }

  return (
    <div
      data-turn-diff-card="1"
      className={`mt-2.5 mb-1.5 overflow-hidden rounded-xl border transition-colors duration-150 ${
        open
          ? "ccode-well w-full border-hairline/90 shadow-[inset_0_1px_0_rgb(255_255_255/0.03)]"
          : "w-fit min-w-[14rem] max-w-full border-hairline/80 bg-l1/[0.032]"
      }`}
    >
      <div
        className={`flex items-center gap-2 ${
          open ? "px-3.5 py-2" : "px-3.5 py-1.5"
        }`}
      >
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className={`group/head -mx-1.5 -my-1 flex min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 py-1 text-left ccode-chat-meta transition-colors hover:bg-hover/40 active:bg-hover/65 ${
            open ? "text-l1" : "text-l2 hover:text-l1"
          }`}
        >
          <span className="truncate font-medium">本轮改动 · {summary.files.length} 个文件</span>
          {hasAnyStats && (
            <span className="flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums">
              <span className={`text-ok-text ${summary.totalAdded === 0 ? "opacity-55" : ""}`}>
                +{summary.totalAdded}
              </span>
              <span className={`text-err-text ${summary.totalRemoved === 0 ? "opacity-55" : ""}`}>
                −{summary.totalRemoved}
              </span>
            </span>
          )}
          {open ? (
            <ChevronDown
              size={13}
              aria-hidden="true"
              className="shrink-0 text-l3 transition-colors group-hover/head:text-l1"
            />
          ) : (
            <ChevronRight
              size={13}
              aria-hidden="true"
              className="shrink-0 text-l3 transition-colors group-hover/head:text-l1"
            />
          )}
          {annotations.length > 0 && (
            <span className="shrink-0 rounded-full border border-cta/30 bg-cta/12 px-1.5 py-0.5 text-micro text-cta-pill-text">
              {annotations.length} 条批注
            </span>
          )}
        </button>

        {open && canHeaderReview && (
          <button
            type="button"
            onClick={handleHeaderReview}
            title={canReviewDiff ? "在右侧改动面板审阅全部差异" : "在右侧预览打开"}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-hairline bg-l1/[0.04] px-2.5 text-xs font-medium text-l1 transition-colors hover:border-field hover:bg-hover active:bg-seg-sel/60"
          >
            <FileDiff size={13} strokeWidth={1.7} aria-hidden="true" className="text-l2" />
            <span>{canReviewDiff ? "审阅" : "预览"}</span>
          </button>
        )}
      </div>

      {open && (
        <div className="border-t border-hairline/75">
          <div
            className={`space-y-0.5 px-1.5 py-1.5 ${
              summary.files.length > 12 ? "max-h-[26rem] overflow-y-auto" : ""
            }`}
          >
            {summary.files.map((file) => {
              const fileOpen = openFiles.has(file.key);
              const kindTag = KIND_TAG[file.kind];
              const diffRelPath = turnFileDiffPath(file, cwd ?? null, IS_WINDOWS);
              const hasDiff = Boolean(file.diff && file.diff.length > 0);
              const hasPreview = Boolean(onOpenFile && file.preview);
              const hasDiffPanel = Boolean(cwd && (diffRelPath || hasDiff));
              const cleanDir = file.dir ? file.dir.replace(/\/+$/, "") : "";
              const fullPath = file.dir ? `${file.dir}${file.name}` : file.name;
              const rowTitle = `${fullPath}${file.edits > 1 ? `（本轮编辑 ${file.edits} 次）` : ""}${
                hasDiff ? (fileOpen ? " · 点击收起差异" : " · 点击查看行内差异") : ""
              }`;
              const showRowStats = file.added > 0 || file.removed > 0;
              return (
                <div key={file.key} data-turn-diff-file={file.name}>
                  <div
                    className={`group/row relative flex min-w-0 items-center gap-2.5 rounded-lg px-2 py-2 transition-colors ${
                      fileOpen ? "bg-hover/40" : "hover:bg-hover/45"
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
                      <FileSymbolMark path={fullPath} />
                      <span className="max-w-[60%] shrink-0 truncate font-sans ccode-chat-meta font-medium text-l1">
                        {file.name}
                      </span>
                      {cleanDir && (
                        <span className="min-w-0 truncate font-sans text-xs text-l3">{cleanDir}</span>
                      )}
                      {kindTag && (
                        <span
                          className={`shrink-0 rounded px-1 py-px text-micro font-medium leading-tight ${kindTag.cls}`}
                        >
                          {kindTag.label}
                        </span>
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
                              onClick={() =>
                                setDiffFocusReq({
                                  cwd: cwd!,
                                  path: diffRelPath ?? fullPath,
                                  turnSummary: summary,
                                })
                              }
                              className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-micro text-l2 transition-colors hover:bg-hover hover:text-l1 active:bg-seg-sel/60"
                            >
                              <GitCompare size={12} aria-hidden="true" />
                              <span>对比</span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>

                    {showRowStats && (
                      <div className="pointer-events-none relative flex shrink-0 items-center gap-1.5 font-mono text-xs tabular-nums">
                        <span
                          className={`inline-block text-right text-ok-text ${file.added === 0 ? "opacity-45" : ""}`}
                          style={{ minWidth: `${addedCh}ch` }}
                        >
                          +{file.added}
                        </span>
                        <span
                          className={`inline-block text-right text-err-text ${file.removed === 0 ? "opacity-45" : ""}`}
                          style={{ minWidth: `${removedCh}ch` }}
                        >
                          −{file.removed}
                        </span>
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
