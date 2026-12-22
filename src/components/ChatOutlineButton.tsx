/**
 * 长对话左缘「圆点 + 页胶囊」刻度轨与问答书签预览（2026-12-10 定稿并深化手感与层次）：
 * - 置于聊天区左缘（隐形热区贴齐最左边、圆点视觉居中于左缘 17–22px 整像素），与右侧滚动条分居两侧互不干扰；
 * - 一轮一颗 5px 圆点（11px 行距），长对话每 15 轮一页，只展开当前页，其余每页一根 3×10px 竖胶囊（胶囊间与胶囊到圆点净空一致为 6px）；
 * - 当前位带柔和光晕与环、已标记用强调色，两者重合时显示「白环包强调色圆心」绝不互相覆盖；
 * - 悬停采用纯 GPU 缩放与相邻 ±1 颗轻磁吸波纹，斜向移入浮卡时用安全三角锥防串台，并支持按住轨道上下拖着扫读、松手直达；
 * - 悬停圆点浮出单卡预览（含右上书签开关），悬停胶囊浮出该页按天归组清单卡（支持一键切看「已标记」）。
 */
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type Ref,
  type RefObject,
} from "react";
import { ArrowDown, Bookmark, Columns2 } from "lucide-react";
import {
  buildOutlineRailSegments,
  CHAT_OUTLINE_MIN_TURNS,
  computeSegmentCardTop,
  formatOutlineShortDate,
  formatOutlineShortTime,
  formatOutlineTimestamp,
  groupOutlineItemsByTime,
  isPointerHeadingToCard,
  measureOutlineRailLayout,
  migrateOutlineMarks,
  pickSegmentIndexAtY,
  pickVisibleOutlineMessageIndex,
  readOutlineMarks,
  toggleOutlineMark,
  type ChatOutlineItem,
  type OutlineMessageProbe,
  type OutlineRailSegment,
} from "../chat-outline";
import type { ChatScrollController } from "../chat-scroll-controller";
import MesaThinkingDots from "./MesaThinkingDots";

/** 与轨道容器 py-2 一致（根字号 14px 下 0.5rem = 7px），用于居中与浮卡定位 */
const RAIL_PADDING_Y = 7;
const DEFAULT_SINGLE_CARD_HEIGHT = 136;
const DEFAULT_FOLD_CARD_HEIGHT = 280;
const OUTLINE_MARKS_EVENT = "mesa:outline-marks-changed";

/** 按会话/频道持久化并跨组件同步问答书签（支持新建标签拿到 sessionId 时无感迁移） */
export function useOutlineMarks(scopeKey: string | null | undefined) {
  const prevScopeRef = useRef<string | null>(scopeKey ?? null);
  const [markedKeys, setMarkedKeys] = useState<Set<string>>(() => readOutlineMarks(scopeKey));

  useEffect(() => {
    const prev = prevScopeRef.current;
    const cur = scopeKey ?? null;
    prevScopeRef.current = cur;
    if (prev && cur && prev !== cur && prev.startsWith("tab:") && cur.startsWith("session:")) {
      setMarkedKeys(migrateOutlineMarks(prev, cur));
      return;
    }
    setMarkedKeys(readOutlineMarks(cur));
  }, [scopeKey]);

  useEffect(() => {
    if (!scopeKey || typeof window === "undefined") return;
    const onSync = (ev: Event) => {
      const detail = (ev as CustomEvent<{ scopeKey?: string }>).detail;
      if (detail?.scopeKey === scopeKey) {
        setMarkedKeys(readOutlineMarks(scopeKey));
      }
    };
    window.addEventListener(OUTLINE_MARKS_EVENT, onSync);
    return () => window.removeEventListener(OUTLINE_MARKS_EVENT, onSync);
  }, [scopeKey]);

  const toggleMark = useCallback(
    (markKey: string) => {
      if (!markKey) return;
      if (scopeKey) {
        const next = toggleOutlineMark(scopeKey, markKey);
        setMarkedKeys(next);
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent(OUTLINE_MARKS_EVENT, { detail: { scopeKey } }));
        }
        return;
      }
      setMarkedKeys((prev) => {
        const next = new Set(prev);
        if (next.has(markKey)) next.delete(markKey);
        else next.add(markKey);
        return next;
      });
    },
    [scopeKey],
  );

  return { markedKeys, toggleMark };
}

