// 订阅余量卡纯逻辑（用量页）：供应商显示名、卡片切换标签、窗口名、倒计时、进度分档、重置卡文案。
// 时间一律显式传 now（毫秒 epoch），禁墙钟断言（CI 纪律）。

export const PROVIDER_LABELS: Record<string, string> = {
  zhipu: "智谱",
  kimi: "Kimi",
  minimax: "MiniMax",
  claude: "Claude",
  codex: "Codex",
  grok: "Grok",
  agy: "Antigravity",
};

export function planProviderLabel(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider;
}

/** 套餐等级精简：剥掉 GLM / GLM Coding / Google AI 前缀与 Plan 后缀（GLM Coding Max → Max；Google AI Pro → Pro；MaxPlan → Max）；
 *  全小写的等级首字母大写（智谱实测回 `level: "max"`，原样上屏是「max」——官方写 Max） */
export function planLevelLabel(level: string | null): string | null {
  if (!level) return null;
  const s = level
    .trim()
    .replace(/^glm\s+coding\s+/i, "")
    .replace(/^glm\s+/i, "")
    .replace(/^google\s+ai\s+/i, "")
    .replace(/^google\s+/i, "")
    .replace(/\s*plan$/i, "")
    .trim();
  if (!s) return null;
  return /^[a-z]+$/.test(s) ? s[0].toUpperCase() + s.slice(1) : s;
}

const PROVIDER_NAME_KEYWORDS: Record<string, string[]> = {
  zhipu: ["glm", "zhipu", "bigmodel", "智谱"],
  kimi: ["kimi", "moonshot"],
  minimax: ["minimax"],
  claude: ["claude", "anthropic"],
  codex: ["codex", "chatgpt", "openai"],
  grok: ["grok", "supergrok", "xai"],
  agy: ["antigravity", "agy"],
};

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 剥掉账号/网关名开头与供应商重复的品牌前缀（如 `Antigravity · tzhong911425` → `tzhong911425`、`Kimi 备用` → `备用`）；
 *  剥完为空则返回 null */
export function planAccountSuffix(
  name: string | null | undefined,
  provider: string,
): string | null {
  const trimmed = name?.trim() ?? "";
  if (!trimmed) return null;
  const label = planProviderLabel(provider);
  const prefixes = Array.from(
    new Set([label, ...(PROVIDER_NAME_KEYWORDS[provider] ?? [])].filter(Boolean)),
  ).sort((a, b) => b.length - a.length);
  for (const prefix of prefixes) {
    const isAscii = /^[a-z0-9]+$/i.test(prefix);
    const re = isAscii
      ? new RegExp(`^${escapeRegExp(prefix)}(?:[\\s·•\\-_/:]+|(?![a-z0-9]))`, "i")
      : new RegExp(`^${escapeRegExp(prefix)}[\\s·•\\-_/:]*`, "i");
    if (re.test(trimmed)) {
      const rest = trimmed.replace(re, "").trim();
      return rest || null;
    }
  }
  return trimmed;
}

/** 网关名是否还值得显示：只剩供应商同义词（可带数字编号，如 "GLM"、"glm 2"）或固定占位「官方账号」时
 *  与供应商徽章重复/盖掉品牌名，不再显示；有实际区分信息（"智谱备用"、"公司号"）才显示 */
export function planGatewayNameVisible(
  name: string | null | undefined,
  provider: string,
): boolean {
  if (!name) return false;
  const compact = name.toLowerCase().replace(/[\s\-_·]/g, "");
  if (!compact || compact === "官方账号") return false;
  let rest = compact;
  for (const k of PROVIDER_NAME_KEYWORDS[provider] ?? []) {
    rest = rest.split(k).join("");
  }
  return rest.replace(/[0-9]+/g, "").length > 0;
}

/** 卡片切换标签：供应商名；同供应商多账号时追加去重后的区分后缀（避免 `Antigravity · Antigravity · xxx`） */
export function planTabLabel(
  row: { provider: string; gatewayName: string },
  sameProviderCount: number,
): string {
  const label = planProviderLabel(row.provider);
  if (sameProviderCount <= 1) return label;
  const suffix = planAccountSuffix(row.gatewayName, row.provider);
  return suffix ? `${label} · ${suffix}` : label;
}

