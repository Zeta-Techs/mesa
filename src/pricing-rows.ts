// 设置页「自定义定价」表格 ↔ pricing.json（后端 pricing.rs parse_entry 同一口径）。
// 只有输入 / 输出两价且按美元填的行写回老格式 [输入, 输出]，老文件原样往返；
// 填了缓存价或按人民币填的写对象 {input, output, cacheRead?, cacheWrite?, currency?}

export type PricingCurrency = "USD" | "CNY";

export interface PricingRow {
  prefix: string;
  currency: PricingCurrency;
  input: string;
  output: string;
  /** 空串 = 不填，按输入价 1 折算 */
  cacheRead: string;
  /** 空串 = 不填，按输入价算 */
  cacheWrite: string;
}

export function emptyPricingRow(prefix = ""): PricingRow {
  return { prefix, currency: "USD", input: "", output: "", cacheRead: "", cacheWrite: "" };
}

const text = (v: unknown) => (typeof v === "number" ? String(v) : "");

/** 解析 pricing.json；`_rate` 单独带出（汇率主入口在设置项，这里只为不丢数据）。解析失败抛错 */
export function parsePricingFile(raw: string): { rows: PricingRow[]; rate: number | null } {
  if (!raw.trim()) return { rows: [], rate: null };
  const v = JSON.parse(raw) as Record<string, unknown>;
  const rows: PricingRow[] = [];
  for (const [prefix, val] of Object.entries(v)) {
    if (prefix.startsWith("_")) continue;
    if (Array.isArray(val)) {
      rows.push({ ...emptyPricingRow(prefix), input: text(val[0]), output: text(val[1]) });
    } else if (val && typeof val === "object") {
      const o = val as Record<string, unknown>;
      rows.push({
        prefix,
        currency: o.currency === "CNY" ? "CNY" : "USD",
        input: text(o.input),
        output: text(o.output),
        cacheRead: text(o.cacheRead),
        cacheWrite: text(o.cacheWrite),
      });
    }
  }
  return { rows, rate: typeof v._rate === "number" ? v._rate : null };
}

/** 一行哪里填得不对（保存前就地标出来，不等后端报错）；null = 能存 */
export function pricingRowProblem(row: PricingRow): string | null {
  if (!row.prefix.trim()) return null; // 空前缀行保存时丢掉
  const bad = (s: string, required: boolean) => {
    const t = s.trim();
    if (!t) return required;
    const n = Number(t);
    return !Number.isFinite(n) || n < 0;
  };
  if (bad(row.input, true) || bad(row.output, true)) return "输入价和输出价要填非负数字";
  if (bad(row.cacheRead, false) || bad(row.cacheWrite, false)) return "缓存价要填非负数字，或留空";
  return null;
}

/** 表格序列化回 pricing.json；空前缀行丢弃，同前缀后写的为准 */
export function serializePricingRows(rows: PricingRow[], rate: number | null): string {
  const obj: Record<string, unknown> = {};
  if (rate != null) obj._rate = rate;
  for (const row of rows) {
    const prefix = row.prefix.trim();
    if (!prefix) continue;
    const input = Number(row.input) || 0;
    const output = Number(row.output) || 0;
    const cacheRead = row.cacheRead.trim() ? Number(row.cacheRead) : null;
    const cacheWrite = row.cacheWrite.trim() ? Number(row.cacheWrite) : null;
    if (row.currency === "USD" && cacheRead == null && cacheWrite == null) {
      obj[prefix] = [input, output];
      continue;
    }
    const entry: Record<string, unknown> = { input, output };
    if (cacheRead != null) entry.cacheRead = cacheRead;
    if (cacheWrite != null) entry.cacheWrite = cacheWrite;
    if (row.currency === "CNY") entry.currency = "CNY";
    obj[prefix] = entry;
  }
  return Object.keys(obj).length ? JSON.stringify(obj, null, 2) : "";
}

