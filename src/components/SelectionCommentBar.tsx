import { useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { CornerDownLeft, MessageSquarePlus, Quote, X } from "lucide-react";
import type * as monaco from "monaco-editor";
import { makeTextAnnotation, useChatAnnotationsStore } from "../chat-annotations";
import { IS_MAC } from "../hotkeys";
import { createImeLock } from "../ime-guard";
import { FLOAT_BTN, FLOAT_BTN_PRIMARY } from "./SelectionFloatBar";
import ParagraphReviewEntryButton from "./ParagraphReviewEntryButton";

/** 浮动条里的键盘键帽提示（如 `C`、`⌘L`） */
export function FloatKeycap({ children }: { children: string }) {
  return (
    <kbd className="ml-0.5 rounded bg-black/15 px-1 font-sans text-micro leading-4 opacity-80">
      {children}
    </kbd>
  );
}

/** 选区浮动条内的就地批注输入框（Markdown 阅读态 / PDF / 代码编辑器共用） */
export function InlineCommentForm({
  placeholder = "写下批注，回车加入…",
  onSubmit,
  onCancel,
}: {
  placeholder?: string;
  onSubmit: (comment: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const imeRef = useRef(createImeLock());

  useEffect(() => {
    const ime = imeRef.current;
    requestAnimationFrame(() => inputRef.current?.focus());
    return () => ime.dispose();
  }, []);

  function commit() {
    const trimmed = text.trim();
    if (!trimmed) {
      inputRef.current?.focus();
      return;
    }
    onSubmit(trimmed);
  }

  return (
    <span className="flex items-center gap-1 px-0.5">
      <input
        ref={inputRef}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onCompositionStart={imeRef.current.onCompositionStart}
        onCompositionEnd={imeRef.current.onCompositionEnd}
        onKeyDown={(e) => {
          if (imeRef.current.blocksKey(e)) {
            if (e.key === "Escape") e.stopPropagation();
            return;
          }
          if (e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            commit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          }
        }}
        placeholder={placeholder}
        className="h-7 w-56 rounded-md border border-field bg-canvas px-2 text-xs text-l1 outline-none placeholder:text-l4 focus:border-cta-bd"
      />
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={commit}
        disabled={!text.trim()}
        className={`${FLOAT_BTN_PRIMARY} disabled:cursor-not-allowed disabled:opacity-45`}
      >
        <CornerDownLeft size={11} strokeWidth={2} aria-hidden="true" />
        加入
      </button>
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={onCancel}
        aria-label="取消批注"
        title="取消（Esc）"
        className="flex h-7 w-7 items-center justify-center rounded-md text-l3 hover:bg-hover hover:text-l1"
      >
        <X size={13} strokeWidth={1.8} aria-hidden="true" />
      </button>
    </span>
  );
}

/**
 * 只读文档区（Markdown 阅读态 / PDF）选区快捷键：
 * - 选中文字后按 `C`：立即在选区旁弹出就地批注框
 * - 选中文字后按 `⌘L` / `Ctrl+L`：立即引用到聊天框上方引用条
 * 焦点落在输入框或可编辑区时绝不拦截。
 */
export function useReadOnlySelectionHotkeys({
  enabled,
  containerRef,
  withinSelector,
  onComment,
  onQuote,
}: {
  enabled: boolean;
  containerRef: RefObject<HTMLElement | null>;
  withinSelector: string;
  onComment?: () => void;
  onQuote?: () => void;
}) {
  const onCommentRef = useRef(onComment);
  onCommentRef.current = onComment;
  const onQuoteRef = useRef(onQuote);
  onQuoteRef.current = onQuote;

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || target?.isContentEditable) return;
      const sel = window.getSelection();
      const host = containerRef.current;
      if (!sel || sel.isCollapsed || !host || !sel.toString().trim()) return;
      const node = sel.anchorNode;
      const el = node?.nodeType === Node.ELEMENT_NODE ? (node as Element) : node?.parentElement;
      if (!el || !host.contains(el) || !el.closest(withinSelector)) return;

      const key = e.key.toLowerCase();
      const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && key === "c" && onCommentRef.current) {
        e.preventDefault();
        e.stopPropagation();
        onCommentRef.current();
      } else if (mod && !e.altKey && !e.shiftKey && key === "l" && onQuoteRef.current) {
        e.preventDefault();
        e.stopPropagation();
        onQuoteRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [enabled, containerRef, withinSelector]);
}

interface MonacoPicked {
  text: string;
  startLine: number;
  endLine: number;
  x: number;
  y: number;
}

/**
 * 代码 / 纯文本 / Markdown 编辑态（Monaco 编辑器）的选区批注与引用浮条：
 * - 松开鼠标后紧贴选区末端出现「批注」与「引用 ⌘L」；
 * - 可编辑区不劫持单键 `C`（避免打断正常打字替换代码），仅支持 `⌘L`/`Ctrl+L` 快捷引用与点击「批注」就地写意见。
 */
export function MonacoSelectionCommentFloat({
  editor,
  hostEl,
  visible,
  fileName,
  filePath,
  annotationScope,
  onQuote,
  onHint,
  onParagraphReview,
}: {
  editor: monaco.editor.IStandaloneCodeEditor | null;
  hostEl: HTMLDivElement | null;
  visible: boolean;
  fileName: string;
  filePath: string;
  annotationScope: string | null;
  onQuote?: (text: string, fileName: string, meta: { line: number; endLine: number }) => void;
  onHint?: (msg: string) => void;
  onParagraphReview?: (text: string, meta: { line: number; endLine: number }) => void;
}) {
  const [picked, setPicked] = useState<MonacoPicked | null>(null);
  const [commenting, setCommenting] = useState(false);
  const commentingRef = useRef(false);
  commentingRef.current = commenting;
  const draggingRef = useRef(false);
  const barRef = useRef<HTMLDivElement>(null);
  const onQuoteRef = useRef(onQuote);
  onQuoteRef.current = onQuote;

  useEffect(() => {
    if (!visible || !editor || !hostEl || (!annotationScope && !onQuote && !onParagraphReview)) {
      setPicked(null);
      setCommenting(false);
      return;
    }

    const computePicked = (): MonacoPicked | null => {
      const sel = editor.getSelection();
      const model = editor.getModel();
      if (!sel || sel.isEmpty() || !model) return null;
      const text = model.getValueInRange(sel).trim();
      if (!text) return null;
      const pos = editor.getScrolledVisiblePosition(sel.getEndPosition());
      const rect = hostEl.getBoundingClientRect();
      if (!pos || rect.width <= 0 || rect.height <= 0) return null;
      if (pos.top < 0 || pos.top > rect.height) return null;
      const rawX = rect.left + pos.left;
      const rawY = rect.top + pos.top + pos.height + 6;
      const barW = commentingRef.current ? 330 : onParagraphReview ? 285 : 185;
      const x = Math.max(8, Math.min(rawX - 40, window.innerWidth - barW - 8));
      const y = rawY + 40 > window.innerHeight ? Math.max(8, rect.top + pos.top - 40) : rawY;
      return {
        text,
        startLine: sel.startLineNumber,
        endLine: sel.endLineNumber,
        x,
        y,
      };
    };

    const refresh = () => {
      if (commentingRef.current) return;
      if (draggingRef.current) {
        setPicked(null);
        return;
      }
      setPicked(computePicked());
    };

    const d1 = editor.onDidChangeCursorSelection(refresh);
    const d2 = editor.onDidScrollChange(() => {
      if (!commentingRef.current) setPicked(null);
    });
    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      if (barRef.current?.contains(e.target as Node)) return;
      if (commentingRef.current) {
        setCommenting(false);
        setPicked(null);
      }
      draggingRef.current = true;
    };
    const onPointerUp = () => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      refresh();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (!editor.hasTextFocus()) return;
      const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "l" && onQuoteRef.current) {
        const cur = computePicked();
        if (!cur) return;
        e.preventDefault();
        e.stopPropagation();
        onQuoteRef.current(cur.text, fileName, { line: cur.startLine, endLine: cur.endLine });
        setPicked(null);
      }
    };

    hostEl.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onPointerUp, true);
    hostEl.addEventListener("keydown", onKeyDown, true);
    return () => {
      d1.dispose();
      d2.dispose();
      hostEl.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerUp, true);
      hostEl.removeEventListener("keydown", onKeyDown, true);
    };
  }, [visible, editor, hostEl, fileName, annotationScope, onQuote, onParagraphReview]);

  if (!visible || !picked) return null;

  function commitComment(comment: string) {
    if (!annotationScope || !picked) return;
    const count = useChatAnnotationsStore.getState().add(
      annotationScope,
      makeTextAnnotation({
        excerpt: picked.text,
        comment,
        fileName,
        filePath,
        line: picked.startLine,
        endLine: picked.endLine,
      }),
    );
    setCommenting(false);
    setPicked(null);
    onHint?.(`已加入批注（共 ${count} 条），可在聊天框上方查看并统一发送`);
  }

  function runQuote() {
    if (!onQuote || !picked) return;
    onQuote(picked.text, fileName, { line: picked.startLine, endLine: picked.endLine });
    setCommenting(false);
    setPicked(null);
  }

  const bar = (
    <div
      ref={barRef}
      data-monaco-comment-bar
      style={{ left: picked.x, top: picked.y }}
      className="ccode-float-surface fixed z-40 flex items-center gap-0.5 rounded-lg border border-hairline p-0.5"
    >
      {commenting ? (
        <InlineCommentForm
          onSubmit={commitComment}
          onCancel={() => {
            setCommenting(false);
            setPicked(null);
          }}
        />
      ) : (
        <>
          {annotationScope && (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setCommenting(true)}
              className={FLOAT_BTN_PRIMARY}
            >
              <MessageSquarePlus size={12} strokeWidth={1.9} aria-hidden="true" />
              批注
            </button>
          )}
          {onQuote && (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={runQuote}
              className={annotationScope ? FLOAT_BTN : FLOAT_BTN_PRIMARY}
            >
              <Quote size={12} strokeWidth={1.9} aria-hidden="true" />
              引用
              <FloatKeycap>{IS_MAC ? "⌘L" : "Ctrl+L"}</FloatKeycap>
            </button>
          )}
          {onParagraphReview && <ParagraphReviewEntryButton text={picked.text} onFeedback={(text) => {
            onParagraphReview(text, { line: picked.startLine, endLine: picked.endLine });
            setPicked(null);
          }} />}
        </>
      )}
    </div>
  );

  return typeof document !== "undefined" ? createPortal(bar, document.body) : bar;
}
