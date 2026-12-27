import assert from "node:assert/strict";
import test from "node:test";
import { flowPosition, isReviewOnlyFlow } from "../src/flow-resume.ts";
import { PIPELINE_TEMPLATES, pipelineStepsForTemplate } from "../src/pipeline-presets.ts";
import { templateNameOfStep } from "../src/template-flow.ts";
import type { WorkspaceDto } from "../src/types.ts";

const ROOT = "C:/p/paper";
const stepsOf = (id: string, mode: "initial" | "revision" = "initial") =>
  pipelineStepsForTemplate(PIPELINE_TEMPLATES.find((t) => t.id === id)!, mode, 1);
const ws = (name: string, saved: boolean, repoPath = ROOT) => ({
  id: name, name, repoPath, worktreePath: "", status: saved ? "archived" : "active", mergedAt: saved ? "2026-12-20T00:00:00Z" : null,
}) as unknown as WorkspaceDto;
const at = (steps: ReturnType<typeof stepsOf>, workspaces: WorkspaceDto[]) =>
  flowPosition({ steps, workspaces, projectRoot: ROOT, isWindows: true });

test("flowPosition：在做的优先，没有在做的给最后一个已保存的下一步，到头不再催", () => {
  const paper = stepsOf("research-paper");
  const saved = (n: number) => paper.slice(0, n).map((s) => ws(s.workspaceName, true));
  assert.equal(at([], []), null);
  assert.equal(at(paper, [])!.next!.index, 0);

  const running = at(paper, [...saved(3), ws(paper[3]!.workspaceName, false)])!;
  assert.deepEqual([running.saved, running.active.map((a) => a.index), running.next], [3, [3], null]);

  assert.equal(at(paper, saved(4))!.next!.step.name, paper[4]!.name);
  assert.equal(at(paper, [ws(paper[0]!.workspaceName, true), ws(paper[2]!.workspaceName, true)])!.next!.index, 3, "跳过没做的不回头催");
  assert.equal(at(paper, saved(paper.length))!.next, null);
  assert.equal(at(paper, [ws(paper[0]!.workspaceName, true, "C:/p/other")])!.saved, 0, "别的项目同名步骤不算");
  assert.equal(at(paper.map((s, i) => ({ ...s, seedComplete: i < 2 })), [])!.next!.index, 2, "标为已有成果的步骤算保存过");
});

test("只有综述那五步才按综述阶段判断；接了投稿或是别的模板就按自己的步骤", () => {
  assert.ok(isReviewOnlyFlow([]));
  assert.ok(isReviewOnlyFlow(stepsOf("review").slice(0, 3)));
  assert.ok(!isReviewOnlyFlow([...stepsOf("review"), ...stepsOf("submission-rebuttal")]));
  for (const id of ["research-paper", "data-processing", "thesis", "latex-paper"]) assert.ok(!isReviewOnlyFlow(stepsOf(id)), id);
});

test("templateNameOfStep：认得出处就写模板名，返修各轮都算投稿与返修，自己加的给研究流程", () => {
  assert.equal(templateNameOfStep(stepsOf("data-processing")[1]!), "数据处理");
  assert.equal(templateNameOfStep(stepsOf("submission-rebuttal", "revision")[0]!), "投稿与返修");
  assert.equal(templateNameOfStep({ name: "补一组对照", workspaceName: "extra" }), "研究流程");
});
