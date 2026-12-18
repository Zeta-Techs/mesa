/**
 * 侧栏底部「各家用量圆环条」纯逻辑（2026-12-04）：
 * 把全站已查到的订阅套餐（Antigravity / Claude / Codex / 智谱 / Kimi / MiniMax / Grok）
 * 与预付钱包网关汇总为圆环清单，复用用量页的排序与隐藏偏好，供 RailQuotaStrip 渲染与 node --test 单测。
 */
import type {
  DetectResult,
  Gateway,
  GatewayBalanceDto,
  PlanQuotaDto,
  PlanQuotaWindowDto,
  Profile,
} from "./types.ts";
import {
  profileQuotaKind,
  quotaRemainPercent,
  shortWindowTag,
  type ChatQuotaTone,
  type ChatQuotaWindowItem,
} from "./chat-quota.ts";
import {
  applyQuotaDisplayPrefs,
  gatewayHasPlanQuota,
  planCapsuleLabel,
  planLevelLabel,
  planWindowsByTightness,
  quotaBarLevel,
  type QuotaDisplayPrefs,
} from "./plan-quota.ts";
import {
  formatBalanceAmount,
  formatBalanceAmountMasked,
  gatewayHasWallet,
  groupWalletAccounts,
  walletAccountTitle,
  walletUsedPercent,
} from "./gateway-balance.ts";
import { hasOfficialQuotaCard } from "./official-accounts.ts";
import { vendorForPlanProvider } from "./vendor-icon.ts";
import {
  resolveWalletMeter,
  walletBudgetKey,
  type WalletMeterState,
} from "./wallet-budget.ts";

const WINDOW_DISPLAY_RANK: Record<string, number> = {
  five_hour: 0,
  weekly: 1,
  agy_argon_weekly: 1,
  monthly: 2,
  credits: 3,
};

export type RailQuotaItem =
  | {
      kind: "plan";
      key: string;
      provider: string;
      title: string;
      level: string | null;
      remainPct: number;
      caption: string;
      tone: ChatQuotaTone;
      primary: PlanQuotaWindowDto;
      windows: ChatQuotaWindowItem[];
      row: PlanQuotaDto;
    }
  | {
      kind: "wallet";
      key: string;
      budgetKey: string;
      title: string;
      /** 圆环绘制比例：有真实上限或自设参考满额时为剩余百分比，纯余额模式为 100（整圈状态环） */
      remainPct: number;
      caption: string;
      walletLabel: string;
      walletTotalLabel: string | null;
      ringUsedPct: number | null;
      tone: ChatQuotaTone;
      meter: WalletMeterState;
      row: GatewayBalanceDto;
    };

function mapTone(level: "ok" | "warn" | "danger"): ChatQuotaTone {
  return level;
}

/** 仅按本地已配置的连接、网关与已装官方 CLI 判断是否需要静默拉取各家订阅额度 / 网关钱包 */
export function shouldFetchRailQuotas(
  profiles: readonly Profile[],
  gateways: readonly Gateway[],
  agents: readonly Pick<DetectResult, "id" | "binaryPath">[] = [],
): { plans: boolean; wallets: boolean } {
  let plans = false;
  let wallets = false;
  for (const a of agents) {
    if (a.binaryPath && hasOfficialQuotaCard(a.id)) {
      plans = true;
      break;
    }
  }
  for (const p of profiles) {
    const k = profileQuotaKind(p, gateways);
    if (k === "plan") plans = true;
    else if (k === "wallet") wallets = true;
    if (plans && wallets) return { plans, wallets };
  }
  for (const g of gateways) {
    if (!plans && gatewayHasPlanQuota(g)) plans = true;
    if (!wallets && gatewayHasWallet(g)) wallets = true;
    if (plans && wallets) break;
  }
  return { plans, wallets };
}

