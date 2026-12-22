import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PIPELINE_TEMPLATES, pipelineStepsForTemplate } from "../src/pipeline-presets.ts";
import { researchToolAskFieldsForStep, researchToolStageOutputs, withResearchTools } from "../src/research-tools.ts";
import { conflictingTemplateSteps, renameConflictingSteps } from "../src/pipeline-append.ts";
import { parseReproductionContract } from "../src/research-report.ts";

const template = (id: string) => PIPELINE_TEMPLATES.find((t) => t.id === id)!;

test("定稿同时交 EndNote 与 Zotero 两份域稿，不看文献库选项", () => {
  const review = template("review").steps;
  const polish = review.find((s) => s.workspaceName === "polish")!;
  const notes = review.find((s) => s.workspaceName === "lit-notes")!;
  assert.ok(polish.expectedArtifacts.includes("output/endnote.docx"));
  assert.ok(polish.expectedArtifacts.includes("output/zotero.docx"));
  for (const id of ["research-paper", "thesis", "submission-rebuttal"]) {
    const finals = template(id).steps.filter((s) =>
      ["research-paper-polish", "thesis-final", "journal-format"].includes(s.workspaceName ?? ""),
    );
    assert.ok(finals.length > 0, id);
    for (const step of finals) {
      assert.ok(step.expectedArtifacts.includes("output/endnote.docx"), `${id}/${step.name}`);
      assert.ok(step.expectedArtifacts.includes("output/zotero.docx"), `${id}/${step.name}`);
    }
  }
});

test("Zotero 同步技能跟 lit_source，不跟已废除的 literature 设置", () => {
  const search = template("research-paper").steps[0];
  const notes = template("research-paper").steps.find((s) => s.skills.includes("lit-notes"))!;
  assert.ok(!notes.skills.includes("zotero-sync"));
});

test("工具问在用得上的那一步；综述不问稿件载体", () => {
  const review = template("review").steps;
  assert.deepEqual(researchToolAskFieldsForStep(review.find((s) => s.workspaceName === "outline")!, review).map((f) => f.key), []);
  assert.deepEqual(researchToolAskFieldsForStep(review.find((s) => s.workspaceName === "lit-notes")!, review).map((f) => f.key), []);
  assert.deepEqual(researchToolAskFieldsForStep(review.find((s) => s.workspaceName === "polish")!, review).map((f) => f.key), []);
  assert.deepEqual(researchToolAskFieldsForStep(review.find((s) => s.workspaceName === "draft")!, review).map((f) => f.key), []);
  const paper = template("research-paper").steps;
  assert.deepEqual(researchToolAskFieldsForStep(paper.find((s) => s.name === "结果分析")!, paper).map((f) => f.key), ["plotting"]);
  assert.ok(!paper.some((s) => researchToolAskFieldsForStep(s, paper).some((f) => f.key === "manuscript")));
  const sub = template("submission-rebuttal").steps;
  assert.deepEqual(researchToolAskFieldsForStep(sub[0]!, sub).map((f) => f.key), ["libraryExport", "manuscript"]);
  const data = template("data-processing").steps;
  assert.deepEqual(researchToolAskFieldsForStep(data.find((s) => s.skills.includes("data-eda"))!, data).map((f) => f.key), ["plotting"]);
});

test("科研论文与毕业论文双向追加不再误复用不同稿件的同名步骤", () => {
  for (const [a, b] of [["research-paper", "thesis"], ["thesis", "research-paper"]]) {
    const existing = template(a).steps; const incoming = template(b).steps;
    assert.ok(conflictingTemplateSteps(existing, incoming).includes("论文初稿"));
    const renamed = renameConflictingSteps(existing, incoming, template(b).name);
    assert.deepEqual(conflictingTemplateSteps(existing, renamed), []);
    const merged = [...existing, ...renamed.filter((s) => !existing.some((p) => p.name === s.name))];
    const outputs = merged.flatMap((s) => s.expectedArtifacts);
    for (const s of merged) for (const input of s.inputs ?? []) {
      if (/manuscript\/(thesis-)?draft\.md/.test(input)) assert.ok(outputs.includes(input), input);
    }
  }
});

