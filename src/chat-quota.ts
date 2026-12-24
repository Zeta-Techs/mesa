// 聊天底栏「订阅余量 / 网关余额」微环纯逻辑：
// 从当前会话绑定的 Profile 匹配对应的订阅套餐或网关钱包行，排序出同厂可快速切换的备选号。
import type { Gateway, GatewayBalanceDto, PlanQuotaDto, PlanQuotaWindowDto, Profile } from "./types.ts";
import { findPlanRowForProfile, hasOfficialQuotaCard } from "./official-accounts.ts";
import {
  gatewayHasPlanQuota,
  planWindowsByTightness,
  quotaBarLevel,
} from "./plan-quota.ts";
import { gatewayHasWallet, walletUsedPercent } from "./gateway-balance.ts";
import { endpointHost } from "./gateway-option.ts";

export type ChatQuotaTone = "ok" | "warn" | "danger";

export interface ChatQuotaWindowItem {
  window: string;
  /** 底栏短标签（5h / 7d / 30d）；没有固定时长的窗口为 null */
  shortTag: string | null;
  remainPct: number;
  usedPercent: number;
  resetsAt: number | null;
  used: number | null;
  total: number | null;
  tone: ChatQuotaTone;
}

export type ChatQuotaView =
  | {
      kind: "plan";
      row: PlanQuotaDto;
      /** 最紧的窗口（用于判定整体告警档与重置卡提示） */
      primary: PlanQuotaWindowDto;
      /** 固定自然顺序排列的窗口列表（5 小时优先，其次本周，方便底栏同时展示且位置稳定） */
      windows: ChatQuotaWindowItem[];
      /** 最紧窗口的剩余百分比（0-100） */
      remainPct: number;
      /** 最紧窗口的已用百分比（0-100 整数）；底栏圆环与数字写的是 remainPct（2026-12-03 改回剩余口径） */
      usedPct: number;
      tone: ChatQuotaTone;
    }
  | {
      kind: "wallet";
      row: GatewayBalanceDto;
      usedPct: number | null;
      /** 剩余比例（0-100） */
      remainPct: number | null;
      /**
       * 底栏圆环画的已用比例：只有真上限（密钥额度、非不限）才有；
       * 账户钱包的 total = 剩余 + 历史累计花费，不是上限，画成比例会误导，返回 null（底栏只写余额，不画环）
       */
      ringUsedPct: number | null;
      tone: ChatQuotaTone;
    };

/** 浮层刻度条的格数（参考图式一排细竖格） */
export const QUOTA_TICKS = 40;

/** 剩余百分比对应点亮几格：向下取整（99% 留最后一格暗，看得出不是满的），
 *  但只要还有剩余就至少亮一格，0% 才全暗 */
export function quotaFilledTicks(pct: number, ticks: number = QUOTA_TICKS): number {
  if (!Number.isFinite(pct) || pct <= 0) return 0;
  const p = Math.min(100, pct);
  return Math.max(1, Math.min(ticks, Math.floor((p / 100) * ticks)));
}

/** 将已用百分比换算为 0-100 的整数剩余百分比 */
export function quotaRemainPercent(usedPercent: number): number {
  return Math.min(100, Math.max(0, Math.round(100 - usedPercent)));
}

/**
 * 聊天底栏钱包微环与输入框上方刻度尺的剩余百分比（0–100，2026-12-04 用户拍板：钱包与上下文/订阅统一用圆环）：
 * 1. 限额密钥：取真剩余比例（100 - ringUsedPct）；
 * 2. 不限额：满环 100%；
 * 3. 账户钱包有总量时：与用量页余额条保持同一剩余比例口径（有余量至少亮 1%）；
 * 4. 仅返回绝对余额、无总量时：按币种舒适基准换算为 0–100 视觉水位（USD=$50、CNY=¥2000），余额为正至少亮 3%。
 */