/** 价格显示：去掉多余的 0（3 → "3"，0.125 → "0.125"） */
export function priceLabel(n: number): string {
  return String(Number(n.toFixed(4)));
}

/* ── 每日花费安全上限校验与自定义定价并发编辑版本锁（R02：M04 + M18） ── */

export const DAILY_SPEND_GUARD_MIN_USD = 0.01;
export const DAILY_SPEND_GUARD_MAX_USD = 100_000;
export const DAILY_SPEND_GUARD_DEFAULT_USD = 10;

export type DailySpendGuardCommitResult =
  | { kind: "noop"; normalizedText: string }
  | { kind: "save"; value: number; normalizedText: string }
  | { kind: "invalid"; revertText: string; message: string };

/** 归一当前已生效的限额：仅 >= $0.01 的有限数视为启用 */
export function normalizeActiveDailySpendGuard(limit: number | null | undefined): number | null {
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) return null;
  const rounded = Math.round(limit * 100) / 100;
  return rounded >= DAILY_SPEND_GUARD_MIN_USD ? Math.min(DAILY_SPEND_GUARD_MAX_USD, rounded) : null;
}

/**
 * 每日花费限额输入框失焦/回车校验（启用开关与金额输入分离）：
 * - 已启用限额时，空值、0、负数、非数字或两位小数舍入后不足 $0.01（如 0.001）一律保留原有效限额并提示，绝不提交 0 解除限制；
 * - 未启用限额时，空值失焦无动作，输入有效正数则启用并保存该金额。
 */
export function resolveDailySpendGuardCommit(input: {
  raw: string;
  currentLimit: number | null | undefined;
}): DailySpendGuardCommitResult {
  const active = normalizeActiveDailySpendGuard(input.currentLimit);
  const trimmed = input.raw.trim();
  if (!trimmed) {
    if (active !== null) {
      return {
        kind: "invalid",
        revertText: String(active),
        message: `金额不能为空，已保留原上限 $${active}；如需取消限制请关闭右侧开关`,
      };
    }
    return { kind: "noop", normalizedText: "" };
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) {
    return {
      kind: "invalid",
      revertText: active !== null ? String(active) : "",
      message:
        active !== null
          ? `金额需不少于 $0.01，已保留原上限 $${active}；如需取消限制请关闭右侧开关`
          : "请输入不少于 $0.01 的有效金额",
    };
  }
  const rounded = Math.round(n * 100) / 100;
  if (rounded < DAILY_SPEND_GUARD_MIN_USD) {
    return {
      kind: "invalid",
      revertText: active !== null ? String(active) : "",
      message:
        active !== null
          ? `金额最低为 $0.01（输入值舍入后不足 $0.01），已保留原上限 $${active}`
          : "金额最低为 $0.01（输入值舍入后不足 $0.01）",
    };
  }
  const value = Math.min(DAILY_SPEND_GUARD_MAX_USD, rounded);
  const normalizedText = String(value);
  if (active !== null && value === active) {
    return { kind: "noop", normalizedText };
  }
  return { kind: "save", value, normalizedText };
}

/** 异步读取 pricing.json 落地前复核：仅最新请求且期间草稿版本未变、未处于未保存编辑态时才允许应用 */
export function shouldApplyPricingRead(input: {
  reqId: number;
  latestReqId: number;
  versionAtStart: number;
  currentVersion: number;
  isDirty: boolean;
}): boolean {
  return (
    input.reqId === input.latestReqId &&
    input.versionAtStart === input.currentVersion &&
    !input.isDirty
  );
}

/** 保存 pricing.json 返回后：若保存期间用户又做了新编辑，保留 dirty=true 以免吞掉新草稿 */
export function resolvePricingSaveCompletion(input: {
  submittedVersion: number;
  currentVersion: number;
}): { clearDirty: boolean } {
  return { clearDirty: input.currentVersion === input.submittedVersion };
}
