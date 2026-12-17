import test from "node:test";
import assert from "node:assert/strict";
import { planReviewEntry } from "../src/review-entry-routing.ts";

test("R41 空项目先讨论任务书，不静默创建流程", () => {
  const plan = planReviewEntry({ projectId: null, intent: "write-review" });
  assert.equal(plan.kind, "new-template");
  assert.equal(plan.stage, "task");
  assert.equal(plan.requiresConfirmation, true);
  assert.match(plan.warnings[0], /任务书讨论/);
});

test("R41 已有大纲从证据复核续接并保留材料范围", () => {
  const plan = planReviewEntry({
    projectId: "p1",
    files: ["outline.md", "notes/a.md", "references.bib"],
    intent: "continue",
    activeTasks: [{ id: "task-1", name: "综述", stage: "outline" }],
  });
  assert.equal(plan.kind, "resume-evidence");
  assert.equal(plan.stage, "outline");
  assert.equal(plan.existingTaskId, "task-1");
  assert.deepEqual(plan.materialScope, ["notes/a.md", "references.bib", "outline.md"]);
});

test("R41 稿件段落只给反馈，不强制建五步流程", () => {
  const plan = planReviewEntry({
    projectId: "p1",
    files: ["manuscript/draft.md"],
    selection: { path: "manuscript/draft.md", text: "这一段" },
  });
  assert.equal(plan.kind, "paragraph-feedback");
  assert.equal(plan.action, "feedback");
  assert.deepEqual(plan.materialScope, ["manuscript/draft.md"]);
});

test("R41 同名任务和拒绝另开会话只允许顺序续接", () => {
  const plan = planReviewEntry({
    projectId: "p1",
    files: ["papers/included.json"],
    sameNameTask: { id: "same", name: "综述", stage: "screening" },
    requestIndependentSession: true,
    declinedIndependentSession: true,
  });
  assert.equal(plan.kind, "resume-evidence");
  assert.equal(plan.independent, false);
  assert.ok(plan.warnings.some((w) => w.includes("同名任务")));
  assert.ok(plan.warnings.some((w) => w.includes("拒绝另开会话")));
});
