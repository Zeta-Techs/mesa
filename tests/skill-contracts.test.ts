import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { SLOT_CONTRACTS } from "../src/skill-contracts.ts";
import { PIPELINE_TEMPLATES } from "../src/pipeline-presets.ts";
import { renderTaskMd } from "../src/task-md.ts";
import { syncDynamicTaskSections } from "../src/task-md-sections.ts";
import { figureVisionNotice } from "../src/figure-vision.ts";
import { isReviewSubmissionStep } from "../src/step-kind.ts";
import type { ProjectConfigDto, ProjectStepDto } from "../src/types.ts";

const HEADING = "## 换了技能后仍照着写的格式";
const SKILLS = "src-tauri/resources/skills";

function mdText(dir: string): string {
  return readdirSync(dir)
    .map((name) => join(dir, name))
    .map((path) => (statSync(path).isDirectory() ? mdText(path) : path.endsWith(".md") ? readFileSync(path, "utf8") : ""))
    .join("\n");
}

function template(id: string): ProjectStepDto[] {
  const found = PIPELINE_TEMPLATES.find((t) => t.id === id);
  assert.ok(found, id);
  return structuredClone(found.steps);
}

function swap(steps: ProjectStepDto[], from: string, to: string): ProjectStepDto[] {
  const change = (names?: string[] | null) => names?.map((n) => (n === from ? to : n));
  return steps.map((s) => ({ ...s, skills: change(s.skills) ?? [], requiredSkills: change(s.requiredSkills) ?? s.requiredSkills }));
}

function render(steps: ProjectStepDto[], index: number, provides?: Record<string, string[]>, isWindows = false): string {
  const cfg = { steps, resources: [], artifactDir: "output" } as unknown as ProjectConfigDto;
  return renderTaskMd(steps[index], cfg, "/p", undefined, undefined, provides, undefined, isWindows);
}

function stepWith(steps: ProjectStepDto[], skill: string): number {
  const at = steps.findIndex((s) => s.skills.includes(skill));
  assert.ok(at >= 0, `模板里没有挂 ${skill} 的步骤`);
  return at;
}

test("格式约定里点名的脚本都随内置技能一起装", () => {
  const bundled = readFileSync("src-tauri/src/skills/builtin.rs", "utf8").replace(/\s+/g, " ");
  for (const [slot, contract] of Object.entries(SLOT_CONTRACTS))
    for (const file of contract.scripts)
      assert.ok(bundled.includes(`"${slot}", "scripts/${file}"`), `${slot}/scripts/${file} 没有随包`);
});

test("格式约定里的表头、小节名和字段与内置技能写的是同一套", () => {
  for (const [slot, contract] of Object.entries(SLOT_CONTRACTS)) {
    if (contract.formats.length === 0) continue;
    const taught = mdText(join(SKILLS, slot));
    for (const { text } of contract.formats)
      for (const [, literal] of text.matchAll(/`((?:\|| ?## )[^`]+)`/g))
        assert.ok(taught.includes(literal.replace(/^## /, "")), `${slot} 技能里没有「${literal}」`);
  }
});

test("内置技能照旧挂着时，六套模板的任务书都不多出这一节", () => {
  for (const { id } of PIPELINE_TEMPLATES) {
    const steps = template(id);
    steps.forEach((s, i) => assert.ok(!render(steps, i).includes(HEADING), `${id} / ${s.name}`));
  }
});

test("精读换成自己的技能：补上笔记格式，文献脚本与写作红线照旧，后面点名它的步骤一起换", () => {
  const steps = swap(template("review"), "lit-notes", "my-notes");
  const provides = { "my-notes": ["lit-notes"] };
  const at = stepWith(steps, "my-notes");
  const text = render(steps, at, provides);
  assert.match(text, /my-notes 顶替 lit-notes/);
  assert.ok(text.includes("`## 与本课题的关系`"));
  assert.match(text, /lit_records\.py/);
  assert.doesNotMatch(text, /my-notes 技能的 scripts/, "用户的技能里没有内置脚本");

  const builtin = template("review");
  const later = builtin.findIndex((s, i) => i !== at && s.brief.includes("lit-notes 技能"));
  if (later >= 0) assert.ok(!render(steps, later, provides).includes("按 lit-notes 技能"));
});

test("检查脚本按平台写技能库目录，不让用户的技能自己再造一个", () => {
  const steps = swap(template("review"), "review-writing", "my-writing");
  const at = stepWith(steps, "my-writing");
  const provides = { "my-writing": ["review-writing"] };
  assert.ok(render(steps, at, provides).includes("`$MESA_SKILLS`"));
  assert.ok(render(steps, at, provides, true).includes("`$env:MESA_SKILLS`"));
  assert.ok(render(steps, at, provides).includes("`review-writing/scripts/ms_check.py`"));
});

test("没点顶替、位子空着时也补格式，不冒充谁顶替了谁", () => {
  const steps = swap(template("review"), "review-framework", "my-outline");
  const at = stepWith(steps, "my-outline");
  const text = render(steps, at, { "my-outline": [] });
  assert.ok(text.includes(HEADING));
  assert.doesNotMatch(text, /my-outline 顶替/);
  assert.ok(text.includes("| 节 | 可写正文篇数 |"));
});

test("已有任务书草稿：换技能后补上这一节，换回内置就撤掉", () => {
  const before = template("review");
  const after = swap(before, "lit-notes", "my-notes");
  const at = stepWith(before, "lit-notes");
  const plain = render(before, at);
  const swapped = render(after, at, { "my-notes": ["lit-notes"] });
  const synced = syncDynamicTaskSections(plain, swapped);
  assert.ok(synced.includes(HEADING));
  assert.ok(synced.includes("my-notes"));
  assert.ok(!syncDynamicTaskSections(synced, plain).includes(HEADING));
});

test("换了技能，定稿步与拼图提示照样认得出来", () => {
  assert.equal(isReviewSubmissionStep({ skills: ["my-writing"], expectedArtifacts: ["manuscript/review-final.md"] }), true);
  assert.equal(figureVisionNotice(["my-figs"], "m", false, { "my-figs": ["review-figures"] }), figureVisionNotice(["review-figures"], "m", false));
  assert.equal(figureVisionNotice(["my-figs"], "m", false, {}), null);
});