/** 卡头身份胶囊文案：带品牌图标时优先展示账号区分名，避免长品牌名把账号截成 `Anti...` */
export function planCapsuleLabel(
  row: { provider: string; gatewayName: string },
  sameProviderCount: number,
  hasIcon = false,
): string {
  const label = planProviderLabel(row.provider);
  const suffix = planAccountSuffix(row.gatewayName, row.provider);
  if (sameProviderCount > 1) {
    if (hasIcon && suffix) return suffix;
    return planTabLabel(row, sameProviderCount);
  }
  if (!planGatewayNameVisible(row.gatewayName, row.provider)) return label;
  const trimmed = row.gatewayName.trim();
  if (hasIcon && suffix && suffix !== trimmed && trimmed.length > 12) {
    return suffix;
  }
  return trimmed;
}

/** 收起态左右滑动切换（2026-10-31 用户：收起时不放标签，滑动切）：dir 1 = 下一家、-1 = 上一家；
 *  到头不回绕（滑到底再滑没反应，比绕回第一家更不容易迷路）。当前不在列表里按第一家算 */
export function planSwipeTarget(
  ids: readonly string[],
  current: string | null,
  dir: 1 | -1,
): string | null {
  if (ids.length === 0) return null;
  const at = Math.max(0, current == null ? 0 : ids.indexOf(current));
  return ids[Math.min(ids.length - 1, Math.max(0, at + dir))];
}

// ===== 收起态横向轻扫：按「一次手势」判定（2026-10-31 用户：时灵时不灵、反着滑有时不行） =====
// 触控板一次轻扫 = 手指那几十毫秒的事件 + 松手后一长串衰减的惯性事件。旧版用「触发后锁 250ms、事件不停就顺延」
// 挡惯性，又把小于阈值的位移一直攒着不清：惯性没停时反向轻扫被锁吞掉；上次没滑够的残量会带进下一次，
// 同向变得过灵、反向要多滑一倍。改成每次手势各算各的，一次手势最多切一家。

/** 一次手势累计横向位移到这个数（像素）才切 */
export const PLAN_SWIPE_THRESHOLD = 30;
/** 事件间隔超过它就算新手势（惯性事件约 16ms 一个，不会断这么久） */
const SWIPE_GAP_MS = 120;

export interface PlanWheelState {
  /** 本次手势方向（1 / -1），0 = 还没有手势 */
  dir: number;
  x: number;
  y: number;
  fired: boolean;
  lastT: number;
  /** 上一个事件的横向幅度：惯性只会越来越小，衰减过后突然变大 = 手指又扫了一次 */
  lastMag: number;
  /** 本次手势的峰值幅度：手指还在加速时幅度也在涨，没衰减到峰值 40% 以下不算「又扫了一次」 */
  peak: number;
  /** 幅度的平滑值：WebKit 的惯性事件忽大忽小（0、3、1、5…），拿单个事件比会把抖动当成又扫了一次 */
  avg: number;
}

export const PLAN_WHEEL_IDLE: PlanWheelState = { dir: 0, x: 0, y: 0, fired: false, lastT: -Infinity, lastMag: 0, peak: 0, avg: 0 };

/** 喂一个 wheel 事件（像素、毫秒），返回新状态与要不要切（1 下一家 / -1 上一家 / 0 不切）。纯函数，时间显式传入 */
export function planWheelStep(
  st: PlanWheelState,
  dx: number,
  dy: number,
  t: number,
): { state: PlanWheelState; step: 1 | -1 | 0 } {
  const mag = Math.abs(dx);
  const sign = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  // 横向为 0 的事件（纯竖滚、惯性尾巴里的空帧）只续时间，不改幅度统计
  if (sign === 0) {
    return { state: { ...st, lastT: t, y: st.y + Math.abs(dy) }, step: 0 };
  }
  const fresh =
    st.dir === 0 ||
    t - st.lastT > SWIPE_GAP_MS ||
    // 反方向：手指往回扫了，不等惯性停（这是「反着滑不行」的根因）
    sign !== st.dir ||
    // 同方向、已切过、惯性已衰减到峰值 40% 以下后幅度明显回升（看平滑值，不看单个事件）：惯性里又扫了一次
    (st.fired && mag >= 10 && st.avg < st.peak * 0.4 && mag > st.avg * 1.8);
  let next: PlanWheelState = fresh
    ? { dir: sign, x: 0, y: 0, fired: false, lastT: t, lastMag: mag, peak: mag, avg: mag }
    : { ...st, lastT: t, lastMag: mag, peak: Math.max(st.peak, mag), avg: (st.avg + mag) / 2 };
  next = { ...next, x: next.x + dx, y: next.y + Math.abs(dy) };
  if (next.fired || next.dir === 0) return { state: next, step: 0 };
  // 横向为主才算（斜着滚页面不误切），按整次手势的累计判，不按单个事件
  if (Math.abs(next.x) >= PLAN_SWIPE_THRESHOLD && Math.abs(next.x) > next.y) {
    return { state: { ...next, fired: true }, step: next.x > 0 ? 1 : -1 };
  }
  return { state: next, step: 0 };
}

