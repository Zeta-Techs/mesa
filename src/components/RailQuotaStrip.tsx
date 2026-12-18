import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { RefreshCw, Wallet } from "lucide-react";
import { useAppStore } from "../store";
import AgentIcon from "./AgentIcon";
import VendorIcon from "./VendorIcon";
import WalletBudgetInlineEditor from "./WalletBudgetInlineEditor";
import {
  ensurePlanQuotaFresh,
  ensureWalletBalanceFresh,
  fetchPlanQuota,
  fetchWalletBalance,
  QuotaTicks,
} from "./ChatQuotaRing";
import type { ChatQuotaTone } from "../chat-quota";
import {
  loadQuotaDisplayPrefs,
  planProviderLabel,
  planRemainingQuotaPair,
  planResetClock,
  planResetRemain,
  planWindowLimitLabel,
} from "../plan-quota";
import {
  walletAmountCaption,
  walletKeyAmountLine,
  walletPopoverDetail,
  walletUpdatedAgo,
} from "../gateway-balance";
import { vendorForPlanProvider, vendorForUrl } from "../vendor-icon";
import {
  buildRailQuotaItems,
  railQuotaScrollMask,
  shouldFetchRailQuotas,
  type RailQuotaItem,
} from "../rail-quota";
import {
  getWalletBudgetsSnapshot,
  subscribeWalletBudgets,
} from "../wallet-budget";

const RING_SIZE = 28;
const RING_R = 11.75;
const RING_CIRC = 2 * Math.PI * RING_R;

function ringStrokeClass(tone: ChatQuotaTone): string {
  if (tone === "danger") return "text-err-text";
  if (tone === "warn") return "text-caution-text";
  return "text-ok-meter";
}

function barFillClass(tone: ChatQuotaTone): string {
  if (tone === "danger") return "bg-err-text";
  if (tone === "warn") return "bg-caution-text";
  return "bg-ok-meter";
}

function textToneClass(tone: ChatQuotaTone): string {
  if (tone === "danger") return "text-err-text";
  if (tone === "warn") return "text-caution-text";
  return "text-l2";
}

function ProviderBadgeIcon({
  item,
  size = 14,
}: {
  item: RailQuotaItem;
  size?: number;
}) {
  if (item.kind === "plan") {
    if (item.provider === "agy") {
      return <AgentIcon agent="agy" label="Antigravity" size={size} />;
    }
    const vendor = vendorForPlanProvider(item.provider);
    if (vendor) {
      return (
        <VendorIcon
          vendor={vendor}
          name={planProviderLabel(item.provider)}
          className="h-3.5 w-3.5 shrink-0"
        />
      );
    }
    return <AgentIcon agent={item.provider} label={item.title} size={size} />;
  }
  const vendor = vendorForUrl(item.row.origin);
  if (vendor) {
    return <VendorIcon vendor={vendor} name={item.title} className="h-3.5 w-3.5 shrink-0" />;
  }
  return <Wallet size={size} strokeWidth={1.6} aria-hidden="true" className="shrink-0 text-l2" />;
}