export function walletRingRemainPct(
  view: Extract<ChatQuotaView, { kind: "wallet" }>,
): number {
  if (view.ringUsedPct != null) {
    return Math.min(100, Math.max(0, 100 - view.ringUsedPct));
  }
  if (view.row.unlimited) return 100;
  if (view.remainPct != null && Number.isFinite(view.remainPct)) {
    if (view.remainPct <= 0) return 0;
    return Math.min(100, Math.max(1, Math.round(view.remainPct)));
  }
  if (view.row.remaining != null && Number.isFinite(view.row.remaining)) {
    if (view.row.remaining <= 0) return 0;
    const refCap =
      view.row.currency === "CNY"
        ? 2000
        : view.row.currency === "TOKENS"
          ? 1_000_000
          : 50;
    return Math.min(100, Math.max(3, Math.round((view.row.remaining / refCap) * 100)));
  }
  return 100;
}

const WINDOW_DISPLAY_RANK: Record<string, number> = {
  five_hour: 0,
  weekly: 1,
  agy_argon_weekly: 1,
  monthly: 2,
  credits: 3,
};

/** 底栏用量数字前的窗口标签：统一写成「数字 + 单位」（5h / 7d / 30d），不用「周」「月」汉字——和 5h 并排时字形突兀（2026-11-25 用户） */
export function shortWindowTag(window: string): string | null {
  if (window === "five_hour") return "5h";
  if (window === "weekly" || window === "agy_argon_weekly") return "7d";
  if (window === "monthly") return "30d";
  return null;
}

function gatewayHosts(gw: Gateway): string[] {
  const urls = [
    gw.slots?.anthropic,
    gw.slots?.openai,
    gw.slots?.responses,
    gw.slots?.gemini,
    gw.slots?.cursor,
  ];
  const hosts = new Set<string>();
  for (const u of urls) {
    if (!u) continue;
    const h = endpointHost(u).trim().toLowerCase();
    if (h) hosts.add(h);
  }
  return [...hosts];
}

function findWalletRowForProfile(
  profile: Profile,
  walletRows: readonly GatewayBalanceDto[],
  gateways: readonly Gateway[],
): GatewayBalanceDto | null {
  if (!profile.gatewayId) return null;
  const direct = walletRows.find((r) => r.gatewayId === profile.gatewayId && r.ok) ?? null;
  if (direct && direct.source === "wallet") return direct;

  // New API 一般按站点钱包计费而非单 Key 限额：若当前网关行是 token 视图或缺失，优先回落到同站点的钱包行
  if (direct?.origin) {
    const sameOriginWallet = walletRows.find(
      (r) => r.ok && r.source === "wallet" && r.origin === direct.origin,
    );
    if (sameOriginWallet) return sameOriginWallet;
  }

  const gw = gateways.find((g) => g.id === profile.gatewayId);
  if (gw) {
    const hosts = gatewayHosts(gw);
    if (hosts.length > 0) {
      const hostSet = new Set(hosts);
      const byHostWallet = walletRows.find(
        (r) => r.ok && r.source === "wallet" && hostSet.has(endpointHost(r.origin).trim().toLowerCase()),
      );
      if (byHostWallet) return byHostWallet;
    }
  }
  return direct;
}

/** 仅依据本地配置判断这条连接是否「可能有」订阅余量或网关余额，用于决定是否需要后台静默拉取 */
export function profileQuotaKind(
  profile: Profile | null | undefined,
  gateways: readonly Gateway[],
): "plan" | "wallet" | null {
  if (!profile) return null;
  if (profile.accountType === "official" && hasOfficialQuotaCard(profile.agent)) {
    return "plan";
  }
  if (!profile.gatewayId) return null;
  const gw = gateways.find((g) => g.id === profile.gatewayId);
  if (!gw) return null;
  if (gatewayHasPlanQuota(gw)) return "plan";
  if (gatewayHasWallet(gw)) return "wallet";
  return null;
}

