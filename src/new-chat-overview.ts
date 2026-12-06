/**
 * 新对话页居中科研概览卡的纯数据推导逻辑（配 tests/new-chat-overview.test.ts）。
 * 全部基于后端既有 `get_usage_stats` 与 `usage_activity` 真实数据，不虚构指标。
 */
import type { UsageActivityDto, UsageStatsDto } from "./types.ts";
import {
  activeMainDays,
  levelOf,
  levelThresholds,
  mainTokens,
  shiftDay,
  streaks,
  utcDay,
  weekdayIndex,
  type HeatLevel,
} from "./usage-activity.ts";

export type OverviewRange = "all" | "month" | "week";

export interface OverviewModelShare {
  model: string;
  tokens: number;
  sharePct: number;
}

export interface OverviewSummary {
  sessions: number;
  totalTokens: number;
  officialTokens: number;
  internalTokens: number;
  activeDays: number;
  currentStreak: number;
  cacheHitPct: number | null;
  favoriteModel: string | null;
  topModels: OverviewModelShare[];
}

export interface CompactHeatCell {
  day: string;
  tokens: number;
  sessions: number;
  level: HeatLevel;
  inRange: boolean;
}

export interface CompactHeatmap {
  /** 26 列（周）× 7 行（周一..周日）；未来日期为 null */
  columns: (CompactHeatCell | null)[][];
  today: string;
}

const DAY_MS = 86_400_000;

/** 窗口起日（含当日）：week = 近 7 天、month = 近 30 天、all = 不截断 */
export function rangeCutoffDay(today: string, range: OverviewRange): string | null {
  if (!today || range === "all") return null;
  return shiftDay(today, range === "week" ? -6 : -29);
}

/** 从 usage_stats + usage_activity 提炼新对话概览卡的 6 项核心指标与模型前 5 排行 */
export function summarizeOverview(
  stats: UsageStatsDto | null,
  activity: UsageActivityDto | null,
  range: OverviewRange,
): OverviewSummary {
  const cards = stats?.cards;
  const input = cards?.input ?? 0;
  const output = cards?.output ?? 0;
  const cacheRead = cards?.cacheRead ?? 0;
  const cacheWrite = cards?.cacheWrite ?? 0;
  const totalTokens = input + output + cacheRead + cacheWrite;
  const cacheDenom = input + cacheRead;
  const cacheHitPct = cacheDenom > 0 ? Math.round((cacheRead / cacheDenom) * 1000) / 10 : null;

  // 按模型聚合非 internal 份额，选最常用模型与前 5 排行
  const byModelMap = new Map<string, number>();
  for (const row of stats?.byModel ?? []) {
    if (row.internal) continue;
    const name = row.model.trim();
    if (!name) continue;
    byModelMap.set(name, (byModelMap.get(name) ?? 0) + row.input + row.output);
  }
  const sortedModels = [...byModelMap.entries()].sort((a, b) => b[1] - a[1]);
  const modelTotal = sortedModels.reduce((acc, [, v]) => acc + v, 0);
  const topModels: OverviewModelShare[] = sortedModels.slice(0, 5).map(([model, tokens]) => ({
    model,
    tokens,
    sharePct: modelTotal > 0 ? Math.round((tokens / modelTotal) * 100) : 0,
  }));

  let activeDays = 0;
  let currentStreak = 0;
  if (activity) {
    const cutoff = rangeCutoffDay(activity.today, range);
    for (const d of activity.days) {
      if (d.sessions < 1) continue;
      if (cutoff && d.day < cutoff) continue;
      if (d.day > activity.today) continue;
      activeDays += 1;
    }
    currentStreak = streaks(activeMainDays(activity.days), activity.today).current;
  }

  return {
    sessions: cards?.sessions ?? 0,
    totalTokens,
    officialTokens: cards?.officialTokens ?? 0,
    internalTokens: cards?.internalTokens ?? 0,
    activeDays,
    currentStreak,
    cacheHitPct,
    favoriteModel: topModels[0]?.model ?? null,
    topModels,
  };
}

/** 构建新对话概览卡的紧凑 N 周（默认 26 周 × 7 天）活跃度热力图 */
export function buildCompactHeatmap(
  activity: UsageActivityDto | null,
  range: OverviewRange,
  weekCount = 26,
): CompactHeatmap | null {
  if (!activity?.today || Number.isNaN(utcDay(activity.today))) return null;
  const today = activity.today;
  const weeks = Math.max(4, Math.min(53, Math.round(weekCount)));
  const todayMs = utcDay(today);
  const currentWeekMonMs = todayMs - weekdayIndex(today) * DAY_MS;
  const firstMonMs = currentWeekMonMs - (weeks - 1) * 7 * DAY_MS;
  const cutoff = rangeCutoffDay(today, range);

  const dayMap = new Map<string, { tokens: number; sessions: number }>();
  const nonZeroValues: number[] = [];
  for (const d of activity.days) {
    const tokens = mainTokens(d);
    if (d.sessions >= 1 && tokens > 0) {
      dayMap.set(d.day, { tokens, sessions: d.sessions });
      nonZeroValues.push(tokens);
    }
  }
  const thresholds = levelThresholds(nonZeroValues);

  const columns: (CompactHeatCell | null)[][] = [];
  for (let w = 0; w < weeks; w += 1) {
    const col: (CompactHeatCell | null)[] = [];
    for (let r = 0; r < 7; r += 1) {
      const ms = firstMonMs + (w * 7 + r) * DAY_MS;
      if (ms > todayMs) {
        col.push(null);
        continue;
      }
      const day = new Date(ms).toISOString().slice(0, 10);
      const hit = dayMap.get(day);
      const inRange = !cutoff || day >= cutoff;
      const tokens = hit?.tokens ?? 0;
      const sessions = hit?.sessions ?? 0;
      const level: HeatLevel = inRange && tokens > 0 ? levelOf(tokens, thresholds) : 0;
      col.push({ day, tokens, sessions, level, inRange });
    }
    columns.push(col);
  }
  return { columns, today };
}

const BOOK_BENCHMARKS: readonly { title: string; unit: string; tokens: number }[] = [
  { title: "《利维坦》", unit: "本", tokens: 295_000 },
  { title: "《Nature》长文", unit: "篇", tokens: 23_000 },
  { title: "《物种起源》", unit: "本", tokens: 210_000 },
  { title: "硕士学位论文", unit: "篇", tokens: 50_000 },
];

/** 趣味学术/名著用量换算（不足 5K 返回 null，避免新用户看到 0 本） */
export function tokenBookEquivalent(tokens: number, variantIndex = 0): string | null {
  if (!Number.isFinite(tokens) || tokens < 5_000) return null;
  const item = BOOK_BENCHMARKS[((variantIndex % BOOK_BENCHMARKS.length) + BOOK_BENCHMARKS.length) % BOOK_BENCHMARKS.length];
  const raw = tokens / item.tokens;
  const count =
    raw >= 10
      ? Math.round(raw).toLocaleString("en-US")
      : raw >= 1
        ? raw.toFixed(1).replace(/\.0$/, "")
        : raw.toFixed(2);
  return `${count} ${item.unit}${item.title}`;
}
