import assert from "node:assert/strict";
import test from "node:test";
import {
  entryPassesFilter,
  filterLitDismissed,
  groupEntriesByDay,
  watchKeywordLabel,
  includedLineFor,
  ledgerMarkFor,
  normalizedTitleSet,
  litInboxCandidates,
  litInboxForRegisteredProjects,
  litWatchFilterActive,
  litWatchFilterLabel,
  metricsTooltip,
  normalizeTitle,
  noteLinkForPaper,
  paperIsIncluded,
  relevanceRank,
  sourceDisplayName,
  watchEntryScanLine,
  entryInTrendBucket,
  trendBuckets,
  trendSparseLine,
  trendTickLabel,
  compactPubDate,
  shanghaiDay,
  undatedWatchRuns,
  parseWatchExplain,
  watchExplainPrompt,
  litWatchBodyOpenKey,
  parseLitWatchBodyOpen,
} from "../src/lit-watch.ts";
import type { WatchEntryDto } from "../src/lit-watch.ts";
import type { ScheduleDto } from "../src/types.ts";

let seq = 0;
function entry(patch: Partial<WatchEntryDto>): WatchEntryDto {
  seq += 1;
  return {
    id: `w-${seq}`,
    title: `Paper ${seq}`,
    source: "arxiv",
    authors: "",
    abstractFirst: "",
    keywordsHit: [],
    relevance: "待确认",
    journal: null,
    zhSummary: "",
    url: "",
    date: null,
    rawLineRange: [1, 1],
    metrics: null,
    explain: null,
    ...patch,
  };
}

// 固定「现在」为 2026-08-18（周二）本地正午，避开日界抖动
const NOW = new Date(2026, 7, 18, 12, 0, 0);

test("relevanceRank：推荐 > 相关 > 待确认/未知", () => {
  assert.ok(relevanceRank("推荐") < relevanceRank("相关"));
  assert.ok(relevanceRank("相关") < relevanceRank("待确认"));
  assert.equal(relevanceRank("未知值"), relevanceRank("待确认"));
});

test("groupEntriesByDay：今天/昨天/更早三桶，无 date 进更早，空桶不返回", () => {
  const groups = groupEntriesByDay(
    [
      entry({ id: "a", date: "2026-08-18", relevance: "待确认" }),
      entry({ id: "b", date: "2026-08-17", relevance: "推荐" }),
      entry({ id: "c", date: "2026-08-01", relevance: "相关" }),
      entry({ id: "d", date: null, relevance: "推荐" }),
      entry({ id: "e", date: "2026-08-18", relevance: "推荐" }),
    ],
    NOW,
  );
  assert.deepEqual(
    groups.map((g) => [g.key, g.label, g.entries.map((e) => e.id)]),
    [
      ["today", "今天", ["e", "a"]], // 组内按相关性：推荐排前
      ["yesterday", "昨天", ["b"]],
      ["earlier", "更早", ["d", "c"]], // 推荐排前；无 date 进更早
    ],
  );
});

test("groupEntriesByDay：坏日期串诚实落「更早」，不抛错", () => {
  const groups = groupEntriesByDay([entry({ date: "not-a-date" })], NOW);
  assert.deepEqual(groups.map((g) => g.key), ["earlier"]);
});

test("shanghaiDay：巡检完成时刻按上海日历日，跨过零点不算前一天", () => {
  assert.equal(shanghaiDay("2026-10-02T16:30:00Z"), "2026-10-03");
  assert.equal(shanghaiDay("2026-10-03T05:36:19Z"), "2026-10-03");
  assert.equal(shanghaiDay("not-a-date"), null);
  assert.equal(shanghaiDay(null), null);
});

test("undatedWatchRuns：只收已采纳且有新增的成功巡检，按上海日去重", () => {
  const schedule = {
    skill: "lit-watch",
    history: [
      {
        status: "ok",
        newEntries: 6,
        adopted: true,
        at: "2026-10-03T05:36:19Z",
        finishedAt: "2026-10-03T05:36:19Z",
      },
      { status: "timeout", newEntries: null, at: "2026-10-02T18:10:16Z" },
      {
        status: "ok",
        newEntries: 2,
        adopted: false,
        at: "2026-10-01T02:00:00Z",
        finishedAt: "2026-10-01T02:00:00Z",
      },
    ],
  };
  assert.deepEqual(undatedWatchRuns([schedule]), [{ day: "2026-10-03" }]);
  assert.deepEqual(undatedWatchRuns([{ skill: "other", history: schedule.history }]), []);
});

