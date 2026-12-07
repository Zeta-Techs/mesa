import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  planSwipeTarget,
  planWheelStep,
  PLAN_WHEEL_IDLE,
  type PlanWheelState,
  formatPlanTimestamp,
  formatQuotaPoints,
  formatResetCountdown,
  formatResetPoint,
  gatewayHasPlanQuota,
  planAccountSuffix,
  planCapsuleLabel,
  planPrimaryWindowIndex,
  planProviderLabel,
  planRemainingPercent,
  planRemainingQuotaPair,
  planGatewayNameVisible,
  planLevelLabel,
  planQuotaDataAt,
  planResetCardHighlight,
  planResetClock,
  planResetRemain,
  planTabLabel,
  planWindowCaption,
  planWindowDurationMs,
  planWindowLabel,
  planWindowLimitLabel,
  planWindowPace,
  planWindowsByTightness,
  planWindowUnused,
  quotaBarLevel,
  quotaTone,
  resetCardExpiryNote,
} from "../src/plan-quota.ts";

// 2026-09-19 12:00:00 本地（Asia/Shanghai）的毫秒值——测试统一用显式 now
const NOW = new Date(2026, 8, 19, 12, 0, 0).getTime();

test("供应商显示名与切换标签", () => {
  assert.equal(planProviderLabel("zhipu"), "智谱");
  assert.equal(planProviderLabel("kimi"), "Kimi");
  assert.equal(planProviderLabel("minimax"), "MiniMax");
  assert.equal(planProviderLabel("claude"), "Claude");
  assert.equal(planProviderLabel("codex"), "Codex");
  assert.equal(planProviderLabel("agy"), "Antigravity");
  assert.equal(planProviderLabel("other-x"), "other-x");
  // 同供应商单网关：标签只有供应商名；多网关：追加去重后的区分后缀，不叠写品牌前缀
  assert.equal(planTabLabel({ provider: "kimi", gatewayName: "Kimi 主力" }, 1), "Kimi");
  assert.equal(
    planTabLabel({ provider: "kimi", gatewayName: "Kimi 备用" }, 2),
    "Kimi · 备用",
  );
  assert.equal(
    planTabLabel({ provider: "agy", gatewayName: "Antigravity · tzhong911425" }, 2),
    "Antigravity · tzhong911425",
  );
  assert.equal(
    planTabLabel({ provider: "claude", gatewayName: "官方账号" }, 2),
    "Claude · 官方账号",
  );
  assert.equal(
    planTabLabel({ provider: "claude", gatewayName: "个人号" }, 2),
    "Claude · 个人号",
  );
  assert.equal(
    planTabLabel({ provider: "zhipu", gatewayName: "智谱备用" }, 2),
    "智谱 · 备用",
  );
  assert.equal(planTabLabel({ provider: "agy", gatewayName: "Antigravity" }, 2), "Antigravity");
});

test("账号后缀提取与卡头胶囊紧凑命名", () => {
  assert.equal(planAccountSuffix("Antigravity · tzhong911425", "agy"), "tzhong911425");
  assert.equal(planAccountSuffix("agy - work", "agy"), "work");
  assert.equal(planAccountSuffix("Kimi 备用", "kimi"), "备用");
  assert.equal(planAccountSuffix("智谱备用", "zhipu"), "备用");
  assert.equal(planAccountSuffix("GLM", "zhipu"), null);
  assert.equal(planAccountSuffix("Glmtech", "zhipu"), "Glmtech");
  // 带品牌图标时，多账号优先只放区分名，避免把卡头胶囊挤成 `Anti...`
  assert.equal(
    planCapsuleLabel({ provider: "agy", gatewayName: "Antigravity · tzhong911425" }, 2, true),
    "tzhong911425",
  );
  assert.equal(
    planCapsuleLabel({ provider: "agy", gatewayName: "Antigravity · tzhong911425" }, 2, false),
    "Antigravity · tzhong911425",
  );
  assert.equal(
    planCapsuleLabel({ provider: "agy", gatewayName: "Antigravity · tzhong911425" }, 1, true),
    "tzhong911425",
  );
  assert.equal(
    planCapsuleLabel({ provider: "agy", gatewayName: "官方账号" }, 1, true),
    "Antigravity",
  );
  assert.equal(
    planCapsuleLabel({ provider: "zhipu", gatewayName: "智谱备用" }, 1, true),
    "智谱备用",
  );
});

