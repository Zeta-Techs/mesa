/** 手上已有材料的人从中间做起：起点都指得到真步骤，前面的不催，选择只记一行项目设定 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildFlowProgress, flowPosition } from "../src/flow-resume.ts";
import { buildReturnNote } from "../src/main-chat-return.ts";
import { PIPELINE_TEMPLATES, pipelineStepsForTemplate } from "../src/pipeline-presets.ts";
import { isSettingPlaceholder } from "../src/project-context.ts";
import { chosenStarts, coveredByStart, settledStartPoint, startPointLine, startPointOfStep, startPointsOf, startStepIndex } from "../src/start-points.ts";
import type { WorkspaceDto } from "../src/types.ts";

const tpl = (id: string) => PIPELINE_TEMPLATES.find((t) => t.id === id)!;
const stepsOf = (id: string) => pipelineStepsForTemplate(tpl(id));
const ROOT = "C:/p/paper";
const saved = (name: string) => ({
  id: name, name, repoPath: ROOT, worktreePath: "", status: "archived", mergedAt: "2026-12-20T00:00:00Z",
}) as unknown as WorkspaceDto;

test("每个起点都指得到模板里的步骤、不是第一步，要放的东西就是那一步要用的", () => {
  for (const id of ["review", "research-paper", "thesis"]) {
    const steps = stepsOf(id);
    const indices = startPointsOf(id).map((point) => startStepIndex(steps, point));
    assert.ok(indices.length > 0 && indices.every((at) => at > 0), `${id}：${indices}`);
    assert.deepEqual(indices, [...indices].sort((a, b) => a - b), `${id} 按流程先后排`);
  }
  // 手上只有数据、已有稿件的模板本来就从那里开始，不多问一句
  assert.deepEqual(["data-processing", "submission-rebuttal", "latex-paper"].flatMap((id) => [...startPointsOf(id)]), []);
});

test("记成一行项目设定：不会被当成没填的空位，读得回来；给 AI 的快照截到 200 字也留得住要紧的", () => {
  for (const id of ["review", "research-paper", "thesis"]) for (const point of startPointsOf(id)) {
    const step = stepsOf(id)[startStepIndex(stepsOf(id), point)]!;
    const line = startPointLine(tpl(id).name, step.name, point);
    assert.equal(isSettingPlaceholder(line), false);
    assert.deepEqual(chosenStarts([line]), [{ templateName: tpl(id).name, stepName: step.name }]);
    assert.equal(startPointOfStep([line], step), point);
    assert.equal(startPointOfStep([line], stepsOf(id)[0]), null);
    assert.equal(settledStartPoint(id, tpl(id).name, { [line.slice(0, line.indexOf("："))]: line.slice(line.indexOf("：") + 1) }), point, "再开设定卡时认得出已定的起点");
    assert.ok(line.length <= 200, `${line.length} 字：${line}`);
  }
  assert.deepEqual(chosenStarts(["目标期刊：Joule", "语言：中文"]), []);
});

test("前面的步骤算手上已有：不催、不算没做；做过的照样算保存", () => {
  const steps = stepsOf("research-paper");
  const point = startPointsOf("research-paper").find((p) => p.have === "实验数据")!;
  const at = startStepIndex(steps, point);
  const settings = [startPointLine(tpl("research-paper").name, steps[at]!.name, point)];
  const input = { steps, settings, projectRoot: ROOT, isWindows: true };

  const fresh = flowPosition({ ...input, workspaces: [] })!;
  assert.deepEqual([fresh.saved, fresh.covered, fresh.next!.index], [0, at, at]);
  const progress = buildFlowProgress({ ...input, workspaces: [saved(steps[1]!.workspaceName)], humanTasks: [], formatDay: String })!;
  assert.deepEqual([progress.saved, progress.covered], [1, at - 1]);
  assert.deepEqual(progress.items.slice(0, at + 2).map((item) => item.state),
    steps.slice(0, at + 2).map((_, i) => i === 1 ? "saved" : i < at ? "covered" : i === at ? "next" : "later"));

  const note = buildReturnNote({ ...input, lastSeenAt: "2026-12-20T08:00:00Z", now: new Date("2026-12-22T08:00:00Z"), workspaces: [], acceptanceLog: [], receipts: [] })!;
  assert.equal(note.next, `可以开始「${steps[at]!.name}」`, "回来时的小结也不催前面的");
});

test("接在别的流程后面、步骤撞名改过名：只算同一套里前面的几步，别的流程该催还催", () => {
  const review = stepsOf("review");
  const paper = stepsOf("research-paper").map((step) => ({ ...step, workspaceName: `${step.workspaceName}-2`, name: `${step.name}（论文）` }));
  const point = startPointsOf("research-paper").find((p) => p.have === "实验方案")!;
  const steps = [...review, ...paper];
  const at = startStepIndex(steps, point);
  assert.equal(at, review.length + startStepIndex(stepsOf("research-paper"), point));
  const settings = [startPointLine(tpl("research-paper").name, steps[at]!.name, point)];
  assert.deepEqual([...coveredByStart(steps, settings)].sort((a, b) => a - b), steps.map((_, i) => i).slice(review.length, at));
  assert.equal(flowPosition({ steps, settings, workspaces: [], projectRoot: ROOT, isWindows: true })!.next!.index, 0);
  assert.equal(coveredByStart(review, settings).size, 0, "起点那步删掉了，这行设定就不起作用");
});

test("AI 查进展用的后端判断和这里同一口径（共读夹具，Rust 侧逐条同测）", () => {
  const doc = JSON.parse(readFileSync(new URL("./fixtures/mirror-contracts.json", import.meta.url), "utf8")) as {
    startFlows: { template: string; workspaces: string[] }[];
    startCovered: { note: string; steps: [string, string][]; settings: string[]; covered: number[] }[];
  };
  assert.deepEqual(doc.startFlows, PIPELINE_TEMPLATES.filter((t) => startPointsOf(t.id).length > 0)
    .map((t) => ({ template: t.name, workspaces: pipelineStepsForTemplate(t).map((step) => step.workspaceName) })));
  for (const c of doc.startCovered) {
    const steps = c.steps.map(([name, workspaceName]) => ({ name, workspaceName }));
    assert.deepEqual([...coveredByStart(steps, c.settings)].sort((a, b) => a - b), c.covered, c.note);
  }
});