test("includedLineFor：作者在附年份（批次年），作者缺整段「待补」", () => {
  assert.deepEqual(
    includedLineFor(
      entry({
        title: "T",
        authors: "Vaswani et al.",
        source: "arxiv",
        url: "https://arxiv.org/abs/1",
        date: "2026-08-18",
      }),
    ),
    {
      title: "T",
      authorsYear: "Vaswani et al., 2026",
      source: "arxiv",
      link: "https://arxiv.org/abs/1",
    },
  );
  assert.equal(
    includedLineFor(entry({ authors: "  ", date: "2026-08-18" })).authorsYear,
    "待补",
  );
  assert.equal(
    includedLineFor(entry({ authors: "Vaswani et al.", date: null }))
      .authorsYear,
    "Vaswani et al.",
  );
  // 期刊论文的来源行第一段只是「期刊」：积累行要写期刊名
  assert.equal(
    includedLineFor(entry({ source: "期刊", journal: "Applied Catalysis B: Environment and Energy" })).source,
    "Applied Catalysis B: Environment and Energy",
  );
  assert.equal(includedLineFor(entry({ source: "期刊", journal: "  " })).source, "期刊");
});

test("normalizeTitle：小写、标点折叠为单空格", () => {
  assert.equal(
    normalizeTitle("Attention Is All You Need!"),
    "attention is all you need",
  );
  assert.equal(normalizeTitle("Deep-Residual  Learning"), "deep residual learning");
  assert.equal(normalizeTitle("  "), "");
});

test("normalizedTitleSet：清单行折成规范化标题集合，空白标题不入集合", () => {
  assert.deepEqual(
    [...normalizedTitleSet([
      { title: "Attention Is All You Need!" },
      { title: "  " },
      { title: "deep-residual learning" },
    ])].sort(),
    ["attention is all you need", "deep residual learning"],
  );
  assert.deepEqual([...normalizedTitleSet([])], []);
  assert.deepEqual([...normalizedTitleSet(null)], []);
});

test("ledgerMarkFor：书标双态两表并集，正典优先，规范化全等", () => {
  const included = normalizedTitleSet([{ title: "Attention Is All You Need!" }]);
  const reading = normalizedTitleSet([{ title: "Deep-Residual  Learning" }]);
  // 规范化后全等命中（大小写 / 标点 / 多空格不敏感）
  assert.equal(ledgerMarkFor("attention is all you need", included, reading), "included");
  assert.equal(ledgerMarkFor("Deep-Residual Learning", included, reading), "reading");
  // 两表都有：正典 included.md 优先
  assert.equal(
    ledgerMarkFor(
      "Attention Is All You Need",
      included,
      normalizedTitleSet([{ title: "ATTENTION IS ALL YOU NEED" }]),
    ),
    "included",
  );
  // 都不在 / 空标题
  assert.equal(ledgerMarkFor("Another Paper", included, reading), null);
  assert.equal(ledgerMarkFor("  ", included, reading), null);
  // 不做包含匹配：标题片段不算已积累
  assert.equal(ledgerMarkFor("Deep-Residual", included, reading), null);
});

test("noteLinkForPaper：来源行优先，其次文件名", () => {
  const links = [
    {
      notePath: "/p/notes/a.md",
      noteName: "a.md",
      pdfRel: "papers/foo.pdf",
    },
    {
      notePath: "/p/notes/attention-is-all-you-need.md",
      noteName: "attention-is-all-you-need.md",
      pdfRel: null,
    },
  ];
  assert.equal(
    noteLinkForPaper("papers/foo.pdf", links)?.notePath,
    "/p/notes/a.md",
  );
  assert.equal(
    noteLinkForPaper("papers/attention-is-all-you-need.pdf", links)?.noteName,
    "attention-is-all-you-need.md",
  );
  assert.equal(noteLinkForPaper("papers/other.pdf", links), null);
  assert.equal(
    noteLinkForPaper("papers\\foo.pdf", links)?.notePath,
    "/p/notes/a.md",
  );
});

