/**
 * 用量页升级纯逻辑（2026-12-07）：
 * - 按类型统计的 Token 构成彩条（输入 / 缓存读 / 缓存写 / 输出）
 * - 缓存节省金额口径选择
 * - 按 Agent 分色多折线趋势序列构建
 * - 筛选标签归一化
 */

export type TokenSegmentKind = "input" | "cacheRead" | "cacheWrite" | "output";

export interface TokenCompositionSegment {
  kind: TokenSegmentKind;
  label: string;
  tokens: number;
  /** 真实占比（0–100） */
  pct: number;
  /** 视觉宽度占比（0–100，非零极小段保底可见且总和精确为 100） */
  widthPct: number;
}

export interface TokenCompositionResult {
  total: number;
  segments: TokenCompositionSegment[];
}

export function tokenCompositionSegments(counts: {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}): TokenCompositionResult {
  const raw: Array<{ kind: TokenSegmentKind; label: string; tokens: number }> = [
    { kind: "input", label: "输入", tokens: Math.max(0, counts.input || 0) },
    { kind: "cacheRead", label: "缓存读取", tokens: Math.max(0, counts.cacheRead || 0) },
    { kind: "cacheWrite", label: "缓存写入", tokens: Math.max(0, counts.cacheWrite || 0) },
    { kind: "output", label: "输出", tokens: Math.max(0, counts.output || 0) },
  ];
  const total = raw.reduce((s, x) => s + x.tokens, 0);
  if (total <= 0) {
    return {
      total: 0,
      segments: raw.map((x) => ({ ...x, pct: 0, widthPct: 0 })),
    };
  }
  const MIN_VISIBLE = 1.5;
  const pcts = raw.map((x) => (x.tokens / total) * 100);
  const widths = pcts.map((p, i) => (raw[i].tokens > 0 ? Math.max(MIN_VISIBLE, p) : 0));
  const widthSum = widths.reduce((s, w) => s + w, 0) || 1;
  return {
    total,
    segments: raw.map((x, i) => ({
      ...x,
      pct: pcts[i],
      widthPct: (widths[i] / widthSum) * 100,
    })),
  };
}

export function effectiveCacheSavings(cards: {
  cacheSavingsUsd: number | null;
  cacheSavingsAllUsd?: number | null;
}): { usd: number; includesOfficial: boolean } | null {
  const all = cards.cacheSavingsAllUsd;
  if (typeof all === "number" && Number.isFinite(all) && all > 0.004) {
    const billed = cards.cacheSavingsUsd ?? 0;
    return {
      usd: all,
      includesOfficial: all > billed + 0.004,
    };
  }
  const billed = cards.cacheSavingsUsd;
  if (typeof billed === "number" && Number.isFinite(billed) && billed > 0.004) {
    return { usd: billed, includesOfficial: false };
  }
  return null;
}

import { samePath } from "./path-utils.ts";
import { isScratchCwd } from "./quick-chat.ts";

/** 用量筛选里将全部随手聊临时目录聚合成唯一入口（与 usage.rs 同口径） */
export const SCRATCH_PROJECT_FILTER = "__scratch__";

export function isUsageScratchPath(projectPath: string, isWindows = false): boolean {
  if (!projectPath) return false;
  if (projectPath === SCRATCH_PROJECT_FILTER) return true;
  if (isScratchCwd(projectPath, isWindows)) return true;
  const base = projectPath.trim().replace(/[\\/]+$/, "").split(/[\\/]/).pop()?.toLowerCase() ?? "";
  return base === "scratch" || /^scratch-\d{4}-\d{2}-\d{2}(?:-[a-z0-9]+)?$/i.test(base);
}