test("网关名与供应商同义或固定「官方账号」时不盖掉品牌名（GLM 撞智谱徽章）", () => {
  assert.ok(!planGatewayNameVisible("GLM", "zhipu"));
  assert.ok(!planGatewayNameVisible("glm 2", "zhipu"));
  assert.ok(!planGatewayNameVisible("智谱", "zhipu"));
  assert.ok(!planGatewayNameVisible("Kimi", "kimi"));
  assert.ok(!planGatewayNameVisible("MiniMax", "minimax"));
  assert.ok(!planGatewayNameVisible("官方账号", "claude"));
  assert.ok(!planGatewayNameVisible("官方账号", "agy"));
  assert.ok(!planGatewayNameVisible(null, "zhipu"));
  // 有实际区分信息的名字保留
  assert.ok(planGatewayNameVisible("智谱备用", "zhipu"));
  assert.ok(planGatewayNameVisible("Zeta-22", "zhipu"));
  assert.ok(planGatewayNameVisible("公司号", "zhipu"));
  assert.ok(planGatewayNameVisible("Kimi 主力", "kimi"));
});

test("套餐等级精简（GLM / Google AI 前缀与 Plan 后缀剥掉）", () => {
  assert.equal(planLevelLabel("GLM Coding Max"), "Max");
  assert.equal(planLevelLabel("GLM Coding Lite"), "Lite");
  assert.equal(planLevelLabel("Google AI Pro"), "Pro");
  assert.equal(planLevelLabel("Google AI Ultra"), "Ultra");
  assert.equal(planLevelLabel("MaxPlan"), "Max");
  assert.equal(planLevelLabel("glm coding pro"), "Pro");
  // 全小写等级首字母大写（智谱实测回 "max"）；已带大写/非纯字母的原样
  assert.equal(planLevelLabel("max"), "Max");
  assert.equal(planLevelLabel("air"), "Air");
  assert.equal(planLevelLabel("Max"), "Max");
  assert.equal(planLevelLabel("GLM-4"), "GLM-4");
  assert.equal(planLevelLabel(null), null);
  assert.equal(planLevelLabel("  "), null);
});

test("窗口名映射与未知值透传", () => {
  assert.equal(planWindowLabel("five_hour"), "5 小时");
  assert.equal(planWindowLabel("weekly"), "本周");
  assert.equal(planWindowLabel("monthly"), "本月");
  assert.equal(planWindowLabel("agy_argon_weekly"), "Argon 本周");
  assert.equal(planWindowLabel("custom-x"), "custom-x");
});

test("底栏浮层每窗小标题写「限额」", () => {
  assert.equal(planWindowLimitLabel("five_hour"), "5 小时限额");
  assert.equal(planWindowLimitLabel("weekly"), "每周限额");
  assert.equal(planWindowLimitLabel("monthly"), "每月限额");
  assert.equal(planWindowLimitLabel("credits"), "额度");
  assert.equal(planWindowLimitLabel("agy_argon_weekly"), "Argon 每周限额");
  assert.equal(planWindowLimitLabel("custom-x"), "custom-x");
});

test("重置时间点为官方风格的具体时刻（精确到秒）", () => {
  const sameDay = new Date(2026, 8, 19, 15, 30, 45).getTime();
  assert.equal(formatPlanTimestamp(sameDay, NOW), "15:30:45");
  const nextDay = new Date(2026, 8, 20, 8, 5, 0).getTime();
  assert.equal(formatPlanTimestamp(nextDay, NOW), "09-20 08:05:00");
  // 窗口重置主显示：具体时间点；倒计时留在悬停
  assert.equal(formatResetPoint(nextDay, NOW), "09-20 08:05:00 重置");
  assert.equal(formatResetPoint(null, NOW), null);
  assert.equal(formatResetCountdown(nextDay, NOW), "20 小时 5 分后重置");
  assert.equal(formatResetCountdown(NOW - 1, NOW), "已到重置时间");
});

