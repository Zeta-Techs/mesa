import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronRight, CircleDot, LayoutGrid, RefreshCw } from "lucide-react";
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
  DEFAULT_RAIL_QUOTA_STYLE,
  getRailQuotaStyleSnapshot,
  pickPrimaryRailQuotaItem,
  railQuotaScrollMask,
  setRailQuotaStyle,
  shouldFetchRailQuotas,
  sortRailQuotaItemsForOverview,
  subscribeRailQuotaStyle,
  type RailQuotaItem,
  type RailQuotaStyle,
} from "../rail-quota";
import {
  getWalletBudgetsSnapshot,
  subscribeWalletBudgets,
} from "../wallet-budget";

/** 模式一（全部圆环）：舒展 28px / 2.1px 语义绿黄红进度环 + 原彩图标 + 下方紧凑读数 */
const MULTI_RING_SIZE = 28;
const MULTI_RING_R = 11.75;
const MULTI_RING_CIRC = 2 * Math.PI * MULTI_RING_R;

/** 模式二（极简单环 · 方案 A）：20px / 2.1px 纯净空心哨兵环（无环心图标） */
const SINGLE_RING_SIZE = 20;
const SINGLE_RING_R = 8;
const SINGLE_RING_CIRC = 2 * Math.PI * SINGLE_RING_R;

function multiRingStrokeClass(tone: ChatQuotaTone): string {
  if (tone === "danger") return "text-err-text";
  if (tone === "warn") return "text-caution-text";
  return "text-ok-meter";
}

/** 极简单环配色：健康走低调中性灰，偏紧亮暖琥珀黄，耗尽亮珊瑚红 */
function singleRingStrokeClass(tone: ChatQuotaTone): string {
  if (tone === "danger") return "text-err-text";
  if (tone === "warn") return "text-caution-text";
  return "text-l2/80";
}

function overviewBarClass(tone: ChatQuotaTone): string {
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
  size = 13,
}: {
  item: RailQuotaItem;
  size?: number;
}) {
  const sizeCls = size >= 15 ? "h-4 w-4 shrink-0" : "h-3.5 w-3.5 shrink-0";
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
          className={sizeCls}
        />
      );
    }
    return <AgentIcon agent={item.provider} label={item.title} size={size} />;
  }
  const vendor = vendorForUrl(item.row.origin) ?? "newapi";
  return <VendorIcon vendor={vendor} name={item.title} className={sizeCls} />;
}

