import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { chatSearchHits } from "../chat-navigation";
import type { ChatMessageDto } from "../types";
import { IS_MAC } from "../hotkeys";
import { createImeLock, imeBlocksEnter } from "../ime-guard";
import { scrollToOutlineIndex, type TeamOutlineEntry } from "./ChatOutlineButton";

export default function ChatSearch({ messages, request, hasOlder, loadingOlder, onLoadOlder, onFocus, onClose }: {
  messages: ChatMessageDto[];
  request: number;
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder?: () => void;
  onFocus: (index: number, query: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const ref = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const compositionFrame = useRef<number | null>(null);
  const hits = useMemo(() => chatSearchHits(messages, query), [messages, query]);
  const position = Math.max(0, hits.findIndex((hit) => hit.key === selected));
  const current = hits[position];
  useEffect(() => { ref.current?.focus(); ref.current?.select(); }, [request]);
  useEffect(() => () => { if (compositionFrame.current !== null) cancelAnimationFrame(compositionFrame.current); }, []);
  useEffect(() => { onFocus(current?.index ?? -1, query.trim()); }, [current?.key, current?.index, query, onFocus]);
  function move(delta: number) {
    if (!hits.length) return;
    setSelected(hits[(position + delta + hits.length) % hits.length].key);
  }
  const button = "flex size-8 shrink-0 items-center justify-center rounded-md text-l2 hover:bg-hover focus-visible:outline-2 focus-visible:outline-cta disabled:opacity-40";
  return <div role="search" aria-label="搜索聊天" className="shrink-0 border-b border-hairline bg-chat-canvas px-3 py-1.5">
    <div className="flex items-center gap-1.5">
      <Search size={14} className="shrink-0 text-l3" aria-hidden="true" />
      <input ref={ref} aria-label="搜索聊天内容" placeholder="搜索消息、命令和输出" value={query}
        className="min-w-0 flex-1 rounded-md border border-field bg-inset px-2 py-1 text-sm text-l1 focus-visible:outline-2 focus-visible:outline-cta"
        onChange={(event) => { setQuery(event.target.value); setSelected(null); }}
        onCompositionStart={() => { composing.current = true; if (compositionFrame.current !== null) cancelAnimationFrame(compositionFrame.current); }}
        onCompositionEnd={() => { compositionFrame.current = requestAnimationFrame(() => { composing.current = false; }); }}
        onKeyDown={(event) => {
          if (imeBlocksEnter({ isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode, composingLock: composing.current })) return;
          if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); }
          if (event.key === "Enter") { event.preventDefault(); move(event.shiftKey ? -1 : 1); }
        }} />
      <span className="shrink-0 text-xs tabular-nums text-l3" aria-live="polite">{query.trim() ? `${hits.length ? position + 1 : 0} / ${hits.length} 条` : ""}</span>
      <button type="button" className={button} aria-label="上一条匹配" title="上一条（Shift+Enter）" disabled={!hits.length} onClick={() => move(-1)}><ChevronUp size={15} /></button>
      <button type="button" className={button} aria-label="下一条匹配" title="下一条（Enter）" disabled={!hits.length} onClick={() => move(1)}><ChevronDown size={15} /></button>
      <button type="button" className={button} aria-label="关闭聊天搜索" title="关闭（Esc）" onClick={onClose}><X size={15} /></button>
    </div>
    <div className="flex flex-wrap items-center gap-x-2 text-xs text-l3">
      <span>{hasOlder ? `搜索已加载的 ${messages.length} 条消息` : "搜索整段已读取的对话"}</span>
      {hasOlder && onLoadOlder && <button type="button" className="min-h-7 rounded-md px-1 hover:bg-hover focus-visible:outline-2 focus-visible:outline-cta" disabled={loadingOlder} onClick={onLoadOlder}>{loadingOlder ? "正在加载更早消息…" : "加载更早消息继续查找"}</button>}
    </div>
  </div>;
}

