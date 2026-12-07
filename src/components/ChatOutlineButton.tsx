/**
 * 长对话右缘极细「提问刻度条」与快速跳转目录（仅在 ≥ 4 轮真实提问时出现）：
 * - 平时安静贴在聊天区右缘留白处，只露一排极淡细刻度（当前轮次略宽略亮），完全不遮挡气泡与正文；
 * - 鼠标悬停或点击后在刻度条左侧平滑展开 Mesa 浮层目录（支持按关键词 / 轮号筛选与一键回最底）；
 * - 搜索框复用全局 .ccode-search-shell，避免自动聚焦时出现双层亮框。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDownToLine, Search } from "lucide-react";
import {
  CHAT_OUTLINE_MIN_TURNS,
  filterChatOutline,
  sampleOutlineTicks,
  type ChatOutlineItem,
} from "../chat-outline";
import { createImeLock } from "../ime-guard";

export default function ChatOutlineButton({
  items,
  activeIndex,
  onJump,
  onJumpBottom,
}: {
  items: readonly ChatOutlineItem[];
  activeIndex: number;
  onJump: (messageIndex: number) => void;
  onJumpBottom: () => void;
}) {
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const imeRef = useRef(createImeLock());

  const open = pinned || hovered;

  useEffect(() => {
    return () => {
      imeRef.current.dispose();
      if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setPinned(false);
        setHovered(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (imeRef.current.blocksKey(e)) return;
        e.stopPropagation();
        setPinned(false);
        setHovered(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const filtered = useMemo(() => filterChatOutline(items, query), [items, query]);
  const ticks = useMemo(() => sampleOutlineTicks(items, activeIndex), [items, activeIndex]);

  if (items.length < CHAT_OUTLINE_MIN_TURNS) return null;

  function scheduleHover(next: boolean) {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    if (next) {
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = null;
        setHovered(true);
      }, 110);
    } else {
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = null;
        setHovered(false);
      }, 180);
    }
  }

  return (
    <div
      ref={rootRef}
      onMouseEnter={() => scheduleHover(true)}
      onMouseLeave={() => {
        if (!pinned && !query) scheduleHover(false);
      }}
      className="absolute right-2 top-1/2 z-20 flex -translate-y-1/2 items-center"
    >
      {/* 右缘极细提问刻度轨：不占正文宽度、不盖住右侧消息气泡 */}
      <button
        type="button"
        data-testid="chat-outline-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`对话问答目录（共 ${items.length} 轮提问）`}
        title={`对话问答目录（共 ${items.length} 轮提问，悬停或点击展开）`}
        onClick={() => {
          setPinned((v) => !v);
          if (pinned) setHovered(false);
        }}
        className="group/rail flex flex-col items-end justify-center gap-1.5 rounded-md px-1.5 py-2 outline-none transition-colors hover:bg-hover/50 focus-visible:bg-hover/60"
      >
        {ticks.map((tick) => (
          <span
            key={tick.item.turn}
            className={`block h-0.5 rounded-full transition-all ${
              tick.active
                ? "w-3.5 bg-l2"
                : open
                  ? "w-2.5 bg-l4/70 group-hover/rail:bg-l3"
                  : "w-2 bg-l4/40 group-hover/rail:w-2.5 group-hover/rail:bg-l3/80"
            }`}
          />
        ))}
      </button>

      {open && (
        <div
          role="menu"
          aria-label="对话问答跳转目录"
          className="ccode-float-surface ccode-menu-surface absolute right-full top-1/2 mr-1.5 flex max-h-80 w-72 -translate-y-1/2 flex-col overflow-hidden rounded-xl border border-field p-1.5 text-xs"
        >
          <div className="mb-1 flex items-center justify-between gap-2 px-1.5 pt-0.5">
            <span className="text-micro font-medium text-l3">
              问答目录 · {items.length} 轮
            </span>
            <button
              type="button"
              onClick={() => {
                setPinned(false);
                setHovered(false);
                onJumpBottom();
              }}
              title="跳回对话最底部"
              className="inline-flex h-5 items-center gap-1 rounded-sm px-1.5 text-micro text-l4 transition-colors hover:bg-hover hover:text-l1"
            >
              <ArrowDownToLine size={11} strokeWidth={1.8} aria-hidden="true" />
              <span>最底</span>
            </button>
          </div>

          {items.length >= 8 && (
            <div className="ccode-search-shell mb-1.5 mx-1 flex h-7 items-center gap-1.5 rounded-md border border-field bg-canvas px-2 transition-colors focus-within:border-l3">
              <Search size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l4" />
              <input
                autoFocus={pinned}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  if (e.target.value) setPinned(true);
                }}
                onFocus={() => setPinned(true)}
                onCompositionStart={imeRef.current.onCompositionStart}
                onCompositionEnd={imeRef.current.onCompositionEnd}
                placeholder="搜关键词或输入轮号（如 5）…"
                aria-label="筛选问答目录"
                className="min-w-0 flex-1 bg-transparent text-xs text-l1 outline-none placeholder:text-l4"
              />
            </div>
          )}

          <div className="ccode-chat-scroll min-h-0 flex-1 overflow-y-auto">
            {filtered.length === 0 ? (
              <p className="px-2 py-3 text-center text-micro text-l4">没有匹配的提问</p>
            ) : (
              <div className="space-y-0.5">
                {filtered.map((item) => {
                  const active = activeIndex === item.messageIndex;
                  return (
                    <button
                      key={`${item.turn}-${item.messageIndex}`}
                      type="button"
                      role="menuitem"
                      title={item.fullText}
                      onClick={() => {
                        setPinned(false);
                        setHovered(false);
                        onJump(item.messageIndex);
                      }}
                      className={`flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                        active
                          ? "bg-seg-sel text-l1"
                          : "text-l2 hover:bg-hover hover:text-l1"
                      }`}
                    >
                      <span className="mt-px w-5 shrink-0 font-mono text-micro tabular-nums text-l4">
                        {item.turn}.
                      </span>
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