/** 模式一：单个舒展 28px / 2.1px 绿黄红进度环 + 环心原彩厂商/NewAPI 图标 + 底部紧凑读数 */
function QuotaMultiRing({
  item,
  active,
  compact = false,
  onEnter,
  onLeave,
  onClick,
}: {
  item: RailQuotaItem;
  active: boolean;
  compact?: boolean;
  onEnter: (el: HTMLButtonElement) => void;
  onLeave: () => void;
  onClick: (el: HTMLButtonElement) => void;
}) {
  const pct = Math.min(100, Math.max(0, item.remainPct));
  const full = pct >= 100;
  const ratio = pct <= 0 ? 0 : Math.max(0.04, pct / 100);
  const dashOffset = MULTI_RING_CIRC * (1 - ratio);
  const label =
    item.kind === "plan"
      ? `${item.title} 用量剩余 ${item.remainPct}%`
      : `${item.title} 余额 ${item.walletLabel}`;

  return (
    <button
      type="button"
      data-rail-quota-item={item.key}
      data-rail-quota-tone={item.tone}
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
          width={MULTI_RING_SIZE}
          height={MULTI_RING_SIZE}
          viewBox={`0 0 ${MULTI_RING_SIZE} ${MULTI_RING_SIZE}`}
          aria-hidden="true"
          className="-rotate-90"
        >
          <circle
            cx={MULTI_RING_SIZE / 2}
            cy={MULTI_RING_SIZE / 2}
            r={MULTI_RING_R}
            fill="none"
            stroke="currentColor"
            strokeWidth="2.1"
            className="text-l1/14"
          />
          {pct > 0 && (
            <circle
              cx={MULTI_RING_SIZE / 2}
              cy={MULTI_RING_SIZE / 2}
              r={MULTI_RING_R}
              fill="none"
              stroke="currentColor"
              strokeWidth="2.1"
              strokeLinecap={full ? undefined : "round"}
              strokeDasharray={full ? undefined : MULTI_RING_CIRC}
              strokeDashoffset={full ? undefined : dashOffset}
              className={`transition-[stroke-dashoffset] duration-300 ${multiRingStrokeClass(item.tone)}`}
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

/** 模式二（方案 A）：唯一一颗 20px / 2.1px 纯净空心哨兵环（无环心图标、无文字） */
function QuotaHollowRing({
  item,
  totalCount,
  active,
  onEnter,
  onLeave,
  onClick,
}: {
  item: RailQuotaItem;
  totalCount: number;
  active: boolean;
  onEnter: (el: HTMLButtonElement) => void;
  onLeave: () => void;
  onClick: (el: HTMLButtonElement) => void;
}) {
  const pct = Math.min(100, Math.max(0, item.remainPct));
  const full = pct >= 100;
  const ratio = pct <= 0 ? 0 : Math.max(0.05, pct / 100);
  const dashOffset = SINGLE_RING_CIRC * (1 - ratio);
  const baseLabel =
    item.kind === "plan"
      ? `${item.title} 用量剩余 ${item.remainPct}%`
      : `${item.title} 余额 ${item.walletLabel}`;
  const label = totalCount > 1 ? `${baseLabel}（共 ${totalCount} 项用量）` : baseLabel;

  return (
    <button
      type="button"
      data-rail-quota-item={item.key}
      data-rail-quota-tone={item.tone}
      data-rail-quota-hollow="1"
      aria-label={label}
      aria-haspopup="dialog"
      aria-expanded={active}
      onMouseEnter={(e) => onEnter(e.currentTarget)}
      onMouseLeave={onLeave}
      onClick={(e) => onClick(e.currentTarget)}
      className={`group/ring flex size-7 shrink-0 items-center justify-center rounded-lg outline-none transition-colors focus-visible:ring-2 focus-visible:ring-cta ${
        active ? "bg-hover" : "hover:bg-hover/80"
      }`}
    >
      <svg
        width={SINGLE_RING_SIZE}
        height={SINGLE_RING_SIZE}
        viewBox={`0 0 ${SINGLE_RING_SIZE} ${SINGLE_RING_SIZE}`}
        aria-hidden="true"
        className="-rotate-90"
      >
        <circle
          cx={SINGLE_RING_SIZE / 2}
          cy={SINGLE_RING_SIZE / 2}
          r={SINGLE_RING_R}
          fill="none"
          stroke="currentColor"
          strokeWidth="2.1"
          className="text-l1/14"
        />
        {pct > 0 && (
          <circle
            cx={SINGLE_RING_SIZE / 2}
            cy={SINGLE_RING_SIZE / 2}
            r={SINGLE_RING_R}
            fill="none"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap={full ? undefined : "round"}
            strokeDasharray={full ? undefined : SINGLE_RING_CIRC}
            strokeDashoffset={full ? undefined : dashOffset}
            className={`transition-[stroke-dashoffset,color] duration-300 ${singleRingStrokeClass(item.tone)}`}
          />
        )}
      </svg>
    </button>
  );
}

/** 单个用量项的完整明细主体（单家详情卡与多家总览手风琴展开行共用） */
function QuotaItemDetailBody({
  item,
  now,
  hideWallet,
  onPinPopover,
}: {
  item: RailQuotaItem;
  now: number;
  hideWallet: boolean;
  onPinPopover: () => void;
}) {
  if (item.kind === "plan") {
    const resetCardCount =
      item.row.resetCardsSupported && item.row.resetCards.ok
        ? item.row.resetCards.fiveHour +
          item.row.resetCards.weekly +
          item.row.resetCards.general
        : 0;
    return (
      <div className="space-y-3">
        {item.windows.map((w) => {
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
        {resetCardCount > 0 && item.remainPct <= 20 && (
          <div className="rounded-md bg-inset px-2 py-1 text-micro text-l3">
            还有 {resetCardCount} 张重置卡可用，可在用量页使用
          </div>
        )}
      </div>
    );
  }

  const walletDetail = walletPopoverDetail(item.row, now, hideWallet);
  return (
    <div className="space-y-3" onFocus={onPinPopover}>
      <div>
        <div className="flex items-baseline justify-between gap-2">
          <span className="truncate text-l2">
            {walletAmountCaption(item.row.source)}
          </span>
          <span
            className={`shrink-0 text-base font-semibold tabular-nums ${
              item.tone === "ok" ? "text-l1" : textToneClass(item.tone)
            }`}
          >
            {item.walletLabel}
          </span>
        </div>
        {(item.meter.mode === "budget" || item.meter.mode === "ratio") && (
          <>
            <QuotaTicks remainPct={item.meter.remainPct} tone={item.tone} />
            <div className="mt-1.5 flex items-baseline justify-between gap-2 text-micro tabular-nums">
              <span
                className={`shrink-0 font-medium ${
                  item.tone === "ok" ? "text-l2" : textToneClass(item.tone)
                }`}
              >
                剩余 {item.meter.remainPct}%
              </span>
              <span className="truncate text-l4">
                {item.meter.mode === "ratio"
                  ? item.walletTotalLabel
                    ? `总额 ${item.walletTotalLabel}`
                    : (walletDetail.spentLine ?? "")
                  : (walletDetail.spentLine ?? "")}
              </span>
            </div>
          </>
        )}
        {item.meter.mode === "balance" && (
          <div className="mt-1 flex items-baseline justify-between gap-2 text-micro">
            <span
              className={`shrink-0 font-medium ${
                item.tone === "ok" ? "text-ok-text" : textToneClass(item.tone)
              }`}
            >
              余额{item.meter.statusWord}
            </span>
            {walletDetail.spentLine && (
              <span className="truncate tabular-nums text-l4">
                {walletDetail.spentLine}
              </span>
            )}
          </div>
        )}
        {item.meter.mode === "ratio" &&
          !item.walletTotalLabel &&
          item.ringUsedPct != null && (
            <div className="mt-0.5 text-micro tabular-nums text-l4">
              已用{" "}
              {walletKeyAmountLine(
                false,
                item.row.used,
                item.row.total,
                item.row.currency,
                hideWallet,
              ) || `${item.ringUsedPct}%`}
            </div>
          )}
        {item.row.source === "wallet" && !item.row.unlimited && (
          <WalletBudgetInlineEditor
            budgetKey={item.budgetKey}
            currency={item.row.currency}
            budget={item.meter.budget}
          />
        )}
      </div>
      {walletDetail.key && (
        <div
          title={
            walletDetail.key.title
              ? `令牌：${walletDetail.key.title}`
              : undefined
          }
        >
          <div className="flex items-baseline justify-between gap-2">
            <span className="truncate text-l2">本密钥</span>
            <span
              className={`shrink-0 text-micro tabular-nums ${
                walletDetail.key.tone === "ok"
                  ? "text-l3"
                  : textToneClass(walletDetail.key.tone)
              }`}
            >
              {walletDetail.key.amount}
            </span>
          </div>
          {walletDetail.key.usedPct != null && (
            <QuotaTicks
              remainPct={100 - walletDetail.key.usedPct}
              tone={walletDetail.key.tone}
            />
          )}
        </div>
      )}
      {walletDetail.expiry && (
        <div className="rounded-md bg-inset px-2 py-1 text-micro text-caution-text">
          {walletDetail.expiry}，到站点续期
        </div>
      )}
    </div>
  );
}

/** 侧栏用量样式订阅（App 底栏布局、RailQuotaStrip 与设置页共用同一真源） */
export function useRailQuotaStyle(): RailQuotaStyle {
  return useSyncExternalStore(
    subscribeRailQuotaStyle,
    getRailQuotaStyleSnapshot,
    () => DEFAULT_RAIL_QUOTA_STYLE,
  );
}

/** 侧栏用量数据快照（供 App 侧栏底部判断是否合并单行及 RailQuotaStrip 共用） */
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
 * 侧栏底部用量展示（支持两种样式，在「设置 → 外观 → 侧栏用量圆环」或浮层顶栏一键切换）：
 * 1. multi（全部圆环 · 默认）：展开横排 / 图标态纵排展示各家舒展 28px / 2.1px 绿黄红进度环 + 原彩图标 + 下方紧凑读数；
 * 2. single（极简单环 · 方案 A）：无论几家永远只留 1 颗 20px / 2.1px 纯净空心哨兵环（健康中性灰，偏紧亮黄，耗尽亮红），
 *    悬停/点击 1 家时直接弹 40 格详情卡，多家时弹「各家用量总览」浮层（告急置顶、点击任一行原地展开明细）。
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
  inline?: boolean;
  itemsOverride?: { items: RailQuotaItem[]; hideWallet: boolean };
  anchorContainerRef?: React.RefObject<HTMLDivElement | null>;
  suppressPopover?: boolean;
  onOpenPopover?: () => void;
}) {
  const internal = useRailQuotaItems(!itemsOverride);
  const { items, hideWallet } = itemsOverride ?? internal;
  const styleMode = useRailQuotaStyle();

  const [popover, setPopover] = useState<{
    key: string | null;
    x: number;
    y: number;
    placement: "above" | "right";
    pinned: boolean;
  } | null>(null);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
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
    if (styleMode !== "multi") return;
    syncScrollEdge();
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => syncScrollEdge());
    ro.observe(el);
    return () => ro.disconnect();
  }, [syncScrollEdge, items.length, inline, collapsed, styleMode]);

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
    setPopover(null);
    setExpandedKey(null);
  }, [clearTimers]);

  useEffect(() => () => clearTimers(), [clearTimers]);

  useEffect(() => {
    if (suppressPopover) closePopover();
  }, [suppressPopover, closePopover]);

  const anchorFor = (el: HTMLElement): { x: number; y: number; placement: "above" | "right" } => {
    const rect = el.getBoundingClientRect();
    const anchorRect = (anchorContainerRef?.current ?? stripRef.current)?.getBoundingClientRect();
    if (!collapsed && anchorRect) {
      const maxLeft = Math.max(8, window.innerWidth - 304);
      return {
        x: Math.min(maxLeft, Math.max(8, anchorRect.left + (anchorContainerRef?.current ? 8 : 0))),
        y: anchorRect.top,
        placement: "above",
      };
    }
    const x = (anchorRect ? anchorRect.right : rect.right) + 6;
    const y = Math.min(window.innerHeight - 12, Math.max(240, rect.bottom + 8));
    return { x, y, placement: "right" };
  };

  const handleEnter = (key: string | null, el: HTMLButtonElement) => {
    if (suppressPopover) return;
    clearTimers();
    if (popover) {
      const pos = anchorFor(el);
      setPopover((cur) => (cur ? { key, ...pos, pinned: cur.pinned } : { key, ...pos, pinned: false }));
      return;
    }
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      const pos = anchorFor(el);
      setPopover({ key, ...pos, pinned: false });
    }, 110);
  };

  const handleLeave = () => {
    if (popover?.pinned) return;
    clearTimers();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setPopover(null);
      setExpandedKey(null);
    }, 160);
  };

  const handleClick = (key: string | null, el: HTMLButtonElement) => {
    clearTimers();
    if (popover && popover.key === key && popover.pinned) {
      closePopover();
      return;
    }
    onOpenPopover?.();
    const pos = anchorFor(el);
    setPopover({ key, ...pos, pinned: true });
  };

  useEffect(() => {
    if (!popover) return;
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
  }, [popover, closePopover]);

  const primaryItem = useMemo(() => pickPrimaryRailQuotaItem(items), [items]);
  const overviewItems = useMemo(() => sortRailQuotaItemsForOverview(items), [items]);
  const focusedSingleItem = useMemo(() => {
    if (!popover) return null;
    if (styleMode === "multi") {
      return popover.key ? items.find((it) => it.key === popover.key) ?? null : null;
    }
    return items.length === 1 ? primaryItem : null;
  }, [popover, styleMode, items, primaryItem]);

  const handleRefresh = useCallback(async () => {
    if (items.length === 0 || refreshing) return;
    setRefreshing(true);
    try {
      if (focusedSingleItem) {
        if (focusedSingleItem.kind === "plan") await fetchPlanQuota(true);
        else await fetchWalletBalance(true);
      } else {
        const tasks: Promise<unknown>[] = [];
        if (items.some((it) => it.kind === "plan")) tasks.push(fetchPlanQuota(true));
        if (items.some((it) => it.kind === "wallet")) tasks.push(fetchWalletBalance(true));
        await Promise.allSettled(tasks);
      }
    } finally {
      setRefreshing(false);
    }
  }, [items, refreshing, focusedSingleItem]);

  const toggleStyleMode = useCallback(() => {
    const next: RailQuotaStyle = styleMode === "multi" ? "single" : "multi";
    setRailQuotaStyle(next);
    closePopover();
  }, [styleMode, closePopover]);

  if (!primaryItem) return null;

  const now = Date.now();
  const scrollMask =
    styleMode === "multi"
      ? railQuotaScrollMask(scrollEdge.start, scrollEdge.end, collapsed ? "y" : "x")
      : undefined;

  const dangerCount = items.filter((it) => it.tone === "danger").length;
  const warnCount = items.filter((it) => it.tone === "warn").length;
  const alertSummary =
    dangerCount > 0
      ? `${dangerCount} 项告急`
      : warnCount > 0
        ? `${warnCount} 项偏紧`
        : null;

  const singleSubtitle = (() => {
    if (!focusedSingleItem) return "";
    const updated = walletUpdatedAgo(focusedSingleItem.row.queriedAt, now);
    const host =
      focusedSingleItem.kind === "wallet"
        ? walletPopoverDetail(focusedSingleItem.row, now, hideWallet).host
        : null;
    const showHost =
      Boolean(host) && !focusedSingleItem.title.toLowerCase().includes(host!.toLowerCase());
    return [showHost ? host : null, updated].filter(Boolean).join(" · ");
  })();

  const pinPopover = () =>
    setPopover((cur) => (cur && !cur.pinned ? { ...cur, pinned: true } : cur));

  const switchStyleBtn = (
    <button
      type="button"
      data-rail-quota-style-toggle="1"
      onClick={toggleStyleMode}
      title={styleMode === "multi" ? "切换为极简单环（方案 A）" : "切换为全部品牌圆环"}
      aria-label={styleMode === "multi" ? "切换为极简单环" : "切换为全部品牌圆环"}
      className="flex size-6 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
    >
      {styleMode === "multi" ? (
        <CircleDot size={12.5} strokeWidth={1.7} aria-hidden="true" />
      ) : (
        <LayoutGrid size={12.5} strokeWidth={1.7} aria-hidden="true" />
      )}
    </button>
  );

  const showOverviewDialog = Boolean(popover && styleMode === "single" && items.length > 1);
  const showSingleDialog = Boolean(popover && focusedSingleItem);

  return (
    <div
      ref={stripRef}
      data-rail-quota-strip
      data-rail-quota-style={styleMode}
      data-rail-quota-inline={inline ? "1" : undefined}
      className={
        collapsed
          ? "flex flex-col items-center pb-1"
          : styleMode === "single"
            ? inline
              ? "flex shrink-0 items-center"
              : "flex items-center justify-end pb-1"
            : inline
              ? "min-w-0 flex-1"
              : "pb-1"
      }
    >
      {styleMode === "single" ? (
        <QuotaHollowRing
          item={primaryItem}
          totalCount={items.length}
          active={Boolean(popover)}
          onEnter={(el) => handleEnter(null, el)}
          onLeave={handleLeave}
          onClick={(el) => handleClick(null, el)}
        />
      ) : (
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
              : "ccode-no-scrollbar flex items-center gap-1 overflow-x-auto"
          }
        >
          {items.map((item) => (
            <QuotaMultiRing
              key={item.key}
              item={item}
              compact={inline}
              active={popover?.key === item.key}
              onEnter={(el) => handleEnter(item.key, el)}
              onLeave={handleLeave}
              onClick={(el) => handleClick(item.key, el)}
            />
          ))}
        </div>
      )}

      {(showSingleDialog || showOverviewDialog) &&
        popover &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className={`fixed z-70 ${popover.placement === "above" ? "pb-2" : "pl-1.5"}`}
            style={{
              left: popover.x,
              top: popover.y,
              transform: "translateY(-100%)",
            }}
            onMouseEnter={clearTimers}
            onMouseLeave={handleLeave}
          >
            {showSingleDialog && focusedSingleItem ? (
              <div
                ref={panelRef}
                role="dialog"
                aria-label={`${focusedSingleItem.title}用量详情`}
                onClick={(e) => e.stopPropagation()}
                className="ccode-float-surface ccode-composer-popover w-[17rem] p-3.5 text-left text-xs"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-start gap-2">
                    <span className="mt-0.5 shrink-0">
                      <ProviderBadgeIcon item={focusedSingleItem} size={15} />
                    </span>
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium text-l1">
                        {focusedSingleItem.kind === "plan"
                          ? `${focusedSingleItem.title} 用量`
                          : focusedSingleItem.title}
                      </div>
                      {singleSubtitle && (
                        <div
                          className="mt-0.5 truncate text-micro text-l4"
                          title={
                            focusedSingleItem.kind === "wallet"
                              ? focusedSingleItem.row.origin
                              : undefined
                          }
                        >
                          {singleSubtitle}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    {focusedSingleItem.kind === "plan" && focusedSingleItem.level && (
                      <span className="mr-0.5 text-micro font-medium text-l3">
                        {focusedSingleItem.level}
                      </span>
                    )}
                    {switchStyleBtn}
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
                <div className="mt-3">
                  <QuotaItemDetailBody
                    item={focusedSingleItem}
                    now={now}
                    hideWallet={hideWallet}
                    onPinPopover={pinPopover}
                  />
                </div>
              </div>
            ) : (
              <div
                ref={panelRef}
                role="dialog"
                aria-label="各家用量总览"
                onClick={(e) => e.stopPropagation()}
                className="ccode-float-surface ccode-composer-popover w-[18.5rem] p-3 text-left text-xs"
              >
                <div className="flex items-center justify-between gap-2 px-0.5">
                  <div className="flex min-w-0 items-baseline gap-1.5">
                    <span className="text-sm font-medium text-l1">用量</span>
                    {alertSummary && (
                      <span
                        className={`text-micro font-medium ${
                          dangerCount > 0 ? "text-err-text" : "text-caution-text"
                        }`}
                      >
                        {alertSummary}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    {switchStyleBtn}
                    <button
                      type="button"
                      disabled={refreshing}
                      onClick={() => void handleRefresh()}
                      title="刷新全部用量"
                      aria-label="刷新全部用量"
                      className="flex size-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
                    >
                      <RefreshCw
                        aria-hidden="true"
                        className={`h-3 w-3 ${refreshing ? "animate-spin" : ""}`}
                      />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        closePopover();
                        useAppStore.getState().goEntry("stats");
                      }}
                      className="inline-flex h-6 items-center gap-0.5 rounded-md px-1.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
                    >
                      <span>全部</span>
                      <ChevronRight size={11} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                  </div>
                </div>

                <div className="mt-2 max-h-[24rem] space-y-1 overflow-y-auto">
                  {overviewItems.map((item) => {
                    const isOpen = expandedKey === item.key;
                    const barPct = item.remainPct > 0 ? Math.max(4, item.remainPct) : 0;
                    const subMeta =
                      item.kind === "plan"
                        ? [
                            planWindowLimitLabel(item.primary.window),
                            planResetClock(item.primary.resetsAt, now),
                          ]
                            .filter(Boolean)
                            .join(" · ")
                        : item.meter.mode === "balance"
                          ? `余额${item.meter.statusWord}`
                          : item.meter.mode === "unlimited"
                            ? "不限额"
                            : `剩余 ${item.meter.remainPct}%`;
                    return (
                      <div
                        key={item.key}
                        data-rail-quota-overview-row={item.key}
                        className={`rounded-lg transition-colors ${
                          isOpen ? "bg-l1/[0.04]" : "hover:bg-hover/70"
                        }`}
                      >
                        <button
                          type="button"
                          aria-expanded={isOpen}
                          onClick={() => {
                            pinPopover();
                            setExpandedKey((cur) => (cur === item.key ? null : item.key));
                          }}
                          className="flex w-full flex-col gap-1.5 px-2 py-2 text-left outline-none"
                        >
                          <div className="flex w-full items-center gap-2">
                            <ProviderBadgeIcon item={item} size={14} />
                            <span className="min-w-0 flex-1 truncate font-medium text-l1">
                              {item.title}
                            </span>
                            {item.kind === "plan" && item.level && (
                              <span className="shrink-0 text-micro text-l4">
                                {item.level}
                              </span>
                            )}
                            <span
                              className={`shrink-0 font-medium tabular-nums ${
                                item.tone === "ok" ? "text-l2" : textToneClass(item.tone)
                              }`}
                            >
                              {item.caption}
                            </span>
                            {isOpen ? (
                              <ChevronDown size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l4" />
                            ) : (
                              <ChevronRight size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l4" />
                            )}
                          </div>
                          {!isOpen && (
                            <div className="flex w-full items-center gap-2 pl-[22px]">
                              <span className="h-[3px] min-w-0 flex-1 overflow-hidden rounded-full bg-l1/10">
                                <span
                                  className={`block h-full rounded-full transition-[width] duration-300 ${overviewBarClass(item.tone)}`}
                                  style={{ width: `${barPct}%` }}
                                />
                              </span>
                              {subMeta && (
                                <span className="shrink-0 text-micro tabular-nums text-l4">
                                  {subMeta}
                                </span>
                              )}
                            </div>
                          )}
                        </button>
                        {isOpen && (
                          <div className="border-t border-hairline/60 px-2.5 pb-2.5 pt-2">
                            <QuotaItemDetailBody
                              item={item}
                              now={now}
                              hideWallet={hideWallet}
                              onPinPopover={pinPopover}
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