export default function ChatOutlineButton({
  items,
  activeIndex,
  viewportHeight = 0,
  markedKeys,
  onToggleMark,
  comparedKeys,
  onOpenCompare,
  onOpenCompareMarked,
  onJump,
}: {
  items: readonly ChatOutlineItem[];
  /** 当前阅读视野所在轮次对应的消息下标（< 0 表示默认高亮最新一轮） */
  activeIndex: number;
  /** 聊天滚动可视区高度（像素），用于动态展开/折叠与浮卡防出界 */
  viewportHeight?: number;
  /** 当前会话已标记轮次的稳定键集合 */
  markedKeys?: ReadonlySet<string>;
  /** 切换某轮书签标记状态 */
  onToggleMark?: (markKey: string) => void;
  /** 当前已放入右侧「对照」面板的轮次键集合 */
  comparedKeys?: ReadonlySet<string>;
  /** 将指定轮次临时打开到右侧对照面板 */
  onOpenCompare?: (markKey: string) => void;
  /** 一键将所有已标记轮次载入右侧对照面板 */
  onOpenCompareMarked?: () => void;
  onJump: (messageIndex: number) => void;
}) {
  const [hoveredSegIdx, setHoveredSegIdx] = useState<number | null>(null);
  const [cardVisible, setCardVisible] = useState(false);
  const [showAllMarked, setShowAllMarked] = useState(false);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [cardHeight, setCardHeight] = useState(DEFAULT_SINGLE_CARD_HEIGHT);
  const containerRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const intentTimerRef = useRef<number | null>(null);
  const hoverIntentRef = useRef(false);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const suppressClickRef = useRef(false);
  const scrubRef = useRef<{ active: boolean; moved: boolean; startY: number; currentIdx: number }>({
    active: false,
    moved: false,
    startY: 0,
    currentIdx: -1,
  });
  const scrubCleanupRef = useRef<(() => void) | null>(null);
  const onJumpRef = useRef(onJump);
  onJumpRef.current = onJump;

  const cancelIntentTimer = useCallback(() => {
    if (intentTimerRef.current !== null) {
      window.clearTimeout(intentTimerRef.current);
      intentTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
      if (intentTimerRef.current !== null) window.clearTimeout(intentTimerRef.current);
      scrubCleanupRef.current?.();
    };
  }, []);

  function hidePreviewNow() {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    cancelIntentTimer();
    hoverIntentRef.current = false;
    lastPointerRef.current = null;
    setCardVisible(false);
    setHoveredSegIdx(null);
    setShowAllMarked(false);
  }

  useEffect(() => {
    if (!cardVisible && !isScrubbing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (scrubRef.current.active) {
          scrubRef.current.active = false;
          scrubRef.current.moved = false;
          scrubCleanupRef.current?.();
          scrubCleanupRef.current = null;
          setIsScrubbing(false);
        }
        hidePreviewNow();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [cardVisible, isScrubbing]);

  const markedItems = useMemo(
    () => (markedKeys && markedKeys.size > 0 ? items.filter((it) => markedKeys.has(it.markKey)) : []),
    [items, markedKeys],
  );
  const hasAnyMarked = markedItems.length > 0;

  useEffect(() => {
    if (!hasAnyMarked && showAllMarked) setShowAllMarked(false);
  }, [hasAnyMarked, showAllMarked]);

  const segments = useMemo(
    () => buildOutlineRailSegments(items, activeIndex, markedKeys, viewportHeight),
    [items, activeIndex, markedKeys, viewportHeight],
  );
  const segmentsRef = useRef(segments);
  segmentsRef.current = segments;

  const railLayout = useMemo(() => measureOutlineRailLayout(segments, RAIL_PADDING_Y), [segments]);

  // 段数变动时若悬停下标越界则平滑归空
  const safeHoveredIdx =
    hoveredSegIdx !== null && hoveredSegIdx >= 0 && hoveredSegIdx < segments.length
      ? hoveredSegIdx
      : null;
  const hoveredSeg: OutlineRailSegment | null = safeHoveredIdx !== null ? segments[safeHoveredIdx]! : null;

  useLayoutEffect(() => {
    if (!cardVisible || !cardRef.current) return;
    const measured = cardRef.current.offsetHeight;
    if (measured > 0 && Math.abs(measured - cardHeight) >= 2) {
      setCardHeight(measured);
    }
  }, [
    cardVisible,
    safeHoveredIdx,
    hoveredSeg?.kind,
    showAllMarked,
    markedItems.length,
    cardHeight,
  ]);

  if (items.length === 0 || (items.length < CHAT_OUTLINE_MIN_TURNS && !hasAnyMarked)) return null;

  const railHeight = railLayout.totalHeight;
  const hasViewport = viewportHeight > 0;
  const railTopInViewport = hasViewport
    ? Math.max(12, Math.round((viewportHeight - railHeight) / 2))
    : 0;

  const effectiveCardHeight =
    hoveredSeg?.kind === "fold"
      ? Math.max(cardHeight, DEFAULT_FOLD_CARD_HEIGHT)
      : cardHeight;
  const cardTop =
    safeHoveredIdx !== null
      ? computeSegmentCardTop({
          segments,
          segmentIndex: safeHoveredIdx,
          railPaddingY: RAIL_PADDING_Y,
          railTopInViewport,
          viewportHeight,
          cardHeight: effectiveCardHeight,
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
      }, 70);
    } else {
      cancelIntentTimer();
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = null;
        lastPointerRef.current = null;
        setCardVisible(false);
        setHoveredSegIdx(null);
        setShowAllMarked(false);
      }, 160);
    }
  }

  function handleBlur(e: React.FocusEvent<HTMLDivElement>) {
    if (!containerRef.current?.contains(e.relatedTarget as Node | null)) {
      hidePreviewNow();
    }
  }

  function jumpAndClose(messageIndex: number) {
    hidePreviewNow();
    onJump(messageIndex);
  }

  function targetMessageIndexOf(seg: OutlineRailSegment): number {
    if (seg.kind === "tick") return seg.item.messageIndex;
    // 点/拖到胶囊落在那一页离当前最近的一轮：上方落在页尾、下方落在页首，和连续滚动的方向一致
    return seg.side === "above" ? seg.items[seg.items.length - 1]!.messageIndex : seg.items[0]!.messageIndex;
  }

  function handleSegmentEnter(idx: number, e: ReactMouseEvent<HTMLButtonElement>) {
    if (scrubRef.current.active) return;
    cancelIntentTimer();
    const curr = { x: e.clientX, y: e.clientY };
    const prev = lastPointerRef.current;
    if (cardVisible && safeHoveredIdx !== null && idx !== safeHoveredIdx && prev && cardRef.current) {
      const rect = cardRef.current.getBoundingClientRect();
      if (isPointerHeadingToCard(prev, curr, rect)) {
        lastPointerRef.current = curr;
        intentTimerRef.current = window.setTimeout(() => {
          intentTimerRef.current = null;
          setHoveredSegIdx(idx);
          setShowAllMarked(false);
        }, 140);
        return;
      }
    }
    if (curr.x !== 0 || curr.y !== 0) lastPointerRef.current = curr;
    setHoveredSegIdx(idx);
    setShowAllMarked(false);
    scheduleVisibility(true);
  }

  function handleSegmentPointerDown(idx: number, e: ReactPointerEvent<HTMLButtonElement>) {
    if (e.button !== 0 || typeof window === "undefined") return;
    cancelIntentTimer();
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    scrubCleanupRef.current?.();
    scrubRef.current = { active: true, moved: false, startY: e.clientY, currentIdx: idx };

    const onMove = (ev: PointerEvent) => {
      if (!scrubRef.current.active) return;
      if (!scrubRef.current.moved && Math.abs(ev.clientY - scrubRef.current.startY) >= 4) {
        scrubRef.current.moved = true;
        setIsScrubbing(true);
        setCardVisible(true);
        setShowAllMarked(false);
      }
      if (!scrubRef.current.moved) return;
      const railTop = railRef.current?.getBoundingClientRect().top ?? 0;
      const nextIdx = pickSegmentIndexAtY(segmentsRef.current, RAIL_PADDING_Y, ev.clientY - railTop);
      if (nextIdx >= 0) {
        scrubRef.current.currentIdx = nextIdx;
        setHoveredSegIdx(nextIdx);
      }
    };

    const finish = (commit: boolean) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      scrubCleanupRef.current = null;
      const { active, moved, currentIdx } = scrubRef.current;
      scrubRef.current = { active: false, moved: false, startY: 0, currentIdx: -1 };
      setIsScrubbing(false);
      if (!active || !moved) return;
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
      if (commit) {
        const picked = segmentsRef.current[currentIdx];
        if (picked) {
          hidePreviewNow();
          onJumpRef.current(targetMessageIndexOf(picked));
          return;
        }
      }
      hidePreviewNow();
    };

    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    scrubCleanupRef.current = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
  }

  const foldedGroups =
    hoveredSeg?.kind === "fold" && !showAllMarked ? groupOutlineItemsByTime(hoveredSeg.items) : [];
  const foldHeaderText = (() => {
    if (hoveredSeg?.kind !== "fold") return "";
    if (showAllMarked) return `已标记 · ${markedItems.length} 轮`;
    if (foldedGroups.length === 1) {
      return `${foldedGroups[0]!.title} · ${hoveredSeg.items.length} 轮`;
    }
    const firstDate = formatOutlineShortDate(hoveredSeg.items[0]?.timestamp ?? null);
    const lastDate = formatOutlineShortDate(hoveredSeg.items[hoveredSeg.items.length - 1]?.timestamp ?? null);
    if (firstDate && lastDate && firstDate !== lastDate) {
      return `${firstDate} – ${lastDate} · ${hoveredSeg.items.length} 轮`;
    }
    return `第 ${hoveredSeg.startTurn}–${hoveredSeg.endTurn} 轮 · ${hoveredSeg.items.length} 轮`;
  })();

  function renderFoldRow(it: ChatOutlineItem, showDate = false) {
    const isMarked = Boolean(markedKeys?.has(it.markKey));
    const isCompared = Boolean(comparedKeys?.has(it.markKey));
    return (
      <div
        key={it.markKey}
        className="group/row flex items-center gap-1.5 rounded-lg px-2 py-1.5 hover:bg-hover"
      >
        <button
          type="button"
          onClick={() => jumpAndClose(it.messageIndex)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left outline-none"
        >
          <span
            className={`w-9 shrink-0 text-xs tabular-nums ${
              isMarked ? "font-medium text-cta" : "text-l4"
            }`}
          >
            {formatOutlineShortTime(it.timestamp, it.turn)}
          </span>
          <span className="min-w-0 flex-1 truncate text-xs text-l1">
            {it.promptPreview}
          </span>
          {showDate && formatOutlineShortDate(it.timestamp) && (
            <span className="shrink-0 text-micro tabular-nums text-l4">
              {formatOutlineShortDate(it.timestamp)}
            </span>
          )}
        </button>
        {onOpenCompare && (
          <button
            type="button"
            aria-label={isCompared ? "在右侧对照中查看这轮" : "放到右侧对照"}
            title={isCompared ? "已在右侧对照中 · 点击打开" : "放到右侧对照"}
            onClick={(e) => {
              e.stopPropagation();
              hidePreviewNow();
              onOpenCompare(it.markKey);
            }}
            className={`inline-flex size-6 shrink-0 items-center justify-center rounded-md transition-opacity ${
              isCompared
                ? "text-cta opacity-100 hover:bg-cta/12"
                : "text-l4 opacity-0 hover:bg-hover hover:text-l1 group-hover/row:opacity-100 focus-visible:opacity-100"
            }`}
          >
            <Columns2 size={12} strokeWidth={1.9} aria-hidden="true" />
          </button>
        )}
        {onToggleMark && (
          <button
            type="button"
            aria-pressed={isMarked}
            aria-label={isMarked ? "取消标记这轮问答" : "标记这轮问答"}
            title={isMarked ? "取消标记" : "标记这轮"}
            onClick={(e) => {
              e.stopPropagation();
              onToggleMark(it.markKey);
            }}
            className={`inline-flex size-6 shrink-0 items-center justify-center rounded-md transition-opacity ${
              isMarked
                ? "text-cta opacity-100 hover:bg-cta/12"
                : "text-l4 opacity-0 hover:bg-hover hover:text-l1 group-hover/row:opacity-100 focus-visible:opacity-100"
            }`}
          >
            <Bookmark
              size={12}
              strokeWidth={1.9}
              fill={isMarked ? "currentColor" : "none"}
              aria-hidden="true"
            />
          </button>
        )}
      </div>
    );
  }

  const railEngaged = cardVisible || isScrubbing || safeHoveredIdx !== null;
  const cursorCls = isScrubbing ? "cursor-grabbing" : "cursor-pointer";

  return (
    <div
      ref={containerRef}
      data-outline-open={cardVisible ? "1" : undefined}
      data-outline-scrubbing={isScrubbing ? "1" : undefined}
      onMouseEnter={() => scheduleVisibility(true)}
      onMouseLeave={() => {
        if (!scrubRef.current.active) scheduleVisibility(false);
      }}
      onBlur={handleBlur}
      style={hasViewport ? { top: railTopInViewport } : undefined}
      className={`absolute left-0 z-20 flex items-start ${hasViewport ? "" : "top-1/2 -translate-y-1/2"} ${
        isScrubbing ? "select-none" : ""
      }`}
    >
      {/* 左缘圆点刻度轨：视觉底衬位于 x=7..32px（栏窄、正文贴边时整条左移，见 App.css .ccode-outline-rail），每格按钮经 ::before 把隐形响应热区无缝贴齐到 x=0；
          圆点 5px 与胶囊 3px 居中在 25px 宽轨内，所有边缘落在整像素上；胶囊间、胶囊到圆点与圆点间净空一致为 6px */}
      <div
        ref={railRef}
        role="navigation"
        data-testid="chat-outline-trigger"
        data-rail-engaged={railEngaged ? "1" : undefined}
        aria-label={`对话问答刻度（共 ${items.length} 轮提问${hasAnyMarked ? `，已标记 ${markedItems.length} 轮` : ""}，悬停预览，点击或按住拖曳直达）`}
        onMouseMove={(e) => {
          if (e.clientX !== 0 || e.clientY !== 0) {
            lastPointerRef.current = { x: e.clientX, y: e.clientY };
          }
        }}
        className={`ccode-outline-rail group/rail flex w-[25px] flex-col items-center justify-center rounded-lg py-2 ring-1 transition-[background-color,box-shadow] duration-150 motion-reduce:transition-none ${
          isScrubbing
            ? "cursor-grabbing bg-hover/55 ring-hairline/75 backdrop-blur-sm"
            : railEngaged
              ? "bg-hover/40 ring-hairline/55 backdrop-blur-sm"
              : "bg-transparent ring-transparent"
        }`}
      >
        {segments.map((seg, idx) => {
          const dist = safeHoveredIdx !== null ? Math.abs(idx - safeHoveredIdx) : Infinity;
          const isHover = dist === 0;
          const isNeighbor = dist === 1;

          if (seg.kind === "tick") {
            // 颜色 + 细环管语义（柔和亮白点 = 当前、强调色 = 已标记、白细环包强调色圆心 = 当前且已标记），纯 GPU 缩放管悬停与邻点波纹
            const dotState =
              seg.active && seg.marked
                ? "active-marked"
                : seg.active
                  ? "active"
                  : seg.marked
                    ? "marked"
                    : "idle";
            const dotScale = isHover ? "scale-[1.48]" : isNeighbor ? "scale-[1.18]" : "scale-100";
            const dotTone =
              dotState === "active-marked"
                ? "bg-cta ccode-outline-dot-active-marked"
                : dotState === "active"
                  ? "bg-l1/75 ccode-outline-dot-active"
                  : dotState === "marked"
                    ? "bg-cta ccode-outline-dot-marked"
                    : isHover
                      ? "bg-l1/85"
                      : isNeighbor
                        ? "bg-l3/90"
                        : railEngaged
                          ? "bg-l3/75"
                          : "bg-l4/40";
            return (
              <button
                key={`t-${seg.item.turn}-${seg.item.messageIndex}`}
                type="button"
                data-outline-turn={seg.item.turn}
                data-outline-active={seg.active ? "1" : undefined}
                data-outline-marked={seg.marked ? "1" : undefined}
                aria-label={`跳到第 ${seg.item.turn} 轮${seg.marked ? "（已标记）" : ""}：${seg.item.label}`}
                aria-current={seg.active ? "location" : undefined}
                onMouseEnter={(e) => handleSegmentEnter(idx, e)}
                onPointerDown={(e) => handleSegmentPointerDown(idx, e)}
                onFocus={() => {
                  cancelIntentTimer();
                  setHoveredSegIdx(idx);
                  setShowAllMarked(false);
                  setCardVisible(true);
                }}
                onClick={() => {
                  if (suppressClickRef.current) {
                    suppressClickRef.current = false;
                    return;
                  }
                  jumpAndClose(seg.item.messageIndex);
                }}
                className={`relative flex h-[11px] w-[25px] ${cursorCls} items-center justify-center outline-none before:absolute before:inset-y-0 before:-left-[7px] before:right-0 before:content-[''] focus-visible:rounded-sm focus-visible:bg-hover/70`}
              >
                <span
                  data-outline-dot-state={dotState}
                  className={`ccode-outline-dot block size-[4px] rounded-full ${dotScale} ${dotTone}`}
                />
              </button>
            );
          }

          const capScale = isHover
            ? "scale-x-[1.35] scale-y-[1.18]"
            : isNeighbor
              ? "scale-x-[1.12] scale-y-[1.06]"
              : "scale-100";
          const capTone = isHover
            ? "bg-l1/85"
            : isNeighbor
              ? "bg-l3/90"
              : railEngaged
                ? "bg-l3/75"
                : "bg-l4/40";
          const foldAria = `${seg.side === "above" ? "更早" : "之后"}的第 ${seg.startTurn} 至 ${seg.endTurn} 轮（共 ${seg.items.length} 轮）`;
          return (
            <button
              key={seg.slotKey}
              type="button"
              data-outline-fold={`${seg.startTurn}-${seg.endTurn}`}
              data-fold-side={seg.side}
              aria-label={foldAria}
              onMouseEnter={(e) => handleSegmentEnter(idx, e)}
              onPointerDown={(e) => handleSegmentPointerDown(idx, e)}
              onFocus={() => {
                cancelIntentTimer();
                setHoveredSegIdx(idx);
                setShowAllMarked(false);
                setCardVisible(true);
              }}
              onClick={() => {
                if (suppressClickRef.current) {
                  suppressClickRef.current = false;
                  return;
                }
                jumpAndClose(targetMessageIndexOf(seg));
              }}
              className={`group/fold relative flex h-[16px] w-[25px] ${cursorCls} items-center justify-center outline-none before:absolute before:inset-y-0 before:-left-[7px] before:right-0 before:content-[''] focus-visible:rounded-sm focus-visible:bg-hover/70`}
            >
              <span className={`ccode-outline-capsule block h-[10px] w-[3px] rounded-full ${capScale} ${capTone}`} />
            </button>
          );
        })}
      </div>

      {/* 悬停浮卡外包 pl-2.5 构成隐形悬停桥，配合安全三角锥防串台，鼠标斜向滑入卡片选轮次或点书签绝不中断 */}
      {cardVisible && hoveredSeg && (
        <div
          style={{ top: 0, transform: `translate3d(0, ${cardTop}px, 0)` }}
          onMouseEnter={() => {
            cancelIntentTimer();
            scheduleVisibility(true);
          }}
          className="absolute left-full z-30 pl-2.5 transition-transform duration-150 ease-out motion-reduce:transition-none"
        >
          {hoveredSeg.kind === "tick" ? (
            <div
              ref={cardRef}
              role="dialog"
              aria-label={`第 ${hoveredSeg.item.turn} 轮预览`}
              data-testid="chat-outline-preview"
              className="ccode-float-surface ccode-menu-surface ccode-outline-card w-72 max-w-[min(18rem,56vw)] rounded-xl border border-field px-3.5 py-3 text-left"
            >
              <div className="flex items-start justify-between gap-2">
                <button
                  type="button"
                  onClick={() => jumpAndClose(hoveredSeg.item.messageIndex)}
                  className="min-w-0 flex-1 cursor-pointer text-left outline-none"
                >
                  <p className="line-clamp-2 break-words text-sm font-semibold leading-snug text-l1">
                    {hoveredSeg.item.promptPreview}
                  </p>
                </button>
                {(onOpenCompare || onToggleMark) && (
                  <div className="-mr-1 -mt-0.5 flex shrink-0 items-center gap-0.5">
                    {onOpenCompare && (
                      <button
                        type="button"
                        data-testid="chat-outline-card-compare"
                        aria-label={
                          comparedKeys?.has(hoveredSeg.item.markKey)
                            ? "在右侧对照中查看这轮问答"
                            : "放到右侧对照"
                        }
                        title={
                          comparedKeys?.has(hoveredSeg.item.markKey)
                            ? "已在右侧对照中 · 点击打开并定位"
                            : "放到右侧对照（并排查看与复制）"
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          hidePreviewNow();
                          onOpenCompare(hoveredSeg.item.markKey);
                        }}
                        className={`inline-flex size-6 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:outline-2 focus-visible:outline-cta ${
                          comparedKeys?.has(hoveredSeg.item.markKey)
                            ? "text-cta hover:bg-cta/12"
                            : "text-l3 hover:bg-hover hover:text-l1"
                        }`}
                      >
                        <Columns2 size={13} strokeWidth={1.9} aria-hidden="true" />
                      </button>
                    )}
                    {onToggleMark && (
                      <button
                        type="button"
                        data-testid="chat-outline-card-mark"
                        aria-pressed={hoveredSeg.marked}
                        aria-label={hoveredSeg.marked ? "取消标记这轮问答" : "标记这轮问答"}
                        title={hoveredSeg.marked ? "取消标记这轮问答" : "标记这轮问答（左侧以强调色直达）"}
                        onClick={(e) => {
                          e.stopPropagation();
                          onToggleMark(hoveredSeg.item.markKey);
                        }}
                        className={`inline-flex size-6 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:outline-2 focus-visible:outline-cta ${
                          hoveredSeg.marked
                            ? "text-cta hover:bg-cta/12"
                            : "text-l3 hover:bg-hover hover:text-l1"
                        }`}
                      >
                        <Bookmark
                          size={13}
                          strokeWidth={1.9}
                          fill={hoveredSeg.marked ? "currentColor" : "none"}
                          aria-hidden="true"
                        />
                      </button>
                    )}
                  </div>
                )}
              </div>
              {hoveredSeg.item.replyPreview && (
                <button
                  type="button"
                  onClick={() => jumpAndClose(hoveredSeg.item.messageIndex)}
                  className="mt-1.5 block w-full cursor-pointer text-left outline-none"
                >
                  <p className="line-clamp-3 break-words text-xs leading-relaxed text-l2">
                    {hoveredSeg.item.replyPreview}
                  </p>
                </button>
              )}
              <div className="mt-2.5 flex items-center justify-between gap-3 text-micro tabular-nums text-l4">
                <span className={`inline-flex shrink-0 items-center gap-1 ${hoveredSeg.marked ? "font-medium text-cta" : ""}`}>
                  {hoveredSeg.marked && (
                    <Bookmark size={11} strokeWidth={2} fill="currentColor" aria-hidden="true" />
                  )}
                  {hoveredSeg.marked
                    ? `已标记 · 第 ${hoveredSeg.item.turn} / ${items.length} 轮`
                    : `第 ${hoveredSeg.item.turn} / ${items.length} 轮`}
                </span>
                {formatOutlineTimestamp(hoveredSeg.item.timestamp) && (
                  <span className="truncate">{formatOutlineTimestamp(hoveredSeg.item.timestamp)}</span>
                )}
              </div>
            </div>
          ) : (
            <div
              ref={cardRef}
              role="dialog"
              aria-label={foldHeaderText || `第 ${hoveredSeg.startTurn} 至 ${hoveredSeg.endTurn} 轮清单`}
              data-testid="chat-outline-fold-preview"
              className="ccode-float-surface ccode-menu-surface ccode-outline-card flex w-[312px] max-w-[min(19.5rem,60vw)] flex-col overflow-hidden rounded-xl border border-field text-left"
            >
              <div className="flex items-center justify-between gap-2 px-3.5 pb-1.5 pt-2.5 text-xs tabular-nums text-l3">
                <span className="min-w-0 truncate">{foldHeaderText}</span>
                {hasAnyMarked && (
                  <div className="flex shrink-0 items-center gap-1">
                    {onOpenCompareMarked && (
                      <button
                        type="button"
                        data-testid="chat-outline-compare-marked"
                        onClick={(e) => {
                          e.stopPropagation();
                          hidePreviewNow();
                          onOpenCompareMarked();
                        }}
                        title="把全部已标记轮次一次放到右侧并排对照"
                        className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-micro font-medium text-l3 transition-colors hover:bg-hover hover:text-l1"
                      >
                        <Columns2 size={11} strokeWidth={2} aria-hidden="true" />
                        <span>对照</span>
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="chat-outline-marked-toggle"
                      onClick={(e) => {
                        e.stopPropagation();
                        setShowAllMarked((v) => !v);
                      }}
                      className={`inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-micro font-medium transition-colors ${
                        showAllMarked
                          ? "bg-cta/14 text-cta"
                          : "text-l3 hover:bg-hover hover:text-l1"
                      }`}
                    >
                      <Bookmark size={11} strokeWidth={2} fill="currentColor" aria-hidden="true" />
                      {showAllMarked ? "返回" : `已标记 ${markedItems.length}`}
                    </button>
                  </div>
                )}
              </div>
              <div className="max-h-[304px] overflow-y-auto px-1.5 pb-1.5">
                {showAllMarked
                  ? markedItems.map((it) => renderFoldRow(it, true))
                  : foldedGroups.length <= 1
                    ? hoveredSeg.items.map((it) => renderFoldRow(it))
                    : foldedGroups.map((group) => (
                        <div key={`${group.title}-${group.items[0]!.turn}`} className="pt-1.5 first:pt-0">
                          <div className="px-2 pb-0.5 pt-1 text-micro tabular-nums text-l3">
                            {group.title} · {group.items.length} 轮
                          </div>
                          {group.items.map((it) => renderFoldRow(it))}
                        </div>
                      ))}
              </div>
            </div>
          )}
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
  markKey?: string;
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

const outlineLandingTimers = new WeakMap<HTMLElement, number>();

/** 大纲跳转落地后给目标气泡闪一下极轻的边缘微光（自动回收，不留下常驻硬框） */
export function flashOutlineLanding(node: HTMLElement | null) {
  if (!node || typeof window === "undefined") return;
  const target = node.querySelector<HTMLElement>(".ccode-chat-user") ?? node;
  const prevTimer = outlineLandingTimers.get(target);
  if (prevTimer !== undefined) {
    window.clearTimeout(prevTimer);
    outlineLandingTimers.delete(target);
  }
  target.classList.remove("ccode-outline-land");
  // 强制回流确保连续点同一轮也能重播轻闪提示
  void target.offsetWidth;
  target.classList.add("ccode-outline-land");
  const clear = () => {
    target.classList.remove("ccode-outline-land");
    const t = outlineLandingTimers.get(target);
    if (t !== undefined) {
      window.clearTimeout(t);
      outlineLandingTimers.delete(target);
    }
  };
  target.addEventListener("animationend", clear, { once: true });
  outlineLandingTimers.set(target, window.setTimeout(clear, 2300));
}

export function scrollToOutlineIndex(scrollEl: HTMLElement | null, idx: number) {
  const node = scrollEl?.querySelector<HTMLElement>(`[data-outline-msg="${idx}"]`);
  if (!node) return;
  const reduced =
    typeof window !== "undefined" &&
    Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  node.scrollIntoView({ block: "start", behavior: reduced ? "auto" : "smooth" });
  flashOutlineLanding(node);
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
    if (!el || el.clientHeight === 0 || curItems.length === 0) return;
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
    if (items.length === 0) {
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

export interface ChatOutlineHostHandle {
  lockJump: (messageIndex: number) => void;
  reset: () => void;
}

/**
 * 独立承载主聊天层左缘刻度轨与可视位置测量（2026-12-11）：
 * 订阅滚动管家的 onScrollFrame，翻越问答轮次时仅重画左缘刻度轨本身，不触发 ChatSurface 整页重画。
 */
export function ChatOutlineRailHost({
  scrollRef,
  scrollController,
  items,
  indexOffset,
  measureDep,
  markedKeys,
  onToggleMark,
  comparedKeys,
  onOpenCompare,
  onOpenCompareMarked,
  onJump,
  hostRef,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  scrollController: ChatScrollController;
  items: readonly ChatOutlineItem[];
  indexOffset: number;
  measureDep: unknown;
  markedKeys?: ReadonlySet<string>;
  onToggleMark?: (markKey: string) => void;
  comparedKeys?: ReadonlySet<string>;
  onOpenCompare?: (markKey: string) => void;
  onOpenCompareMarked?: () => void;
  onJump: (messageIndex: number) => void;
  hostRef?: Ref<ChatOutlineHostHandle>;
}) {
  const { activeIndex, setActiveIndex, viewportHeight, jumpLockUntilRef, scheduleSync } =
    useChatOutlineSync({
      scrollRef,
      items,
      indexOffset,
      followRef: scrollController.followRef,
      measureDep,
    });

  useEffect(() => {
    scrollController.setOnScrollFrame(scheduleSync);
    scrollController.setOnUserInterruptJump(() => {
      jumpLockUntilRef.current = 0;
    });
    return () => {
      scrollController.setOnScrollFrame(null);
      scrollController.setOnUserInterruptJump(null);
    };
  }, [scrollController, scheduleSync, jumpLockUntilRef]);

  useImperativeHandle(
    hostRef,
    () => ({
      lockJump: (idx: number) => {
        jumpLockUntilRef.current = performance.now() + 650;
        setActiveIndex(idx);
      },
      reset: () => {
        jumpLockUntilRef.current = 0;
        setActiveIndex(-1);
      },
    }),
    [jumpLockUntilRef, setActiveIndex],
  );

  return (
    <ChatOutlineButton
      items={items}
      activeIndex={activeIndex}
      viewportHeight={viewportHeight}
      markedKeys={markedKeys}
      onToggleMark={onToggleMark}
      comparedKeys={comparedKeys}
      onOpenCompare={onOpenCompare}
      onOpenCompareMarked={onOpenCompareMarked}
      onJump={(idx) => {
        jumpLockUntilRef.current = performance.now() + 650;
        setActiveIndex(idx);
        onJump(idx);
      }}
    />
  );
}

/** 项目群与负责人私聊复用的左缘动态折叠刻度轨（与主聊天层 ChatOutlineButton 同源） */
export function TeamChatOutlineRail({
  scrollRef,
  entries,
  hidden = false,
  scopeKey,
  onEnsureVisible,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  entries: readonly TeamOutlineEntry[];
  hidden?: boolean;
  /** 书签持久化键（如 `group:<projectPath>` / `dm:<projectPath>:<stepKey>`） */
  scopeKey?: string | null;
  onEnsureVisible?: (index: number) => void;
}) {
  const { markedKeys, toggleMark } = useOutlineMarks(scopeKey);
  const entriesSig = entries.map((e) => `${e.index}:${e.markKey ?? ""}:${e.prompt.length}:${e.reply.length}`).join("|");
  const items: ChatOutlineItem[] = useMemo(() => {
    const valid = entries.filter((e) => e.prompt.trim().length > 0);
    const seen = new Map<string, number>();
    return valid.map((e, pos) => {
      const promptClean = summarizeOutlineText(e.prompt, 120);
      const baseKey = e.markKey ?? `team:${e.timestamp ?? ""}:${e.prompt.trim().slice(0, 64)}`;
      const dup = seen.get(baseKey) ?? 0;
      seen.set(baseKey, dup + 1);
      return {
        turn: pos + 1,
        messageIndex: e.index,
        endMessageIndex: e.index,
        markKey: dup === 0 ? baseKey : `${baseKey}#${dup + 1}`,
        label: summarizeOutlineText(e.prompt, 42),
        promptPreview: promptClean,
        fullText: e.prompt.trim(),
        replyPreview: summarizeOutlineText(e.reply, 180),
        timestamp: e.timestamp ?? null,
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entriesSig]);

  const hasAnyMarked = items.some((it) => markedKeys.has(it.markKey));
  const shouldShow = !hidden && items.length > 0 && (items.length >= CHAT_OUTLINE_MIN_TURNS || hasAnyMarked);

  const { activeIndex, setActiveIndex, viewportHeight, jumpLockUntilRef } = useChatOutlineSync({
    scrollRef,
    items,
    bindScroll: true,
    measureDep: shouldShow,
  });

  if (!shouldShow) return null;

  return (
    <ChatOutlineButton
      items={items}
      activeIndex={activeIndex}
      viewportHeight={viewportHeight}
      markedKeys={markedKeys}
      onToggleMark={toggleMark}
      onJump={(idx) => {
        jumpLockUntilRef.current = performance.now() + 650;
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