test("进度分档边界", () => {
  assert.equal(quotaBarLevel(69.9), "ok");
  assert.equal(quotaBarLevel(70), "warn");
  assert.equal(quotaBarLevel(89.9), "warn");
  assert.equal(quotaBarLevel(90), "danger");
});

test("分档颜色：正常档不着色，只有警示/危急上语义色", () => {
  assert.equal(quotaTone(0).bar, "bg-cta");
  assert.equal(quotaTone(0).text, "text-l1");
  assert.equal(quotaTone(69.9).text, "text-l1");
  assert.equal(quotaTone(70).bar, "bg-warn-text");
  assert.equal(quotaTone(70).text, "text-warn-text");
  assert.equal(quotaTone(95).bar, "bg-err-text");
  assert.equal(quotaTone(95).text, "text-err-text");
});

test("窗口没用过 → 标黄劝退（注意：只劝，不禁用按钮；后端 use 不校验用量，点了真扣一张）", () => {
  const w = (window: string, usedPercent: number) => ({ window, usedPercent });
  // 本机实况：5 小时 0%（标黄劝退） / 周 100%（正常，不劝）
  assert.equal(planWindowUnused([w("five_hour", 0), w("weekly", 100)], "five_hour"), true);
  assert.equal(planWindowUnused([w("five_hour", 0), w("weekly", 100)], "weekly"), false);
  assert.equal(planWindowUnused([w("five_hour", 0.4)], "five_hour"), false);
  // 供应商没回这个窗：不标黄，不误报"没用过"
  assert.equal(planWindowUnused([w("five_hour", 0)], "weekly"), false);
  assert.equal(planWindowUnused([], "five_hour"), false);
});

test("主窗口挑最紧的那个（本机实测：5 小时 0% / 周 100% 必须锚周窗）", () => {
  const w = (window: string, usedPercent: number) => ({ window, usedPercent });
  // 后端恒按 5 小时 → 周输出；本机实况：周窗爆掉、5h 全新
  assert.equal(
    planPrimaryWindowIndex([w("five_hour", 0), w("weekly", 100)]),
    1,
  );
  assert.equal(planPrimaryWindowIndex([w("five_hour", 91), w("weekly", 42)]), 0);
  // 并列不换人（稳版面）：靠前的 5 小时留着
  assert.equal(planPrimaryWindowIndex([w("five_hour", 50), w("weekly", 50)]), 0);
  // 单窗与三窗
  assert.equal(planPrimaryWindowIndex([w("five_hour", 12)]), 0);
  assert.equal(
    planPrimaryWindowIndex([w("five_hour", 10), w("weekly", 20), w("monthly", 30)]),
    2,
  );
  // 空数组不给 0（调用方必须判，防越界取 undefined 当窗口渲染）
  assert.equal(planPrimaryWindowIndex([]), -1);
  assert.equal(planWindowCaption("five_hour"), "5 小时剩余");
  assert.equal(planWindowCaption("weekly"), "本周剩余");
  assert.equal(planWindowCaption("monthly"), "本月剩余");
  assert.equal(planRemainingPercent(23), 77);
  assert.equal(planRemainingPercent(0), 100);
  assert.equal(planRemainingPercent(100), 0);
  assert.equal(planRemainingPercent(115), 0);
  assert.equal(planRemainingPercent(-5), 100);
});

test("双窗同构：最紧的排第一，其余保持原序", () => {
  const w = (window: string, usedPercent: number) => ({ window, usedPercent });
  const rows = [w("five_hour", 0), w("weekly", 100)];
  assert.deepEqual(
    planWindowsByTightness(rows).map((x) => x.window),
    ["weekly", "five_hour"],
  );
  // 已经最紧的不用挪
  assert.deepEqual(
    planWindowsByTightness([w("five_hour", 91), w("weekly", 42)]).map((x) => x.window),
    ["five_hour", "weekly"],
  );
  assert.deepEqual(planWindowsByTightness([]), []);
});