/** 单个品牌额度入口：图标侧栏用 28px 竖排进度环；展开侧栏单行模式改用紧凑横排芯片（品牌图标 + 读数 + 底缘 2px 进度细条），避免与输入框上下文圆环撞型 */
function QuotaProviderRing({
  item,
  active,
  compact = false,
  onEnter,
  onLeave,
  onClick,
}: {
  item: RailQuotaItem;
  active: boolean;
  /** 展开侧栏单行合并态：横排品牌图标 + 剩余读数 + 底缘细进度条 */
  compact?: boolean;
  onEnter: (el: HTMLButtonElement) => void;
  onLeave: () => void;
  onClick: (el: HTMLButtonElement) => void;
}) {
  const pct = Math.min(100, Math.max(0, item.remainPct));
  const full = pct >= 100;
  const ratio = pct <= 0 ? 0 : Math.max(0.04, pct / 100);
  const dashOffset = RING_CIRC * (1 - ratio);
  const label =
    item.kind === "plan"
      ? `${item.title} 用量剩余 ${item.remainPct}%`
      : `${item.title} 余额 ${item.walletLabel}`;

  if (compact) {
    return (
      <button
        type="button"
        data-rail-quota-item={item.key}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={active}
        onMouseEnter={(e) => onEnter(e.currentTarget)}
        onMouseLeave={onLeave}
        onClick={(e) => onClick(e.currentTarget)}
        className={`group/ring relative flex h-7 shrink-0 items-center gap-1.5 overflow-hidden rounded-md px-2 pb-0.5 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-cta first:ml-auto ${
          active ? "bg-hover text-l1" : "bg-l1/[0.035] hover:bg-hover"
        }`}
      >
        <ProviderBadgeIcon item={item} size={13} />
        <span
          className={`text-micro leading-none tabular-nums ${
            item.tone === "ok"
              ? "text-l2 group-hover/ring:text-l1"
              : textToneClass(item.tone)
          }`}
        >
          {item.caption}
        </span>
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-1.5 bottom-0.5 h-[2px] overflow-hidden rounded-full bg-l1/12"
        >
          <span
            className={`block h-full rounded-full transition-[width] duration-300 ${barFillClass(item.tone)}`}
            style={{ width: `${pct > 0 ? Math.max(6, pct) : 0}%` }}
          />
        </span>
      </button>
    );
  }

  return (
    <button
      type="button"
      data-rail-quota-item={item.key}
      aria-label={label}
      aria-haspopup="dialog"
      aria-expanded={active}
      onMouseEnter={(e) => onEnter(e.currentTarget)}
      onMouseLeave={onLeave}
      onClick={(e) => onClick(e.currentTarget)}
      className={`group/ring flex ${compact ? "w-9" : "w-10"} shrink-0 flex-col items-center gap-1 rounded-lg py-1 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-cta ${
        active ? "bg-hover" : "hover:bg-hover/80"
      }`}
    >
      <span className="relative flex size-7 items-center justify-center">
        <svg
          width={RING_SIZE}
          height={RING_SIZE}
          viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
          aria-hidden="true"
          className="-rotate-90"
        >
          <circle
            cx={RING_SIZE / 2}
            cy={RING_SIZE / 2}
            r={RING_R}
            fill="none"
            stroke="currentColor"
            strokeWidth="2.1"
            className="text-l1/14"
          />
          {pct > 0 && (
            <circle
              cx={RING_SIZE / 2}
              cy={RING_SIZE / 2}
              r={RING_R}
              fill="none"
              stroke="currentColor"
              strokeWidth="2.1"
              strokeLinecap={full ? undefined : "round"}
              strokeDasharray={full ? undefined : RING_CIRC}
              strokeDashoffset={full ? undefined : dashOffset}
              className={`transition-[stroke-dashoffset] duration-300 ${ringStrokeClass(item.tone)}`}
            />
          )}
        </svg>
        <span className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <ProviderBadgeIcon item={item} size={13} />
        </span>
      </span>
      <span
        className={`max-w-full truncate text-micro leading-none tabular-nums ${
          item.tone === "ok"
            ? "text-l3 group-hover/ring:text-l1"
            : textToneClass(item.tone)
        }`}
      >
        {item.caption}
      </span>
    </button>
  );
}

/** 侧栏用量圆环数据快照（供 App 侧栏底部判断是否合并单行及 RailQuotaStrip 共用，避免首帧闪烁与重复计算） */
export function useRailQuotaItems(enabled = true): {
  items: RailQuotaItem[];
  hideWallet: boolean;
} {
  const profiles = useAppStore((s) => s.profiles);
  const gateways = useAppStore((s) => s.gateways);
  const agents = useAppStore((s) => s.agents);
  const planRows = useAppStore((s) => s.planQuotaRows);
  const walletRows = useAppStore((s) => s.walletBalanceRows);

  const expected = useMemo(
    () => (enabled ? shouldFetchRailQuotas(profiles, gateways, agents) : { plans: false, wallets: false }),
    [enabled, profiles, gateways, agents],
  );

  useEffect(() => {
    if (!enabled) return;
    if (expected.plans) ensurePlanQuotaFresh();
    if (expected.wallets) ensureWalletBalanceFresh();
  }, [enabled, expected.plans, expected.wallets]);

  const hideWallet =
    typeof localStorage !== "undefined" &&
    localStorage.getItem("ccode.stats.hideQuota") === "1";

  const walletBudgets = useSyncExternalStore(
    subscribeWalletBudgets,
    getWalletBudgetsSnapshot,
    getWalletBudgetsSnapshot,
  );

  const items = useMemo(
    () =>
      enabled
        ? buildRailQuotaItems({
            planRows,
            walletRows,
            planPrefs: loadQuotaDisplayPrefs("ccode.stats.planPrefs"),
            walletPrefs: loadQuotaDisplayPrefs("ccode.stats.walletPrefs"),
            walletBudgets,
            hideWallet,
          })
        : [],
    [enabled, planRows, walletRows, walletBudgets, hideWallet],
  );

  return { items, hideWallet };
}

