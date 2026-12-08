import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { conflictingTemplateSteps, renameConflictingSteps } from "../src/pipeline-append.ts";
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
