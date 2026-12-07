/** 用量页「活跃度」热力图纯逻辑：去年同月滚动网格、四分位分档、连续天数、窗口统计。
 *  日期串 YYYY-MM-DD 全部按 UTC 定宽解析做字符串日历算术（stats-insight 先例），
 *  禁 new Date(day)——本地午夜偏移会把格子错位；day 串本身已是后端本机时区归日结果。
 *  口径：着色/活跃/streak 恒只算非 internal 用量（official 订阅计入）；着色量=四类合计。 */

import type { UsageActivityDayDto } from "./types";

export type HeatLevel = 0 | 1 | 2 | 3 | 4;

const DAY_MS = 86_400_000;

export function utcDay(iso: string): number {
  return Date.parse(`${iso}T00:00:00Z`);
}

export function shiftDay(iso: string, days: number): string {
  const t = utcDay(iso);
  if (Number.isNaN(t)) return iso;
  return new Date(t + days * DAY_MS).toISOString().slice(0, 10);
}

/** 周一=0 … 周日=6（ISO 8601，热力图行序） */
export function weekdayIndex(iso: string): number {
  return (new Date(utcDay(iso)).getUTCDay() + 6) % 7;
}

/** 着色量 = 四类合计（非 internal）：缓存读常是大头，只看输入输出会把重缓存日算成低活跃 */
export function mainTokens(d: UsageActivityDayDto): number {
  return d.input + d.output + d.cacheRead + d.cacheWrite;
}

/** 活跃日集合：当天存在 ≥1 条非 internal 用量行（sessions≥1；官方订阅计入）。
 *  internal 日永不进活跃口径（不撑格子着色与连续天数）。 */
export function activeMainDays(days: UsageActivityDayDto[]): Set<string> {
  const set = new Set<string>();
  for (const d of days) if (d.sessions >= 1) set.add(d.day);
  return set;
}

/** 热力图窗口：默认去年同月 1 日到今天（months = 12）；支持 6 个月紧凑窗口（向前推 5 个月起 1 日到今天）。
 *  右边停在今天，不补到年末，也不补完本月剩下的日子。 */
export function rollingBounds(
  today: string,
  months: 6 | 12 = 12,
): { start: string; end: string } {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  if (months === 6) {
    // 含本月共 6 个自然月：如 2026-12-07 → 2026-07-01；如果用户最早活跃在 6 月初也自动给到前 6 个月起点
    const total = y * 12 + (m - 1) - 6;
    const sy = Math.floor(total / 12);
    const sm = (total % 12) + 1;
    return {
      start: `${String(sy).padStart(4, "0")}-${String(sm).padStart(2, "0")}-01`,
      end: today,
    };
  }
  return {
    start: `${String(y - 1).padStart(4, "0")}-${String(m).padStart(2, "0")}-01`,
    end: today,
  };
}

/** 活跃记录全部落在近 6 个月内时默认选 6 个月视图，避免左半边大片空黑；有更早历史则默认展示近 1 年 */
export function defaultHeatmapMonths(today: string, firstDay: string | null): 6 | 12 {
  if (!firstDay) return 12;
  return firstDay >= rollingBounds(today, 6).start ? 6 : 12;
}

export interface YearHeatGrid {
  /** 7 行（周一…周日）× N 周列；null = 窗口首对齐 pad（不渲染，空 td 保列几何） */
  weeks: ({ day: string } | null)[][];
  /** 月份标签：锚该月第一周、span=该月连续周数；相邻首列间隔 <2 跳过后者（防重叠） */
  monthMarks: { weekIndex: number; span: number; label: string }[];
  /** 窗口内总天数（供 aria 总述） */
  dayCount: number;
}

/** 去年同月 1 日到今天。首列按周一对齐（窗口开始前的日子是 null，不画格）。
 *  最后一列停在今天所在的星期，今天之后的日子不画。月份按出现顺序标注，
 *  所以头尾两个 10 月都会标出来。 */
