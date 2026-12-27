import assert from "node:assert/strict";
import test from "node:test";
import { PIPELINE_TEMPLATES, pipelineStepsForTemplate } from "../src/pipeline-presets.ts";
import { followUpAfterLast, planFlowAppend } from "../src/template-flow.ts";
import type { ProjectStepDto } from "../src/types.ts";

const stepsOf = (id: string, mode: "initial" | "revision" = "initial", round = 1) =>
  pipelineStepsForTemplate(PIPELINE_TEMPLATES.find((t) => t.id === id)!, mode, round);
const last = (steps: ProjectStepDto[]) => steps[steps.length - 1]!;
const modes = (steps: ProjectStepDto[], saved = last(steps)) => followUpAfterLast(steps, saved)?.options.map((o) => o.mode) ?? null;

test("最后一步存好：出稿件的问要不要投稿，学位论文只接返修，数据报告不问", () => {
  for (const id of ["review", "research-paper", "latex-paper"]) assert.deepEqual(modes(stepsOf(id)), ["initial", "revision"], id);
  assert.deepEqual(modes(stepsOf("thesis")), ["revision"]);
  assert.equal(modes(stepsOf("data-processing")), null);
  assert.equal(modes([]), null);
});

test("后面又接了步骤，存的那步就不再是最后一步", () => {
  const review = stepsOf("review");
  assert.equal(modes([...review, ...stepsOf("submission-rebuttal")], last(review)), null);
  assert.ok(followUpAfterLast(review, { name: last(review).name, workspaceName: null }), "旧记录没有工作区名时按步骤名认");
});

test("投过了接返修，返修完一轮接下一轮", () => {
  const submitted = [...stepsOf("review"), ...stepsOf("submission-rebuttal")];
  assert.deepEqual(followUpAfterLast(submitted, last(submitted))?.options, [{ label: "意见来了，接返修", mode: "revision" }]);
  const revised = [...submitted, ...stepsOf("submission-rebuttal", "revision", 1)];
  assert.equal(followUpAfterLast(revised, last(revised))?.options[0]!.label, "接第 2 轮返修");
});

test("planFlowAppend：同样的步骤跳过，撞名但交付不同的改名，任务包不改名", () => {
  const review = stepsOf("review");
  const template = (id: string, renamable = true) => ({ id, name: PIPELINE_TEMPLATES.find((t) => t.id === id)!.name, steps: stepsOf(id), renamable });
  const first = { mode: "initial" as const, round: 1 };

  const same = planFlowAppend(review, template("review"), first);
  assert.equal(same.skippedNames.length, same.steps.length, "整套都在就没什么可加的");

  const clash = review.map((s) => ({ ...s, expectedArtifacts: ["elsewhere.md"] }));
  assert.ok(planFlowAppend(clash, template("review"), first).steps.every((s) => s.name.endsWith("（英文综述）")));
  assert.deepEqual(planFlowAppend(clash, template("review", false), first).steps.map((s) => s.name), review.map((s) => s.name));
});

test("planFlowAppend：选的那轮投稿返修已经做过，就顺到下一轮", () => {
  const review = stepsOf("review");
  const submission = { id: "submission-rebuttal", name: "投稿与返修", steps: stepsOf("submission-rebuttal"), renamable: true };
  const fresh = planFlowAppend(review, submission, { mode: "initial", round: 1 });
  assert.deepEqual([fresh.submission, fresh.steps.map((s) => s.workspaceName)], [{ mode: "initial", round: 1 }, ["journal-format", "submission-materials"]]);
  const again = planFlowAppend([...review, ...fresh.steps], submission, { mode: "initial", round: 1 });
  assert.deepEqual([again.submission, again.skippedNames], [{ mode: "revision", round: 1 }, []]);
  assert.equal(again.steps[0]!.workspaceName, "rebuttal-r1");
});
