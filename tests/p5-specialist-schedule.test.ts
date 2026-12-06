import test from "node:test";
import assert from "node:assert/strict";
import {
  ASSISTANT_WORK_SLOT,
  isCodingPlanUrl,
  resolveScheduleAssignee,
  specialistStatusText,
  specialistWorkOrder,
  unattendedComplianceNotice,
} from "../src/p5-group.ts";

test("P5 unattendedComplianceNotice gives non-blocking hints for subscription and coding plans only", () => {
  assert.equal(ASSISTANT_WORK_SLOT, "assistant#work");

  const subMsg = unattendedComplianceNotice({ accountType: "official", baseUrl: null });
  assert.ok(subMsg && subMsg.includes("订阅账号"));

  assert.equal(isCodingPlanUrl("https://open.bigmodel.cn/api/coding/paas/v4"), true);
  assert.equal(isCodingPlanUrl("https://api.kimi.com/coding/v1"), true);
  assert.equal(isCodingPlanUrl("https://api.anthropic.com"), false);

  const codingMsg = unattendedComplianceNotice({
    accountType: "api",
    baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
  });
  assert.ok(codingMsg && codingMsg.includes("编程套餐"));

  assert.equal(
    unattendedComplianceNotice({ accountType: "api", baseUrl: "https://api.anthropic.com" }),
    null,
  );
});

test("P5 resolveScheduleAssignee maps lit-watch to search owner by default and respects explicit linkedStep", () => {
  const steps = [
    { name: "文献检索与筛选", workspaceName: "lit-search", skills: ["lit-search"] },
    { name: "文献精读与笔记", workspaceName: "lit-notes", skills: ["lit-notes"] },
    { name: "综述初稿", workspaceName: "draft", skills: ["review-writing"] },
  ];

  const radar = resolveScheduleAssignee({ skill: "lit-watch", linkedStep: null }, steps);
  assert.equal(radar?.stepName, "文献检索与筛选");
  assert.equal(radar?.shortName, "检索");
  assert.equal(radar?.avatar, "检");

  const explicit = resolveScheduleAssignee(
    { skill: "custom-check", linkedStep: "step:综述初稿" },
    steps,
  );
  assert.equal(explicit?.stepName, "综述初稿");
  assert.equal(explicit?.shortName, "初稿");
});

test("P5 单路活拼成另起目标的派活单：专家做法放最前，交付物带上", () => {
  const plain = specialistWorkOrder({ ownerName: "项目助手（动手）", title: "术语核对", instructions: " 核对缩写 ", deliver: "" });
  assert.equal(plain.target, "goal");
  assert.equal(plain.task, "核对缩写");
  assert.equal(plain.deliver, undefined);
  const expert = specialistWorkOrder(
    { ownerName: "生物统计顾问", title: "功效分析", instructions: "按现有样本量算功效", deliver: "output/power.md" },
    "只用 R 的 pwr 包",
  );
  assert.ok(expert.task.startsWith("你是本项目请来的流程外专家「生物统计顾问」"));
  assert.ok(expert.task.includes("只用 R 的 pwr 包"));
  assert.ok(expert.task.includes("这次要做：按现有样本量算功效"));
  assert.equal(expert.title, "生物统计顾问：功效分析");
  assert.equal(expert.deliver, "output/power.md");
});

test("P5 单路活进度行：没开起来报原因，挂上目标后跟目标状态走", () => {
  const base = { id: "sp-1", at: "", ownerSlot: "assistant#work", ownerName: "助手", title: "t", instructions: "i", status: "active" };
  assert.equal(specialistStatusText(base), "等 Mesa 开工");
  assert.equal(specialistStatusText({ ...base, launchClaimedAt: "x" }), "正在开工…");
  assert.equal(specialistStatusText({ ...base, launchError: "没有可用连接" }), "没开起来：没有可用连接");
  assert.equal(specialistStatusText({ ...base, goalTaskId: "g", goalStatus: "pending_review" }), "做完了，点「去验收」看成果");
});
