/**
 * 预付钱包「自设参考满额」纯逻辑与本地同步快照（2026-12-04 方案 A）：
 * - 默认不给预付账户钱包编造假百分比：只看真实余额与三色充裕状态（充裕 / 偏低 / 告急）；
 * - 用户可按站点账户自设一个「参考满额」（如 ¥5000 / $100），设了之后全站统一按「余额 ÷ 参考满额」
 *   画圆环、刻度条与百分比（≤20% 变黄、≤5% 变红），清空则随时退回纯余额模式；
 * - 单把有限额的密钥（source !== "wallet"）本身有真实上限，始终按真实剩余比例显示。
 */
import type { GatewayBalanceDto } from "./types.ts";
import type { ChatQuotaTone } from "./chat-quota.ts";
import { walletOriginKey } from "./gateway-balance.ts";
import { quotaBarLevel } from "./plan-quota.ts";

export const WALLET_BUDGETS_KEY = "ccode.wallet.budgets";

export type WalletStatusWord = "充裕" | "偏低" | "告急";

export type WalletMeterState =
  | { mode: "unlimited"; remainPct: 100; tone: "ok"; budget: null }
  | { mode: "ratio"; remainPct: number; tone: ChatQuotaTone; budget: null }
  | { mode: "budget"; remainPct: number; tone: ChatQuotaTone; budget: number }
  | {
      mode: "balance";
      remainPct: null;
      tone: ChatQuotaTone;
      budget: null;
      statusWord: WalletStatusWord;
    };

/** 同站同账户共享一份参考满额，同站不同账户分开记 */
export function walletBudgetKey(row: {
  origin: string;
  account?: string | null;
}): string {
  const origin = walletOriginKey(row.origin);
  const acc = (row.account ?? "").trim().toLowerCase();
  return `${origin}|${acc}`;
}

/** 解析用户输入的参考满额：去掉币种符号、逗号与空白；空串或非正数返回 null（表示清空退回纯余额） */
export function parseWalletBudgetInput(raw: string): number | null {
  const cleaned = raw.trim().replace(/^[¥$￥\s]+/, "").replace(/,/g, "");
  if (!cleaned) return null;
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100) / 100;
}

export function normalizeWalletBudgets(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) {
      out[k] = Math.round(v * 100) / 100;
    }
  }
  return out;
}

export function walletStatusWord(tone: ChatQuotaTone): WalletStatusWord {
  if (tone === "danger") return "告急";
  if (tone === "warn") return "偏低";
  return "充裕";
}

/** 未设参考满额时按绝对余额给三色提醒（USD < $10 黄 / < $2 红；CNY < ¥50 黄 / < ¥10 红） */
export function walletBalanceTone(
  row: Pick<GatewayBalanceDto, "remaining" | "currency" | "unlimited">,
): ChatQuotaTone {
  if (row.unlimited) return "ok";
  if (row.remaining == null || !Number.isFinite(row.remaining)) return "ok";
  if (row.remaining <= 0) return "danger";
  const critical = row.currency === "USD" ? row.remaining < 2 : row.remaining < 10;
  if (critical) return "danger";
  const low = row.currency === "USD" ? row.remaining < 10 : row.remaining < 50;
  return low ? "warn" : "ok";
}

/**
 * 统一解析钱包在侧栏圆环、聊天底栏与详情卡的显示模式（三处唯一真源）：
 * 1. 不限额 → unlimited；
 * 2. 单把有限额密钥（ringUsedPct 有值）→ ratio（真实剩余比例）；
 * 3. 预付账户钱包且用户设了参考满额 → budget（按 余额 ÷ 参考满额 算百分比，≤20% 黄 / ≤5% 红）；
 * 4. 预付账户钱包未设参考满额（默认）→ balance（纯余额 + 三色状态，不画假百分比）。
 */
export function resolveWalletMeter(input: {
  row: Pick<GatewayBalanceDto, "source" | "unlimited" | "currency" | "remaining">;
  budget: number | null | undefined;
  ringUsedPct: number | null;
  usedPct?: number | null;
}): WalletMeterState {
  const { row, budget, ringUsedPct } = input;
  if (row.unlimited) {
    return { mode: "unlimited", remainPct: 100, tone: "ok", budget: null };
  }
  if (ringUsedPct != null && Number.isFinite(ringUsedPct)) {
    const clampedUsed = Math.min(100, Math.max(0, Math.round(ringUsedPct)));
    return {
      mode: "ratio",
      remainPct: Math.max(0, 100 - clampedUsed),
      tone: quotaBarLevel(clampedUsed),
      budget: null,
    };
  }
  if (budget != null && Number.isFinite(budget) && budget > 0) {
    const rem = row.remaining ?? 0;
    const remainPct =
      !Number.isFinite(rem) || rem <= 0
        ? 0
        : Math.min(100, Math.max(1, Math.round((rem / budget) * 100)));
    const tone: ChatQuotaTone =
      remainPct <= 5 ? "danger" : remainPct <= 20 ? "warn" : "ok";
    return { mode: "budget", remainPct, tone, budget };
  }
  const tone = walletBalanceTone(row);
  return {
    mode: "balance",
    remainPct: null,
    tone,
    budget: null,
    statusWord: walletStatusWord(tone),
  };
}

// ── 本地存储 + 跨组件同步快照（useSyncExternalStore 消费） ──

const listeners = new Set<() => void>();
let cachedRaw: string | null | undefined = undefined;
let cachedSnapshot: Record<string, number> = {};
let storageBound = false;

function readRaw(): string | null {
  try {
    return typeof localStorage !== "undefined"
      ? localStorage.getItem(WALLET_BUDGETS_KEY)
      : null;
  } catch {
    return null;
  }
}

export function getWalletBudgetsSnapshot(): Record<string, number> {
  const raw = readRaw();
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    if (raw == null) {
      cachedSnapshot = {};
    } else {
      try {
        cachedSnapshot = normalizeWalletBudgets(JSON.parse(raw));
      } catch {
        cachedSnapshot = {};
      }
    }
  }
  return cachedSnapshot;
}

function notify(): void {
  for (const fn of listeners) fn();
}

export function setWalletBudget(key: string, amount: number | null): Record<string, number> {
  const next = { ...getWalletBudgetsSnapshot() };
  if (amount != null && Number.isFinite(amount) && amount > 0) {
    next[key] = Math.round(amount * 100) / 100;
  } else {
    delete next[key];
  }
  const serialized = Object.keys(next).length > 0 ? JSON.stringify(next) : null;
  cachedRaw = serialized;
  cachedSnapshot = next;
  try {
    if (typeof localStorage !== "undefined") {
      if (serialized == null) localStorage.removeItem(WALLET_BUDGETS_KEY);
      else localStorage.setItem(WALLET_BUDGETS_KEY, serialized);
    }
  } catch {
    /* 写盘失败时仍保持本次会话内存生效 */
  }
  notify();
  return next;
}

export function subscribeWalletBudgets(listener: () => void): () => void {
  listeners.add(listener);
  if (!storageBound && typeof window !== "undefined") {
    storageBound = true;
    window.addEventListener("storage", (e) => {
      if (e.key === WALLET_BUDGETS_KEY) {
        cachedRaw = undefined;
        notify();
      }
    });
  }
  return () => {
    listeners.delete(listener);
  };
}