test("paperIsIncluded：文件名与精读标题规范化匹配", () => {
  const included = [{ title: "Attention Is All You Need" }];
  assert.equal(
    paperIsIncluded("papers/attention-is-all-you-need.pdf", included),
    true,
  );
  assert.equal(paperIsIncluded("papers/unrelated.pdf", included), false);
});

function schedule(patch: Partial<ScheduleDto>): ScheduleDto {
  return {
    id: "s-1",
    name: "文献雷达",
    projectRoot: "/repo",
    skill: "lit-watch",
    profileId: null,
    frequency: "daily",
    weekday: null,
    hour: 9,
    minute: 0,
    enabled: true,
    lastRunAt: null,
    lastStatus: null,
    history: [],
    ...patch,
  };
}

test("litInboxCandidates：最近一次成功 run 有新命中且 24h 内才入选", () => {
  const now = Date.parse("2026-08-18T12:00:00Z");
  const fresh = schedule({
    id: "s-1",
    lastRunAt: "2026-08-18T09:00:00Z",
    lastStatus: "ok",
    history: [{ at: "2026-08-18T09:00:00Z", status: "ok", summary: "", newEntries: 3 }],
  });
  assert.deepEqual(litInboxCandidates([fresh], now), [
    {
      scheduleId: "s-1",
      projectRoot: "/repo",
      count: 3,
      at: "2026-08-18T09:00:00Z",
      runId: null,
      isolationPath: null,
      adopted: false,
    },
  ]);
  // 超过 24h 不再打扰
  const stale = schedule({
    id: "s-2",
    lastRunAt: "2026-08-16T09:00:00Z",
    lastStatus: "ok",
    history: [{ at: "2026-08-16T09:00:00Z", status: "ok", summary: "", newEntries: 3 }],
  });
  assert.deepEqual(litInboxCandidates([stale], now), []);
  // 最近一次成功 run 没有新命中（或老记录缺 newEntries）
  const zero = schedule({
    id: "s-3",
    lastRunAt: "2026-08-18T09:00:00Z",
    lastStatus: "ok",
    history: [{ at: "2026-08-18T09:00:00Z", status: "ok", summary: "", newEntries: 0 }],
  });
  const legacy = schedule({
    id: "s-4",
    lastRunAt: "2026-08-18T09:00:00Z",
    lastStatus: "ok",
    history: [{ at: "2026-08-18T09:00:00Z", status: "ok", summary: "" }],
  });
  assert.deepEqual(litInboxCandidates([zero, legacy], now), []);
  // 最近失败、上一次成功有新命中：仍按最近一次成功 run 计
  const failThenOk = schedule({
    id: "s-5",
    lastRunAt: "2026-08-18T10:00:00Z",
    lastStatus: "error",
    history: [
      { at: "2026-08-18T10:00:00Z", status: "error", summary: "超时" },
      { at: "2026-08-18T09:00:00Z", status: "ok", summary: "", newEntries: 2 },
    ],
  });
  assert.deepEqual(litInboxCandidates([failThenOk], now), []);
  // 最新一次成功运行后，随后失败不应刷新时间窗口或制造新的候选。
  const okThenFail = schedule({
    id: "s-6",
    lastRunAt: "2026-08-18T10:00:00Z",
    lastStatus: "ok",
    history: [
      { at: "2026-08-18T10:00:00Z", status: "ok", summary: "", newEntries: 2 },
      { at: "2026-08-17T09:00:00Z", status: "ok", summary: "", newEntries: 1 },
    ],
  });
  assert.deepEqual(litInboxCandidates([okThenFail], now).map((c) => [c.scheduleId, c.count]), [["s-6", 2]]);
  const pending = schedule({
    id: "s-7",
    lastRunAt: "2026-08-18T09:00:00Z",
    lastStatus: "ok",
    history: [{
      at: "2026-08-18T09:00:00Z",
      status: "ok",
      summary: "",
      newEntries: 2,
      runId: "run-1",
      isolationPath: "/Users/me/ccode/watch-worktrees/repo/s-7",
      adopted: false,
    }],
  });
  assert.deepEqual(litInboxCandidates([pending], now)[0]?.isolationPath, "/Users/me/ccode/watch-worktrees/repo/s-7");
  assert.equal(litInboxCandidates([pending], now)[0]?.adopted, false);
  // 2026-10-16 回归：后跑的 0 命中轮不得遮住前一轮未采纳的命中
  const zeroHidesNothing = schedule({
    id: "s-8",
    lastRunAt: "2026-08-18T11:00:00Z",
    lastStatus: "ok",
    history: [
      { at: "2026-08-18T11:00:00Z", status: "ok", summary: "", newEntries: 0 },
      { at: "2026-08-18T10:00:00Z", status: "ok", summary: "", newEntries: 1, adopted: false },
    ],
  });
  assert.deepEqual(litInboxCandidates([zeroHidesNothing], now).map((c) => [c.scheduleId, c.count, c.at]), [
    ["s-8", 1, "2026-08-18T10:00:00Z"],
  ]);
  // 最新一轮已采纳、更早一轮未采纳：提示指向未采纳的那轮
  const adoptedLatest = schedule({
    id: "s-9",
    lastRunAt: "2026-08-18T11:00:00Z",
    lastStatus: "ok",
    history: [
      { at: "2026-08-18T11:00:00Z", status: "ok", summary: "", newEntries: 3, adopted: true },
      { at: "2026-08-18T10:00:00Z", status: "ok", summary: "", newEntries: 1, adopted: false },
    ],
  });
  assert.deepEqual(litInboxCandidates([adoptedLatest], now).map((c) => [c.count, c.at]), [
    [1, "2026-08-18T10:00:00Z"],
  ]);
});

