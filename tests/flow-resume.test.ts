import assert from "node:assert/strict";
import test from "node:test";
import { buildFlowProgress, flowPosition, isReviewOnlyFlow, stepOutputFiles } from "../src/flow-resume.ts";
import { PIPELINE_TEMPLATES, pipelineStepsForTemplate } from "../src/pipeline-presets.ts";
import { templateNameOfStep } from "../src/template-flow.ts";
import type { AcceptanceLogEntryDto, HumanTaskStateDto, WorkspaceDto } from "../src/types.ts";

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

test("buildFlowProgress：每一步都列出来，写明哪天保存、在做、接下来、跳过没做，等你做的事只摆当前这步的", () => {
  const paper = stepsOf("research-paper");
  const task = (step: string, title: string, over = {}) =>
    ({ step, title, timing: "before", done: false, optional: false, ...over }) as unknown as HumanTaskStateDto;
  const progress = (workspaces: WorkspaceDto[], over = {}) => buildFlowProgress({
    steps: paper, workspaces, projectRoot: ROOT, isWindows: true, humanTasks: [], formatDay: (iso) => iso.slice(5, 10), ...over,
  })!;
  const states = (p: ReturnType<typeof progress>) => p.items.map((item) => item.state);

  assert.equal(buildFlowProgress({ steps: [], workspaces: [], projectRoot: ROOT, isWindows: true, humanTasks: [], formatDay: String }), null);

  const made = stepOutputFiles([paper[0]!])[0]!;
  const p = progress([ws(paper[0]!.workspaceName, true), ws(paper[2]!.workspaceName, true)], {
    existingFiles: new Set([made]),
    humanTasks: [
      task(paper[3]!.name, "放原始数据"), task(paper[3]!.name, "看结果", { timing: "after" }),
      task(paper[3]!.name, "可选的", { optional: true }), task(paper[4]!.name, "后面步骤的"),
    ],
  });
  assert.deepEqual(states(p).slice(0, 5), ["saved", "skipped", "saved", "next", "later"]);
  assert.deepEqual([p.saved, p.total], [2, paper.length]);
  assert.deepEqual(p.items.slice(0, 5).map((item) => item.note), ["12-20", "没做", "12-20", "接下来", ""]);
  assert.equal(p.items[0]!.file, made);
  assert.equal(p.items[2]!.file, null, "项目里没有的文件不给打开");
  assert.deepEqual(p.items.map((item) => item.waiting).filter(Boolean), ["等你：放原始数据"]);

  const running = progress([ws(paper[0]!.workspaceName, false)], {
    humanTasks: [task(paper[0]!.name, "放原始数据"), task(paper[0]!.name, "看结果", { timing: "after" })],
  });
  assert.deepEqual([running.items[0]!.state, running.items[0]!.waiting], ["active", "等你：放原始数据 等 2 件"]);
  assert.ok(!states(running).includes("next"), "有在做的就不再指下一步");

  // 工作区清掉了，保存过的事实看验收记录
  const log = [{ goalName: `${paper[0]!.workspaceName} / b`, kind: "pipeline_merge", decidedAt: "2026-11-02T00:00:00Z" }] as unknown as AcceptanceLogEntryDto[];
  const fromLog = progress([], { acceptanceLog: log });
  assert.deepEqual([fromLog.items[0]!.state, fromLog.items[0]!.note, fromLog.items[1]!.state], ["saved", "11-02", "next"]);
});

test("stepOutputFiles：只留能直接打开的文件，通配和目录不算", () => {
  const step = { ...stepsOf("review")[0]!, expectedArtifacts: ["papers/*.pdf", "notes/", "outline.md", "outline.md"] };
  assert.deepEqual(stepOutputFiles([step]), ["outline.md"]);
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