export function buildRollingGrid(today: string, months: 6 | 12 = 12): YearHeatGrid {
  const { start, end } = rollingBounds(today, months);
  const startMs = utcDay(start) - weekdayIndex(start) * DAY_MS;
  const endMs = utcDay(end);
  const weeks: ({ day: string } | null)[][] = [];
  let dayCount = 0;
  for (let w = startMs; w <= endMs; w += 7 * DAY_MS) {
    const col: ({ day: string } | null)[] = [];
    for (let i = 0; i < 7; i++) {
      const day = new Date(w + i * DAY_MS).toISOString().slice(0, 10);
      if (day >= start && day <= end) {
        col.push({ day });
        dayCount++;
      } else {
        col.push(null);
      }
    }
    weeks.push(col);
  }
  const own = weeks.map((col) => {
    for (const g of col) if (g) return g.day.slice(0, 7);
    return "";
  });
  const monthMarks: { weekIndex: number; span: number; label: string }[] = [];
  let lastAnchor = -9;
  let i = 0;
  while (i < own.length) {
    const key = own[i];
    if (!key) {
      i++;
      continue;
    }
    const first = i;
    let span = 0;
    while (i < own.length && own[i] === key) {
      span++;
      i++;
    }
    if (span >= 2 && first - lastAnchor >= 2) {
      monthMarks.push({
        weekIndex: first,
        span,
        label: `${Number(key.slice(5, 7))}月`,
      });
      lastAnchor = first;
    }
  }
  return { weeks, monthMarks, dayCount };
}

/** 非零天四分位（GitHub ContributionLevel 同构）：t_k = 升序 v[ceil(k·n/4)-1]。
 *  全同值时三阈值相等 → 全部落 1 档（GitHub 单 commit 日即最浅档）；0 不进分位。 */
export function levelThresholds(values: number[]): [number, number, number] {
  const v = values.filter((x) => x > 0).sort((a, b) => a - b);
  const n = v.length;
  if (n === 0) return [1, 2, 3];
  const q = (k: number) => v[Math.ceil((k * n) / 4) - 1];
  return [q(1), q(2), q(3)];
}

export function levelOf(v: number, t: [number, number, number]): HeatLevel {
  if (v <= 0) return 0;
  if (v <= t[0]) return 1;
  if (v <= t[1]) return 2;
  if (v <= t[2]) return 3;
  return 4;
}

export interface StreakInfo {
  current: number;
  longest: number;
  longestFrom: string | null;
  longestTo: string | null;
}

/** 连续活跃天数。今天宽限：今天尚无活动不清零，从昨天前推（社区 streak-stats 通行
 *  规则）——展示「截至今日或昨日」的口径。最长连续全历史单遍扫描，跨年不断档。 */
export function streaks(active: ReadonlySet<string>, today: string): StreakInfo {
  const has = (iso: string) => active.has(iso);
  let current = 0;
  const anchor = has(today) ? today : has(shiftDay(today, -1)) ? shiftDay(today, -1) : null;
  if (anchor !== null) {
    for (let d = anchor; has(d); d = shiftDay(d, -1)) current++;
  }
  const sorted = [...active].sort();
  let longest = 0;
  let run = 0;
  let longestFrom: string | null = null;
  let longestTo: string | null = null;
  let runFrom: string | null = null;
  let prev: string | null = null;
  for (const day of sorted) {
    if (prev !== null && utcDay(day) - utcDay(prev) === DAY_MS) {
      run++;
    } else {
      run = 1;
      runFrom = day;
    }
    if (run > longest) {
      longest = run;
      longestFrom = runFrom;
      longestTo = day;
    }
    prev = day;
  }
  return { current, longest, longestFrom, longestTo };
}

export interface YearActivityStats {
  activeDays: number;
  peakTokens: number;
  peakDay: string | null;
}

/** 窗口内统计：活跃天数与单日峰值按所选年；连续天数另走 streaks（全历史口径） */
export function yearStats(
  days: UsageActivityDayDto[],
  start: string,
  end: string,
): YearActivityStats {
  let activeDays = 0;
  let peakTokens = 0;
  let peakDay: string | null = null;
  for (const d of days) {
    if (d.day < start || d.day > end) continue;
    if (d.sessions >= 1) activeDays++;
    const v = mainTokens(d);
    if (v > peakTokens) {
      peakTokens = v;
      peakDay = d.day;
    }
  }
  return { activeDays, peakTokens, peakDay };
}