export function projectFilterLabel(
  projectPath: string,
  registeredProjects?: readonly { path: string; name: string }[],
  isWindows = false,
): string {
  if (projectPath === SCRATCH_PROJECT_FILTER) return "随手聊";
  const trimmed = projectPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "未归属目录";
  if (registeredProjects?.length) {
    const hit = registeredProjects.find((p) => samePath(p.path, trimmed, isWindows));
    if (hit?.name?.trim()) return hit.name.trim();
  }
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

export interface UsageProjectFilterOption {
  value: string;
  label: string;
  subtitle?: string;
}

export interface GroupedUsageProjectFilters {
  registered: UsageProjectFilterOption[];
  hasScratch: boolean;
  other: UsageProjectFilterOption[];
}

/**
 * 将用量页可用项目按用户认知自动分三组：
 * 1) 我的项目（命中侧栏登记过的项目，展示干净项目名）
 * 2) 随手聊（合并全部 scratch / scratch-YYYY-MM-DD-* 为唯一一条）
 * 3) 其他目录（临时目录/干跑目录等未登记路径，默认折叠在最底）
 */
export function groupUsageProjectFilters(
  availableProjects: readonly string[],
  registeredProjects: readonly { path: string; name: string }[],
  isWindows = false,
): GroupedUsageProjectFilters {
  const registered: UsageProjectFilterOption[] = [];
  const other: UsageProjectFilterOption[] = [];
  let hasScratch = false;
  const seenRegistered = new Set<string>();

  for (const raw of availableProjects) {
    const p = raw.trim();
    if (!p) continue;
    if (isUsageScratchPath(p, isWindows)) {
      hasScratch = true;
      continue;
    }
    const matched = registeredProjects.find((rp) => samePath(rp.path, p, isWindows));
    if (matched) {
      if (seenRegistered.has(matched.path)) continue;
      seenRegistered.add(matched.path);
      registered.push({
        value: p,
        label: matched.name.trim() || projectFilterLabel(p, undefined, isWindows),
        subtitle: p,
      });
    } else {
      other.push({
        value: p,
        label: projectFilterLabel(p, undefined, isWindows),
        subtitle: p,
      });
    }
  }

  return { registered, hasScratch, other };
}

export interface AgentSeriesLine {
  agent: string;
  values: number[];
  total: number;
}

export interface MultiAgentTrendModel {
  days: string[];
  series: AgentSeriesLine[];
  maxVal: number;
}

/**
 * 把后端 `dailyByAgent` 整理成对齐日期轴的多折线矩阵（取前 maxAgents 家主力 Agent，其余归入末尾）
 */
export function buildMultiAgentTrend(
  dailyDays: readonly string[],
  points: readonly { day: string; agent: string; tokens: number; totalTokens: number; costUsd: number }[],
  metric: "cost" | "tokens",
  maxAgents = 6,
): MultiAgentTrendModel {
  if (dailyDays.length === 0 || points.length === 0) {
    return { days: [...dailyDays], series: [], maxVal: 0 };
  }
  const dayIdx = new Map<string, number>();
  dailyDays.forEach((d, i) => dayIdx.set(d, i));

  const totalsByAgent = new Map<string, number>();
  for (const pt of points) {
    if (!dayIdx.has(pt.day)) continue;
    // 与页首 Tokens 卡及「合计」折线同口径（仅输入 + 输出），切换「合计 / 按 Agent」不跳口径
    const v = metric === "cost" ? pt.costUsd : pt.tokens;
    if (v <= 0) continue;
    totalsByAgent.set(pt.agent, (totalsByAgent.get(pt.agent) ?? 0) + v);
  }
  const topAgents = [...totalsByAgent.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, maxAgents)
    .map(([agent]) => agent);

  const seriesMap = new Map<string, number[]>();
  for (const a of topAgents) {
    seriesMap.set(a, new Array<number>(dailyDays.length).fill(0));
  }
  for (const pt of points) {
    const idx = dayIdx.get(pt.day);
    const arr = seriesMap.get(pt.agent);
    if (idx == null || !arr) continue;
    const v = metric === "cost" ? pt.costUsd : pt.tokens;
    arr[idx] += v;
  }

  let maxVal = 0;
  const series: AgentSeriesLine[] = topAgents.map((agent) => {
    const values = seriesMap.get(agent) ?? [];
    for (const v of values) {
      if (v > maxVal) maxVal = v;
    }
    return {
      agent,
      values,
      total: totalsByAgent.get(agent) ?? 0,
    };
  });
  return { days: [...dailyDays], series, maxVal };
}

/**
 * Fritsch-Carlson 单调三次 Hermite 平滑曲线路径：
 * - 消除生硬折线尖角，让趋势曲线更顺滑；
 * - 严格保单调，零值段不会下穿底轴、峰值处不会上冲越过参考线。
 */
export function buildSmoothLinePath(
  coords: ReadonlyArray<readonly [number, number]>,
  minY?: number,
  maxY?: number,
): string {
  const n = coords.length;
  if (n === 0) return "";
  if (n === 1) return `M${coords[0][0].toFixed(1)} ${coords[0][1].toFixed(1)}`;
  if (n === 2) {
    return `M${coords[0][0].toFixed(1)} ${coords[0][1].toFixed(1)} L${coords[1][0].toFixed(1)} ${coords[1][1].toFixed(1)}`;
  }

  const dx = new Array<number>(n - 1);
  const sec = new Array<number>(n - 1);
  for (let i = 0; i < n - 1; i++) {
    dx[i] = coords[i + 1][0] - coords[i][0];
    sec[i] = dx[i] === 0 ? 0 : (coords[i + 1][1] - coords[i][1]) / dx[i];
  }

  const m = new Array<number>(n);
  m[0] = sec[0];
  m[n - 1] = sec[n - 2];
  for (let i = 1; i < n - 1; i++) {
    m[i] = sec[i - 1] * sec[i] <= 0 ? 0 : (sec[i - 1] + sec[i]) / 2;
  }

  for (let i = 0; i < n - 1; i++) {
    if (sec[i] === 0) {
      m[i] = 0;
      m[i + 1] = 0;
    } else {
      const a = m[i] / sec[i];
      const b = m[i + 1] / sec[i];
      const h = Math.hypot(a, b);
      if (h > 3) {
        const t = 3 / h;
        m[i] = t * a * sec[i];
        m[i + 1] = t * b * sec[i];
      }
    }
  }

  const clampY = (y: number) => {
    let out = y;
    if (minY !== undefined && out < minY) out = minY;
    if (maxY !== undefined && out > maxY) out = maxY;
    return out;
  };

  const parts: string[] = [`M${coords[0][0].toFixed(1)} ${coords[0][1].toFixed(1)}`];
  for (let i = 0; i < n - 1; i++) {
    const [x0, y0] = coords[i];
    const [x1, y1] = coords[i + 1];
    const step = dx[i] / 3;
    const cx1 = x0 + step;
    const cy1 = clampY(y0 + m[i] * step);
    const cx2 = x1 - step;
    const cy2 = clampY(y1 - m[i + 1] * step);
    parts.push(
      `C${cx1.toFixed(1)} ${cy1.toFixed(1)},${cx2.toFixed(1)} ${cy2.toFixed(1)},${x1.toFixed(1)} ${y1.toFixed(1)}`,
    );
  }
  return parts.join(" ");
}

/**
 * 钱包余额收起态圆环的比例与告警色判定：
 * - 限额密钥：忠实按真剩余比例 + ≥90% 红 / ≥80% 琥珀告警；
 * - 账户级累计钱包（source === "user"）：历史累计消费很高但当前余额仍然充裕（如 ≥ ¥100 / $10）时，
 *   不亮吓人的红色空环，改为按舒适水位显示平和绿环，只在余额真的偏低时告警。
 */
export function walletSummaryRingState(input: {
  source?: string | null;
  currency?: string | null;
  remaining?: number | null;
  usedPct: number | null;
  unlimited?: boolean;
}): { pct: number; tone: "warn" | "err" | null } | null {
  if (input.unlimited) return { pct: 100, tone: null };
  const rem = input.remaining;
  const isUserWallet = input.source === "user";
  const cur = (input.currency ?? "").toUpperCase();
  const comfortableCap = cur === "CNY" ? 2000 : cur === "TOKENS" ? 1_000_000 : 50;
  const warnFloor = cur === "CNY" ? 100 : cur === "TOKENS" ? 50_000 : 10;
  const errFloor = cur === "CNY" ? 20 : cur === "TOKENS" ? 10_000 : 3;

  if (isUserWallet && rem != null && Number.isFinite(rem)) {
    if (rem <= 0) return { pct: 0, tone: "err" };
    if (rem >= warnFloor) {
      const rawRemain = input.usedPct != null ? 100 - input.usedPct : null;
      const comfortPct = Math.min(100, Math.max(18, Math.round((rem / comfortableCap) * 100)));
      const pct = rawRemain != null && rawRemain >= 15 ? rawRemain : comfortPct;
      return { pct, tone: null };
    }
    const pct =
      input.usedPct != null
        ? Math.max(4, 100 - input.usedPct)
        : Math.min(100, Math.max(4, Math.round((rem / comfortableCap) * 100)));
    return { pct, tone: rem < errFloor ? "err" : "warn" };
  }

  if (input.usedPct == null) {
    if (rem != null && Number.isFinite(rem)) {
      if (rem <= 0) return { pct: 0, tone: "err" };
      return {
        pct: Math.min(100, Math.max(6, Math.round((rem / comfortableCap) * 100))),
        tone: rem < errFloor ? "err" : rem < warnFloor ? "warn" : null,
      };
    }
    return null;
  }
  return {
    pct: 100 - input.usedPct,
    tone: input.usedPct >= 90 ? "err" : input.usedPct >= 80 ? "warn" : null,
  };
}
