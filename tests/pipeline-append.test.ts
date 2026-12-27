import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  conflictingTemplateSteps,
  firstAppendedStep,
  isTemplateAlreadyApplied,
  renameConflictingSteps,
} from "../src/pipeline-append.ts";
import { PIPELINE_TEMPLATES, pipelineStepsForTemplate } from "../src/pipeline-presets.ts";
import { DEFAULT_RESEARCH_TOOLS, withResearchTools } from "../src/research-tools.ts";
import type { ProjectStepDto } from "../src/types.ts";

function mkStep(name: string, expectedArtifacts: string[]): ProjectStepDto {
  return {
    name,
    workspaceName: name,
    brief: "",
    expectedArtifacts,
  };
}

test("同名步骤交付相容（新步产物被旧步覆盖）直接复用，交付不相容时按模板名编号改名，与 projects.rs 同口径", () => {
  const existing = [
    mkStep("文献检索与筛选", ["papers/screening.md", "papers/included.md", "papers/included.json"]),
    mkStep("数据分析", ["figures/fig1.pdf"]),
    mkStep("数据分析（实证模板）", ["figures/other.pdf"]),
  ];
  const incoming = [
    mkStep("文献检索与筛选", ["papers/included.md"]),
    mkStep("数据分析", ["figures/fig1.pdf", "analysis/summary.csv"]),
    mkStep("论文初稿", ["manuscript/draft.md"]),
  ];

  assert.deepEqual(conflictingTemplateSteps(existing, incoming), ["数据分析"]);
  const renamed = renameConflictingSteps(existing, incoming, "实证模板");
  assert.deepEqual(
    renamed.map((s) => s.name),
    ["文献检索与筛选", "数据分析（实证模板）·2", "论文初稿"],
  );

  // 交叉核对后端 projects.rs apply_pipeline_template 追加分支同样按 expected_artifacts 包含关系判相容
  const rustProjects = readFileSync("src-tauri/src/projects.rs", "utf8");
  assert.match(
    rustProjects,
    /\.expected_artifacts[\s\S]{0,120}!previous\.expected_artifacts\.contains\(path\)/,
    "projects.rs 追加同名步骤相容性判定应保持 expected_artifacts 包含口径",
  );
});

test("isTemplateAlreadyApplied 识别已套用的同模板（含不同工具/文献来源适配后产物差异），放行跨模板追加与新返修轮次", () => {
  const review = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
  const paper = PIPELINE_TEMPLATES.find((t) => t.id === "research-paper")!;
  const submission = PIPELINE_TEMPLATES.find((t) => t.id === "submission-rebuttal")!;

  const zoteroReviewSteps = review.steps.map((s) =>
    withResearchTools(s, DEFAULT_RESEARCH_TOOLS, "artifacts", "zotero"),
  );
  assert.equal(isTemplateAlreadyApplied([], review.steps), false);
  assert.equal(isTemplateAlreadyApplied(review.steps, zoteroReviewSteps), true);
  assert.equal(isTemplateAlreadyApplied(zoteroReviewSteps, review.steps), true);
  // 已有科研论文项目追加「投稿与返修」不应误判为已套用
  assert.equal(
    isTemplateAlreadyApplied(paper.steps, pipelineStepsForTemplate(submission, "initial", 1)),
    false,
  );
  // 返修第 1 轮已套用时拦截重复第 1 轮，但放行第 2 轮
  const r1 = pipelineStepsForTemplate(submission, "revision", 1);
  const r2 = pipelineStepsForTemplate(submission, "revision", 2);
  assert.equal(isTemplateAlreadyApplied(r1, r1), true);
  assert.equal(isTemplateAlreadyApplied(r1, r2), false);
});

test("firstAppendedStep：跳过的同名步不算，工作区被后端改名的按新名字给，一步没加给空", () => {
  const steps = [
    { name: "文献检索", workspaceName: "lit-search" },
    { name: "期刊格式适配", workspaceName: "journal-format" },
  ] as ProjectStepDto[];
  assert.equal(firstAppendedStep(steps, { appended: 2, skipped: [], renamed: [] })?.name, "文献检索");
  assert.deepEqual(
    firstAppendedStep(steps, { appended: 1, skipped: ["文献检索"], renamed: [{ name: "期刊格式适配", from: "journal-format", to: "journal-format-2" }] }),
    { name: "期刊格式适配", workspaceName: "journal-format-2" },
  );
  assert.equal(firstAppendedStep(steps, { appended: 0, skipped: ["文献检索", "期刊格式适配"], renamed: [] }), undefined);
});