/** 把对话里推来的额度并进这条连接那一行；没有变化时返回原数组 */
export function withPushedQuota(
  profile: Profile | null | undefined,
  planRows: PlanQuotaDto[],
  pushed: readonly PlanQuotaWindowDto[] | null | undefined,
): PlanQuotaDto[] {
  const row = profile && pushed?.length ? findPlanRowForProfile(profile, planRows) : null;
  if (!row?.ok) return planRows;
  let changed = false;
  const windows = row.windows.map((w) => {
    const next = pushed!.find((p) => p.window === w.window);
    if (!next || (next.usedPercent === w.usedPercent && (next.resetsAt ?? w.resetsAt) === w.resetsAt)) return w;
    changed = true;
    return { ...w, usedPercent: next.usedPercent, resetsAt: next.resetsAt ?? w.resetsAt };
  });
  return changed ? planRows.map((r) => (r === row ? { ...row, windows } : r)) : planRows;
}

/** 为聊天底栏微环解析当前 Profile 对应的订阅余量或网关钱包余额；无有效数据时返回 null（不占空位） */
export function resolveChatQuotaView(
  profile: Profile | null | undefined,
  planRows: readonly PlanQuotaDto[],
  walletRows: readonly GatewayBalanceDto[],
  gateways: readonly Gateway[] = [],
): ChatQuotaView | null {
  if (!profile) return null;
  const planRow = findPlanRowForProfile(profile, planRows);
  if (planRow && planRow.ok && planRow.windows.length > 0) {
    const byTightness = planWindowsByTightness(planRow.windows);
    const primary = byTightness[0];
    const naturalWindows: ChatQuotaWindowItem[] = [...planRow.windows]
      .sort((a, b) => (WINDOW_DISPLAY_RANK[a.window] ?? 9) - (WINDOW_DISPLAY_RANK[b.window] ?? 9))
      .map((w) => ({
        window: w.window,
        shortTag: shortWindowTag(w.window),
        remainPct: quotaRemainPercent(w.usedPercent),
        usedPercent: w.usedPercent,
        resetsAt: w.resetsAt,
        used: w.used,
        total: w.total,
        tone: quotaBarLevel(w.usedPercent),
      }));
    return {
      kind: "plan",
      row: planRow,
      primary,
      windows: naturalWindows,
      remainPct: quotaRemainPercent(primary.usedPercent),
      usedPct: 100 - quotaRemainPercent(primary.usedPercent),
      tone: quotaBarLevel(primary.usedPercent),
    };
  }
  const walletRow = findWalletRowForProfile(profile, walletRows, gateways);
  if (walletRow) {
    const usedPct = walletUsedPercent(walletRow.used, walletRow.total);
    const remainPct = usedPct == null ? null : Math.min(100, Math.max(0, 100 - usedPct));
    // 钱包余额按绝对余量防误报：累计充值很高时剩几千元不应因历史占比 >90% 标红
    const lowBalance =
      walletRow.remaining != null &&
      Number.isFinite(walletRow.remaining) &&
      (walletRow.currency === "USD" ? walletRow.remaining < 10 : walletRow.remaining < 50);
    const criticalBalance =
      walletRow.remaining != null &&
      Number.isFinite(walletRow.remaining) &&
      (walletRow.currency === "USD" ? walletRow.remaining < 2 : walletRow.remaining < 10);
    const tone: ChatQuotaTone =
      criticalBalance || (usedPct != null && usedPct >= 95 && walletRow.remaining == null)
        ? "danger"
        : lowBalance || (usedPct != null && usedPct >= 90 && walletRow.remaining == null)
          ? "warn"
          : "ok";
    const ringUsedPct =
      walletRow.source !== "wallet" && !walletRow.unlimited && usedPct != null ? Math.round(usedPct) : null;
    return {
      kind: "wallet",
      row: walletRow,
      usedPct,
      remainPct,
      ringUsedPct,
      tone,
    };
  }
  return null;
}