/** 侧栏圆环下方的紧凑金额：绝不出现「¥4,9...」截断（>=1000 用 k 缩写，>=10 取整，小额留 1 位小数） */
export function compactWalletCaption(amount: number, currency: string): string {
  const sym = currency === "CNY" ? "¥" : currency === "USD" ? "$" : "";
  const abs = Math.abs(amount);
  const sign = amount < 0 ? "-" : "";
  if (abs >= 10_000) return `${sign}${sym}${Math.round(abs / 1000)}k`;
  if (abs >= 1_000) return `${sign}${sym}${(abs / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  if (abs >= 10) return `${sign}${sym}${Math.round(abs)}`;
  return `${sign}${sym}${abs.toFixed(1).replace(/\.0$/, "")}`;
}

/** 汇总所有可展示的各家订阅圆环 + 网关钱包圆环（遵循用量页隐藏与排序偏好，自动合并同账户钱包、去重） */
export function buildRailQuotaItems(input: {
  planRows: readonly PlanQuotaDto[];
  walletRows: readonly GatewayBalanceDto[];
  planPrefs?: QuotaDisplayPrefs;
  walletPrefs?: QuotaDisplayPrefs;
  walletBudgets?: Readonly<Record<string, number>>;
  hideWallet?: boolean;
}): RailQuotaItem[] {
  const validPlans = input.planRows.filter((r) => r.ok && r.windows.length > 0);
  const orderedPlans = input.planPrefs
    ? applyQuotaDisplayPrefs(validPlans, (r) => r.gatewayId, input.planPrefs)
    : validPlans;

  const providerCounts = new Map<string, number>();
  for (const r of orderedPlans) {
    providerCounts.set(r.provider, (providerCounts.get(r.provider) ?? 0) + 1);
  }

  const planGatewayIds = new Set<string>();
  const items: RailQuotaItem[] = [];

  for (const row of orderedPlans) {
    planGatewayIds.add(row.gatewayId);
    const byTightness = planWindowsByTightness(row.windows);
    const primary = byTightness[0];
    if (!primary) continue;
    const windows: ChatQuotaWindowItem[] = [...row.windows]
      .sort((a, b) => (WINDOW_DISPLAY_RANK[a.window] ?? 9) - (WINDOW_DISPLAY_RANK[b.window] ?? 9))
      .map((w) => ({
        window: w.window,
        shortTag: shortWindowTag(w.window),
        remainPct: quotaRemainPercent(w.usedPercent),
        usedPercent: Math.min(100, Math.max(0, Math.round(w.usedPercent))),
        resetsAt: w.resetsAt,
        used: w.used,
        total: w.total,
        tone: mapTone(quotaBarLevel(w.usedPercent)),
      }));
    const remainPct = quotaRemainPercent(primary.usedPercent);
    const sameProviderCount = providerCounts.get(row.provider) ?? 1;
    const hasIcon = row.provider === "agy" || Boolean(vendorForPlanProvider(row.provider));
    items.push({
      kind: "plan",
      key: `plan:${row.gatewayId}`,
      provider: row.provider,
      title: planCapsuleLabel(row, sameProviderCount, hasIcon),
      level: planLevelLabel(row.planLevel),
      remainPct,
      caption: `${remainPct}%`,
      tone: mapTone(quotaBarLevel(primary.usedPercent)),
      primary,
      windows,
      row,
    });
  }

  const validWallets = input.walletRows.filter(
    (r) => r.ok && !planGatewayIds.has(r.gatewayId),
  );
  const walletGroups = groupWalletAccounts(validWallets);
  const orderedGroups = input.walletPrefs
    ? applyQuotaDisplayPrefs(
        walletGroups,
        (g) => g.head.gatewayId,
        input.walletPrefs,
      )
    : walletGroups;

  const originCounts = new Map<string, number>();
  for (const g of orderedGroups) {
    originCounts.set(g.origin, (originCounts.get(g.origin) ?? 0) + 1);
  }

  const hideWallet = Boolean(input.hideWallet);
  for (const g of orderedGroups) {
    const row = g.head;
    const bKey = walletBudgetKey(row);
    const usedPct = walletUsedPercent(row.used, row.total);
    const ringUsedPct =
      row.source !== "wallet" && !row.unlimited && usedPct != null ? Math.round(usedPct) : null;
    const meter = resolveWalletMeter({
      row,
      budget: input.walletBudgets?.[bKey] ?? null,
      ringUsedPct,
      usedPct,
    });
    const walletLabel = hideWallet
      ? formatBalanceAmountMasked(row.currency)
      : row.remaining != null
        ? formatBalanceAmount(row.remaining, row.currency)
        : row.total != null
          ? formatBalanceAmount(row.total, row.currency)
          : "不限";
    const walletTotalLabel =
      row.total != null && Number.isFinite(row.total)
        ? hideWallet
          ? formatBalanceAmountMasked(row.currency)
          : formatBalanceAmount(row.total, row.currency)
        : null;
    const disambiguate = (originCounts.get(g.origin) ?? 0) > 1;
    const title = walletAccountTitle(g, disambiguate);
    // 圆环下短标签：
    // - 不限额 →「不限」；
    // - 单把限额密钥或用户自设了参考满额 →「N%」（与旁边订阅套餐口径一致）；
    // - 默认预付账户钱包 → 紧凑余额（如 ¥4.9k / $32），隐藏金额时写三色状态词（充裕 / 偏低 / 告急）
    const caption =
      meter.mode === "unlimited"
        ? "不限"
        : meter.mode === "ratio" || meter.mode === "budget"
          ? `${meter.remainPct}%`
          : hideWallet
            ? meter.statusWord
            : row.remaining != null
              ? compactWalletCaption(row.remaining, row.currency)
              : walletLabel;
    items.push({
      kind: "wallet",
      key: `wallet:${g.key}:${g.account ?? ""}`,
      budgetKey: bKey,
      title,
      remainPct: meter.remainPct ?? 100,
      caption,
      walletLabel,
      walletTotalLabel,
      ringUsedPct,
      tone: meter.tone,
      meter,
      row,
    });
  }

  return items;
}

const RAIL_QUOTA_STYLE_KEY = "ccode.railQuotaStyle";

export type RailQuotaStyle = "multi" | "single";

export const DEFAULT_RAIL_QUOTA_STYLE: RailQuotaStyle = "multi";

export function normalizeRailQuotaStyle(raw: unknown): RailQuotaStyle {
  return raw === "single" ? "single" : "multi";
}

const styleListeners = new Set<() => void>();
let cachedStyleRaw: string | null | undefined;
let cachedStyleVal: RailQuotaStyle = DEFAULT_RAIL_QUOTA_STYLE;

export function getRailQuotaStyleSnapshot(): RailQuotaStyle {
  if (typeof localStorage === "undefined") return DEFAULT_RAIL_QUOTA_STYLE;
  try {
    const raw = localStorage.getItem(RAIL_QUOTA_STYLE_KEY);
    if (raw === cachedStyleRaw) return cachedStyleVal;
    cachedStyleRaw = raw;
    cachedStyleVal = normalizeRailQuotaStyle(raw);
    return cachedStyleVal;
  } catch {
    return DEFAULT_RAIL_QUOTA_STYLE;
  }
}

export function setRailQuotaStyle(next: RailQuotaStyle): void {
  const normalized = normalizeRailQuotaStyle(next);
  cachedStyleRaw = normalized;
  cachedStyleVal = normalized;
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(RAIL_QUOTA_STYLE_KEY, normalized);
    } catch {
      /* 存储受限时退回内存态 */
    }
  }
  for (const fn of styleListeners) fn();
}

export function subscribeRailQuotaStyle(listener: () => void): () => void {
  styleListeners.add(listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === RAIL_QUOTA_STYLE_KEY) {
      cachedStyleRaw = undefined;
      listener();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    styleListeners.delete(listener);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

/**
 * 全部圆环模式溢出时的柔和边缘渐隐遮罩：
 * - 不溢出返回 undefined，保持左右边缘利落；
 * - 溢出按剩余方向渐隐 16px，暗示可继续横滑/纵滑。
 */
export function railQuotaScrollMask(
  canScrollStart: boolean,
  canScrollEnd: boolean,
  axis: "x" | "y" = "x",
): string | undefined {
  if (!canScrollStart && !canScrollEnd) return undefined;
  const dir = axis === "x" ? "to right" : "to bottom";
  const fade = "16px";
  if (canScrollStart && canScrollEnd) {
    return `linear-gradient(${dir}, transparent, black ${fade}, black calc(100% - ${fade}), transparent)`;
  }
  if (canScrollEnd) {
    return `linear-gradient(${dir}, black, black calc(100% - ${fade}), transparent)`;
  }
  return `linear-gradient(${dir}, transparent, black ${fade}, black)`;
}

const TONE_URGENCY: Record<ChatQuotaTone, number> = {
  danger: 0,
  warn: 1,
  ok: 2,
};

/**
 * 侧栏单环哨兵选主规则：
 * - 有任意一家告急/偏紧时优先展示最紧迫的一家（danger > warn，同级按剩余比例更低优先）；
 * - 全部健康时按用量页既定排序取首位，保持底栏稳定不乱跳。
 */
export function pickPrimaryRailQuotaItem(
  items: readonly RailQuotaItem[],
): RailQuotaItem | null {
  if (items.length === 0) return null;
  let best = items[0];
  let bestRank = TONE_URGENCY[best.tone];
  for (let i = 1; i < items.length; i += 1) {
    const cur = items[i];
    const rank = TONE_URGENCY[cur.tone];
    if (
      rank < bestRank ||
      (rank === bestRank && rank < TONE_URGENCY.ok && cur.remainPct < best.remainPct)
    ) {
      best = cur;
      bestRank = rank;
    }
  }
  return best;
}

/**
 * 多厂商总览浮层排序：告急（danger）→ 偏紧（warn）置顶且按剩余比例升序；
 * 健康项（ok）保留用量页用户既定顺序。
 */
export function sortRailQuotaItemsForOverview(
  items: readonly RailQuotaItem[],
): RailQuotaItem[] {
  return items
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      const ra = TONE_URGENCY[a.item.tone];
      const rb = TONE_URGENCY[b.item.tone];
      if (ra !== rb) return ra - rb;
      if (ra < TONE_URGENCY.ok && a.item.remainPct !== b.item.remainPct) {
        return a.item.remainPct - b.item.remainPct;
      }
      return a.idx - b.idx;
    })
    .map((entry) => entry.item);
}
