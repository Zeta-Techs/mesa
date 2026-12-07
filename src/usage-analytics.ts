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

export function projectFilterLabel(projectPath: string): string {
  const trimmed = projectPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "未归属目录";
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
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
    const v = metric === "cost" ? pt.costUsd : pt.totalTokens || pt.tokens;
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
    const v = metric === "cost" ? pt.costUsd : pt.totalTokens || pt.tokens;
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
