import assert from "node:assert/strict";
import test from "node:test";
import {
  activeMainDays,
  activityDatePhrase,
  buildRollingGrid,
  heatCellPx,
  HEAT_CELL_MAX_PX,
  HEAT_CELL_MIN_PX,
  levelOf,
  levelThresholds,
  mainTokens,
  parsePinnedHeatmapAgents,
  partitionHeatmapAgents,
  rollingBounds,
  shiftDay,
  streaks,
  togglePinnedHeatmapAgent,
  weekdayIndex,
  yearStats,
} from "../src/usage-activity.ts";
import type { UsageActivityDayDto } from "../src/types.ts";

function day(
  d: string,
  opts: Partial<UsageActivityDayDto> = {},
): UsageActivityDayDto {
  return {
    day: d,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    sessions: 1,
    officialTokens: 0,
    internalTokens: 0,
    internalSessions: 0,
    costUsd: null,
    costPartial: false,
    ...opts,
  };
}

test("rollingBounds / buildRollingGrid：去年同月 1 日到今天，右边停在今天，两个 10 月都标", () => {
  assert.deepEqual(rollingBounds("2026-10-15"), {
    start: "2025-10-01",
    end: "2026-10-15",
  });
  const g = buildRollingGrid("2026-10-15");
  const cells = g.weeks.flatMap((c) => c).filter((x): x is { day: string } => x !== null);
  assert.equal(cells[0]?.day, "2025-10-01");
  assert.equal(cells[cells.length - 1]?.day, "2026-10-15");
  assert.ok(cells.every((c) => c.day >= "2025-10-01" && c.day <= "2026-10-15"));
  // 2025-10-01 周三：首列周一、周二是窗口外，不画格
  assert.equal(g.weeks[0][0], null);
  assert.equal(g.weeks[0][1], null);
  assert.equal(g.weeks[0][2]?.day, "2025-10-01");
  // 今天之后的日子不在网格里（不补完 10 月，也不补到 12 月）
  assert.equal(cells.some((c) => c.day > "2026-10-15"), false);
  const labels = g.monthMarks.map((m) => m.label);
  assert.equal(labels[0], "10月");
  assert.equal(labels[labels.length - 1], "10月");
  assert.ok(labels.includes("1月") && labels.includes("6月"));
  assert.ok(g.monthMarks[0].weekIndex < g.monthMarks[g.monthMarks.length - 1].weekIndex);
  g.weeks.forEach((col) => {
    col.forEach((cell, r) => {
      if (cell) assert.equal(weekdayIndex(cell.day), r);
    });
  });
});

