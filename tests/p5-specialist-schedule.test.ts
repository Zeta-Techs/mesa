import test from "node:test";
import assert from "node:assert/strict";
import {
  ASSISTANT_WORK_SLOT,
  isCodingPlanUrl,
  resolveScheduleAssignee,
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
