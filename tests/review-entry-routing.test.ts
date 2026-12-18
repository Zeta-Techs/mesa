import test from "node:test";
import assert from "node:assert/strict";
import { planReviewEntry, projectReviewParagraphPath } from "../src/review-entry-routing.ts";
import { formatSelectionForAsideWithSource } from "../src/aside-fork-relay.ts";

test("R41 空项目先讨论任务书，不静默创建流程", () => {
  const plan = planReviewEntry({ files: [], activeTasks: [], intent: "write-review" });
  assert.equal(plan.kind, "new-template");
  assert.equal(plan.stage, "task");
  assert.deepEqual(plan.materialScope, []);
  assert.equal(plan.independent, false);
});

test("R41 已有大纲从证据复核续接并保留材料范围", () => {
  const plan = planReviewEntry({
    files: ["outline.md", "notes/a.md", "references.bib", "manuscript/draft.md", "private.txt"],
    intent: "write-review",
    activeTasks: [{ id: "task-1", name: "综述", stage: "outline" }],
  });
  assert.equal(plan.kind, "resume-evidence");
  assert.equal(plan.stage, "outline");
  assert.equal(plan.existingTask?.id, "task-1");
  assert.deepEqual(plan.materialScope, ["outline.md", "references.bib", "notes/a.md"]);
});

test("R41 稿件段落只给反馈，不强制建五步流程", () => {
  const plan = planReviewEntry({
    files: ["manuscript/draft.md", "outline.md"],
    activeTasks: [],
    intent: "feedback",
    selection: { path: "manuscript/draft.md", text: "这一段" },
  });
  assert.ok(plan);
  assert.equal(plan.kind, "paragraph-feedback");
  assert.deepEqual(plan.materialScope, ["manuscript/draft.md"]);
  assert.equal(plan.independent, false);
  assert.equal(projectReviewParagraphPath("C:\\uni\\P\\Manuscript\\chapters\\1.md", "c:\\uni\\p", true), "Manuscript/chapters/1.md");
  assert.equal(projectReviewParagraphPath("/p2/outline.md", "/p", false), null);
  assert.equal(projectReviewParagraphPath("/p/manuscript/../private.md", "/p", false), null);
  assert.equal(projectReviewParagraphPath("/p/notes/outline.md", "/p", false), null);
  assert.match(formatSelectionForAsideWithSource("这一段", {
    kind: "review-excerpt", label: plan.materialScope[0], excerpt: "这一段", line: 14,
  }), /manuscript\/draft.md:14[\s\S]*> 这一段[\s\S]*只读反馈/);
});

test("R41 同名任务和拒绝另开会话只允许顺序续接", () => {
  const plan = planReviewEntry({
    intent: "temporary-review",
    files: ["papers/included.json"],
    activeTasks: [],
    sameNameTask: { id: "same", name: "综述", stage: "screening" },
    declinedIndependentSession: true,
  });
  assert.equal(plan.kind, "continue-main");
  assert.equal(plan.existingTask?.id, "same");
  assert.equal(plan.stage, "screening");
  assert.equal(plan.independent, false);
});
