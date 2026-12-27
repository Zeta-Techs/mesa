import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { PIPELINE_TEMPLATES, settingsForTemplateApply, pipelineStepsForTemplate } from "../src/pipeline-presets.ts";
import { renderTaskMd } from "../src/task-md.ts";

const find = (id: string) => PIPELINE_TEMPLATES.find((t) => t.id === id)!;
const md = (id: string) => find(id).steps.map((s) => renderTaskMd(s, {
  resources: [], steps: find(id).steps, artifactDir: "artifacts", settings: settingsForTemplateApply(find(id)), rulesOwned: true,
}, "/pilot/project"));

test("任务书减重不靠删阶段/门禁：共用摘要一次，格式适配不重复终审", () => {
  // 上限按实测取整留一点改字余量；要往上抬，先在这里写明加了什么合同、为什么不能放进技能或脚本。
  // 历史：2026-09 到 2026-12 逐条加合同，从 review 21798 涨到 42522、论文 32338 涨到 50737（逐次记录见 git 历史）。
  // 2026-12-25 精简：做法只留在技能里，任务书只写交什么、怎么算完成、哪些事必须问人；
  // next-actions.json 合同去掉（step-next-actions.ts 会从台账合成），machine: 验收行换成一句人话。
  // 2026-12-27 各抬不到 200：定稿与投稿预审第一轮先当编辑和审稿人通读，论文大纲文首先定中心结论。
  // 问哪些问题写在技能里；这一步要不要做、排在一致性核对之前，只有任务书能定。
  const before: Record<string, number> = { review: 19600, "research-paper": 30450, "data-processing": 12800, thesis: 29950, "submission-rebuttal": 8300, "latex-paper": 12700 };
  for (const t of PIPELINE_TEMPLATES) {
    const tasks = md(t.id);
    const total = tasks.reduce((n, s) => n+s.length, 0);
    assert.ok(total < before[t.id], `${t.id} ${total}`);
    for (const task of tasks) {
      assert.equal(task.split("报告开头写「## 验收摘要」五行").length-1, 1);
      for (const text of ["关键证据在哪、怎么复现", "尚未验证", "影响结论的未决问题", "需要人决定", "重新核对后才能沿用旧结论", "通过由人写"]) assert.ok(task.includes(text), text);
    }
    assert.ok(!t.projectRules?.some((line) => line.includes("质量状态")), "共用摘要不在项目规则重复");
  }
  const format = find("submission-rebuttal").steps[0];
  assert.doesNotMatch(format.brief, /投稿就绪由人确认/);
  assert.match(format.brief, /交给下一步「投稿材料」统一处理/);
  assert.match(find("submission-rebuttal").steps[1].brief, /投稿就绪由人确认/);
  assert.match(pipelineStepsForTemplate(find("submission-rebuttal"), "revision", 2)[0].brief, /投稿就绪由人确认/);
});

test("没选引用样式仍渲，不定期刊不交空的目标期刊文件", () => {
  for (const id of ["review", "research-paper", "thesis"]) {
    const t = find(id);
    const draft = t.steps.find((s) =>
      (s.expectedArtifacts ?? []).some((p) => p === "manuscript/typeface.md"),
    )!;
    assert.ok(draft, `${id} 初稿要登记 typeface.md`);
    assert.ok(
      (draft.expectedArtifacts ?? []).includes("manuscript/reference.docx"),
      `${id} 初稿要登记 reference.docx`,
    );
    // 字体有合理默认、改了只需重渲：不让写到一半的初稿停下等人（2026-12-25）
    assert.match(draft.brief, /写了别的就用那个，不停下来问/, `${id} 初稿不为字体停下`);
    const final = t.steps.find((s) =>
      ["polish", "research-paper-polish", "thesis-final"].includes(s.workspaceName ?? ""),
    )!;
    assert.match(final.brief, /沿用编号就不要写 submission\/target-journal\.md/);
    assert.match(final.brief, /没选就沿用初稿编号照常渲，不停下来问/);
    assert.match(final.brief, /manuscript\/typeface\.md/);
    assert.ok((final.inputs ?? []).includes("manuscript/typeface.md"), `${id} 定稿要读 typeface.md`);
    assert.ok((final.inputs ?? []).includes("manuscript/reference.docx"));
    assert.ok(
      !(final.expectedArtifacts ?? []).includes("submission/target-journal.md"),
      `${id} 定稿不把目标期刊当必交`,
    );
    assert.doesNotMatch(final.brief, /没有就问刊名/);
  }
  const journal = find("submission-rebuttal").steps[0];
  assert.ok((journal.expectedArtifacts ?? []).includes("submission/target-journal.md"));
  const skill = readFileSync("src-tauri/resources/skills/quarto-render/SKILL.md", "utf8");
  assert.match(skill, /不因没选样式/);
  assert.match(skill, /不要先用默认字体渲完再重渲/);
  assert.doesNotMatch(skill, /然后重渲/);
});

