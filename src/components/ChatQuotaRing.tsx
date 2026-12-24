import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { Eye, EyeOff, RefreshCw } from "lucide-react";
import { useAppStore } from "../store";
import type { PlanQuotaWindowDto, GatewayBalanceDto, PlanQuotaDto } from "../types";
import {
  profileQuotaKind,
  QUOTA_TICKS,
  quotaFilledTicks,
  resolveChatQuotaView,
  withPushedQuota,
  shortWindowTag,
  type ChatQuotaTone,
} from "../chat-quota";
import {
  getWalletBudgetsSnapshot,
  resolveWalletMeter,
  subscribeWalletBudgets,
  walletBudgetKey,
} from "../wallet-budget";
import WalletBudgetInlineEditor from "./WalletBudgetInlineEditor";
import type { ComposerMeterPreview } from "../composer-aura";
import { useMeterHoverRelease } from "./ComposerAura";
import {
  planCapsuleLabel,
  planLevelLabel,
  planProviderLabel,
  planRemainingQuotaPair,
  planResetClock,
  planResetRemain,
  planWindowLabel,
  planWindowLimitLabel,
} from "../plan-quota";
import {
  formatBalanceAmount,
  formatBalanceAmountMasked,
  walletAmountCaption,
  walletKeyAmountLine,
  walletPopoverDetail,
  walletUnlimitedLine,
  walletUpdatedAgo,
} from "../gateway-balance";
import AgentIcon from "./AgentIcon";
import VendorIcon from "./VendorIcon";
import { MicroRing } from "./ContextRing";
import { vendorForPlanProvider } from "../vendor-icon";

const PLAN_CACHE_KEY = "ccode.stats.planRowsCache";
const WALLET_CACHE_KEY = "ccode.stats.walletRowsCache";
const FRESH_TTL_MS = 120_000;
/** 底栏钱包只显示图标、不写金额（本机偏好，对所有钱包网关生效；订阅百分比不受影响） */
const WALLET_ICON_ONLY_KEY = "ccode.chat.walletIconOnly";
const WALLET_ICON_ONLY_EVENT = "ccode-wallet-icon-only";

function readWalletIconOnly(): boolean {
  try {
    return localStorage.getItem(WALLET_ICON_ONLY_KEY) === "1";
  } catch {
    return false;
  }
}

function writeWalletIconOnly(on: boolean) {
  try {
    if (on) localStorage.setItem(WALLET_ICON_ONLY_KEY, "1");
    else localStorage.removeItem(WALLET_ICON_ONLY_KEY);
  } catch {
    // 存不住就只在本次生效
  }
  // 多个聊天标签各有一颗芯片，一起切
  window.dispatchEvent(new window.CustomEvent(WALLET_ICON_ONLY_EVENT, { detail: on }));
}

let planInflight: Promise<PlanQuotaDto[]> | null = null;
let planFetchedAt = 0;
let walletInflight: Promise<GatewayBalanceDto[]> | null = null;
let walletFetchedAt = 0;

