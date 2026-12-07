/**
 * 长对话右缘极细「提问刻度轨」与精简快速跳转浮层（仅在 ≥ 4 轮真实提问时出现）：
 * - 右缘每根刻度均为独立点击热区：直接点任意刻度立即跳到对应轮次，悬停联动高亮并预览对应提问；
 * - 左侧浮层保持紧凑精简（默认收起搜索栏，点顶栏放大镜再按需展开筛选，一键图标回最底）；
 * - 搜索框复用全局 .ccode-search-shell 与中文输入法合成锁。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDownToLine, Search, X } from "lucide-react";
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
  const [hoveredTurn, setHoveredTurn] = useState<number | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<Record<number, HTMLButtonElement | null>>({});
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
      setSearchOpen(false);
      setHoveredTurn(null);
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
        if (query || searchOpen) {
          setQuery("");
          setSearchOpen(false);
          setPinned(false);
          return;
        }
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
  }, [open, query, searchOpen]);

  // 悬停右侧某根刻度时，浮层同步把对应轮次滚进视野，指哪看哪
  useEffect(() => {
    if (!open || hoveredTurn === null || query) return;
    rowRefs.current[hoveredTurn]?.scrollIntoView({ block: "nearest" });
  }, [open, hoveredTurn, query]);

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
      }, 90);
    } else {
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = null;
        setHovered(false);
        setHoveredTurn(null);
      }, 170);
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
      {/* 右缘极细提问刻度轨：每一格独立可点，直接跳到对应轮次 */}
      <div
        role="navigation"
        data-testid="chat-outline-trigger"
        aria-label={`对话问答刻度（共 ${items.length} 轮提问，点任意刻度直达对应位置）`}
        className="group/rail flex flex-col items-end justify-center rounded-md px-1 py-1.5 transition-colors hover:bg-hover/40"
      >
        {ticks.map((tick) => {
          const isHover = hoveredTurn === tick.item.turn;
          return (
            <button
              key={tick.item.turn}
              type="button"
              data-outline-turn={tick.item.turn}
              aria-label={`跳到第 ${tick.item.turn} 轮：${tick.item.label}`}
              aria-current={tick.active ? "location" : undefined}
              title={`第 ${tick.item.turn} 轮 · ${tick.item.label}`}
              onMouseEnter={() => {
                setHoveredTurn(tick.item.turn);
                scheduleHover(true);
              }}
              onFocus={() => {
                setHoveredTurn(tick.item.turn);
                setHovered(true);
              }}
              onClick={() => {
                onJump(tick.item.messageIndex);
              }}
              className="flex h-2.5 w-5 cursor-pointer items-center justify-end px-0.5 outline-none focus-visible:rounded-sm focus-visible:bg-hover/70"
            >
              <span
                className={`block h-0.5 rounded-full transition-all ${
                  isHover
                    ? "w-3.5 bg-l1"
                    : tick.active
                      ? "w-3 bg-l2"
                      : open
                        ? "w-2 bg-l4/70 group-hover/rail:bg-l3"
                        : "w-2 bg-l4/40 group-hover/rail:bg-l3/80"
                }`}
              />
            </button>
          );
        })}
      </div>

      {open && (
        <div
          role="menu"
          aria-label="对话问答跳转目录"
          className="ccode-float-surface ccode-menu-surface absolute right-full top-1/2 mr-1.5 flex max-h-64 w-52 -translate-y-1/2 flex-col overflow-hidden rounded-lg border border-field p-1 text-xs"
        >
          <div className="flex h-6 shrink-0 items-center justify-between gap-1 px-1.5">
            <span className="text-micro tabular-nums text-l4">{items.length} 轮</span>
            <div className="flex items-center gap-0.5">
              {items.length >= 6 && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchOpen((v) => {
                      const next = !v;
                      setPinned(next);
                      if (!next) setQuery("");
                      return next;
                    });
                  }}
                  aria-pressed={searchOpen}
                  aria-label="筛选提问"
                  title="搜关键词或输入轮号"
                  className={`flex size-5 items-center justify-center rounded-sm transition-colors ${
                    searchOpen || query
                      ? "bg-seg-sel text-l1"
                      : "text-l4 hover:bg-hover hover:text-l1"
                  }`}
                >
                  <Search size={11} strokeWidth={1.8} aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setPinned(false);
                  setHovered(false);
                  onJumpBottom();
                }}
                aria-label="回到对话最底"
                title="回到最底"
                className="flex size-5 items-center justify-center rounded-sm text-l4 transition-colors hover:bg-hover hover:text-l1"
              >
                <ArrowDownToLine size={11} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </div>
          </div>

          {(searchOpen || query) && (
            <div className="ccode-search-shell mx-0.5 mb-1 flex h-6 shrink-0 items-center gap-1 rounded-md bg-inset/75 px-1.5">
              <Search size={11} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l4" />
              <input
                autoFocus
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setPinned(true);
                }}
                onFocus={() => setPinned(true)}
                onCompositionStart={imeRef.current.onCompositionStart}
                onCompositionEnd={imeRef.current.onCompositionEnd}
                placeholder="搜关键词或轮号…"
                aria-label="筛选问答目录"
                className="min-w-0 flex-1 bg-transparent text-micro text-l1 outline-none placeholder:text-l4"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  aria-label="清空筛选"
                  className="text-l4 hover:text-l1"
                >
                  <X size={10} strokeWidth={2} aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          <div className="ccode-chat-scroll min-h-0 flex-1 overflow-y-auto">
            {filtered.length === 0 ? (
              <p className="px-2 py-2.5 text-center text-micro text-l4">无匹配提问</p>
            ) : (
              <div className="space-y-px">
                {filtered.map((item) => {
                  const active = activeIndex === item.messageIndex;
                  const linkedHover = hoveredTurn === item.turn;
                  return (
                    <button
                      key={`${item.turn}-${item.messageIndex}`}
                      ref={(el) => {
                        rowRefs.current[item.turn] = el;
                      }}
                      type="button"
                      role="menuitem"
                      title={item.fullText}
                      onMouseEnter={() => setHoveredTurn(item.turn)}
                      onClick={() => {
                        setPinned(false);
                        setHovered(false);
                        onJump(item.messageIndex);
                      }}
                      className={`flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left transition-colors ${
                        active
                          ? "bg-seg-sel font-medium text-l1"
                          : linkedHover
                            ? "bg-hover text-l1"
                            : "text-l2 hover:bg-hover hover:text-l1"
                      }`}
                    >
                      <span className="w-4 shrink-0 text-right font-mono text-micro tabular-nums text-l4">
                        {item.turn}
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
