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
  walletRingRemainPct,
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
      title: string;
      remainPct: number;
      caption: string;
      walletLabel: string;
      walletTotalLabel: string | null;
      ringUsedPct: number | null;
      tone: ChatQuotaTone;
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
    const usedPct = walletUsedPercent(row.used, row.total);
    const remainPctRaw = usedPct == null ? null : Math.min(100, Math.max(0, 100 - usedPct));
    const lowBalance =
      row.remaining != null &&
      Number.isFinite(row.remaining) &&
      (row.currency === "USD" ? row.remaining < 10 : row.remaining < 50);
    const criticalBalance =
      row.remaining != null &&
      Number.isFinite(row.remaining) &&
      (row.currency === "USD" ? row.remaining < 2 : row.remaining < 10);
    const tone: ChatQuotaTone = row.unlimited
      ? "ok"
      : criticalBalance || (usedPct != null && usedPct >= 95 && row.remaining == null)
        ? "danger"
        : lowBalance || (usedPct != null && usedPct >= 90 && row.remaining == null)
          ? "warn"
          : "ok";
    const ringUsedPct =
      row.source !== "wallet" && !row.unlimited && usedPct != null ? Math.round(usedPct) : null;
    // 预付账户钱包的 total 是「历史累计充值 + 余额」而非固定上限：
    // 若直接拿 remaining/total 画环，累计花过几万还剩 ¥4,900 会只亮 8% 的细条造成误解；
    // 账户钱包改为仅按当前剩余余额的舒适水位画环（CNY ¥2000 / USD $50 即满绿），限额密钥才按真实占比画环。
    const walletPct = walletRingRemainPct({
      kind: "wallet",
      row,
      usedPct,
      remainPct: row.source === "wallet" ? null : remainPctRaw,
      ringUsedPct,
      tone,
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
    // 圆环下短标签：限额密钥或隐藏金额写「64%」；无上限写「不限」；预付账户钱包写紧凑余额（如 ¥4.9k / $32），绝不省略号截断
    const caption = row.unlimited
      ? "不限"
      : hideWallet || ringUsedPct != null
        ? `${walletPct}%`
        : row.remaining != null
          ? compactWalletCaption(row.remaining, row.currency)
          : walletLabel;
    items.push({
      kind: "wallet",
      key: `wallet:${g.key}:${g.account ?? ""}`,
      title,
      remainPct: walletPct,
      caption,
      walletLabel,
      walletTotalLabel,
      ringUsedPct,
      tone,
      row,
    });
  }

  return items;
}