test("litInboxForRegisteredProjects：已删项目不进收件箱", () => {
  const candidates = [
    { scheduleId: "s-1", projectRoot: "/repo/alive", count: 2, at: "2026-08-18T09:00:00Z" },
    { scheduleId: "s-2", projectRoot: "/repo/综述文献", count: 3, at: "2026-08-18T09:00:00Z" },
  ];
  assert.deepEqual(
    litInboxForRegisteredProjects(candidates, ["/repo/alive"]).map((c) => c.scheduleId),
    ["s-1"],
  );
  assert.deepEqual(litInboxForRegisteredProjects(candidates, []), []);
});

test("watchKeywordLabel：来源后缀不进界面，数据原值保留", () => {
  assert.equal(watchKeywordLabel("关联推荐（S2）"), "关联推荐");
  assert.equal(watchKeywordLabel("镁硫电池"), "镁硫电池");
  assert.equal(watchKeywordLabel("关联推荐(S2)"), "关联推荐(S2)", "只剥全角括号后缀");
});

test("filterLitDismissed：忽略表内的条目被过滤", () => {
  const entries = [entry({ id: "w-1" }), entry({ id: "w-2" })];
  assert.deepEqual(
    filterLitDismissed(entries, new Set(["w-1"])).map((e) => e.id),
    ["w-2"],
  );
  assert.deepEqual(filterLitDismissed(entries, new Set()).length, 2);
});

test("sourceDisplayName：剥出版商括号尾巴", () => {
  assert.equal(
    sourceDisplayName("Advanced Functional Materials (Wiley)"),
    "Advanced Functional Materials",
  );
  assert.equal(
    sourceDisplayName("Industrial & Engineering Chemistry Research (ACS)"),
    "Industrial & Engineering Chemistry Research",
  );
  // 全角括号、多级尾巴
  assert.equal(sourceDisplayName(" Advanced Materials（Wiley） "), "Advanced Materials");
  assert.equal(sourceDisplayName("2D Materials (IOP) (UK)"), "2D Materials");
  // 无尾巴原样返回；整串就是括号（剥完为空）不剥
  assert.equal(sourceDisplayName("arxiv"), "arxiv");
  assert.equal(sourceDisplayName("(Wiley)"), "(Wiley)");
});

test("trendSparseLine：有数桶 ≤3 压成一句话，≥4 或全空出图", () => {
  const mk = (counts: number[]) =>
    counts.map((count, i) => ({
      start: new Date(2026, 7, 24 + i * 7),
      label: "",
      count,
      key: "",
      recommendedCount: 0,
    }));
  // 全空：不出一句话（走 note 空态）
  assert.equal(trendSparseLine(mk([0, 0, 0, 0, 0, 0, 0, 0]), "week"), null);
  // 只有本周有数：末桶写「本周」
  assert.equal(
    trendSparseLine(mk([0, 0, 0, 0, 0, 0, 0, 3]), "week"),
    "近 8 周只有本周有新命中，共 3 篇",
  );
  // 两桶有数：旧桶用短刻度 +「那周」，合计篇数
  assert.equal(
    trendSparseLine(mk([2, 0, 0, 0, 0, 0, 0, 5]), "week"),
    "近 8 周只有8/24 那周和本周有新命中，共 7 篇",
  );
  // 三桶有数：仍收起（阈值 ≤3）
  assert.ok(trendSparseLine(mk([1, 0, 1, 0, 0, 0, 0, 1]), "week") !== null);
  // 四桶有数：出图，不再压行
  assert.equal(trendSparseLine(mk([1, 1, 1, 0, 0, 0, 1, 1]), "week"), null);
});