function readCachedPlans(): PlanQuotaDto[] {
  try {
    const raw = localStorage.getItem(PLAN_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((r): r is PlanQuotaDto => Boolean(r && typeof r === "object" && typeof r.gatewayId === "string"))
      .map((r) => ({ ...r, fromCache: true }));
  } catch {
    return [];
  }
}

function readCachedWallets(): GatewayBalanceDto[] {
  try {
    const raw = localStorage.getItem(WALLET_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((r): r is GatewayBalanceDto => Boolean(r && typeof r === "object" && typeof r.gatewayId === "string"))
      .map((r) => ({ ...r, fromCache: true }));
  } catch {
    return [];
  }
}

function writeCache(key: string, rows: unknown[]) {
  try {
    if (rows.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(rows));
  } catch {
    // 忽略本地配额异常
  }
}

export async function fetchPlanQuota(force: boolean): Promise<PlanQuotaDto[]> {
  if (!force && planInflight) return planInflight;
  const req = invoke<PlanQuotaDto[]>("plan_quota_overview", { force })
    .then((rows) => {
      planFetchedAt = Date.now();
      useAppStore.getState().setPlanQuotaRows(rows);
      writeCache(PLAN_CACHE_KEY, rows);
      return rows;
    })
    .finally(() => {
      if (planInflight === req) planInflight = null;
    });
  planInflight = req;
  return req;
}

export async function fetchWalletBalance(force: boolean): Promise<GatewayBalanceDto[]> {
  if (!force && walletInflight) return walletInflight;
  const req = invoke<GatewayBalanceDto[]>("gateway_balance_overview", { force })
    .then((rows) => {
      walletFetchedAt = Date.now();
      useAppStore.getState().setWalletBalanceRows(rows);
      writeCache(WALLET_CACHE_KEY, rows);
      return rows;
    })
    .finally(() => {
      if (walletInflight === req) walletInflight = null;
    });
  walletInflight = req;
  return req;
}

/** 先从本地缓存秒出，再按 2 分钟 TTL 后台静默拉取最新订阅额度（多处挂载共用去重） */
export function ensurePlanQuotaFresh(): void {
  if (useAppStore.getState().planQuotaRows.length === 0) {
    const cached = readCachedPlans();
    if (cached.length > 0) useAppStore.getState().setPlanQuotaRows(cached);
  }
  if (Date.now() - planFetchedAt > FRESH_TTL_MS) {
    void fetchPlanQuota(false).catch(() => {});
  }
}

/** 先从本地缓存秒出，再按 2 分钟 TTL 后台静默拉取最新网关余额（多处挂载共用去重） */
export function ensureWalletBalanceFresh(): void {
  if (useAppStore.getState().walletBalanceRows.length === 0) {
    const cached = readCachedWallets();
    if (cached.length > 0) useAppStore.getState().setWalletBalanceRows(cached);
  }
  if (Date.now() - walletFetchedAt > FRESH_TTL_MS) {
    void fetchWalletBalance(false).catch(() => {});
  }
}

function textToneClass(tone: ChatQuotaTone): string {
  if (tone === "danger") return "text-err-text";
  if (tone === "warn") return "text-warn-text";
  return "text-l3";
}

/** 浮层刻度条：正常档固定语义绿（2026-12-03 用户：有的主题强调色偏粉 / 橙，会和黄、红撞上），
 *  警示 / 危急换语义黄、红；底栏圆环平时仍是灰色 */
function barToneClass(tone: ChatQuotaTone): string {
  if (tone === "danger") return "bg-err-meter";
  if (tone === "warn") return "bg-warn-meter";
  return "bg-ok-meter";
}

/** 剩余量刻度条（2026-12-03 用户给参考图）：一排细竖格，按剩余比例从左点亮，暗格是已用掉的 */
export function QuotaTicks({ remainPct, tone }: { remainPct: number; tone: ChatQuotaTone }) {
  const lit = quotaFilledTicks(remainPct);
  return (
    <div aria-hidden="true" className="mt-1.5 flex h-2.5 gap-0.5">
      {Array.from({ length: QUOTA_TICKS }, (_, i) => (
        <span
          key={i}
          className={`h-full min-w-0 flex-1 rounded-[1px] ${i < lit ? barToneClass(tone) : "bg-l1/10"}`}
        />
      ))}
    </div>
  );
}

/**
 * 聊天底栏「订阅用量 / 网关余额」静默单环（与上下文圆环同形同色，2026-12-04 钱包也统一走细圆环）：
 * - 套餐写剩余：圆环与数字都是最紧窗口的剩余比例；平时灰，警示 / 危急才着色；
 * - 网关钱包与限额密钥统一画圆环 + 余额（2026-12-04 用户拍板）；
 * - 接入输入框刻度尺（传 onMeterPreview）时：悬停在输入框上方亮起实时光学刻度与读数，点一下再展开完整详情卡；
 * - 未接入输入框刻度尺时保留原悬停直出浮层；当前连接无套餐/钱包余量时自动隐藏，绝不占空位。
 */
export default function ChatQuotaRing({
  profileId,
  pushed,
  onMeterPreview,
  onMeterClear,
}: {
  profileId: string | null | undefined;
  /** 对话进行中 CLI 推来的额度：并进这条连接那一行，不用等下次查询 */
  pushed?: PlanQuotaWindowDto[];
  /** 悬停时向输入框上方的光学刻度尺汇报实时读数；传了它就改为「悬停显刻度、点击开详情卡」 */
  onMeterPreview?: (preview: ComposerMeterPreview) => void;
  /** 移开或点开详情卡时清掉输入框上方读数（immediate=true 立刻收起，false 短防抖平滑衔接相邻圆环） */
  onMeterClear?: (immediate?: boolean) => void;
}) {
  const profiles = useAppStore((s) => s.profiles);
  const gateways = useAppStore((s) => s.gateways);
  const planRows = useAppStore((s) => s.planQuotaRows);
  const walletRows = useAppStore((s) => s.walletBalanceRows);
  const walletBudgets = useSyncExternalStore(
    subscribeWalletBudgets,
    getWalletBudgetsSnapshot,
    getWalletBudgetsSnapshot,
  );

  const profile = useMemo(
    () => (profileId ? profiles.find((p) => p.id === profileId) ?? null : null),
    [profiles, profileId],
  );
  const expectedKind = useMemo(() => profileQuotaKind(profile, gateways), [profile, gateways]);

  // 首次进聊天未去过用量页时：先读 localStorage 快照秒出，再静默后台拉一次（带 2 分钟 TTL 防抖）
  useEffect(() => {
    if (!expectedKind) return;
    if (expectedKind === "plan") {
      if (useAppStore.getState().planQuotaRows.length === 0) {
        const cached = readCachedPlans();
        if (cached.length > 0) useAppStore.getState().setPlanQuotaRows(cached);
      }
      if (Date.now() - planFetchedAt > FRESH_TTL_MS) {
        void fetchPlanQuota(false).catch(() => {});
      }
    } else {
      if (useAppStore.getState().walletBalanceRows.length === 0) {
        const cached = readCachedWallets();
        if (cached.length > 0) useAppStore.getState().setWalletBalanceRows(cached);
      }
      if (Date.now() - walletFetchedAt > FRESH_TTL_MS) {
        void fetchWalletBalance(false).catch(() => {});
      }
    }
  }, [expectedKind]);

  // 每次推送只并一次：之后手动刷新到的数更新，不能再被旧推送盖回去
  const pushedKey = JSON.stringify(pushed ?? []);
  useEffect(() => {
    const rows = useAppStore.getState().planQuotaRows;
    const next = withPushedQuota(profile, rows, JSON.parse(pushedKey) as PlanQuotaWindowDto[]);
    if (next !== rows) useAppStore.getState().setPlanQuotaRows(next);
  }, [pushedKey, profile]);

  const view = useMemo(
    () => resolveChatQuotaView(profile, planRows, walletRows, gateways),
    [profile, planRows, walletRows, gateways],
  );

  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(false);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const [panel, setPanel] = useState<{ x: number; y: number } | null>(null);
  const [hovered, setHovered] = useState(false);
  const hoveredRef = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const [walletIconOnly, setWalletIconOnly] = useState(readWalletIconOnly);
  const meterMode = Boolean(onMeterPreview);
  const meterPreviewRef = useRef<ComposerMeterPreview | null>(null);
  const onMeterPreviewRef = useRef(onMeterPreview);
  onMeterPreviewRef.current = onMeterPreview;
  const onMeterClearRef = useRef(onMeterClear);
  onMeterClearRef.current = onMeterClear;
  useEffect(() => {
    const sync = (e: Event) => setWalletIconOnly(Boolean((e as CustomEvent<boolean>).detail));
    window.addEventListener(WALLET_ICON_ONLY_EVENT, sync);
    return () => window.removeEventListener(WALLET_ICON_ONLY_EVENT, sync);
  }, []);

  const anchor = (el: HTMLElement) => {
    const rect = el.getBoundingClientRect();
    return { x: Math.max(276, rect.right + 4), y: rect.top };
  };

  const clearHoverTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const openPanel = useCallback(
    (pin: boolean) => {
      clearHoverTimers();
      if (!btnRef.current) return;
      if (pin) pinnedRef.current = true;
      setPanel(anchor(btnRef.current));
    },
    [clearHoverTimers],
  );

  const closePanel = useCallback(() => {
    clearHoverTimers();
    pinnedRef.current = false;
    setPanel(null);
  }, [clearHoverTimers]);

  const handleTriggerEnter = useCallback(() => {
    hoveredRef.current = true;
    setHovered(true);
    if (meterMode) {
      if (!panel && meterPreviewRef.current) {
        onMeterPreviewRef.current?.(meterPreviewRef.current);
      }
      return;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (panel) return;
    if (openTimerRef.current !== null) window.clearTimeout(openTimerRef.current);
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      openPanel(false);
    }, 100);
  }, [meterMode, panel, openPanel]);

  const handleLeave = useCallback(() => {
    hoveredRef.current = false;
    setHovered(false);
    if (meterMode) {
      onMeterClearRef.current?.(false);
      return;
    }
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (pinnedRef.current) return;
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      closePanel();
    }, 180);
  }, [meterMode, closePanel]);

  useMeterHoverRelease(meterMode && hovered, btnRef, () => {
    // 已经移开过就不再收，免得把刚滑到的相邻圆环读数一起收掉
    if (hoveredRef.current) handleLeave();
  });

  const handlePanelEnter = useCallback(() => {
    if (meterMode) return;
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, [meterMode]);

  useEffect(
    () => () => {
      clearHoverTimers();
      if (hoveredRef.current) onMeterClearRef.current?.(true);
    },
    [clearHoverTimers],
  );

  useEffect(() => {
    if (!panel) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (panelRef.current?.contains(t) || btnRef.current?.contains(t)) return;
      closePanel();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closePanel();
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [panel, closePanel]);

  const handleRefresh = useCallback(async () => {
    if (!view || refreshing) return;
    setRefreshing(true);
    try {
      if (view.kind === "plan") await fetchPlanQuota(true);
      else await fetchWalletBalance(true);
    } catch {
      // 静默忽略，保留当前展示数据
    } finally {
      setRefreshing(false);
    }
  }, [view, refreshing]);

  const now = Date.now();
  const hideWallet =
    typeof localStorage !== "undefined" && localStorage.getItem("ccode.stats.hideQuota") === "1";

  const sameProviderCount =
    view && view.kind === "plan"
      ? planRows.filter((r) => r.provider === view.row.provider).length
      : 1;
  const hasProviderIcon =
    view &&
    view.kind === "plan" &&
    (view.row.provider === "agy" || Boolean(vendorForPlanProvider(view.row.provider)));
  const titleText = !view
    ? ""
    : view.kind === "plan"
      ? planCapsuleLabel(view.row, sameProviderCount, Boolean(hasProviderIcon))
      : view.row.gatewayName;
  const levelText = view && view.kind === "plan" ? planLevelLabel(view.row.planLevel) : null;

  const walletLabel =
    view && view.kind === "wallet"
      ? hideWallet
        ? formatBalanceAmountMasked(view.row.currency)
        : view.row.remaining != null
          ? formatBalanceAmount(view.row.remaining, view.row.currency)
          : view.row.total != null
            ? formatBalanceAmount(view.row.total, view.row.currency)
            : "不限"
      : "";

  const walletTotalLabel =
    view && view.kind === "wallet" && view.row.total != null && Number.isFinite(view.row.total)
      ? hideWallet
        ? formatBalanceAmountMasked(view.row.currency)
        : formatBalanceAmount(view.row.total, view.row.currency)
      : null;

  const walletDetail =
    view && view.kind === "wallet" ? walletPopoverDetail(view.row, now, hideWallet) : null;
  const updatedText = view ? walletUpdatedAgo(view.row.queriedAt, now) : null;
  const walletBKey = view && view.kind === "wallet" ? walletBudgetKey(view.row) : "";
  const walletMeter = useMemo(
    () =>
      view && view.kind === "wallet"
        ? resolveWalletMeter({
            row: view.row,
            budget: walletBudgets[walletBKey] ?? null,
            ringUsedPct: view.ringUsedPct,
            usedPct: view.usedPct,
          })
        : null,
    [view, walletBudgets, walletBKey],
  );
  const effectiveTone: ChatQuotaTone = !view
    ? "ok"
    : view.kind === "plan"
      ? view.tone
      : (walletMeter?.tone ?? view.tone);

  const meterPreview = useMemo<ComposerMeterPreview | null>(() => {
    if (!view) return null;
    if (view.kind === "plan") {
      const tag = shortWindowTag(view.primary.window);
      const winName = tag ? `${tag} 额度` : planWindowLabel(view.primary.window);
      const parts: string[] = [];
      const secondary = view.windows.find((w) => w.window !== view.primary.window);
      if (secondary) {
        const secLabel = secondary.shortTag ?? planWindowLabel(secondary.window);
        parts.push(`${secLabel} 剩 ${secondary.remainPct}%`);
      }
      const remPair = planRemainingQuotaPair(view.primary.used, view.primary.total);
      if (remPair) parts.push(`剩 ${remPair}`);
      const resetAt = planResetClock(view.primary.resetsAt, now);
      if (resetAt) parts.push(resetAt);
      return {
        kind: "plan",
        pct: view.remainPct,
        title: `${winName}剩余 ${view.remainPct}%`,
        detail: parts.join(" · ") || titleText,
        tone: view.tone,
      };
    }
    const labelHead = view.row.source === "token" ? "额度" : "余额";
    const meter = walletMeter!;
    if (meter.mode === "unlimited") {
      return {
        kind: "wallet",
        pct: 100,
        title: `${titleText} 额度不限`,
        detail: walletUnlimitedLine(view.row.used, view.row.currency, hideWallet),
        tone: meter.tone,
      };
    }
    const subParts: string[] = [];
    if (meter.mode === "budget") {
      subParts.push(`参考满额 ${formatBalanceAmount(meter.budget, view.row.currency)}`);
    } else if (meter.mode === "ratio" && walletTotalLabel) {
      subParts.push(`总额 ${walletTotalLabel}`);
    } else if (meter.mode === "balance") {
      subParts.push(`余额${meter.statusWord}`);
    }
    if (walletDetail?.key?.amount) {
      subParts.push(`本密钥 ${walletDetail.key.amount}`);
    } else if (walletDetail?.spentLine) {
      subParts.push(walletDetail.spentLine);
    } else if (view.row.used != null && Number.isFinite(view.row.used)) {
      const usedStr = hideWallet
        ? formatBalanceAmountMasked(view.row.currency)
        : formatBalanceAmount(view.row.used, view.row.currency);
      subParts.push(`已用 ${usedStr}`);
    } else if (updatedText) {
      subParts.push(updatedText);
    }
    if (meter.mode === "balance" && view.row.source === "wallet") {
      subParts.push("点击可设参考满额");
    }
    return {
      kind: "wallet",
      pct: meter.remainPct ?? 100,
      title:
        meter.remainPct != null
          ? `${titleText} ${labelHead} ${walletLabel}（剩余 ${meter.remainPct}%）`
          : `${titleText} ${labelHead} ${walletLabel}`,
      detail: subParts.join(" · "),
      tone: meter.tone,
    };
  }, [
    view,
    titleText,
    walletLabel,
    walletTotalLabel,
    walletDetail?.spentLine,
    walletDetail?.key?.amount,
    updatedText,
    hideWallet,
    walletMeter,
  ]);
  meterPreviewRef.current = meterPreview;

  // 悬停期间若后台刚刷新回新额度，同步推给输入框上方刻度尺
  useEffect(() => {
    // hovered 是渲染时的旧值：快速划过时鼠标可能已移开，再推一次会撤掉收起定时器、读数就一直挂着
    if (!meterMode || !hovered || !hoveredRef.current || panel || !meterPreview) return;
    onMeterPreviewRef.current?.(meterPreview);
  }, [meterMode, hovered, panel, meterPreview]);

  if (!view) return null;

  const isPlan = view.kind === "plan";
  const ariaLabel =
    view.kind === "plan"
      ? `${planProviderLabel(view.row.provider)} ${planWindowLabel(view.primary.window)}剩余 ${view.remainPct}%`
      : walletMeter?.mode === "unlimited"
        ? `${view.row.gatewayName} 钱包额度 不限`
        : walletMeter?.remainPct != null
          ? `${view.row.gatewayName} 钱包余额 ${walletLabel}（剩余 ${walletMeter.remainPct}%）`
          : `${view.row.gatewayName} 钱包余额 ${walletLabel}`;

  const resetCardCount =
    view.kind === "plan" && view.row.resetCardsSupported && view.row.resetCards.ok
      ? view.row.resetCards.fiveHour + view.row.resetCards.weekly + view.row.resetCards.general
      : 0;
  const walletRingPct = walletMeter?.remainPct ?? 100;
  const walletRingRatio = walletRingPct <= 0 ? 0 : Math.max(0.05, walletRingPct / 100);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`-ml-1 inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-cta ${textToneClass(effectiveTone)}`}
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={Boolean(panel)}
        onClick={() => {
          if (panel && (pinnedRef.current || meterMode)) {
            closePanel();
            return;
          }
          if (meterMode) onMeterClearRef.current?.(true);
          openPanel(true);
        }}
        onMouseEnter={handleTriggerEnter}
        onMouseLeave={handleLeave}
      >
        {view.kind === "plan" ? (
          <MicroRing ratio={view.remainPct / 100} />
        ) : (
          <MicroRing ratio={walletRingRatio} />
        )}
        {/* 用量数字前写最紧窗口（5h / 7d），与左边不带标签的上下文圆环区分；钱包隐藏金额时写淡色「余额」前缀 */}
        {view.kind === "plan" && shortWindowTag(view.primary.window) && (
          <span className="ccode-meta-num text-micro font-normal tabular-nums opacity-60">{shortWindowTag(view.primary.window)}</span>
        )}
        {view.kind === "wallet" && walletIconOnly && !view.row.unlimited && (
          <span className="ccode-meta-num text-micro font-normal opacity-60">余额</span>
        )}
        <span className="ccode-meta-num text-micro font-normal tabular-nums">
          {view.kind === "plan"
            ? `${view.remainPct}%`
            : walletIconOnly
              ? walletMeter?.mode === "unlimited"
                ? "不限"
                : walletMeter?.mode === "balance"
                  ? walletMeter.statusWord
                  : `${walletRingPct}%`
              : walletLabel}
        </span>
      </button>

      {/* 详情浮层（接入输入框刻度尺时点击展开；独立展示时保持悬停直出） */}
      {panel &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="fixed z-70 pb-1.5"
            style={{ left: panel.x, top: panel.y, transform: "translate(-100%, -100%)" }}
            onMouseEnter={meterMode ? undefined : handlePanelEnter}
            onMouseLeave={meterMode ? undefined : handleLeave}
          >
            <div
              ref={panelRef}
              role="dialog"
              aria-label="当前账号余量详情"
              onClick={(e) => e.stopPropagation()}
              className="ccode-float-surface ccode-composer-popover w-[17.5rem] p-3.5 text-left text-xs"
            >
              {/* 浮层顶栏（参考图式）：品牌图标 +「X 用量」、下一行更新时间；右侧套餐档位 + 刷新 */}
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 items-start gap-1.5">
                  {isPlan &&
                    (view.row.provider === "agy" ? (
                      <span className="mt-px shrink-0">
                        <AgentIcon agent="agy" label="Antigravity" size={14} />
                      </span>
                    ) : (
                      vendorForPlanProvider(view.row.provider) && (
                        <VendorIcon
                          vendor={vendorForPlanProvider(view.row.provider)}
                          name={planProviderLabel(view.row.provider)}
                          className="mt-px h-3.5 w-3.5 shrink-0"
                        />
                      )
                    ))}
                  <div className="min-w-0">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate font-medium text-l1">
                        {isPlan ? `${titleText} 用量` : titleText}
                      </span>
                    </div>
                    {/* 第二行淡字：先写更新时间；网关标题未含域名时再写域名，放不下就省略域名，不吃掉时间 */}
                    {(() => {
                      const showHost =
                        Boolean(walletDetail?.host) &&
                        !titleText.toLowerCase().includes(walletDetail!.host!.toLowerCase());
                      const sub = [updatedText, showHost ? walletDetail?.host : null]
                        .filter(Boolean)
                        .join(" · ");
                      return sub ? (
                        <div
                          className="mt-0.5 truncate text-micro text-l4"
                          title={view.kind === "wallet" ? view.row.origin : undefined}
                        >
                          {sub}
                        </div>
                      ) : null;
                    })()}
                  </div>
                </div>
                <div className="flex shrink-0 items-center">
                  {levelText && (
                    <span className="mr-1 text-micro font-medium text-l3">{levelText}</span>
                  )}
                  {!isPlan && (
                    <button
                      type="button"
                      onClick={() => {
                        const next = !walletIconOnly;
                        setWalletIconOnly(next);
                        writeWalletIconOnly(next);
                      }}
                      title={
                        walletIconOnly
                          ? "底栏显示余额数字"
                          : walletMeter?.mode === "balance"
                            ? "底栏隐藏金额（改显充裕状态）"
                            : "底栏隐藏金额（改显剩余百分比）"
                      }
                      aria-label={
                        walletIconOnly
                          ? "底栏显示余额数字"
                          : walletMeter?.mode === "balance"
                            ? "底栏隐藏金额（改显充裕状态）"
                            : "底栏隐藏金额（改显剩余百分比）"
                      }
                      aria-pressed={walletIconOnly}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
                    >
                      {walletIconOnly ? (
                        <EyeOff aria-hidden="true" className="h-3 w-3" />
                      ) : (
                        <Eye aria-hidden="true" className="h-3 w-3" />
                      )}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={refreshing}
                    onClick={() => void handleRefresh()}
                    title="立即刷新余量"
                    aria-label="立即刷新余量"
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
                  >
                    <RefreshCw
                      aria-hidden="true"
                      className={`h-3 w-3 ${refreshing ? "animate-spin" : ""}`}
                    />
                  </button>
                </div>
              </div>

              {/* 浮层主体：各窗「N 限额」+ 剩余刻度条 +「剩余 N% …… 重置时刻」（倒计时放悬停） 或 网关钱包余额 */}
              {isPlan ? (
                <div className="mt-3 space-y-3.5">
                  {view.windows.map((w) => {
                    const resetAt = planResetClock(w.resetsAt, now);
                    const remain = planResetRemain(w.resetsAt, now);
                    const remPair = planRemainingQuotaPair(w.used, w.total);
                    return (
                      <div key={w.window}>
                        {/* 积分 / 点数绝对值放标题行右侧：和下面的重置时刻挤一行会被截断 */}
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="truncate text-l2">{planWindowLimitLabel(w.window)}</span>
                          {remPair && (
                            <span className="shrink-0 text-micro tabular-nums text-l4">剩余 {remPair}</span>
                          )}
                        </div>
                        <QuotaTicks remainPct={w.remainPct} tone={w.tone} />
                        <div className="mt-1.5 flex items-baseline justify-between gap-2 tabular-nums">
                          <span
                            className={`font-medium ${w.tone === "ok" ? "text-l1" : textToneClass(w.tone)}`}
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
                  {resetCardCount > 0 && view.remainPct <= 20 && (
                    <div className="rounded-md bg-inset px-2 py-1 text-micro text-l3">
                      还有 {resetCardCount} 张重置卡可用，可在用量页使用
                    </div>
                  )}
                </div>
              ) : (
                <div
                  className="mt-3 space-y-3"
                  onFocus={() => {
                    pinnedRef.current = true;
                  }}
                >
                  {/* 主行：余额（或这把密钥的额度）；余额低才着色，平时不上色 */}
                  <div>
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="truncate text-l2">{walletAmountCaption(view.row.source)}</span>
                      <span
                        className={`shrink-0 text-base font-semibold tabular-nums ${
                          effectiveTone === "danger" ? "text-err-text" : "text-l1"
                        }`}
                      >
                        {walletLabel}
                      </span>
                    </div>
                    {(walletMeter?.mode === "budget" || walletMeter?.mode === "ratio") && (
                      <>
                        <QuotaTicks remainPct={walletMeter.remainPct} tone={effectiveTone} />
                        <div className="mt-1.5 flex items-baseline justify-between gap-2 text-micro tabular-nums">
                          <span
                            className={`shrink-0 font-medium ${effectiveTone === "ok" ? "text-l2" : textToneClass(effectiveTone)}`}
                          >
                            剩余 {walletMeter.remainPct}%
                          </span>
                          <span className="truncate text-l4">
                            {walletMeter.mode === "ratio"
                              ? walletTotalLabel
                                ? `总额 ${walletTotalLabel}`
                                : (walletDetail?.spentLine ?? "")
                              : (walletDetail?.spentLine ?? "")}
                          </span>
                        </div>
                      </>
                    )}
                    {walletMeter?.mode === "balance" && (
                      <div className="mt-1 flex items-baseline justify-between gap-2 text-micro">
                        <span
                          className={`shrink-0 font-medium ${
                            effectiveTone === "ok" ? "text-ok-text" : textToneClass(effectiveTone)
                          }`}
                        >
                          余额{walletMeter.statusWord}
                        </span>
                        {walletDetail?.spentLine && (
                          <span className="truncate tabular-nums text-l4">
                            {walletDetail.spentLine}
                          </span>
                        )}
                      </div>
                    )}
                    {walletMeter?.mode === "ratio" &&
                      !walletTotalLabel &&
                      view.ringUsedPct != null && (
                        <div className="mt-0.5 text-micro tabular-nums text-l4">
                          已用 {walletKeyAmountLine(false, view.row.used, view.row.total, view.row.currency, hideWallet) || `${view.ringUsedPct}%`}
                        </div>
                      )}
                    {view.row.source === "wallet" && !view.row.unlimited && (
                      <WalletBudgetInlineEditor
                        budgetKey={walletBKey}
                        currency={view.row.currency}
                        budget={walletMeter?.budget ?? null}
                      />
                    )}
                  </div>
                  {/* 账户钱包下再列这把推理密钥自己的额度（同一钱包可挂多把密钥，限额的会先用完） */}
                  {walletDetail?.key && (
                    <div title={walletDetail.key.title ? `令牌：${walletDetail.key.title}` : undefined}>
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="truncate text-l2">本密钥</span>
                        <span
                          className={`shrink-0 text-micro tabular-nums ${
                            walletDetail.key.tone === "ok" ? "text-l3" : textToneClass(walletDetail.key.tone)
                          }`}
                        >
                          {walletDetail.key.amount}
                        </span>
                      </div>
                      {walletDetail.key.usedPct != null && (
                        <QuotaTicks remainPct={100 - walletDetail.key.usedPct} tone={walletDetail.key.tone} />
                      )}
                    </div>
                  )}
                  {walletDetail?.expiry && (
                    <div className="rounded-md bg-inset px-2 py-1 text-micro text-caution-text">
                      {walletDetail.expiry}，到站点续期
                    </div>
                  )}
                </div>
              )}

            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