export function planWindowLabel(window: string): string {
  if (window === "five_hour") return "5 小时";
  if (window === "weekly") return "本周";
  if (window === "monthly") return "本月";
  if (window === "credits") return "额度";
  if (window === "agy_argon_weekly") return "Argon 本周";
  return window;
}

/** 底栏用量浮层每窗的小标题（2026-12-03 用户给参考图）：「5 小时限额」「每周限额」 */
export function planWindowLimitLabel(window: string): string {
  if (window === "five_hour") return "5 小时限额";
  if (window === "weekly") return "每周限额";
  if (window === "monthly") return "每月限额";
  if (window === "credits") return "额度";
  if (window === "agy_argon_weekly") return "Argon 每周限额";
  return window;
}

/** 具体时间点（官方口径）：今天 HH:mm:ss，跨天 MM-DD HH:mm:ss */
export function formatPlanTimestamp(ms: number, now: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const sameDay = new Date(now).toDateString() === d.toDateString();
  return sameDay ? clock : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock}`;
}

/** 卡面日期：MM-DD，时刻放到悬停 */
export function formatPlanDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 重置时间点（官方风格）：「MM-DD HH:mm:ss 重置」；未知返回 null */
export function formatResetPoint(resetsAt: number | null, now: number): string | null {
  if (resetsAt == null) return null;
  return `${formatPlanTimestamp(resetsAt, now)} 重置`;
}

/** 重置倒计时（悬停提示用）：「X 小时 Y 分后重置」/「已到重置时间」；未知返回 null */
export function formatResetCountdown(resetsAt: number | null, now: number): string | null {
  if (resetsAt == null) return null;
  const remain = resetsAt - now;
  if (remain <= 0) return "已到重置时间";
  const mins = Math.ceil(remain / 60_000);
  if (mins < 60) return `${mins} 分后重置`;
  const hours = Math.floor(mins / 60);
  const restMins = mins % 60;
  if (hours < 48) return `${hours} 小时${restMins > 0 ? ` ${restMins} 分` : ""}后重置`;
  const days = Math.floor(hours / 24);
  return `${days} 天 ${hours % 24} 小时后重置`;
}

/** 卡面倒计时：「还有 28 小时 51 分」／「已到重置时间」。
 *  具体时刻（09-22 16:22:32）放悬停，不和时间戳叠成一句灰字 */
export function planResetRemain(resetsAt: number | null, now: number): string | null {
  if (resetsAt == null) return null;
  const cd = formatResetCountdown(resetsAt, now);
  if (!cd) return null;
  if (cd === "已到重置时间") return cd;
  return `还有 ${cd.replace(/后重置$/, "")}`;
}

/** 浮层行尾的短重置时刻：今天「14:00 重置」、明天「明天 08:00 重置」、
 *  一周内「周一 05:00 重置」、更远「12-03 05:00 重置」；已过返回「已到重置时间」，未知 null。
 *  一周内只到 6 天：第 7 天与今天同为周几，写周几会读成今天 */
export function planResetClock(resetsAt: number | null, now: number): string | null {
  if (resetsAt == null) return null;
  if (resetsAt - now <= 0) return "已到重置时间";
  const d = new Date(resetsAt);
  const pad = (n: number) => String(n).padStart(2, "0");
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const startOf = (ms: number) => {
    const x = new Date(ms);
    return new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  };
  // 按日历日差算（夏令时那天不足 24 小时，四舍五入兜住）
  const days = Math.round((startOf(resetsAt) - startOf(now)) / 86_400_000);
  if (days === 0) return `${clock} 重置`;
  if (days === 1) return `明天 ${clock} 重置`;
  if (days < 7) return `周${"日一二三四五六"[d.getDay()]} ${clock} 重置`;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock} 重置`;
}

/** 进度分档：<70 正常 / 70-90 警示 / ≥90 危急 */
export function quotaBarLevel(usedPercent: number): "ok" | "warn" | "danger" {
  if (usedPercent >= 90) return "danger";
  if (usedPercent >= 70) return "warn";
  return "ok";
}