test("trendTickLabel：日/周横轴写月/日，月写 N月；完整周名仍在 label", () => {
  const mon = new Date(2026, 7, 24);
  assert.equal(trendTickLabel("week", mon), "8/24");
  assert.equal(trendTickLabel("day", mon), "8/24");
  assert.equal(trendTickLabel("month", new Date(2026, 9, 1)), "10月");
  const week = trendBuckets([], "week", new Date(2026, 7, 26));
  assert.equal(week[7]!.label, "8月24日周", "悬浮提示/读屏用的长名不变");
});

test("compactPubDate：当年省年份，跨年与非标准格式原样", () => {
  const now = new Date(2026, 9, 16);
  assert.equal(compactPubDate("2026-10-09", now), "10-09");
  assert.equal(compactPubDate("2025-12-30", now), "2025-12-30");
  assert.equal(compactPubDate("2026-10", now), "2026-10");
  assert.equal(compactPubDate(" 2026-01-02 ", now), "01-02");
});

test("trendBuckets：日/周/月三粒度按日历对齐计数", () => {
  const mk = (date: string): WatchEntryDto =>
    ({ ...entry({}), date, id: "w-" + date });
  const now = new Date(2026, 9, 14); // 2026-10-14 周三
  // 日：今天 2 篇、昨天 1 篇 → 14 桶，末桶 2、次末桶 1
  const dayRows = [mk("2026-10-14"), mk("2026-10-14"), mk("2026-10-13")];
  const dayBuckets = trendBuckets(dayRows, "day", now);
  assert.equal(dayBuckets.length, 14);
  assert.equal(dayBuckets[13]!.count, 2, "今天的命中进末桶");
  assert.equal(dayBuckets[12]!.count, 1);
  assert.equal(dayBuckets[13]!.label, "10/14");
  // 周：本周（10/12 起）3 篇进末桶；上周一的落到倒数第二桶
  const weekRows = [...dayRows, mk("2026-10-08")];
  const weekBuckets = trendBuckets(weekRows, "week", now);
  assert.equal(weekBuckets.length, 8);
  assert.equal(weekBuckets[7]!.count, 3);
  assert.equal(weekBuckets[6]!.count, 1);
  // 月：10 月 3 篇、9 月 1 篇 → 6 桶，末桶 3、前一桶 1
  const monthRows = [...dayRows, mk("2026-09-02")];
  const monthBuckets = trendBuckets(monthRows, "month", now);
  assert.equal(monthBuckets.length, 6);
  assert.equal(monthBuckets[5]!.count, 3);
  assert.equal(monthBuckets[4]!.count, 1);
  assert.equal(monthBuckets[5]!.label, "10月");
  // key 与推荐计数：推荐条目进上层段、key 可作筛选键
  const recRow: WatchEntryDto = { ...entry({ relevance: "推荐" }), date: "2026-10-14" };
  const normRow: WatchEntryDto = { ...entry({ relevance: "相关" }), date: "2026-10-14" };
  const mix = trendBuckets([recRow, normRow], "day", now);
  assert.equal(mix[13]!.count, 2);
  assert.equal(mix[13]!.recommendedCount, 1);
  assert.equal(mix[13]!.key, "2026-10-14");
  assert.ok(entryInTrendBucket(recRow, "day", "2026-10-14"));
  assert.ok(!entryInTrendBucket(recRow, "day", "2026-10-13"));
  assert.ok(!entryInTrendBucket({ ...entry({}), date: null }, "day", "2026-10-14"), "无日期不进任何桶");
  // 周粒度：同一周的两天命中同一 key
  assert.equal(
    bucketKeyOfWeek(trendBuckets([recRow], "week", now), recRow),
    true,
  );
  function bucketKeyOfWeek(bs: ReturnType<typeof trendBuckets>, e: WatchEntryDto): boolean {
    return bs.some((b) => b.count === 1 && entryInTrendBucket(e, "week", b.key));
  }
});

