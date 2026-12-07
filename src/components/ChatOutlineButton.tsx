/**
 * 长对话右缘极细「提问刻度轨」与纯列表快速跳转浮层（仅在 ≥ 4 轮真实提问时出现）：
 * - 右缘每根刻度均为独立点击热区：直接点任意刻度立即跳到对应轮次，悬停联动高亮并预览对应提问；
 * - 左侧浮层只保留纯粹的编号提问列表，无多余顶栏与搜索控件，点任一条直达并自动收起。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  CHAT_OUTLINE_MIN_TURNS,
  sampleOutlineTicks,
  type ChatOutlineItem,
} from "../chat-outline";

export default function ChatOutlineButton({
  items,
  activeIndex,
  onJump,
}: {
  items: readonly ChatOutlineItem[];
  activeIndex: number;
  onJump: (messageIndex: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [hoveredTurn, setHoveredTurn] = useState<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<Record<number, HTMLButtonElement | null>>({});
  const hoverTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!open) {
      setHoveredTurn(null);
      return;
    }
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  // 悬停右侧某根刻度时，浮层同步把对应轮次滚进视野，指哪看哪
  useEffect(() => {
    if (!open || hoveredTurn === null) return;
    rowRefs.current[hoveredTurn]?.scrollIntoView({ block: "nearest" });
  }, [open, hoveredTurn]);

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
        setOpen(true);
      }, 90);
    } else {
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = null;
        setOpen(false);
        setHoveredTurn(null);
      }, 170);
    }
  }

  return (
    <div
      ref={rootRef}
      onMouseEnter={() => scheduleHover(true)}
      onMouseLeave={() => scheduleHover(false)}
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
                setOpen(true);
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
          <div className="ccode-chat-scroll min-h-0 flex-1 overflow-y-auto">
            <div className="space-y-px">
              {items.map((item) => {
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
                      setOpen(false);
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
          </div>
        </div>
      )}
    </div>
  );
}