test("每个内置复现入口都声明可被真实面板解析的合同", () => {
  for (const t of PIPELINE_TEMPLATES) for (const s of t.steps) {
    for (const entry of s.expectedArtifacts.filter((p) => p.endsWith("/reproduce.py"))) {
      const marker = s.brief.match(/# MESA_REPRODUCE: (\{[^\n]+?\})/);
      assert.ok(marker, `${t.name}/${s.name}`);
      const contract = parseReproductionContract(entry, marker[0]);
      assert.equal(contract?.resultFile, "verification.json");
      assert.equal(contract?.subcommand, null);
    }
  }
});

test("零结果是显式合同，RIS 仍可见；返修按轮次渲染", () => {
  for (const id of ["review", "research-paper", "thesis"]) {
    const search = template(id).steps[0];
    assert.ok(search.expectedArtifacts.includes("papers/to-fetch.ris"));
    assert.ok(search.acceptanceCriteria?.includes("machine:optional-empty:papers/to-fetch.ris"));
    assert.ok(search.acceptanceCriteria?.some((c) => c.startsWith("machine:records-allow-empty:")));
  }
  const [revision] = pipelineStepsForTemplate(template("submission-rebuttal"), "revision", 3);
  assert.ok(revision.expectedArtifacts.includes("output/revised-r3.pdf"));
  assert.ok(revision.run.some((r) => r.command.includes("revised-r3.md")));
});

test("上游验收引用不自动授权，更新替换已有摘要而非重复堆叠", async () => {
  const { appendUpstreamAcceptance } = await import("../src/research-acceptance.ts");
  const row = { stepName: "分析", verdict: "accept", conclusionScope: "仅样本内描述", openBlockers: [], createdAt: "2026-09-11", resultVersion: "v1", valid: true, changedFiles: [] };
  const text = appendUpstreamAcceptance("# TASK\n保留人工内容", [row]);
  assert.match(text,/非本步自动授权/);
  assert.equal(appendUpstreamAcceptance(text,[row]),text);
  assert.equal(appendUpstreamAcceptance(text,[]).trim(),"# TASK\n保留人工内容");
  assert.match(appendUpstreamAcceptance(text,[{...row,valid:false,changedFiles:["analysis.md"]}]),/必须复核/);
});

test("旧模板升级只提出匹配候选，不修改原始对象", async () => {
  const { pipelineUpgradeCandidates } = await import("../src/pipeline-upgrade.ts");
  const t = template("data-processing");
  const steps = structuredClone(t.steps); steps[0].brief="用户自改";
  const before=JSON.stringify(steps);
  const changes=pipelineUpgradeCandidates(steps,t);
  assert.equal(changes.length,1);assert.equal(changes[0].index,0);
  assert.equal(JSON.stringify(steps),before);
  steps[0].workspaceName="custom";assert.equal(pipelineUpgradeCandidates(steps,t).length,0);
});

test("旧草稿不能悄悄绕过当前工具选择，恢复默认后可开工", async () => {
  const { researchToolContractMatches } = await import("../src/research-tools.ts");
  const source=template("research-paper").steps.find((s)=>s.name==="结果分析")!;
  assert.equal(researchToolContractMatches(source,source.brief),true);
});

test("多阶段文献库技能：检索步认通道报告/导入文件，精读步不写 papers/，定稿步只认域稿", () => {
  const search = { skills: ["lit-search", "zotero-sync"], workspaceName: "lit-search" };
  assert.deepEqual(researchToolStageOutputs(search)["zotero-sync"], ["papers/zotero-sync.md"]);
  assert.deepEqual(researchToolStageOutputs(search)["endnote-bridge"], ["papers/endnote-import.ris"]);
  const notes = { skills: ["lit-notes", "zotero-sync"], workspaceName: "lit-notes" };
  assert.deepEqual(researchToolStageOutputs(notes)["zotero-sync"], []);
  assert.deepEqual(researchToolStageOutputs(notes)["endnote-bridge"], []);
  const polish = { skills: ["review-writing", "zotero-sync"], workspaceName: "polish" };
  assert.deepEqual(researchToolStageOutputs(polish)["zotero-sync"], ["output/zotero.docx", "papers/zotero-cite-report.md"]);
  assert.deepEqual(researchToolStageOutputs({ skills: ["data-eda"], workspaceName: "eda" }), {});
});

test("实验方式：问在设计步；实验室实验给设计与执行加合同节、产物与人工事项，切回计算实验原样撤掉", () => {
  const steps = template("research-paper").steps;
  const design = steps.find((s) => s.workspaceName === "exp-design")!;
  const run = steps.find((s) => s.workspaceName === "exp-run")!;
  assert.deepEqual(researchToolAskFieldsForStep(design, steps).map((f) => f.key).filter((k) => k === "experiment"), ["experiment"]);
  assert.ok(!researchToolAskFieldsForStep(run, steps).some((f) => f.key === "experiment"), "只在第一步（设计）问");
});

test("上游验收状态与后端共读同一份文案，三种退回在任务书里分得开", async () => {
  const { appendUpstreamAcceptance, intendedUseLabel, upstreamAcceptanceState, upstreamAcceptanceUsable, upstreamPendingReturnNote } = await import("../src/research-acceptance.ts");
  const cases = JSON.parse(readFileSync(new URL("./fixtures/upstream-acceptance-labels.json", import.meta.url), "utf8"));
  for (const c of cases) {
    assert.equal(upstreamAcceptanceState(c.row), c.state);
    assert.equal(upstreamPendingReturnNote(c.row), c.pending);
    assert.equal(intendedUseLabel(c.row.intendedUse), c.use ?? null);
    const text = appendUpstreamAcceptance("# TASK", [c.row]);
    assert.ok(text.includes(`- ${c.state}：`), text);
    if (c.pending) assert.ok(text.includes(c.pending), text);
    if (c.use) assert.ok(text.includes(`用途：${c.use}`), text);
  }
  const usable = cases.filter((c: { row: Parameters<typeof upstreamAcceptanceUsable>[0] }) => upstreamAcceptanceUsable(c.row)).map((c: { state: string }) => c.state);
  assert.deepEqual(usable, ["证据文件版本一致，认可范围", "有条件接受，仅可准备", "已保存为正式版，作者还没有裁决", "证据文件版本一致，认可范围", "证据文件版本一致，认可范围", "证据文件版本一致，认可范围"]);
});

test("刚保存还没裁决的正式版不写成作者已认可", async () => {
  const { appendUpstreamAcceptance } = await import("../src/research-acceptance.ts");
  const { buildAdoptionUpstreamAcceptance } = await import("../src/adoption-outcome.ts");
  const row = buildAdoptionUpstreamAcceptance({ inviteId: "i", versionId: "abc1234", versionNumber: 2, savedAt: "2026-12-10T00:00:00Z", savedStepName: "检索", savedWorkspaceName: null, nextStepName: null, nextWorkspaceName: null, facts: { kind: "other", includedCount: null, fulltextCount: null, abstractOnlyCount: null, missingFulltextCount: null, abstractOnlyTitles: [], artifactFacts: [] }, handledAction: null, handledAt: null });
  const text = appendUpstreamAcceptance("# TASK", [row]);
  assert.match(text, /作者还没有裁决/);
  assert.doesNotMatch(text, /认可范围/);
});
