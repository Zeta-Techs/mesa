/**
 * 长对话左缘极细「提问刻度轨」与单卡悬停预览（仅在 ≥ 4 轮真实提问时出现）：
 * - 置于聊天区左缘，与右侧滚动条彻底分居两侧互不干扰；
 * - 聊天区上下滑动时，当前阅读所在轮次对应的刻度实时高亮，不自动弹卡遮挡正文；
 * - 鼠标悬停任意刻度时，贴着该格向右侧浮出单卡预览（提问 + AI 回复摘要 + 轮次与时间），
 *   上下扫过各格时卡片顺滑跟随；点任一刻度直达对应轮次。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { ArrowDown } from "lucide-react";
import {
  CHAT_OUTLINE_MIN_TURNS,
  computeOutlineTickLayout,
  computePreviewCardTop,
  formatOutlineTimestamp,
  pickVisibleOutlineMessageIndex,
  sampleOutlineTicks,
  type ChatOutlineItem,
  type OutlineMessageProbe,
} from "../chat-outline";
import MesaThinkingDots from "./MesaThinkingDots";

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
          <p className="line-clamp-2 break-words text-sm font-semibold leading-snug text-l1">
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

export interface TeamOutlineEntry {
  index: number;
  prompt: string;
  reply: string;
  timestamp?: string | null;
}

function summarizeOutlineText(raw: string, maxLen: number): string {
  const clean = raw
    .replace(/```[\s\S]*?```/g, " [代码] ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[#>*_~\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(clean);
  return chars.length > maxLen ? `${chars.slice(0, Math.max(1, maxLen - 1)).join("")}…` : clean;
}

export function scrollToOutlineIndex(scrollEl: HTMLElement | null, idx: number) {
  const node = scrollEl?.querySelector<HTMLElement>(`[data-outline-msg="${idx}"]`);
  if (!node) return;
  node.scrollIntoView({ block: "start", behavior: "smooth" });
}

/** 聊天层与项目群/私聊共用的左缘提问刻度轨可视位置测量 hook */
export function useChatOutlineSync({
  scrollRef,
  items,
  indexOffset = 0,
  followRef,
  bindScroll = false,
  measureDep,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  items: readonly ChatOutlineItem[];
  indexOffset?: number;
  followRef?: RefObject<boolean>;
  bindScroll?: boolean;
  measureDep?: unknown;
}) {
  const [viewportHeight, setViewportHeight] = useState(0);
  const [activeIndex, setActiveIndex] = useState(-1);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const offsetRef = useRef(indexOffset);
  offsetRef.current = indexOffset;
  const rafRef = useRef(0);
  const jumpLockUntilRef = useRef(0);

  const syncVisibleTurn = useCallback(() => {
    const el = scrollRef.current;
    const curItems = itemsRef.current;
    if (!el || el.clientHeight === 0 || curItems.length < CHAT_OUTLINE_MIN_TURNS) return;
    if (performance.now() < jumpLockUntilRef.current) return;
    const scRect = el.getBoundingClientRect();
    const probes: OutlineMessageProbe[] = [];
    const offset = offsetRef.current;
    for (const node of el.querySelectorAll<HTMLElement>("[data-outline-msg]")) {
      const localIdx = Number(node.dataset.outlineMsg);
      if (!Number.isFinite(localIdx)) continue;
      const r = node.getBoundingClientRect();
      probes.push({
        messageIndex: offset + localIdx,
        top: r.top - scRect.top,
        bottom: r.bottom - scRect.top,
      });
    }
    const next = pickVisibleOutlineMessageIndex(curItems, probes, {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    });
    if (next >= 0) setActiveIndex(next);
  }, [scrollRef]);

  const scheduleSync = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      syncVisibleTurn();
    });
  }, [syncVisibleTurn]);

  useEffect(
    () => () => {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
    },
    [],
  );

  useEffect(() => {
    if (items.length < CHAT_OUTLINE_MIN_TURNS) {
      setActiveIndex(-1);
      return;
    }
    if (followRef?.current) {
      setActiveIndex(-1);
      return;
    }
    if (!followRef) {
      setActiveIndex((cur) => (items.some((x) => x.messageIndex === cur) ? cur : items[items.length - 1]!.messageIndex));
    }
    scheduleSync();
  }, [items, indexOffset, followRef, scheduleSync]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      const h = el.clientHeight;
      setViewportHeight((prev) => (prev === h ? prev : h));
      scheduleSync();
    };
    measure();
    if (bindScroll) el.addEventListener("scroll", scheduleSync, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(measure);
      ro.observe(el);
    }
    return () => {
      if (bindScroll) el.removeEventListener("scroll", scheduleSync);
      ro?.disconnect();
    };
  }, [scrollRef, bindScroll, measureDep, scheduleSync]);

  return { activeIndex, setActiveIndex, viewportHeight, jumpLockUntilRef, scheduleSync };
}