test("重置卡只高亮最紧且危急的那张，不禁用另一张", () => {
  const w = (window: string, usedPercent: number) => ({ window, usedPercent });
  const tight = [w("five_hour", 0), w("weekly", 100)];
  assert.equal(planResetCardHighlight(tight, "weekly"), true);
  assert.equal(planResetCardHighlight(tight, "five_hour"), false);
  // 都没到危急档：不高亮
  assert.equal(
    planResetCardHighlight([w("five_hour", 40), w("weekly", 60)], "weekly"),
    false,
  );
  // 5 小时 95% 更紧：高亮 5 小时
  assert.equal(
    planResetCardHighlight([w("five_hour", 95), w("weekly", 80)], "five_hour"),
    true,
  );
  assert.equal(
    planResetCardHighlight([w("five_hour", 95), w("weekly", 80)], "weekly"),
    false,
  );
});

test("配额点数格式化：千分位手写（不依赖 locale），小数留一位", () => {
  assert.equal(formatQuotaPoints(0), "0");
  assert.equal(formatQuotaPoints(80), "80");
  assert.equal(formatQuotaPoints(28000), "28,000");
  assert.equal(formatQuotaPoints(140023), "140,023");
  assert.equal(formatQuotaPoints(1234567), "1,234,567");
  assert.equal(formatQuotaPoints(12.5), "12.5");
  assert.equal(formatQuotaPoints(1234.56), "1,234.6");
  assert.equal(formatQuotaPoints(Number.NaN), "—");
});

test("绝对值行：只给百分比（或只给总量）不摆半截数", () => {
  // 剩余绝对值：80k / 140k → 剩 60k；0 用量 → 满总量；超发封底 0
  assert.equal(planRemainingQuotaPair(80000, 140000), "60,000 / 140,000");
  assert.equal(planRemainingQuotaPair(0, 28000), "28,000 / 28,000");
  assert.equal(planRemainingQuotaPair(140023, 140000), "0 / 140,000");
  assert.equal(planRemainingQuotaPair(null, 28000), null);
  assert.equal(planRemainingQuotaPair(5, null), null);
});

test("卡面倒计时只写还剩多久，时刻放悬停", () => {
  const in20h = new Date(2026, 8, 20, 8, 5, 0).getTime();
  assert.equal(planResetRemain(in20h, NOW), "还有 20 小时 5 分");
  const in6d = new Date(2026, 8, 26, 15, 0, 0).getTime();
  assert.equal(planResetRemain(in6d, NOW), "还有 7 天 3 小时");
  assert.equal(planResetRemain(NOW - 1, NOW), "已到重置时间");
  assert.equal(planResetRemain(null, NOW), null);
});

test("浮层行尾短重置时刻：今天只写时刻，明天写明天，一周内写周几，更远写日期", () => {
  // NOW = 2026-09-19 周六 12:00
  assert.equal(planResetClock(new Date(2026, 8, 19, 14, 0, 0).getTime(), NOW), "14:00 重置");
  assert.equal(planResetClock(new Date(2026, 8, 20, 8, 5, 0).getTime(), NOW), "明天 08:05 重置");
  assert.equal(planResetClock(new Date(2026, 8, 21, 5, 0, 0).getTime(), NOW), "周一 05:00 重置");
  assert.equal(planResetClock(new Date(2026, 8, 25, 23, 0, 0).getTime(), NOW), "周五 23:00 重置");
  // 第 7 天与今天同为周六，写日期免得读成今天
  assert.equal(planResetClock(new Date(2026, 8, 26, 9, 0, 0).getTime(), NOW), "09-26 09:00 重置");
  assert.equal(planResetClock(NOW - 1, NOW), "已到重置时间");
  assert.equal(planResetClock(null, NOW), null);
});