/**
 * 侧栏底部各家用量圆环条（2026-12-04）：
 * - 展开侧栏且有额度时与左下角「⚙ 设置」合并成单行（inline 模式），右排各家品牌进度环 + 剩余读数；
 * - 收成图标侧栏时纵排叠放（同参考图左列形态）；
 * - 悬停或点击任一圆环，在底部操作坞正上方（图标态在右侧）弹出 40 格刻度条详情卡（复用 ChatQuotaRing 同套数据与刻度样式）。
 * - 未配置任何带额度/余额的连接时不占空间（返回 null）。
 */
export default function RailQuotaStrip({
  collapsed,
  inline = false,
  itemsOverride,
  anchorContainerRef,
  suppressPopover = false,
  onOpenPopover,
}: {
  collapsed: boolean;
  /** 展开侧栏单行合并模式：位于左下「⚙ 设置」右侧，不留额外底距并吃满剩余宽度横滑 */
  inline?: boolean;
  /** 由外层 useRailQuotaItems 传入，避免与父组件重复订阅计算 */
  itemsOverride?: { items: RailQuotaItem[]; hideWallet: boolean };
  /** 详情卡锚定容器（合并单行时传整个底部操作坞，使浮层左缘与侧栏对齐） */
  anchorContainerRef?: React.RefObject<HTMLDivElement | null>;
  /** 外部互斥（如「设置与工具」菜单已打开时）：立即收起且悬停不抢弹 */
  suppressPopover?: boolean;
  /** 点击圆环主动展开详情卡时通知外部收起互斥菜单 */
  onOpenPopover?: () => void;
}) {
  const internal = useRailQuotaItems(!itemsOverride);
  const { items, hideWallet } = itemsOverride ?? internal;

  const [activePopover, setActivePopover] = useState<{
    key: string;
    x: number;
    y: number;
    placement: "above" | "right";
    pinned: boolean;
  } | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const panelRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const [scrollEdge, setScrollEdge] = useState<{ start: boolean; end: boolean }>({
    start: false,
    end: false,
  });

  const syncScrollEdge = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const next = collapsed
      ? {
          start: el.scrollTop > 2,
          end: el.scrollTop + el.clientHeight < el.scrollHeight - 2,
        }
      : {
          start: el.scrollLeft > 2,
          end: el.scrollLeft + el.clientWidth < el.scrollWidth - 2,
        };
    setScrollEdge((cur) =>
      cur.start === next.start && cur.end === next.end ? cur : next,
    );
  }, [collapsed]);

  useEffect(() => {
    syncScrollEdge();
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => syncScrollEdge());
    ro.observe(el);
    return () => ro.disconnect();
  }, [syncScrollEdge, items.length, inline, collapsed]);

  const clearTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const closePopover = useCallback(() => {
    clearTimers();
    setActivePopover(null);
  }, [clearTimers]);

  useEffect(() => () => clearTimers(), [clearTimers]);

  useEffect(() => {
    if (suppressPopover) closePopover();
  }, [suppressPopover, closePopover]);

  const anchorFor = (el: HTMLElement): { x: number; y: number; placement: "above" | "right" } => {
    const rect = el.getBoundingClientRect();
    const anchorRect = (anchorContainerRef?.current ?? stripRef.current)?.getBoundingClientRect();
    if (!collapsed && anchorRect) {
      // 展开侧栏（圆环横排）：卡片稳稳停在底部操作坞正上方，左缘与侧栏内边距对齐；
      // 鼠标从任一圆环直往上挪即可进入卡片，绝不跨过旁边其他圆环
      const maxLeft = Math.max(8, window.innerWidth - 280);
      return {
        x: Math.min(maxLeft, Math.max(8, anchorRect.left + (anchorContainerRef?.current ? 8 : 0))),
        y: anchorRect.top,
        placement: "above",
      };
    }
    // 图标侧栏（圆环竖排）：保持在侧栏右侧弹出，往右挪直进卡片
    const x = (anchorRect ? anchorRect.right : rect.right) + 6;
    const y = Math.min(window.innerHeight - 12, Math.max(240, rect.bottom + 8));
    return { x, y, placement: "right" };
  };

  const handleEnterItem = (key: string, el: HTMLButtonElement) => {
    if (suppressPopover) return;
    clearTimers();
    if (activePopover) {
      const pos = anchorFor(el);
      setActivePopover((cur) =>
        cur ? { key, ...pos, pinned: cur.pinned } : { key, ...pos, pinned: false },
      );
      return;
    }
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      const pos = anchorFor(el);
      setActivePopover({ key, ...pos, pinned: false });
    }, 110);
  };

  const handleLeave = () => {
    if (activePopover?.pinned) return;
    clearTimers();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setActivePopover(null);
    }, 160);
  };

  const handleClickItem = (key: string, el: HTMLButtonElement) => {
    clearTimers();
    if (activePopover && activePopover.key === key && activePopover.pinned) {
      setActivePopover(null);
      return;
    }
    onOpenPopover?.();
    const pos = anchorFor(el);
    setActivePopover({ key, ...pos, pinned: true });
  };

  useEffect(() => {
    if (!activePopover) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (panelRef.current?.contains(t) || stripRef.current?.contains(t)) return;
      closePopover();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closePopover();
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [activePopover, closePopover]);

  const activeItem = useMemo(
    () => (activePopover ? items.find((it) => it.key === activePopover.key) ?? null : null),
    [activePopover, items],
  );

  const handleRefresh = useCallback(async () => {
    if (!activeItem || refreshing) return;
    setRefreshing(true);
    try {
      if (activeItem.kind === "plan") await fetchPlanQuota(true);
      else await fetchWalletBalance(true);
    } catch {
      /* 保留当前展示数据 */
    } finally {
      setRefreshing(false);
    }
  }, [activeItem, refreshing]);

  if (items.length === 0) return null;

  const visibleItems = items;
  const scrollMask = railQuotaScrollMask(
    scrollEdge.start,
    scrollEdge.end,
    collapsed ? "y" : "x",
  );
  const now = Date.now();
  const activeUpdatedText = activeItem ? walletUpdatedAgo(activeItem.row.queriedAt, now) : null;
  const activeWalletDetail =
    activeItem && activeItem.kind === "wallet"
      ? walletPopoverDetail(activeItem.row, now, hideWallet)
      : null;
  const activeShowHost =
    Boolean(activeWalletDetail?.host) &&
    !activeItem?.title.toLowerCase().includes(activeWalletDetail!.host!.toLowerCase());
  const activeSubtitleText = [
    activeShowHost ? activeWalletDetail?.host : null,
    activeUpdatedText,
  ]
    .filter(Boolean)
    .join(" · ");
  const activeResetCardCount =
    activeItem &&
    activeItem.kind === "plan" &&
    activeItem.row.resetCardsSupported &&
    activeItem.row.resetCards.ok
      ? activeItem.row.resetCards.fiveHour +
        activeItem.row.resetCards.weekly +
        activeItem.row.resetCards.general
      : 0;

  return (
    <div
      ref={stripRef}
      data-rail-quota-strip
      data-rail-quota-inline={inline ? "1" : undefined}
      className={
        collapsed
          ? "flex flex-col items-center pb-1"
          : inline
            ? "min-w-0 flex-1"
            : "pb-1"
      }
    >
      <div
        ref={scrollRef}
        onScroll={syncScrollEdge}
        onWheel={(e) => {
          if (collapsed) return;
          const el = scrollRef.current;
          if (!el || el.scrollWidth <= el.clientWidth + 1) return;
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            el.scrollLeft += e.deltaY;
            e.preventDefault();
          }
        }}
        style={
          scrollMask
            ? { maskImage: scrollMask, WebkitMaskImage: scrollMask }
            : undefined
        }
        className={
          collapsed
            ? "ccode-no-scrollbar flex max-h-[12.5rem] flex-col items-center gap-1 overflow-y-auto"
            : inline
              ? "ccode-no-scrollbar flex items-center gap-1.5 overflow-x-auto"
              : "ccode-no-scrollbar flex items-center gap-1 overflow-x-auto"
        }
      >
        {visibleItems.map((item) => (
          <QuotaProviderRing
            key={item.key}
            item={item}
            compact={inline}
            active={activePopover?.key === item.key}
            onEnter={(el) => handleEnterItem(item.key, el)}
            onLeave={handleLeave}
            onClick={(el) => handleClickItem(item.key, el)}
          />
        ))}
      </div>

      {activePopover &&
        activeItem &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className={`fixed z-70 ${activePopover.placement === "above" ? "pb-2" : "pl-1.5"}`}
            style={{
              left: activePopover.x,
              top: activePopover.y,
              transform: "translateY(-100%)",
            }}
            onMouseEnter={clearTimers}
            onMouseLeave={handleLeave}
          >
            <div
              ref={panelRef}
              role="dialog"
              aria-label={`${activeItem.title}用量详情`}
              onClick={(e) => e.stopPropagation()}
              className="ccode-float-surface ccode-composer-popover w-[17rem] p-3.5 text-left text-xs"
            >
              {/* 顶栏：参考图式品牌图标 +「X 用量」+ 更新时间 + 右侧套餐档位与刷新钮 */}
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 items-start gap-2">
                  <span className="mt-0.5 shrink-0">
                    <ProviderBadgeIcon item={activeItem} size={15} />
                  </span>
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-l1">
                      {activeItem.kind === "plan"
                        ? `${activeItem.title} 用量`
                        : activeItem.title}
                    </div>
                    {activeSubtitleText && (
                      <div
                        className="mt-0.5 truncate text-micro text-l4"
                        title={activeItem.kind === "wallet" ? activeItem.row.origin : undefined}
                      >
                        {activeSubtitleText}
                      </div>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {activeItem.kind === "plan" && activeItem.level && (
                    <span className="text-micro font-medium text-l3">
                      {activeItem.level}
                    </span>
                  )}
                  <button
                    type="button"
                    disabled={refreshing}
                    onClick={() => void handleRefresh()}
                    title="立即刷新余量"
                    aria-label="立即刷新余量"
                    className="flex size-6 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
                  >
                    <RefreshCw
                      aria-hidden="true"
                      className={`h-3 w-3 ${refreshing ? "animate-spin" : ""}`}
                    />
                  </button>
                </div>
              </div>

              {/* 刻度条主体：各限额窗「标题 + 40 格语义刻度条 + 剩余 N% / 重置时刻」 */}
              {activeItem.kind === "plan" ? (
                <div className="mt-3 space-y-3">
                  {activeItem.windows.map((w) => {
                    const resetAt = planResetClock(w.resetsAt, now);
                    const remain = planResetRemain(w.resetsAt, now);
                    const remPair = planRemainingQuotaPair(w.used, w.total);
                    return (
                      <div key={w.window}>
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="truncate text-l2">
                            {planWindowLimitLabel(w.window)}
                          </span>
                          {remPair && (
                            <span className="shrink-0 text-micro tabular-nums text-l4">
                              剩余 {remPair}
                            </span>
                          )}
                        </div>
                        <QuotaTicks remainPct={w.remainPct} tone={w.tone} />
                        <div className="mt-1.5 flex items-baseline justify-between gap-2 tabular-nums">
                          <span
                            className={`font-medium ${
                              w.tone === "ok" ? "text-l1" : textToneClass(w.tone)
                            }`}
                          >
                            剩余 {w.remainPct}%
                          </span>
                          {resetAt && (
                            <span
                              className="shrink-0 text-micro text-l4"
                              title={remain && remain !== resetAt ? remain : undefined}
                            >
                              {resetAt}
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                  {activeResetCardCount > 0 && activeItem.remainPct <= 20 && (
                    <div className="rounded-md bg-inset px-2 py-1 text-micro text-l3">
                      还有 {activeResetCardCount} 张重置卡可用，可在用量页使用
                    </div>
                  )}
                </div>
              ) : (
                <div
                  className="mt-3 space-y-3"
                  onFocus={() =>
                    setActivePopover((cur) => (cur && !cur.pinned ? { ...cur, pinned: true } : cur))
                  }
                >
                  <div>
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="truncate text-l2">
                        {walletAmountCaption(activeItem.row.source)}
                      </span>
                      <span
                        className={`shrink-0 text-base font-semibold tabular-nums ${
                          activeItem.tone === "ok"
                            ? "text-l1"
                            : textToneClass(activeItem.tone)
                        }`}
                      >
                        {activeItem.walletLabel}
                      </span>
                    </div>
                    {(activeItem.meter.mode === "budget" || activeItem.meter.mode === "ratio") && (
                      <>
                        <QuotaTicks
                          remainPct={activeItem.meter.remainPct}
                          tone={activeItem.tone}
                        />
                        <div className="mt-1.5 flex items-baseline justify-between gap-2 text-micro tabular-nums">
                          <span
                            className={`shrink-0 font-medium ${
                              activeItem.tone === "ok"
                                ? "text-l2"
                                : textToneClass(activeItem.tone)
                            }`}
                          >
                            剩余 {activeItem.meter.remainPct}%
                          </span>
                          <span className="truncate text-l4">
                            {activeItem.meter.mode === "ratio"
                              ? activeItem.walletTotalLabel
                                ? `总额 ${activeItem.walletTotalLabel}`
                                : (activeWalletDetail?.spentLine ?? "")
                              : (activeWalletDetail?.spentLine ?? "")}
                          </span>
                        </div>
                      </>
                    )}
                    {activeItem.meter.mode === "balance" && (
                      <div className="mt-1 flex items-baseline justify-between gap-2 text-micro">
                        <span
                          className={`shrink-0 font-medium ${
                            activeItem.tone === "ok"
                              ? "text-ok-text"
                              : textToneClass(activeItem.tone)
                          }`}
                        >
                          余额{activeItem.meter.statusWord}
                        </span>
                        {activeWalletDetail?.spentLine && (
                          <span className="truncate tabular-nums text-l4">
                            {activeWalletDetail.spentLine}
                          </span>
                        )}
                      </div>
                    )}
                    {activeItem.meter.mode === "ratio" &&
                      !activeItem.walletTotalLabel &&
                      activeItem.ringUsedPct != null && (
                        <div className="mt-0.5 text-micro tabular-nums text-l4">
                          已用{" "}
                          {walletKeyAmountLine(
                            false,
                            activeItem.row.used,
                            activeItem.row.total,
                            activeItem.row.currency,
                            hideWallet,
                          ) || `${activeItem.ringUsedPct}%`}
                        </div>
                      )}
                    {activeItem.row.source === "wallet" && !activeItem.row.unlimited && (
                      <WalletBudgetInlineEditor
                        budgetKey={activeItem.budgetKey}
                        currency={activeItem.row.currency}
                        budget={activeItem.meter.budget}
                      />
                    )}
                  </div>
                  {activeWalletDetail?.key && (
                    <div
                      title={
                        activeWalletDetail.key.title
                          ? `令牌：${activeWalletDetail.key.title}`
                          : undefined
                      }
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="truncate text-l2">本密钥</span>
                        <span
                          className={`shrink-0 text-micro tabular-nums ${
                            activeWalletDetail.key.tone === "ok"
                              ? "text-l3"
                              : textToneClass(activeWalletDetail.key.tone)
                          }`}
                        >
                          {activeWalletDetail.key.amount}
                        </span>
                      </div>
                      {activeWalletDetail.key.usedPct != null && (
                        <QuotaTicks
                          remainPct={100 - activeWalletDetail.key.usedPct}
                          tone={activeWalletDetail.key.tone}
                        />
                      )}
                    </div>
                  )}
                  {activeWalletDetail?.expiry && (
                    <div className="rounded-md bg-inset px-2 py-1 text-micro text-caution-text">
                      {activeWalletDetail.expiry}，到站点续期
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