/** 分档 → 颜色令牌（条与数字同一档，两张卡共用）：
 *  正常档**不着色**（一片彩色数字反而看不出哪个真要管），只有警示/危急才上语义色 */
export function quotaTone(usedPercent: number): { bar: string; text: string } {
  const level = quotaBarLevel(usedPercent);
  if (level === "danger") return { bar: "bg-err-text", text: "text-err-text" };
  if (level === "warn") return { bar: "bg-warn-text", text: "text-warn-text" };
  return { bar: "bg-cta", text: "text-l1" };
}

// ===== 订阅卡窗口顺序（最紧的排第一，双窗同构） =====

export interface PlanWindowLike {
  window: string;
  usedPercent: number;
}

/** 主窗口下标：已用百分比最高的那个（并列取靠前者；后端恒按 5 小时 → 周输出，
 *  所以并列时锚在 5 小时窗）。空数组返回 -1，调用方必须判。
 *  为什么要挑而不是固定 5 小时：真正卡住你的可能正是周窗
 *  （2026-09-21 实测本机 5 小时 0%、周 100%——固定锚 5 小时会顶着一个大绿 0% 而看不见爆掉的周额度） */
export function planPrimaryWindowIndex(windows: readonly PlanWindowLike[]): number {
  let best = -1;
  for (let i = 0; i < windows.length; i += 1) {
    // 严格大于：并列不换人，稳住版面
    if (best < 0 || windows[i].usedPercent > windows[best].usedPercent) best = i;
  }
  return best;
}

/** 最紧的窗口排第一，其余保持原序。双窗同构时，爆掉的那个仍先入眼 */
export function planWindowsByTightness<T extends PlanWindowLike>(
  windows: readonly T[],
): T[] {
  const pi = planPrimaryWindowIndex(windows);
  if (pi <= 0) return windows.slice();
  const out = windows.slice();
  const [head] = out.splice(pi, 1);
  return [head, ...out];
}

/** 重置卡要不要改成主按钮：只高亮最紧且已到危急档（≥90%）的那张，
 *  不禁用另一张（0% 仍可点，劝退在确认框） */
export function planResetCardHighlight(
  windows: readonly PlanWindowLike[],
  cardWindow: string,
): boolean {
  const pi = planPrimaryWindowIndex(windows);
  if (pi < 0) return false;
  const w = windows[pi];
  return w.window === cardWindow && quotaBarLevel(w.usedPercent) === "danger";
}

/** 剩余百分比（0–100）：统一按油量表口径显示「还剩多少」，满 = 安心、低 = 紧迫 */
export function planRemainingPercent(usedPercent: number): number {
  if (!Number.isFinite(usedPercent)) return 0;
  return Math.min(100, Math.max(0, 100 - usedPercent));
}

/** 大数字上方的说明：这个百分比属于哪个窗口（「5 小时剩余」/「本周剩余」） */
export function planWindowCaption(window: string): string {
  return `${planWindowLabel(window)}剩余`;
}

/** 各滚动配额窗口的标准总时长（毫秒）；非固定时间窗返回 null */
export function planWindowDurationMs(window: string): number | null {
  if (window === "five_hour") return 5 * 3_600_000;
  if (window === "weekly" || window === "agy_argon_weekly") return 7 * 86_400_000;
  if (window === "monthly") return 30 * 86_400_000;
  if (window === "daily") return 86_400_000;
  return null;
}

export interface PlanWindowPace {
  /** 按匀速消耗推算，此刻本应剩余的百分比（0–100，即油量条上时间刻度竖线的位置） */
  expectedRemainPct: number;
  /** 本窗口已过去的时间占比（0–100） */
  elapsedPct: number;
  /** fast = 消耗快于时间流逝 / steady = 与时间基本同步 / comfortable = 余量充裕 */
  state: "fast" | "steady" | "comfortable";
  /** 面向用户的简短中文节奏说明 */
  label: string;
  /** 悬停完整解释 */
  title: string;
}

/**
 * 计算配额窗口的「时间节奏刻度」：在剩余百分比油量条上标出当前时间节点。
 * - 刻度线在 `expectedRemainPct`（剩 50% 时间就在条正中）；
 * - 实际剩余条在刻度线右侧 = 比时间省（余量充裕），在左侧 = 比时间烧得快（消耗偏快）。
 */