/** 绑定 ⌘F / Ctrl+F 站内查找快捷键（焦点在弹窗、代码编辑器或终端里时不拦截；指定 allowDialogSelector 可放行侧滑抽屉） */
export function useTeamFindShortcut(
  enabled: boolean,
  onOpen: () => void,
  opts?: { allowDialogSelector?: string },
) {
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const allowSelector = opts?.allowDialogSelector;
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if ((IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") {
        const target = e.target as HTMLElement | null;
        if (target?.closest(".monaco-editor, .xterm")) return;
        const dialog = target?.closest("[role='dialog']");
        if (dialog && (!allowSelector || !dialog.matches(allowSelector))) return;
        e.preventDefault();
        e.stopPropagation();
        onOpenRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled, allowSelector]);
}

/** 负责人私聊内置 ⌘F / Ctrl+F 悬浮查找条（按关键词命中并跳转到对应问答，兼容中文输入法组词回车） */
export function TeamChatFindBar({
  open,
  onOpen,
  onClose,
  scrollRef,
  entries,
}: {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  scrollRef: RefObject<HTMLDivElement | null>;
  entries: readonly TeamOutlineEntry[];
}) {
  const [query, setQuery] = useState("");
  const [hitPos, setHitPos] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const imeRef = useRef(createImeLock());
  useEffect(() => () => imeRef.current.dispose(), []);

  useTeamFindShortcut(entries.length > 0, () => {
    onOpen();
    requestAnimationFrame(() => inputRef.current?.focus());
  });

  useEffect(() => {
    if (open) requestAnimationFrame(() => inputRef.current?.focus());
    else setQuery("");
  }, [open]);

  const entriesSig = entries.map((e) => `${e.index}:${e.prompt.length}:${e.reply.length}`).join("|");
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [] as number[];
    return entries
      .filter((e) => `${e.prompt}\n${e.reply}`.toLowerCase().includes(q))
      .map((e) => e.index);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, entriesSig]);

  useEffect(() => {
    setHitPos(0);
    if (matches.length > 0) scrollToOutlineIndex(scrollRef.current, matches[0]!);
  }, [matches, scrollRef]);

  if (!open) return null;

  const step = (delta: number) => {
    if (matches.length === 0) return;
    const next = (hitPos + delta + matches.length) % matches.length;
    setHitPos(next);
    scrollToOutlineIndex(scrollRef.current, matches[next]!);
  };

  return (
    <div
      role="search"
      aria-label="查找私聊记录"
      data-testid="team-chat-find"
      className="ccode-float-surface ccode-composer-popover absolute right-4 top-2 z-30 flex items-center gap-1.5 rounded-lg border border-field px-2.5 py-1.5 text-xs"
    >
      <Search size={12.5} strokeWidth={1.9} aria-hidden="true" className="shrink-0 text-l4" />
      <input
        ref={inputRef}
        type="text"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onCompositionStart={imeRef.current.onCompositionStart}
        onCompositionEnd={imeRef.current.onCompositionEnd}
        onKeyDown={(e) => {
          if (imeRef.current.blocksKey(e)) return;
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          } else if (e.key === "Enter") {
            e.preventDefault();
            step(e.shiftKey ? -1 : 1);
          }
        }}
        placeholder="查找这段私聊…"
        aria-label="查找关键词"
        className="w-44 bg-transparent text-xs text-l1 outline-none placeholder:text-l4"
      />
      {query.trim() && (
        <span className="shrink-0 font-mono text-micro tabular-nums text-l4">
          {matches.length === 0 ? "0 / 0" : `${hitPos + 1} / ${matches.length}`}
        </span>
      )}
      <button
        type="button"
        disabled={matches.length === 0}
        onClick={() => step(-1)}
        aria-label="上一处"
        className="inline-flex size-5 items-center justify-center rounded text-l3 hover:bg-hover hover:text-l1 disabled:opacity-35"
      >
        <ArrowUp size={12} strokeWidth={2} aria-hidden="true" />
      </button>
      <button
        type="button"
        disabled={matches.length === 0}
        onClick={() => step(1)}
        aria-label="下一处"
        className="inline-flex size-5 items-center justify-center rounded text-l3 hover:bg-hover hover:text-l1 disabled:opacity-35"
      >
        <ArrowDown size={12} strokeWidth={2} aria-hidden="true" />
      </button>
      <button
        type="button"
        onClick={onClose}
        aria-label="关闭查找"
        className="inline-flex size-5 items-center justify-center rounded text-l3 hover:bg-hover hover:text-l1"
      >
        <X size={12} strokeWidth={2} aria-hidden="true" />
      </button>
    </div>
  );
}
