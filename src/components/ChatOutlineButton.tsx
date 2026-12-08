/**
 * 长对话左缘极细「提问刻度轨」与单卡悬停预览（仅在 ≥ 4 轮真实提问时出现）：
 * - 置于聊天区左缘，与右侧滚动条彻底分居两侧互不干扰；
 * - 聊天区上下滑动时，当前阅读所在轮次对应的刻度实时高亮，不自动弹卡遮挡正文；
 * - 鼠标悬停任意刻度时，贴着该格向右侧浮出单卡预览（提问 + AI 回复摘要 + 轮次与时间），
 *   上下扫过各格时卡片顺滑跟随；点任一刻度直达对应轮次。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  CHAT_OUTLINE_MIN_TURNS,
  computeOutlineTickLayout,
  computePreviewCardTop,
  formatOutlineTimestamp,
  sampleOutlineTicks,
  type ChatOutlineItem,
} from "../chat-outline";

const RAIL_PADDING_Y = 6;
const DEFAULT_CARD_HEIGHT = 132;

export default function ChatOutlineButton({
  items,
  activeIndex,
  viewportHeight = 0,
  onJump,
}: {
  items: readonly ChatOutlineItem[];
  /** 当前阅读视野所在轮次对应的消息下标（< 0 表示默认高亮最新一轮） */
  activeIndex: number;
  /** 聊天滚动可视区高度（像素），用于动态排密与将预览卡夹在可视区内 */
  viewportHeight?: number;
  onJump: (messageIndex: number) => void;
}) {
  const [hoveredTickIdx, setHoveredTickIdx] = useState<number | null>(null);
  const [cardVisible, setCardVisible] = useState(false);
  const [cardHeight, setCardHeight] = useState(DEFAULT_CARD_HEIGHT);
  const cardRef = useRef<HTMLDivElement>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const hoverIntentRef = useRef(false);

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
    };
  }, []);

  function hidePreviewNow() {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    hoverIntentRef.current = false;
    setCardVisible(false);
    setHoveredTickIdx(null);
  }

  useEffect(() => {
    if (!cardVisible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        hidePreviewNow();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [cardVisible]);

  const layout = useMemo(
    () => computeOutlineTickLayout(items.length, viewportHeight),
    [items.length, viewportHeight],
  );
  const ticks = useMemo(
    () => sampleOutlineTicks(items, activeIndex, layout.maxTicks),
    [items, activeIndex, layout.maxTicks],
  );

  // 轮次变动时若悬停下标越界则收起
  const safeHoveredIdx =
    hoveredTickIdx !== null && hoveredTickIdx >= 0 && hoveredTickIdx < ticks.length
      ? hoveredTickIdx
      : null;
  const hoveredTick = safeHoveredIdx !== null ? ticks[safeHoveredIdx]! : null;

  useLayoutEffect(() => {
    if (!cardVisible || !cardRef.current) return;
    const measured = cardRef.current.offsetHeight;
    if (measured > 0 && Math.abs(measured - cardHeight) >= 2) {
      setCardHeight(measured);
    }
  }, [cardVisible, safeHoveredIdx, hoveredTick?.item.promptPreview, hoveredTick?.item.replyPreview, cardHeight]);

  if (items.length < CHAT_OUTLINE_MIN_TURNS) return null;

  const railHeight = RAIL_PADDING_Y * 2 + ticks.length * layout.rowHeightPx;
  const hasViewport = viewportHeight > 0;
  const railTopInViewport = hasViewport
    ? Math.max(12, Math.round((viewportHeight - railHeight) / 2))
    : 0;

  const cardTop =
    safeHoveredIdx !== null
      ? computePreviewCardTop({
          tickIndex: safeHoveredIdx,
          rowHeightPx: layout.rowHeightPx,
          railPaddingY: RAIL_PADDING_Y,
          railTopInViewport,
          viewportHeight,
          cardHeight,
        })
      : 0;

  function scheduleVisibility(next: boolean) {
    if (next && (cardVisible || (hoverTimerRef.current !== null && hoverIntentRef.current))) {
      return;
    }
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    hoverIntentRef.current = next;
    if (next) {
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = null;
        setCardVisible(true);
      }, 75);
    } else {
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = null;
        setCardVisible(false);
        setHoveredTickIdx(null);
      }, 110);
    }
  }

  const timeText = hoveredTick ? formatOutlineTimestamp(hoveredTick.item.timestamp) : "";
  const turnRangeText = hoveredTick
    ? hoveredTick.startTurn === hoveredTick.endTurn
      ? `第 ${hoveredTick.item.turn} / ${items.length} 轮`
      : `第 ${hoveredTick.startTurn}–${hoveredTick.endTurn} / ${items.length} 轮`
    : "";

  return (
    <div
      onMouseEnter={() => scheduleVisibility(true)}
      onMouseLeave={() => scheduleVisibility(false)}
      style={hasViewport ? { top: railTopInViewport } : undefined}
      className={`absolute left-2 z-20 flex items-start ${hasViewport ? "" : "top-1/2 -translate-y-1/2"}`}
    >
      {/* 左缘极细提问刻度轨：左对齐横杠，当前阅读轮次实时亮白，悬停任一格向右侧浮出单卡 */}
      <div
        role="navigation"
        data-testid="chat-outline-trigger"
        aria-label={`对话问答刻度（共 ${items.length} 轮提问，悬停预览，点击直达对应轮次）`}
        className="group/rail flex flex-col items-start justify-center rounded-md px-1 py-1.5 transition-colors hover:bg-hover/35"
      >
        {ticks.map((tick, idx) => {
          const isHover = safeHoveredIdx === idx;
          return (
            <button
              key={`${tick.startTurn}-${tick.item.messageIndex}`}
              type="button"
              data-outline-turn={tick.item.turn}
              data-outline-active={tick.active ? "1" : undefined}
              aria-label={`跳到第 ${tick.item.turn} 轮：${tick.item.label}`}
              aria-current={tick.active ? "location" : undefined}
              style={{ height: layout.rowHeightPx }}
              onMouseEnter={() => {
                setHoveredTickIdx(idx);
                scheduleVisibility(true);
              }}
              onFocus={() => {
                setHoveredTickIdx(idx);
                setCardVisible(true);
              }}
              onBlur={(e) => {
                if (!e.currentTarget.parentElement?.contains(e.relatedTarget as Node | null)) {
                  hidePreviewNow();
                }
              }}
              onClick={() => {
                hidePreviewNow();
                onJump(tick.item.messageIndex);
              }}
              className="flex w-5 cursor-pointer items-center justify-start px-0.5 outline-none focus-visible:rounded-sm focus-visible:bg-hover/70"
            >
              <span
                className={`block rounded-full transition-all duration-150 ${
                  tick.active
                    ? isHover
                      ? "h-[2.5px] w-4 bg-l1"
                      : "h-[2.5px] w-3.5 bg-l1"
                    : isHover
                      ? "h-[2px] w-4 bg-l2"
                      : cardVisible
                        ? "h-[2px] w-2 bg-l4/75 group-hover/rail:bg-l3"
                        : "h-[2px] w-2 bg-l4/40 group-hover/rail:bg-l3/80"
                }`}
              />
            </button>
          );
        })}
      </div>

      {cardVisible && hoveredTick && (
        <div
          ref={cardRef}
          role="tooltip"
          data-testid="chat-outline-preview"
          style={{ top: cardTop }}
          className="ccode-float-surface ccode-menu-surface pointer-events-none absolute left-full ml-2.5 w-72 max-w-[min(18rem,56vw)] rounded-xl border border-field px-3.5 py-3 text-left transition-[top] duration-150 ease-out"
        >
          <p className="line-clamp-2 break-words text-[13px] font-semibold leading-snug text-l1">
            {hoveredTick.item.promptPreview}
          </p>
          {hoveredTick.item.replyPreview && (
            <p className="mt-1.5 line-clamp-3 break-words text-xs leading-relaxed text-l2">
              {hoveredTick.item.replyPreview}
            </p>
          )}
          <div className="mt-2.5 flex items-center justify-between gap-3 text-micro tabular-nums text-l4">
            <span className="shrink-0">{turnRangeText}</span>
            {timeText && <span className="truncate">{timeText}</span>}
          </div>
        </div>
      )}
    </div>
  );
}
