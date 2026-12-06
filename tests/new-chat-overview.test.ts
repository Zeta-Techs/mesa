import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCompactHeatmap,
  rangeCutoffDay,
  summarizeOverview,
  tokenBookEquivalent,
} from "../src/new-chat-overview.ts";
import type { UsageActivityDto, UsageStatsDto } from "../src/types.ts";

function sampleActivity(): UsageActivityDto {
  return {
    today: "2026-12-06",
    firstDay: "2026-10-01",
    stale: false,
    refreshing: false,
    days: [
      { day: "2026-10-15", input: 1000, output: 500, cacheRead: 2000, cacheWrite: 0, sessions: 1, officialTokens: 0, internalTokens: 0, internalSessions: 0, costUsd: 0.1, costPartial: false },
      { day: "2026-11-25", input: 2000, output: 1000, cacheRead: 8000, cacheWrite: 0, sessions: 2, officialTokens: 0, internalTokens: 0, internalSessions: 0, costUsd: 0.2, costPartial: false },
      { day: "2026-12-05", input: 5000, output: 2000, cacheRead: 20000, cacheWrite: 0, sessions: 3, officialTokens: 0, internalTokens: 0, internalSessions: 0, costUsd: 0.5, costPartial: false },
      { day: "2026-12-06", input: 8000, output: 3000, cacheRead: 40000, cacheWrite: 0, sessions: 4, officialTokens: 0, internalTokens: 0, internalSessions: 0, costUsd: 0.8, costPartial: false },
    ],
  };
}

function sampleStats(): UsageStatsDto {
  return {
    cards: {
      input: 16_000,
      output: 6_500,
      cacheRead: 70_000,
      cacheWrite: 0,
      sessions: 10,
      costUsd: 1.6,
      costPartial: false,
      cacheSavingsUsd: 0.4,
      officialTokens: 0,
      internalTokens: 0,
    },
    daily: [],
    byAgent: [],
    byProject: [],
    byModel: [
      { model: "claude-opus-4-6", input: 10_000, output: 4_000, costUsd: 1.0, costPartial: false, source: "cli", internal: false },
      { model: "gemini-4-hydrogen", input: 6_000, output: 2_500, costUsd: 0.6, costPartial: false, source: "cli", internal: false },
      { model: "internal-helper", input: 99_000, output: 1_000, costUsd: null, costPartial: false, source: "ccode-ai", internal: true },
    ],
    byWorkspace: [],
    rateUsdCny: 7.2,
  };
}

test("时间窗截断日期按 UTC 字符串算术准确推算", () => {
  assert.equal(rangeCutoffDay("2026-12-06", "all"), null);
  assert.equal(rangeCutoffDay("2026-12-06", "week"), "2026-11-30");
  assert.equal(rangeCutoffDay("2026-12-06", "month"), "2026-11-07");
});

test("summarizeOverview 正确汇总会话、Token 总量、缓存命中率、活跃天数、连签与非内部最常用模型", () => {
  const all = summarizeOverview(sampleStats(), sampleActivity(), "all");
  assert.equal(all.sessions, 10);
  assert.equal(all.totalTokens, 92_500);
  assert.equal(all.activeDays, 4);
  assert.equal(all.currentStreak, 2);
  assert.equal(all.cacheHitPct, 81.4);
  assert.equal(all.favoriteModel, "claude-opus-4-6");
  assert.equal(all.topModels.length, 2, "内部活动模型不进入排行");
  assert.equal(all.topModels[0].sharePct, 62);

  const week = summarizeOverview(sampleStats(), sampleActivity(), "week");
  assert.equal(week.activeDays, 2, "7 天窗只计 12-05 与 12-06");
});

test("buildCompactHeatmap 产出 26 列×7 行网格并正确应用时间窗与未来日留空", () => {
  const hm = buildCompactHeatmap(sampleActivity(), "week", 26);
  assert.ok(hm);
  assert.equal(hm.columns.length, 26);
  for (const col of hm.columns) assert.equal(col.length, 7);

  const flat = hm.columns.flat().filter((c): c is NonNullable<typeof c> => c !== null);
  const oct15 = flat.find((c) => c.day === "2026-10-15");
  const dec06 = flat.find((c) => c.day === "2026-12-06");
  assert.ok(oct15 && !oct15.inRange && oct15.level === 0, "超出 7 天窗的日子不高亮");
  assert.ok(dec06 && dec06.inRange && dec06.level === 4, "窗口内最高活跃日落 4 档");
});

test("tokenBookEquivalent 小于 5K 返回 null，达标后按索引轮换学术/名著换算", () => {
  assert.equal(tokenBookEquivalent(1200, 0), null);
  assert.equal(tokenBookEquivalent(295_000 * 12, 0), "12 本《利维坦》");
  assert.match(tokenBookEquivalent(230_000, 1) ?? "", /10 篇《Nature》长文/);
});
