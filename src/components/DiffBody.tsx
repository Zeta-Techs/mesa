import { useEffect, useMemo, useRef, useState } from "react";
import { MessageSquarePlus, Plus, X } from "lucide-react";
import { createImeLock } from "../ime-guard";
import { diffLineNumbers, hunkLabel, pairIntraline } from "../diff-intraline";
import {
  highlightDiffLines,
  highlightDiffLinesSync,
  wrapHtmlRange,
} from "../code-highlight";
import type { DiffReviewComment } from "../right-pane";

/** 判断是否为本轮工具快照拼出的合成块头（无真实文件起始行号，不展示误导性的「第 1 行」） */
function formatDiffHunkHeading(header: string): string {
  const h = hunkLabel(header);
  if (h.context.startsWith("本轮修改片段")) return h.context;
  return h.context ? `${h.line} · ${h.context}` : h.line;
}

/**
 * 改动面板 diff 正文：左缘 2px 语义细条 · 紧凑行号 · +/- 标记 · 带克制语法高亮的代码正文；
 * 增删只铺柔和淡底，成对删加行叠加行内精确高亮（与语法着色共存）；长行自动折行对齐正文列。
 */
export default function DiffBody({
  lines,
  start,
  filePath,
  canComment = false,
  comments,
  draftKey = null,
  draftText = "",
  onStartComment,
  onDraftTextChange,
  onSaveComment,
  onCancelComment,
  onRemoveComment,
}: {
  lines: readonly string[];
  start?: { oldStart: number; newStart: number };
  filePath?: string;
  canComment?: boolean;
  comments?: readonly DiffReviewComment[];
  draftKey?: string | null;
  draftText?: string;
  onStartComment?: (key: string) => void;
  onDraftTextChange?: (text: string) => void;
  onSaveComment?: (item: { lineNumber: number | null; lineText: string }) => void;
  onCancelComment?: () => void;
  onRemoveComment?: (id: string) => void;
}) {
  const marks = useMemo(() => pairIntraline(lines), [lines]);
  const numbers = useMemo(() => diffLineNumbers(lines, start), [lines, start]);
  const digits = useMemo(
    () => Math.max(2, ...numbers.map((n) => (n == null ? 0 : String(n).length))),
    [numbers],
  );
  // 提取所有代码正文行用于按语言懒加载语法高亮（行号为 null 的块头/分隔行跳过）
  const codeTexts = useMemo(
    () => lines.map((line, i) => (numbers[i] == null ? "" : line.slice(1))),
    [lines, numbers],
  );
  const [hlState, setHlState] = useState<{
    key: string;
    htmls: string[] | null;
  }>(() => ({
    key: `${filePath ?? ""}:${lines.length}:${lines[0] ?? ""}`,
    htmls: highlightDiffLinesSync(filePath, codeTexts),
  }));
  const hlKey = `${filePath ?? ""}:${lines.length}:${lines[0] ?? ""}:${lines[lines.length - 1] ?? ""}`;

  useEffect(() => {
    const sync = highlightDiffLinesSync(filePath, codeTexts);
    if (sync) {
      setHlState({ key: hlKey, htmls: sync });
      return;
    }
    let cancelled = false;
    void highlightDiffLines(filePath, codeTexts).then((htmls) => {
      if (!cancelled && htmls) setHlState({ key: hlKey, htmls });
    });
    return () => {
      cancelled = true;
    };
  }, [filePath, hlKey, codeTexts]);

  const highlighted = hlState.key === hlKey ? hlState.htmls : highlightDiffLinesSync(filePath, codeTexts);
  const fileComments = filePath && comments?.length ? comments.filter((c) => c.file === filePath) : [];
  const commentImeRef = useRef(createImeLock());
  useEffect(() => () => commentImeRef.current.dispose(), []);

  return (
    <div className="ccode-diff-code font-mono text-[length:var(--ccode-code-fs,11.5px)] leading-[max(19.5px,1.5em)]">
      {lines.map((line, index) => {
        const key = `${index}:${line.slice(0, 24)}`;
        const n = numbers[index];
        if (n == null) {
          const isHunk = line.startsWith("@@");
          return (
            <div
              key={key}
              className={
                isHunk
                  ? "border-y border-hairline/60 bg-strip/65 px-2.5 py-1 font-sans text-micro text-l3 first:border-t-0"
                  : "whitespace-pre-wrap px-2.5 py-0.5 font-sans text-micro text-l3 [overflow-wrap:anywhere]"
              }
              title={isHunk ? line : undefined}
            >
              {isHunk ? formatDiffHunkHeading(line) : line || " "}
            </div>
          );
        }
        const kind = line[0] === "+" ? "add" : line[0] === "-" ? "del" : "ctx";
        const text = line.slice(1);
        const mark = marks.get(index);
        const rawHtml = highlighted?.[index];
        const lineCommentKey = filePath ? `${filePath}:${start?.newStart ?? 0}:${n}:${index}` : null;
        const editingHere = Boolean(canComment && lineCommentKey && draftKey === lineCommentKey);
        const lineComments = fileComments.filter((c) => c.line === n);
        const hlCls = kind === "add" ? "ccode-diff-hl-add" : "ccode-diff-hl-del";
        const renderedHtml =
          rawHtml != null
            ? mark
              ? wrapHtmlRange(rawHtml, mark[0], mark[1], hlCls)
              : rawHtml
            : null;
        return (
          <div key={key}>
            <div
              className={`group/line flex ${kind === "add" ? "bg-diff-add-bg" : kind === "del" ? "bg-diff-del-bg" : ""}`}
            >
              <span
                aria-hidden="true"
                className={`w-[2px] shrink-0 ${kind === "add" ? "bg-add/85" : kind === "del" ? "bg-del/85" : ""}`}
              />
              <span
                className="relative shrink-0 select-none pl-1 pr-1.5 text-right text-micro text-l4 tabular-nums"
                style={{ width: `calc(${digits}ch + 0.625rem)` }}
              >
                {n}
                {canComment && lineCommentKey && onStartComment && (
                  <button
                    type="button"
                    onClick={() => onStartComment(lineCommentKey)}
                    title={`在第 ${n} 行添加修改批注`}
                    aria-label={`在第 ${n} 行添加批注`}
                    className="absolute inset-y-0 left-0.5 my-auto flex size-4 items-center justify-center rounded-sm bg-raised text-l2 opacity-0 transition-opacity hover:bg-seg-sel hover:text-l1 group-hover/line:opacity-100 focus-visible:opacity-100"
                  >
                    <Plus size={10} strokeWidth={2.2} aria-hidden="true" />
                  </button>
                )}
              </span>
              <span
                aria-hidden="true"
                className={`w-[1.35ch] shrink-0 select-none text-center ${kind === "add" ? "text-add" : kind === "del" ? "text-del" : ""}`}
              >
                {kind === "add" ? "+" : kind === "del" ? "-" : ""}
              </span>
              {renderedHtml != null ? (
                <span
                  className="min-w-0 flex-1 whitespace-pre-wrap pl-0.5 pr-2 text-l2 [overflow-wrap:anywhere]"
                  dangerouslySetInnerHTML={{ __html: renderedHtml || " " }}
                />
              ) : (
                <span className="min-w-0 flex-1 whitespace-pre-wrap pl-0.5 pr-2 text-l2 [overflow-wrap:anywhere]">
                  {mark ? (
                    <>
                      {text.slice(0, mark[0])}
                      <span className={hlCls}>{text.slice(mark[0], mark[1])}</span>
                      {text.slice(mark[1])}
                    </>
                  ) : (
                    text || " "
                  )}
                </span>
              )}
            </div>
            {lineComments.map((comment) => (
              <div
                key={comment.id}
                className="flex items-start gap-2 border-y border-warn-text/20 bg-warn/10 px-2.5 py-1.5 font-sans text-xs text-l2"
              >
                <MessageSquarePlus size={12} strokeWidth={1.8} className="mt-0.5 shrink-0 text-warn-text" aria-hidden="true" />
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{comment.text}</span>
                {onRemoveComment && (
                  <button
                    type="button"
                    onClick={() => onRemoveComment(comment.id)}
                    title="删除这条批注"
                    aria-label="删除批注"
                    className="flex size-5 shrink-0 items-center justify-center rounded-sm text-l4 transition-colors hover:bg-hover hover:text-l1"
                  >
                    <X size={11} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                )}
              </div>
            ))}
            {editingHere && onDraftTextChange && onSaveComment && onCancelComment && (
              <div className="flex items-center gap-1.5 border-y border-field bg-strip px-2.5 py-1.5 font-sans">
                <input
                  autoFocus
                  value={draftText}
                  onChange={(e) => onDraftTextChange(e.target.value)}
                  onCompositionStart={commentImeRef.current.onCompositionStart}
                  onCompositionEnd={commentImeRef.current.onCompositionEnd}
                  onKeyDown={(e) => {
                    if (commentImeRef.current.blocksKey(e)) return;
                    if (e.key === "Enter" && draftText.trim()) {
                      e.preventDefault();
                      onSaveComment({ lineNumber: n, lineText: text.trim() });
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      onCancelComment();
                    }
                  }}
                  placeholder={`对第 ${n} 行写修改意见，Enter 保存`}
                  aria-label={`第 ${n} 行修改批注`}
                  className="h-7 min-w-0 flex-1 rounded-md border border-field bg-canvas px-2 text-xs text-l1 outline-none placeholder:text-l4 focus:border-l3"
                />
                <button
                  type="button"
                  disabled={!draftText.trim()}
                  onClick={() => onSaveComment({ lineNumber: n, lineText: text.trim() })}
                  className="h-7 shrink-0 rounded-md bg-cta px-2.5 text-xs font-medium text-cta-text transition-colors hover:brightness-110 disabled:opacity-40"
                >
                  保存
                </button>
                <button
                  type="button"
                  onClick={onCancelComment}
                  className="h-7 shrink-0 rounded-md px-2 text-xs text-l3 transition-colors hover:bg-hover hover:text-l1"
                >
                  取消
                </button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