test("重置卡期限附注：卡面只写日期，时刻放悬停", () => {
  const day = 86_400_000;
  const far = resetCardExpiryNote(NOW + 27 * day, NOW);
  assert.equal(far?.text, "有效期至 10-16 · 剩 27 天");
  assert.equal(far?.urgent, false);
  assert.match(far?.title ?? "", /10-16 12:00:00/);
  const soon = resetCardExpiryNote(NOW + 3 * day, NOW);
  assert.equal(soon?.urgent, true);
  assert.match(soon?.text ?? "", /剩 3 天$/);
  const past = resetCardExpiryNote(NOW - 1, NOW);
  assert.equal(past?.urgent, true);
  assert.match(past?.text ?? "", /已到期$/);
  assert.equal(resetCardExpiryNote(null, NOW), null);
});

test("骨架占位判定与后端探测同口径", () => {
  const gw = (url: string) => ({ slots: { anthropic: url } });
  assert.ok(gatewayHasPlanQuota(gw("https://open.bigmodel.cn/api/anthropic")));
  assert.ok(gatewayHasPlanQuota(gw("https://api.z.ai/api/paas/v4")));
  assert.ok(gatewayHasPlanQuota(gw("https://api.kimi.com/coding")));
  assert.ok(gatewayHasPlanQuota(gw("https://api.minimaxi.com/api/paas/v4")));
  assert.ok(gatewayHasPlanQuota({ slots: { openai: "https://api.minimax.io/v1" } }));
  assert.ok(gatewayHasPlanQuota(gw("https://api.minimax.cn/anthropic")));
  assert.ok(gatewayHasPlanQuota(gw("https://api.kimi.ai/coding/v1")));
  // 普通按量付费端点不命中
  assert.ok(!gatewayHasPlanQuota(gw("https://api.deepseek.com/v1")));
  assert.ok(!gatewayHasPlanQuota(gw("https://api.moonshot.cn/v1")));
  assert.ok(!gatewayHasPlanQuota({ slots: null }));
});

test("编程套餐端点识别与后端 is_coding_plan_url 共读 tests/fixtures/coding-plan-urls.json", () => {
  const doc = JSON.parse(readFileSync("tests/fixtures/coding-plan-urls.json", "utf8")) as {
    cases: { url: string; plan: boolean }[];
  };
  assert.ok(doc.cases.length >= 10);
  for (const c of doc.cases) {
    assert.equal(gatewayHasPlanQuota({ slots: { openai: c.url } }), c.plan, c.url);
  }
});

test("缓存数据标注", () => {
  assert.equal(planQuotaDataAt(NOW, false), null);
  assert.equal(planQuotaDataAt(NOW - 3600_000, true), "数据截至 11:00");
});

test("收起态滑动切换：前后各一家，到头不回绕", () => {
  const ids = ["g1", "official:claude-code", "official:codex"];
  assert.equal(planSwipeTarget(ids, "g1", 1), "official:claude-code");
  assert.equal(planSwipeTarget(ids, "official:codex", 1), "official:codex");
  assert.equal(planSwipeTarget(ids, "g1", -1), "g1");
  assert.equal(planSwipeTarget(ids, null, 1), "official:claude-code");
  assert.equal(planSwipeTarget(ids, "gone", 1), "official:claude-code");
  assert.equal(planSwipeTarget([], null, 1), null);
});

/** 按 16ms 一帧喂一串横向位移，返回触发序列 */
function feed(st: PlanWheelState, dxs: number[], t0: number, dy = 0) {
  const steps: number[] = [];
  let t = t0;
  for (const dx of dxs) {
    const r = planWheelStep(st, dx, dy, t);
    st = r.state;
    if (r.step) steps.push(r.step);
    t += 16;
  }
  return { st, steps, t };
}
/** 一次轻扫：手指几帧 + 衰减惯性 */
const flick = (sign: number) => [8, 14, 20, 16, 10, 7, 5, 4, 3, 2, 2, 1, 1, 1].map((v) => v * sign);