test("watchEntryScanLine：只出中文一句话（期刊·日期在行内固定区，不进截断串）", () => {
  assert.equal(
    watchEntryScanLine(
      entry({
        zhSummary: "镁电池正极仍缺合适材料",
        journal: "Nature Energy (Wiley)",
        source: "arxiv",
        abstractFirst: "Magnesium-ion batteries are promising.",
      }),
    ),
    "镁电池正极仍缺合适材料",
  );
  assert.equal(
    watchEntryScanLine(
      entry({ zhSummary: "", journal: null, source: "arxiv" }),
    ),
    "",
  );
  assert.equal(
    watchEntryScanLine(entry({ zhSummary: "  ", journal: null, source: "" })),
    "",
  );
});

test("metricsTooltip：动态年份 + 刊数 + 下载时间 + 上游新版提示", () => {
  const rel = (iso: string | null) => (iso ? `<${iso}>` : "");
  const status = { journalCount: 20000, downloadedAt: "2026-06-20", jcrYear: 2026, fqbYear: 2025 };
  // 常规：按实际年份拼接 + 自动定期更新说明
  assert.equal(
    metricsTooltip(status, null, rel),
    "JCR 2026 + 中科院分区表 2025 · 20000 种期刊 · 下载于 <2026-06-20>；自动定期更新，点我可立即刷新",
  );
  // 查过上游但无新版：同口径
  assert.equal(
    metricsTooltip(
      status,
      { upstreamUpdatedAt: "2026-06-01", hasUpdate: false },
      rel,
    ),
    "JCR 2026 + 中科院分区表 2025 · 20000 种期刊 · 下载于 <2026-06-20>；自动定期更新，点我可立即刷新",
  );
  // 有新版：改口「点我更新」并带上游时间
  assert.equal(
    metricsTooltip(
      status,
      { upstreamUpdatedAt: "2026-07-01", hasUpdate: true },
      rel,
    ),
    "JCR 2026 + 中科院分区表 2025 · 20000 种期刊 · 下载于 <2026-06-20>；上游已有新版（<2026-07-01>），点我更新",
  );
  // 缺年份与下载时间（手动导入或异常态）：回落通用表名且不拼「下载于」
  assert.equal(
    metricsTooltip({ journalCount: 5, downloadedAt: null }, null, rel),
    "JCR + 中科院分区表 · 5 种期刊；自动定期更新，点我可立即刷新",
  );
  // 仅有单表年份
  assert.equal(
    metricsTooltip({ journalCount: 12000, downloadedAt: null, jcrYear: 2026, fqbYear: null }, null, rel),
    "JCR 2026 · 12000 种期刊；自动定期更新，点我可立即刷新",
  );
  // 有新版但上游时间缺失：不给空括号
  assert.equal(
    metricsTooltip(status, { upstreamUpdatedAt: null, hasUpdate: true }, rel),
    "JCR 2026 + 中科院分区表 2025 · 20000 种期刊 · 下载于 <2026-06-20>；上游已有新版，点我更新",
  );
});