export function planWindowPace(
  window: string,
  resetsAt: number | null | undefined,
  usedPercent: number,
  now: number,
): PlanWindowPace | null {
  if (resetsAt == null || !Number.isFinite(resetsAt) || !Number.isFinite(usedPercent)) return null;
  const duration = planWindowDurationMs(window);
  if (duration == null) return null;
  const remainMs = resetsAt - now;
  if (remainMs <= 0 || remainMs > duration * 1.05) return null;
  const expectedRemainPct = Math.min(100, Math.max(0, (remainMs / duration) * 100));
  const elapsedPct = Math.min(100, Math.max(0, 100 - expectedRemainPct));
  const actualRemainPct = planRemainingPercent(usedPercent);
  const diff = actualRemainPct - expectedRemainPct;
  const state: PlanWindowPace["state"] =
    diff < -8 ? "fast" : diff > 8 && elapsedPct >= 5 ? "comfortable" : "steady";
  const label =
    state === "fast" ? "消耗偏快" : state === "comfortable" ? "余量充裕" : "节奏平稳";
  const title = `窗口时间已过 ${Math.round(elapsedPct)}%（匀速基准剩 ${Math.round(expectedRemainPct)}%），当前剩余 ${Math.round(actualRemainPct)}% · ${label}`;
  return {
    expectedRemainPct,
    elapsedPct,
    state,
    label,
    title,
  };
}

// ===== 绝对值（智谱积分、Kimi 配额点数；MiniMax 只有百分比） =====

/** 配额点数格式化：整数不带小数、小数留一位；手写千分位（不依赖 locale，CI 输出可断言） */
export function formatQuotaPoints(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const rounded = Math.round(value * 10) / 10;
  const [int, frac] = String(rounded).split(".");
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac ? `${grouped}.${frac}` : grouped;
}

/** 百分比旁的剩余绝对值「60,000 / 140,000」；已用超发时剩余封底 0，未用时封顶总量 */
export function planRemainingQuotaPair(
  used: number | null | undefined,
  total: number | null | undefined,
): string | null {
  if (used == null || total == null) return null;
  const rawRemain = total - used;
  const remain = total > 0 ? Math.min(total, Math.max(0, rawRemain)) : Math.max(0, rawRemain);
  return `${formatQuotaPoints(remain)} / ${formatQuotaPoints(total)}`;
}

/** 该窗口当前一点没用到（智谱实测 5 小时 0%）——**只用于劝退上色，不用来禁用按钮**
 *  （2026-09-21 用户拍板：「看着劝退吧 不拦截」）。后端 `plan_use_reset_card` 不校验窗口用量：
 *  它查一遍卡列表就真发 `POST /api/biz/customer-package-reset/use` 扣掉最早过期的那张，
 *  消费后不可撤销——所以「0% 时用卡等于白扔」这件事只能靠卡面标黄 + 确认弹窗明说，
 *  门不能关：用户可能就是想清掉这个窗口。
 *  窗口数据缺失（供应商没回这个窗）返回 false：宁不标黄，不误报"没用过"。 */
export function planWindowUnused(
  windows: PlanWindowLike[],
  window: string,
): boolean {
  const w = windows.find((x) => x.window === window);
  return w != null && w.usedPercent <= 0;
}

/** 重置卡期限附注：卡面只写日期 `有效期至 10-18 · 剩 27 天`，时刻放到 title。
 *  剩几十天的卡精确到秒是噪音；已过期/3 天内 → urgent=true */
export function resetCardExpiryNote(
  expiresAt: number | null | undefined,
  now: number,
): { text: string; urgent: boolean; title: string } | null {
  if (expiresAt == null) return null;
  const ts = formatPlanTimestamp(expiresAt, now);
  const day = formatPlanDate(expiresAt);
  if (expiresAt <= now) {
    return { text: `${day} 已到期`, urgent: true, title: `${ts} 已到期` };
  }
  const days = Math.ceil((expiresAt - now) / 86_400_000);
  return {
    text: `有效期至 ${day} · 剩 ${days} 天`,
    urgent: days <= 3,
    title: `${ts} 前用 · 剩 ${days} 天`,
  };
}

/** 网关是否配了订阅套餐端点（与后端 detect_plan_provider / is_coding_plan_url 同口径，共读
 *  tests/fixtures/coding-plan-urls.json；骨架占位判断用，避免没有套餐网关的用户看到闪一下就消失的骨架） */