test("一次轻扫连惯性只切一家", () => {
  assert.deepEqual(feed(PLAN_WHEEL_IDLE, flick(1), 0).steps, [1]);
  assert.deepEqual(feed(PLAN_WHEEL_IDLE, flick(-1), 0).steps, [-1]);
});

test("快扫时手指还在加速，不算扫了两次", () => {
  assert.deepEqual(feed(PLAN_WHEEL_IDLE, [15, 25, 41, 60, 45, 30, 18, 10, 6, 3, 1], 0).steps, [1]);
});

test("惯性没停时反向轻扫立刻生效", () => {
  const a = feed(PLAN_WHEEL_IDLE, flick(1).slice(0, 8), 0);
  const b = feed(a.st, flick(-1), a.t);
  assert.deepEqual([...a.steps, ...b.steps], [1, -1]);
});

test("惯性里同向再扫一次也算", () => {
  const a = feed(PLAN_WHEEL_IDLE, flick(1).slice(0, 9), 0);
  const b = feed(a.st, flick(1), a.t);
  assert.deepEqual([...a.steps, ...b.steps], [1, 1]);
});

test("没滑够的残量不带进下一次", () => {
  const a = feed(PLAN_WHEEL_IDLE, [10, 10], 0);
  assert.deepEqual(a.steps, []);
  // 停顿后再来一次同样小的轻扫：不该因为攒着的 20 而触发
  assert.deepEqual(feed(a.st, [10, 10], a.t + 500).steps, []);
  // 反向也不用先抵消残量
  assert.deepEqual(feed(a.st, [-12, -12, -12], a.t + 500).steps, [-1]);
});

test("竖着滚页面不切", () => {
  assert.deepEqual(feed(PLAN_WHEEL_IDLE, [5, 6, 7, 8, 9, 10], 0, 40).steps, []);
});

test("惯性尾巴忽大忽小、夹着空帧，不算又扫了一次", () => {
  const jitter = [8, 16, 22, 15, 9, 6, 3, 0, 4, 1, 6, 2, 5, 0, 3, 1, 4, 2];
  assert.deepEqual(feed(PLAN_WHEEL_IDLE, jitter, 0).steps, [1]);
});

test("订阅额度时间节奏竖线：准确识别消耗偏快、节奏平稳与余量充裕", () => {
  assert.equal(planWindowDurationMs("five_hour"), 5 * 3_600_000);
  assert.equal(planWindowDurationMs("weekly"), 7 * 86_400_000);
  assert.equal(planWindowDurationMs("credits"), null);

  // 5 小时窗口刚过 1 小时（剩 80% 时间），却已经用掉 45%（只剩 55%）→ 消耗偏快
  const fast = planWindowPace("five_hour", NOW + 4 * 3_600_000, 45, NOW);
  assert.ok(fast);
  assert.equal(Math.round(fast.expectedRemainPct), 80);
  assert.equal(Math.round(fast.elapsedPct), 20);
  assert.equal(fast.state, "fast");
  assert.equal(fast.label, "消耗偏快");

  // 7 天窗口过了 3.5 天（剩 50% 时间），只用掉 15%（剩 85%）→ 余量充裕
  const comfy = planWindowPace("weekly", NOW + 3.5 * 86_400_000, 15, NOW);
  assert.ok(comfy);
  assert.equal(Math.round(comfy.expectedRemainPct), 50);
  assert.equal(comfy.state, "comfortable");
  assert.equal(comfy.label, "余量充裕");

  // 5 小时窗口过了一半（剩 50% 时间），用掉 48%（剩 52%）→ 节奏平稳
  const steady = planWindowPace("five_hour", NOW + 2.5 * 3_600_000, 48, NOW);
  assert.ok(steady);
  assert.equal(steady.state, "steady");

  // 已到期或无固定窗口不画刻度
  assert.equal(planWindowPace("five_hour", NOW - 1000, 10, NOW), null);
  assert.equal(planWindowPace("credits", NOW + 3_600_000, 10, NOW), null);
});
