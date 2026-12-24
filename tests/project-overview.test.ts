import assert from "node:assert/strict";
import test from "node:test";
import { acceptanceEntryRow } from "../src/acceptance-log.ts";
import { buildProjectOverviewModel } from "../src/project-overview.ts";

const AUTO = "已合并进 master；非 Git 产物版本 36212280-40de-4464-9b90-39afb899a3fb";
const steps = ["检索", "精读", "大纲", "定稿"].map((name, i) => ({ name, workspaceName: `ws-${i}` }));
const human = (step: string, title: string, extra = {}) =>
  ({ step, title, guidance: "", target: "", timing: "after", detected: false, done: false, ...extra });

function model(over: Record<string, unknown> = {}) {
  return buildProjectOverviewModel({
    projectRoot: "/p/综述", project: null, config: { workMode: "research", steps, topic: "析氢稳定性" },
    workspaces: [], checklist: null, memoryEntries: [], impactReport: null, schedules: [], humanTasks: [],
    acceptanceLog: [{ goalName: "ws-0 / ccode/ws-0", kind: "pipeline_merge", note: AUTO, paths: [], versionId: "c4f678f1999a", decidedAt: "2026-12-24T17:07:59Z" }],
    now: new Date("2026-12-25T00:00:00Z"), timeZone: "Asia/Shanghai", ...over,
  } as unknown as Parameters<typeof buildProjectOverviewModel>[0]);
}
const section = (m: ReturnType<typeof model>, kind: string) => m.sections.find((s) => s.kind === kind);

test("概览：没有内容的分区不出现，不摆「当前无…」", () => {
  assert.deepEqual(model().sections.map((s) => s.kind), ["goal", "stages", "decisions"]);
});

test("概览：保存记录写步骤名和时间，不露内部版本号；人写的备注照原样", () => {
  const auto = section(model(), "decisions")!.rows[0]!;
  assert.equal(auto.label, "已保存「检索」");
  assert.equal(auto.meta, "12-25 01:07");
  assert.doesNotMatch(JSON.stringify(auto.label + auto.meta), /36212280|c4f678f1/);
  const byHand = section(model({ acceptanceLog: [{ goalName: "ws-0 / b", kind: "pipeline_merge", note: "检索式导师看过", paths: [], decidedAt: "" }] }), "decisions")!.rows[0]!;
  assert.equal(byHand.label, "检索式导师看过");
  assert.equal(byHand.meta, "检索");
  // 认不出的时区名不能让面板白屏
  assert.match(section(model({ timeZone: "本地时区 (UTC+08:00)" }), "decisions")!.rows[0]!.meta ?? "", /^\d\d-\d\d \d\d:\d\d$/);
  // 设置里的验收记录列表走同一条判断
  assert.equal(acceptanceEntryRow({ goalName: "ws-0", kind: "pipeline_merge", note: AUTO }).note, "");
});

test("概览：人工事项只摆到当前步骤为止没做完的，后面步骤和已完成的收起", () => {
  const sec = section(model({
    humanTasks: [
      human("检索", "核对待确认篇目"), human("检索", "配置检索工具", { done: true }),
      human("精读", "抽查笔记", { optional: true }), human("定稿", "填投稿声明"),
    ],
  }), "human_tasks")!;
  assert.deepEqual(sec.rows.map((r) => [r.label, r.value]), [["核对待确认篇目", null], ["抽查笔记", "可选"]]);
  assert.equal(sec.moreLabel, "后面步骤 1 · 已完成 1");
  assert.deepEqual(sec.moreRows!.map((r) => r.label), ["填投稿声明", "配置检索工具"]);
});