export function gatewayHasPlanQuota(gateway: {
  slots?:
    | {
        anthropic?: string | null;
        openai?: string | null;
        responses?: string | null;
        gemini?: string | null;
        cursor?: string | null;
      }
    | null;
}): boolean {
  const urls = [
    gateway.slots?.anthropic ?? null,
    gateway.slots?.openai ?? null,
    gateway.slots?.responses ?? null,
    gateway.slots?.gemini ?? null,
    gateway.slots?.cursor ?? null,
  ];
  return urls.some((u): u is string => {
    if (!u) return false;
    const lower = u.toLowerCase();
    return (
      lower.includes("bigmodel.cn") ||
      lower.includes("api.z.ai") ||
      lower.includes("api.kimi.com") ||
      lower.includes("api.kimi.ai") ||
      lower.includes("minimaxi.com") ||
      lower.includes("minimax.cn") ||
      lower.includes("minimax.io")
    );
  });
}

/** 数据时间标注：缓存/回落值显示「数据截至 HH:mm」；新鲜数据返回 null */
export function planQuotaDataAt(queriedAt: number, fromCache: boolean): string | null {
  if (!fromCache) return null;
  const d = new Date(queriedAt);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `数据截至 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ===== 用量卡轻量筛选与排序偏好（仅存本机 localStorage） =====

export interface QuotaDisplayPrefs {
  hiddenIds: string[];
  orderIds: string[];
}

export const EMPTY_QUOTA_PREFS: QuotaDisplayPrefs = {
  hiddenIds: [],
  orderIds: [],
};

export function loadQuotaDisplayPrefs(storageKey: string): QuotaDisplayPrefs {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return EMPTY_QUOTA_PREFS;
    const parsed = JSON.parse(raw) as Partial<QuotaDisplayPrefs>;
    return {
      hiddenIds: Array.isArray(parsed.hiddenIds)
        ? parsed.hiddenIds.filter((x): x is string => typeof x === "string")
        : [],
      orderIds: Array.isArray(parsed.orderIds)
        ? parsed.orderIds.filter((x): x is string => typeof x === "string")
        : [],
    };
  } catch {
    return EMPTY_QUOTA_PREFS;
  }
}

export function saveQuotaDisplayPrefs(storageKey: string, prefs: QuotaDisplayPrefs): void {
  try {
    localStorage.setItem(storageKey, JSON.stringify(prefs));
  } catch {
    // 忽略受限环境存储异常
  }
}

/** 按用户自定义顺序重排并过滤隐藏项；若全部被隐藏则防呆保留全部，避免卡片空白 */
export function applyQuotaDisplayPrefs<T>(
  items: readonly T[],
  getId: (item: T) => string,
  prefs: QuotaDisplayPrefs,
): T[] {
  const rank = new Map<string, number>();
  prefs.orderIds.forEach((id, i) => rank.set(id, i));
  const sorted = [...items].sort((a, b) => {
    const ra = rank.get(getId(a));
    const rb = rank.get(getId(b));
    if (ra != null && rb != null) return ra - rb;
    if (ra != null) return -1;
    if (rb != null) return 1;
    return 0;
  });
  if (prefs.hiddenIds.length === 0) return sorted;
  const hidden = new Set(prefs.hiddenIds);
  const visible = sorted.filter((item) => !hidden.has(getId(item)));
  return visible.length > 0 ? visible : sorted;
}

export function toggleQuotaHidden(prefs: QuotaDisplayPrefs, id: string): QuotaDisplayPrefs {
  const exists = prefs.hiddenIds.includes(id);
  return {
    ...prefs,
    hiddenIds: exists
      ? prefs.hiddenIds.filter((x) => x !== id)
      : [...prefs.hiddenIds, id],
  };
}

export function moveQuotaOrder(
  prefs: QuotaDisplayPrefs,
  allIds: readonly string[],
  id: string,
  dir: -1 | 1,
): QuotaDisplayPrefs {
  const ordered = [
    ...prefs.orderIds.filter((x) => allIds.includes(x)),
    ...allIds.filter((x) => !prefs.orderIds.includes(x)),
  ];
  const idx = ordered.indexOf(id);
  if (idx < 0) return prefs;
  const nextIdx = idx + dir;
  if (nextIdx < 0 || nextIdx >= ordered.length) return prefs;
  const copy = [...ordered];
  [copy[idx], copy[nextIdx]] = [copy[nextIdx], copy[idx]];
  return { ...prefs, orderIds: copy };
}