test("雷达筛选：active 判定 / 条目过滤 / 摘要文案（与 Rust 同口径）", () => {
  // active：全空 / null = 不筛选
  assert.equal(litWatchFilterActive(null), false);
  assert.equal(litWatchFilterActive({}), false);
  assert.equal(litWatchFilterActive({ topOnly: false }), false);
  assert.equal(litWatchFilterActive({ minIf: 10 }), true);
  assert.equal(litWatchFilterActive({ maxCasQuartile: 2 }), true);
  assert.equal(litWatchFilterActive({ topOnly: true }), true);

  // 选了条件但没有指标：不显示
  assert.equal(entryPassesFilter(null, { minIf: 10, topOnly: true }), false);
  const met = (
    impactFactor: string | null,
    casQuartile: number | null,
    top: boolean,
  ): WatchEntryDto["metrics"] => ({ impactFactor, casQuartile, top });

  // IF 门槛：低于阈值、缺失、不可解析都不显示；恰好等于通过
  assert.equal(entryPassesFilter(met("3.9", 3, false), { minIf: 10 }), false);
  assert.equal(entryPassesFilter(met("29.1", 3, false), { minIf: 10 }), true);
  assert.equal(entryPassesFilter(met("10", 3, false), { minIf: 10 }), true);
  assert.equal(entryPassesFilter(met(null, 3, false), { minIf: 10 }), false);
  assert.equal(entryPassesFilter(met("N/A", 3, false), { minIf: 10 }), false);

  // 分区：超过 N 区或不分区都不显示
  assert.equal(entryPassesFilter(met(null, 3, false), { maxCasQuartile: 2 }), false);
  assert.equal(entryPassesFilter(met(null, 1, false), { maxCasQuartile: 2 }), true);
  assert.equal(entryPassesFilter(met(null, null, false), { maxCasQuartile: 2 }), false);

  // TOP：已知非 TOP 排除；未知放行；条件之间是「且」
  assert.equal(entryPassesFilter(met(null, null, false), { topOnly: true }), false);
  assert.equal(entryPassesFilter(met(null, null, true), { topOnly: true }), true);
  assert.equal(
    entryPassesFilter(met("19.9", 1, true), { minIf: 10, maxCasQuartile: 2, topOnly: true }),
    true,
  );
  assert.equal(
    entryPassesFilter(met("19.9", 3, true), { minIf: 10, maxCasQuartile: 2, topOnly: true }),
    false,
  );

  // 摘要文案
  assert.equal(litWatchFilterLabel(null), "");
  assert.equal(litWatchFilterLabel({ minIf: 10 }), "IF≥10");
  assert.equal(litWatchFilterLabel({ maxCasQuartile: 1 }), "仅 1 区");
  assert.equal(
    litWatchFilterLabel({ minIf: 10, maxCasQuartile: 2, topOnly: true }),
    "IF≥10 · 2 区及以上 · 仅 TOP",
  );
});

test("watchExplainPrompt：五节快筛、有课题对准课题、禁止三行口号", () => {
  const e = entry({
    title: "Integrating complexing agents into organic anion electrolytes",
    authors: "Li et al.",
    source: "Journal of Materials Chemistry A",
    journal: "J. Mater. Chem. A",
    abstractFirst:
      "Mg-air batteries represent highly promising primary power sources due to their high energy density.",
  });
  const withTopic = watchExplainPrompt(e, "水系镁空气电池电解液");
  assert.ok(withTopic.includes("问题与动机"));
  assert.ok(withTopic.includes("做法与对象"));
  assert.ok(withTopic.includes("摘要声称的结果"));
  assert.ok(withTopic.includes("局限与未写明"));
  assert.ok(withTopic.includes("对本课题的用处"));
  assert.ok(withTopic.includes("本课题：水系镁空气电池电解液"));
  assert.ok(!withTopic.includes("适用研究方向"));
  assert.ok(!withTopic.includes("每行不超过 40 字"));
  const noTopic = watchExplainPrompt(e, "  ");
  assert.ok(noTopic.includes("适用研究方向"));
  assert.ok(!noTopic.includes("本课题："));
});

test("parseWatchExplain：按小标题拆节，前言丢掉，对不上回落 null", () => {
  const ok = parseWatchExplain(`开场白应丢掉
问题与动机
针对水系镁空气电池电解液中的络合问题。

做法与对象
把络合剂引入有机阴离子电解液。

摘要声称的结果
摘要声称可提升放电性能。摘要未写明具体容量。

局限与未写明
循环寿命与全电池数据摘要未写明。

适用研究方向
海洋电化学储能。
`);
  assert.ok(ok);
  assert.equal(ok.length, 5);
  assert.equal(ok[0].heading, "问题与动机");
  assert.ok(ok[0].body.includes("络合问题"));
  assert.equal(ok[4].heading, "适用研究方向");
  assert.equal(parseWatchExplain("1. 做了什么\n2. 为什么重要"), null);
});

test("雷达展开按项目记忆，无记录默认收起", () => {
  assert.equal(
    litWatchBodyOpenKey("/tmp/proj/"),
    "ccode.litWatch.bodyOpen./tmp/proj",
  );
  assert.equal(parseLitWatchBodyOpen(null), false);
  assert.equal(parseLitWatchBodyOpen("0"), false);
  assert.equal(parseLitWatchBodyOpen("1"), true);
});