/** tooltip / aria 的中文日期短语：10月12日 周一（今天） */
export function activityDatePhrase(day: string, today: string): string {
  const wd = "一二三四五六日"[weekdayIndex(day)];
  const todayNote = day === today ? "（今天）" : "";
  return `${Number(day.slice(5, 7))}月${Number(day.slice(8, 10))}日 周${wd}${todayNote}`;
}

/** 热力图布局常量：与 App.css `.ccode-heat*` 同步。改一处必须改另一处。 */
/** 星期列 16px + 两侧 border-spacing 各一档（列数 = 周数 + 1，间距有 周数 + 2 道）。
 *  旧值 20 漏了 2px，表格实际比算出的宽 2px，格子刚好吃满时多出一条横向滚动条 */
export const HEAT_LABEL_PX = 22;
export const HEAT_GAP_PX = 3;
/** 格子下限（2026-10-31 用户拍板 11 → 9）：窗口铺满去年同月 1 日到今天最多 57 周，11px 要约 820px，
 *  分屏 / 窄窗下卡片放不下就出横向滚动条；9px 仍是圆角正方形，形状、圆角比例、3px 间距都不变 */
export const HEAT_CELL_MIN_PX = 9;
/** 格子边长上限：2026-11-05 用户「方格子是不是太大了」28 → 16，同日用户要看 17 → 17（GitHub 贡献图约 10–11px）。
 *  原先（10-16）为吃满卡宽两轮上调到 28，1440 限宽下实际 ~22px，成片琥珀方砖太重。
 *  同日先收到 14 + 统计栏居中，用户「左右留白有点大」→ 宽卡改为右侧先留统计栏、格子在剩下的宽度里取最大（≤16），
 *  网格贴卡片左缘、统计栏贴右缘（heatLayout） */
export const HEAT_CELL_MAX_PX = 17;
/** 右侧统计栏占的宽度（四个数两列两行，连同与网格的间距） */
export const HEAT_SIDE_PX = 232;
/** 留出统计栏后格子至少要这么大才并排；更小就不并排，统计照旧写在网格下面、格子吃满 */
export const HEAT_SIDE_MIN_CELL_PX = 12;
/** 活跃度卡 `p-4` 左右合计。哨兵量的是卡外满宽，算格子前要扣掉。 */
export const HEAT_WELL_PAD_PX = 32;

/** 格子边长：可用宽度能放下的最大值，夹在 9–28。取整单位是**设备像素**（2026-10-31）：
 *  整数倍屏（Mac 视网膜 2x）按 1/dpr 步进，每格、每道间距仍落在整设备像素上、列宽一致，
 *  窗口拉伸时网格每档只跳约 57×0.5px 而不是 57px；非整数缩放（Windows 125%/150%）
 *  3px 间距本就落不到整设备像素，维持整 CSS px 步进不变。 */
/** 宽卡：先给右侧统计栏留出 HEAT_SIDE_PX，剩下的宽度里格子取最大（≤16）；这样格子仍 ≥ 12 才并排，
 *  否则不并排、统计写在网格下面，格子按整张卡宽取 */
export function heatLayout(avail: number, weeks: number, dpr = 1): { cell: number; side: boolean } {
  const withSide = heatCellPx(avail - HEAT_SIDE_PX, weeks, dpr);
  if (withSide >= HEAT_SIDE_MIN_CELL_PX) return { cell: withSide, side: true };
  return { cell: heatCellPx(avail, weeks, dpr), side: false };
}

export function heatCellPx(avail: number, weeks: number, dpr = 1): number {
  const w = Math.max(1, weeks);
  const k = Number.isInteger(dpr) && dpr >= 1 ? dpr : 1;
  const raw = Math.floor((((avail - HEAT_LABEL_PX) / w) - HEAT_GAP_PX) * k) / k;
  return Math.max(HEAT_CELL_MIN_PX, Math.min(HEAT_CELL_MAX_PX, raw));
}
