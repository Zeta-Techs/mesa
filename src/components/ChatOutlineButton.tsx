/**
 * 长对话左缘「动态折叠刻度轨」与问答书签预览（2026-12-10 方案 A 压页微纹片）：
 * - 置于聊天区左缘，与右侧滚动条彻底分居两侧互不干扰；
 * - ≤ 18 轮展开为一轮一根 10px 横杠；> 18 轮仅在当前阅读位置附近展开横杠，上下远处动态折为
 *   同宽 10px 压页微纹软块，并在每个已标记轮次处干净截断、把标记露为独立强调色横杠直达；
 * - 悬停横杠浮出单卡预览（含右上书签开关），悬停软块浮出按时间段分组的清单卡（支持一键切看「全部已标记」）。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { ArrowDown, Bookmark } from "lucide-react";
import {
  buildOutlineRailSegments,
  CHAT_OUTLINE_MIN_TURNS,
  computeOutlineRailHeight,
  computeSegmentCardTop,
  formatOutlineShortDate,
  formatOutlineShortTime,
  formatOutlineTimestamp,
  groupOutlineItemsByTime,
  migrateOutlineMarks,
  pickVisibleOutlineMessageIndex,
  readOutlineMarks,
  toggleOutlineMark,
  type ChatOutlineItem,
  type OutlineMessageProbe,
  type OutlineRailSegment,
} from "../chat-outline";
import MesaThinkingDots from "./MesaThinkingDots";

const RAIL_PADDING_Y = 8;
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
  onJump: (messageIndex: number) => void;
}) {
  const [hoveredSegIdx, setHoveredSegIdx] = useState<number | null>(null);
  const [cardVisible, setCardVisible] = useState(false);
  const [showAllMarked, setShowAllMarked] = useState(false);
  const [cardHeight, setCardHeight] = useState(DEFAULT_SINGLE_CARD_HEIGHT);
  const containerRef = useRef<HTMLDivElement>(null);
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
    setHoveredSegIdx(null);
    setShowAllMarked(false);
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

  const railHeight = computeOutlineRailHeight(segments, RAIL_PADDING_Y);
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
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = null;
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

  const foldedGroups =
    hoveredSeg?.kind === "fold" && !showAllMarked ? groupOutlineItemsByTime(hoveredSeg.items) : [];

  return (
    <div
      ref={containerRef}
      data-outline-open={cardVisible ? "1" : undefined}
      onMouseEnter={() => scheduleVisibility(true)}
      onMouseLeave={() => scheduleVisibility(false)}
      onBlur={handleBlur}
      style={hasViewport ? { top: railTopInViewport } : undefined}
      className={`absolute left-2 z-20 flex items-start ${hasViewport ? "" : "top-1/2 -translate-y-1/2"}`}
    >
      {/* 左缘动态折叠刻度轨：当前位置附近展开为 10px 横杠，上下远端折为等宽压页微纹软块并在已标记处截断 */}
      <div
        role="navigation"
        data-testid="chat-outline-trigger"
        aria-label={`对话问答刻度（共 ${items.length} 轮提问${hasAnyMarked ? `，已标记 ${markedItems.length} 轮` : ""}，悬停预览，点击直达）`}
        className="group/rail flex flex-col items-start justify-center rounded-lg px-1.5 py-2 transition-colors hover:bg-hover/35"
      >
        {segments.map((seg, idx) => {
          const isHover = safeHoveredIdx === idx;
          if (seg.kind === "tick") {
            const barCls = seg.marked
              ? seg.active
                ? isHover
                  ? "h-[2px] w-[18px] bg-cta"
                  : "h-[2px] w-4 bg-cta"
                : isHover
                  ? "h-[2px] w-[15px] bg-cta"
                  : "h-[2px] w-2.5 bg-cta"
              : seg.active
                ? isHover
                  ? "h-[2px] w-[18px] bg-l1"
                  : "h-[2px] w-4 bg-l1"
                : isHover
                  ? "h-[2px] w-[15px] bg-l2"
                  : cardVisible
                    ? "h-[2px] w-2.5 bg-l4/70 group-hover/rail:bg-l3"
                    : "h-[2px] w-2.5 bg-l4/45 group-hover/rail:bg-l3/80";
            return (
              <button
                key={`t-${seg.item.turn}-${seg.item.messageIndex}`}
                type="button"
                data-outline-turn={seg.item.turn}
                data-outline-active={seg.active ? "1" : undefined}
                data-outline-marked={seg.marked ? "1" : undefined}
                aria-label={`跳到第 ${seg.item.turn} 轮${seg.marked ? "（已标记）" : ""}：${seg.item.label}`}
                aria-current={seg.active ? "location" : undefined}
                onMouseEnter={() => {
                  setHoveredSegIdx(idx);
                  setShowAllMarked(false);
                  scheduleVisibility(true);
                }}
                onFocus={() => {
                  setHoveredSegIdx(idx);
                  setShowAllMarked(false);
                  setCardVisible(true);
                }}
                onClick={() => jumpAndClose(seg.item.messageIndex)}
                className="flex h-2 w-6 cursor-pointer items-center justify-start px-0.5 outline-none focus-visible:rounded-sm focus-visible:bg-hover/70"
              >
                <span className={`block rounded-full transition-all duration-150 ${barCls}`} />
              </button>
            );
          }

          return (
            <button
              key={`f-${seg.startTurn}-${seg.endTurn}`}
              type="button"
              data-outline-fold={`${seg.startTurn}-${seg.endTurn}`}
              data-fold-hover={isHover ? "1" : undefined}
              aria-label={`展开第 ${seg.startTurn} 至 ${seg.endTurn} 轮（共 ${seg.items.length} 轮）`}
              onMouseEnter={() => {
                setHoveredSegIdx(idx);
                setShowAllMarked(false);
                scheduleVisibility(true);
              }}
              onFocus={() => {
                setHoveredSegIdx(idx);
                setShowAllMarked(false);
                setCardVisible(true);
              }}
              onClick={(e) => {
                let pick = seg.items[0]!;
                if (e.clientY > 0 && seg.items.length > 1) {
                  const rect = e.currentTarget.getBoundingClientRect();
                  if (rect.height > 0) {
                    const ratio = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
                    pick = seg.items[Math.min(seg.items.length - 1, Math.floor(ratio * seg.items.length))]!;
                  }
                }
                jumpAndClose(pick.messageIndex);
              }}
              className="group/fold flex w-6 cursor-pointer items-center justify-start px-0.5 py-[3px] outline-none focus-visible:rounded-sm focus-visible:bg-hover/70"
            >
              <span className="ccode-outline-slab" style={{ height: seg.heightPx }} />
            </button>
          );
        })}
      </div>

      {/* 悬停浮卡外包 pl-2.5 构成隐形悬停桥，鼠标横向滑入卡片选轮次或点书签绝不中断 */}
      {cardVisible && hoveredSeg && (
        <div
          style={{ top: cardTop }}
          className="absolute left-full z-30 pl-2.5 transition-[top] duration-150 ease-out"
        >
          {hoveredSeg.kind === "tick" ? (
            <div
              ref={cardRef}
              role="dialog"
              aria-label={`第 ${hoveredSeg.item.turn} 轮预览`}
              data-testid="chat-outline-preview"
              className="ccode-float-surface ccode-menu-surface w-72 max-w-[min(18rem,56vw)] rounded-xl border border-field px-3.5 py-3 text-left"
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
                    className={`-mr-1 -mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:outline-2 focus-visible:outline-cta ${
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
              aria-label={`第 ${hoveredSeg.startTurn} 至 ${hoveredSeg.endTurn} 轮清单`}
              data-testid="chat-outline-fold-preview"
              className="ccode-float-surface ccode-menu-surface flex w-[312px] max-w-[min(19.5rem,60vw)] flex-col overflow-hidden rounded-xl border border-field text-left"
            >
              <div className="border-b border-hairline px-3.5 pb-2 pt-2.5">
                <div className="text-xs font-semibold tabular-nums text-l1">
                  {showAllMarked
                    ? "全部已标记问答"
                    : `第 ${hoveredSeg.startTurn}–${hoveredSeg.endTurn} 轮（共 ${hoveredSeg.items.length} 轮）`}
                </div>
                <div className="mt-1 flex items-center justify-between gap-2 text-micro text-l3">
                  <span className="truncate tabular-nums">
                    {showAllMarked
                      ? `共 ${markedItems.length} 轮已标记`
                      : `${hoveredSeg.items.length} 轮已折叠`}
                  </span>
                  {hasAnyMarked && (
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
                      {showAllMarked ? "返回这一段" : `全部已标记 (${markedItems.length})`}
                    </button>
                  )}
                </div>
              </div>
              <div className="max-h-[292px] overflow-y-auto p-1.5">
                {showAllMarked ? (
                  markedItems.map((it) => (
                    <div
                      key={it.markKey}
                      className="group/row flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-hover"
                    >
                      <button
                        type="button"
                        onClick={() => jumpAndClose(it.messageIndex)}
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left outline-none"
                      >
                        <span className="w-9 shrink-0 text-micro font-semibold tabular-nums text-cta">
                          {formatOutlineShortTime(it.timestamp, it.turn)}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-xs text-l1">{it.promptPreview}</span>
                        {formatOutlineShortDate(it.timestamp) && (
                          <span className="shrink-0 text-micro tabular-nums text-l4">
                            {formatOutlineShortDate(it.timestamp)}
                          </span>
                        )}
                      </button>
                      {onToggleMark && (
                        <button
                          type="button"
                          aria-label="取消标记这轮问答"
                          title="取消标记"
                          onClick={(e) => {
                            e.stopPropagation();
                            onToggleMark(it.markKey);
                          }}
                          className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-cta hover:bg-cta/12"
                        >
                          <Bookmark size={12} strokeWidth={2} fill="currentColor" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  ))
                ) : (
                  foldedGroups.map((group) => (
                    <div key={`${group.title}-${group.items[0]!.turn}`} className="first:pt-0 pt-1">
                      <div className="flex items-center justify-between gap-2 px-2 pb-0.5 pt-1 text-micro font-medium tabular-nums text-l3">
                        <span className="truncate">{group.title}</span>
                        <span className="shrink-0 text-l4">{group.items.length} 轮</span>
                      </div>
                      {group.items.map((it) => {
                        const isMarked = Boolean(markedKeys?.has(it.markKey));
                        return (
                          <div
                            key={it.markKey}
                            className="group/row flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-hover"
                          >
                            <button
                              type="button"
                              onClick={() => jumpAndClose(it.messageIndex)}
                              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left outline-none"
                            >
                              <span
                                className={`w-9 shrink-0 text-micro tabular-nums ${
                                  isMarked ? "font-semibold text-cta" : "text-l4"
                                }`}
                              >
                                {formatOutlineShortTime(it.timestamp, it.turn)}
                              </span>
                              <span className="min-w-0 flex-1 truncate text-xs text-l1">
                                {it.promptPreview}
                              </span>
                            </button>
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
                      })}
                    </div>
                  ))
                )}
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