test("levelThresholds/levelOf：非零天四分位，同值归 1 档，0 不进分位", () => {
  const t = levelThresholds([1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(t, [2, 4, 6]);
  assert.equal(levelOf(0, t), 0);
  assert.equal(levelOf(1, t), 1);
  assert.equal(levelOf(2, t), 1);
  assert.equal(levelOf(3, t), 2);
  assert.equal(levelOf(5, t), 3);
  assert.equal(levelOf(7, t), 4);
  // 全同值：三阈值相等 → 全 1 档（GitHub 单 commit 日即最浅档）
  const same = levelThresholds([5, 5, 5, 5]);
  assert.equal(levelOf(5, same), 1);
  // 单非零日
  const one = levelThresholds([9]);
  assert.equal(levelOf(9, one), 1);
  // 空输入不炸
  assert.deepEqual(levelThresholds([]), [1, 2, 3]);
});

test("streaks：今天活跃含今天；宽限从昨天前推；断档清零；跨年不断", () => {
  const mk = (dates: string[]) => new Set(dates);
  // 今天有活动：含今天
  assert.equal(streaks(mk(["2026-10-12", "2026-10-11"]), "2026-10-12").current, 2);
  // 今天还没活动：从昨天前推不清零（宽限）
  assert.equal(streaks(mk(["2026-10-11", "2026-10-10"]), "2026-10-12").current, 2);
  // 昨天也没有：当前清零
  assert.equal(streaks(mk(["2026-10-08"]), "2026-10-12").current, 0);
  // 跨年连续：2025-12-30 → 2026-01-02 共 4 天
  const cross = streaks(mk(["2025-12-30", "2025-12-31", "2026-01-01", "2026-01-02"]), "2026-01-02");
  assert.equal(cross.current, 4);
  assert.equal(cross.longest, 4);
  assert.equal(cross.longestFrom, "2025-12-30");
  assert.equal(cross.longestTo, "2026-01-02");
  // 最长连续跨断档取最长段
  const gap = streaks(
    mk(["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-10", "2026-01-11"]),
    "2026-02-01",
  );
  assert.equal(gap.longest, 3);
  assert.equal(gap.longestFrom, "2026-01-01");
  // 空集
  assert.equal(streaks(new Set(), "2026-10-12").longest, 0);
});

test("口径：internal-only 日不算活跃日；mainTokens 四类合计", () => {
  const days = [
    day("2026-10-11", { input: 100, output: 10, cacheRead: 1000, cacheWrite: 5 }),
    day("2026-10-12", { sessions: 0, internalTokens: 88, internalSessions: 1 }),
  ];
  assert.equal(mainTokens(days[0]), 1115);
  const active = activeMainDays(days);
  assert.ok(active.has("2026-10-11"));
  assert.ok(!active.has("2026-10-12"), "internal-only 日不进活跃口径");
});

test("yearStats：窗口边界计入/不计入，峰值日正确", () => {
  const days = [
    day("2025-12-31", { input: 50 }),
    day("2026-01-01", { input: 10, output: 5 }),
    day("2026-08-14", { input: 100, output: 50, cacheRead: 200 }),
    day("2026-12-31", { input: 999 }), // 当年未来（窗口 end=今天）不该计入
  ];
  const s = yearStats(days, "2026-01-01", "2026-10-12");
  assert.equal(s.activeDays, 2);
  assert.equal(s.peakTokens, 350);
  assert.equal(s.peakDay, "2026-08-14");
});

test("activityDatePhrase：中文日期 + 周几 + 今天注记", () => {
  assert.equal(activityDatePhrase("2026-10-12", "2026-10-12"), "10月12日 周一（今天）");
  assert.equal(activityDatePhrase("2026-10-14", "2026-10-12"), "10月14日 周三");
  assert.equal(activityDatePhrase("2026-01-04", "2026-10-12"), "1月4日 周日");
});

test("shiftDay 跨月跨年", () => {
  assert.equal(shiftDay("2026-03-01", -1), "2026-02-28");
  assert.equal(shiftDay("2025-02-28", 1), "2025-03-01");
  assert.equal(shiftDay("2026-12-31", 1), "2027-01-01");
});

test("heatCellPx：9–17 夹紧，17 以上不再抬（2026-11-05 由 28 收）", () => {
  assert.equal(HEAT_CELL_MIN_PX, 9);
  assert.equal(heatCellPx(400, 53), HEAT_CELL_MIN_PX);
  // 常规卡宽约 918：floor((918-22)/53)-3 = 13，吃满而不是停在更小档
  assert.equal(heatCellPx(918, 53), 13);
  // 1440 限宽页卡内约 1360：原先吃满到 22，现封顶 17
  assert.equal(heatCellPx(1360, 53), 17);
  // 再宽也停在上限，不再长成地砖
  assert.equal(heatCellPx(1720, 53), HEAT_CELL_MAX_PX);
  assert.equal(heatCellPx(4000, 53), HEAT_CELL_MAX_PX);
  // 2026-10-31 窄卡实测：卡内约 773、57 周——旧下限 11 要 820 出滚动条，现在 10px 放得下
  assert.equal(heatCellPx(773, 57), 10);
  // 算出的边长放回表格宽度公式（22 + (cell+3)×周数）不得超出可用宽度
  for (const dpr of [1, 1.25, 2, 3]) {
    for (const avail of [700, 773, 918, 1360]) {
      const cell = heatCellPx(avail, 57, dpr);
      if (cell > HEAT_CELL_MIN_PX) assert.ok(22 + (cell + 3) * 57 <= avail, `avail ${avail} dpr ${dpr}`);
    }
  }
});

test("heatCellPx：整数倍屏按设备像素分档，非整数缩放仍按整 px", () => {
  // 2x：(918-22)/53-3 = 13.9 → 13.5（整 px 只能停在 13，窗口多拉半档就该长）
  assert.equal(heatCellPx(918, 53, 2), 13.5);
  assert.equal(heatCellPx(918, 53, 3), 13 + 2 / 3);
  // 每格边长 × dpr 必须是整设备像素，列与列宽窄才一致
  for (const avail of [773, 918, 1111, 1360]) {
    for (const dpr of [2, 3]) {
      const v = heatCellPx(avail, 57, dpr) * dpr;
      assert.ok(Math.abs(v - Math.round(v)) < 1e-9, `avail ${avail} dpr ${dpr}`);
    }
  }
  // 125% / 150%：3px 间距本就落不到整设备像素，维持整 CSS px，与 dpr=1 同值
  assert.equal(heatCellPx(918, 53, 1.25), 13);
  assert.equal(heatCellPx(918, 53, 1.5), 13);
});

test("heatLayout：宽卡先留统计栏、格子在剩下里取最大；留了栏格子不到 12 就不并排", async () => {
  const { heatLayout } = await import("../src/usage-activity.ts");
  // 1440 页卡内约 1328、57 周：留 232 后 floor((1096-22)/57)-3 = 15 → 并排，网格 22+18×57 = 1048，加栏 1280，几乎吃满
  assert.deepEqual(heatLayout(1328, 57), { cell: 15, side: true });
  // 窄卡 918：留栏后只剩 8 → 不并排，格子按整卡 12
  assert.deepEqual(heatLayout(918, 57), { cell: 12, side: false });
  // 再宽也只到 17
  assert.deepEqual(heatLayout(2400, 57), { cell: 17, side: true });
});

test("parsePinnedHeatmapAgents / togglePinnedHeatmapAgent：解析去重、显式空数组与切换", () => {
  assert.equal(parsePinnedHeatmapAgents(null), null);
  assert.equal(parsePinnedHeatmapAgents("not-json"), null);
  assert.equal(parsePinnedHeatmapAgents("{}"), null);
  assert.deepEqual(parsePinnedHeatmapAgents("[]"), []);
  assert.deepEqual(parsePinnedHeatmapAgents('["agy","claude","agy",123,""]'), ["agy", "claude"]);

  assert.deepEqual(togglePinnedHeatmapAgent(["agy", "claude"], "codex"), ["agy", "claude", "codex"]);
  assert.deepEqual(togglePinnedHeatmapAgent(["agy", "claude"], "claude"), ["agy"]);
  assert.deepEqual(togglePinnedHeatmapAgent(["agy"], "agy"), []);
});

test("partitionHeatmapAgents：自动模式按近 30 天用量优先，把近期主力（如 agy）排到顶栏", () => {
  const agents = ["claude", "grok", "codex", "agy", "kimi", "gemini"];
  const days = [
    // 几个月前 Grok 和 Claude 跑过很多，但近 30 天没怎么用 Grok
    {
      day: "2026-08-10",
      byAgent: [
        { agent: "grok", tokens: 500_000_000, sessions: 80 },
        { agent: "claude", tokens: 400_000_000, sessions: 60 },
        { agent: "kimi", tokens: 100_000_000, sessions: 20 },
      ],
    },
    // 近 30 天主力是 agy + claude + codex
    {
      day: "2026-12-05",
      byAgent: [
        { agent: "agy", tokens: 65_000_000, sessions: 12 },
        { agent: "claude", tokens: 4_000_000, sessions: 5 },
        { agent: "codex", tokens: 900_000, sessions: 2 },
      ],
    },
  ];

  const auto = partitionHeatmapAgents({
    agents,
    days,
    today: "2026-12-07",
    pinnedAgents: null,
  });
  assert.equal(auto.isCustom, false);
  assert.deepEqual(auto.primary, ["agy", "claude", "codex"]);
  assert.deepEqual(auto.overflow, ["grok", "kimi", "gemini"]);
  assert.deepEqual(auto.ranked, ["agy", "claude", "codex", "grok", "kimi", "gemini"]);

  // 用户手动固定：保留用户指定顺序，并忽略当前窗口不存在的旧 id
  const custom = partitionHeatmapAgents({
    agents,
    days,
    today: "2026-12-07",
    pinnedAgents: ["gemini", "agy", "nonexistent"],
  });
  assert.equal(custom.isCustom, true);
  assert.deepEqual(custom.primary, ["gemini", "agy"]);
  assert.deepEqual(custom.overflow, ["claude", "codex", "grok", "kimi"]);

  // 全部取消固定（显式空数组）：保持自定义态，全部收进「更多」方便重新勾选
  const empty = partitionHeatmapAgents({
    agents,
    days,
    today: "2026-12-07",
    pinnedAgents: [],
  });
  assert.equal(empty.isCustom, true);
  assert.deepEqual(empty.primary, []);
  assert.deepEqual(empty.overflow, auto.ranked);

  // 固定的 id 全部不在当前窗口中：回落自动模式，避免白框
  const stale = partitionHeatmapAgents({
    agents,
    days,
    today: "2026-12-07",
    pinnedAgents: ["old-agent"],
  });
  assert.equal(stale.isCustom, false);
  assert.deepEqual(stale.primary, ["agy", "claude", "codex"]);
});
