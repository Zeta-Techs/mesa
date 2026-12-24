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

test("A06 定稿、大纲和工作区稿件分别按实际接续任务选材", () => {
  const outline = { id: "outline", name: "大纲", stage: "outline" } as const;
  const final = { id: "final", name: "终稿", stage: "final" } as const;
  const files = ["outline.md", "manuscript/draft.md", "manuscript/review-final.md", "references.bib"];
  const run = { files, activeTasks: [final, outline], intent: "write-review" } as const;
  assert.equal(planReviewEntry(run).stage, "final");
  assert.deepEqual(planReviewEntry(run).materialScope, ["manuscript/review-final.md", "references.bib"]);
  assert.equal(planReviewEntry({ ...run, selectedTask: outline }).stage, "outline");
  assert.equal(planReviewEntry({ ...run, files: files.filter((file) => !file.endsWith("review-final.md")) }).stage, "draft");
  assert.equal(planReviewEntry({ ...run, activeTasks: [], acceptedFiles: ["outline.md"] }).stage, "outline");
  const workspace = { ...final, workspaceFiles: { "manuscript/review-final.md": "/worktree/manuscript/review-final.md" } };
  assert.deepEqual(planReviewEntry({ ...run, selectedTask: workspace }).materialScope, ["/worktree/manuscript/review-final.md"]);
});

test("上一步已保存、没有任务在做时，接续点是下一步，不回头重做已保存的那步", () => {
  const files = ["papers/included.json", "papers/included.md"];
  const run = { files, activeTasks: [], acceptedFiles: files, intent: "write-review" } as const;
  assert.equal(planReviewEntry({ ...run, savedStages: ["screening"] }).stage, "reading");
  assert.equal(planReviewEntry({ ...run, savedStages: ["screening", "reading", "outline", "draft", "final"] }).stage, "final");
  const working = { id: "lit-search", name: "补检索", stage: "screening" } as const;
  assert.equal(planReviewEntry({ ...run, savedStages: ["screening"], activeTasks: [working] }).stage, "screening");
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

test("R41 空 workspaceFiles 不抹除项目根材料且 temporary-review 可见非空工作副本材料", () => {
  const emptyWs = { id: "draft", name: "起草", stage: "draft" as const, workspaceFiles: {} };
  const plan = planReviewEntry({
    intent: "write-review",
    files: ["outline.md", "manuscript/draft.md", "references.bib"],
    activeTasks: [emptyWs],
  });
  assert.deepEqual(plan.materialScope, ["manuscript/draft.md", "references.bib"]);

  const nonEmptyWs = {
    id: "final",
    name: "终稿",
    stage: "final" as const,
    workspaceFiles: { "manuscript/review-final.md": "/wt/manuscript/review-final.md" },
  };
  const tempPlan = planReviewEntry({
    intent: "temporary-review",
    files: ["outline.md"],
    activeTasks: [nonEmptyWs],
  });
  assert.deepEqual(tempPlan.materialScope, ["/wt/manuscript/review-final.md"]);
});