test("人看决策摘要而非凭空保证；实际复现入口进入产物和下游输入", () => {
  for (const id of ["research-paper", "thesis"]) {
    const t = find(id);
    const run = t.steps.find((s) => s.expectedArtifacts.includes("results/run-manifest.json"))!;
    assert.ok(run.expectedArtifacts.includes("experiments/reproduce.py"));
    const analysis = t.steps.find((s) => s.inputs?.includes("results/run-manifest.json"))!;
    assert.ok(analysis.inputs?.includes("experiments/reproduce.py"));
    const tasks = md(id).join("\n");
    for (const token of ["决策摘要（先看方案", "可行方案", "代价/不确定性", "推荐不是批准", "--input/--output", "失败非零退出"]) assert.ok(tasks.includes(token), token);
  }
  const data = find("data-processing").steps.find((s) => s.workspaceName === "data-eda")!;
  assert.ok(data.expectedArtifacts.includes("analysis/reproduce.py"));
  for (const name of ["review-writing", "review-framework"]) {
    const text = readFileSync(`src-tauri/resources/skills/${name}/SKILL.md`, "utf8");
    assert.doesNotMatch(text, /每节要点（3-6 条）|每个主题组至少一处批判|批判词缺位|\*\*2-3 篇/);
  }
});

test("离线故障试跑与交付入口实际运行：拒绝缺证据/漂移/错数/覆盖原目录", () => {
  const dir = mkdtempSync(join(tmpdir(), "mesa-usability-pilot-"));
  const sources = join(dir, "sources"); mkdirSync(sources);
  // Test fixtures are explicitly synthetic; real full-text trial is a separate recorded run.
  for (const name of ["cawley2010-fulltext.txt", "varma2006-fulltext.txt"]) writeFileSync(join(sources, name), "OFFLINE TEST FIXTURE, NOT PAPER CONTENT.\n".repeat(40));
  const python = process.env.PYTHON ?? (process.platform === "win32" ? "python" : "python3");
  const output = join(dir, "pilot");
  const run = (args: string[]) => spawnSync(python, ["scripts/research-pilot.py", ...args], { encoding: "utf8", timeout: 60000 });
  try {
    const made = run(["create", "--sources", sources, "--literature", "tests/fixtures/research-pilot/literature.json", "--output", output]);
    assert.equal(made.status, 0, made.stderr || String(made.error));
    const results = JSON.parse(readFileSync(join(output, "pilot-results.json"), "utf8"));
    assert.equal(results.computationalRuns, 36);
    assert.equal(results.humanApproval, false);
    assert.equal(results.faults.length, 8);
    assert.ok(results.faults.every((x: {blocked:boolean}) => x.blocked));
    const rebuilt = join(dir, "rebuilt");
    const call = run(["reproduce", "--input", join(output, "computational"), "--output", rebuilt]);
    assert.equal(call.status, 0, call.stderr);
    assert.equal(readFileSync(join(rebuilt, "analysis/results-table.md"), "utf8"), readFileSync(join(output, "computational/analysis/results-table.md"), "utf8"));
    const overwrite = run(["reproduce", "--input", join(output, "computational"), "--output", rebuilt]);
    assert.notEqual(overwrite.status, 0);
    const nested = join(output, "computational", "unsafe-output");
    assert.notEqual(run(["reproduce", "--input", join(output, "computational"), "--output", nested]).status, 0);
    assert.equal(existsSync(nested), false);
    for (const [kind, name] of [["literature", "wrong-key"], ["computational", "data-drift"], ["computational", "missing-run"]]) {
      const failedOutput = join(dir, `blocked-${name}`);
      const failed = run(["reproduce", "--input", join(output, `${kind}-checks`, "faults", name), "--output", failedOutput]);
      assert.equal(failed.status, 2, failed.stderr);
      assert.equal(existsSync(failedOutput), false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