/** 项目群与负责人私聊复用的左缘极细提问刻度轨（≥4 轮提问自动出现，与主聊天层 ChatOutlineButton 同源） */
export function TeamChatOutlineRail({
  scrollRef,
  entries,
  hidden = false,
  onEnsureVisible,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  entries: readonly TeamOutlineEntry[];
  hidden?: boolean;
  onEnsureVisible?: (index: number) => void;
}) {
  const entriesSig = entries.map((e) => `${e.index}:${e.prompt.length}:${e.reply.length}`).join("|");
  const items: ChatOutlineItem[] = useMemo(() => {
    const valid = entries.filter((e) => e.prompt.trim().length > 0);
    return valid.map((e, pos) => {
      const promptClean = summarizeOutlineText(e.prompt, 120);
      return {
        turn: pos + 1,
        messageIndex: e.index,
        endMessageIndex: e.index,
        label: summarizeOutlineText(e.prompt, 42),
        promptPreview: promptClean,
        fullText: e.prompt.trim(),
        replyPreview: summarizeOutlineText(e.reply, 180),
        timestamp: e.timestamp ?? null,
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entriesSig]);

  const { activeIndex, setActiveIndex, viewportHeight, jumpLockUntilRef } = useChatOutlineSync({
    scrollRef,
    items,
    bindScroll: true,
    measureDep: items.length >= CHAT_OUTLINE_MIN_TURNS,
  });

  if (hidden || items.length < CHAT_OUTLINE_MIN_TURNS) return null;

  return (
    <ChatOutlineButton
      items={items}
      activeIndex={activeIndex}
      viewportHeight={viewportHeight}
      onJump={(idx) => {
        jumpLockUntilRef.current = performance.now() + 450;
        setActiveIndex(idx);
        onEnsureVisible?.(idx);
        requestAnimationFrame(() => scrollToOutlineIndex(scrollRef.current, idx));
      }}
    />
  );
}

/** 项目群与负责人私聊共用的「回到最新」底部悬浮圆钮 */
export function TeamJumpToLatestButton({
  visible,
  busy = false,
  busyLabel = "回到最新（正在生成）",
  onJump,
}: {
  visible: boolean;
  busy?: boolean;
  busyLabel?: string;
  onJump: () => void;
}) {
  if (!visible) return null;
  return (
    <div data-scroll-control className="pointer-events-none sticky bottom-2 z-10 mb-0 h-0">
      <div className="absolute inset-x-0 bottom-0 flex justify-end pr-1">
        <button
          type="button"
          onClick={onJump}
          style={{ overflow: "visible" }}
          aria-label={busy ? busyLabel : "回到最新"}
          title="回到最新"
          className="ccode-float-surface group/jump pointer-events-auto relative flex size-8 shrink-0 items-center justify-center rounded-full border border-hairline text-l2 transition-colors hover:border-field hover:text-l1"
        >
          {busy ? (
            <>
              <MesaThinkingDots className="absolute inset-0 transition-opacity group-hover/jump:opacity-0 group-focus-visible/jump:opacity-0" />
              <span className="relative flex size-3.5 items-center justify-center">
                <ArrowDown
                  size={14}
                  strokeWidth={2}
                  aria-hidden="true"
                  className="absolute opacity-0 transition-opacity group-hover/jump:opacity-100 group-focus-visible/jump:opacity-100"
                />
              </span>
            </>
          ) : (
            <ArrowDown size={14} strokeWidth={2} aria-hidden="true" />
          )}
        </button>
      </div>
    </div>
  );
}
