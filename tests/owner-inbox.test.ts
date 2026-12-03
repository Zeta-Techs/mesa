import assert from "node:assert/strict";
import test from "node:test";
import {
  buildInboxRoundPrompt,
  classifyToFetchItems,
  CONTINUE_MAX_CHARS,
  CONTINUE_MAX_TURNS,
  decideInboxRoundMode,
  formatIllRequestList,
  formatOwnerFactStats,
  parseHandbackSections,
  parseSubscriptionQueries,
  selectBatchableInboxItems,
  type OwnerInboxItemDto,
} from "../src/owner-inbox.ts";
import { partitionBorderlineRecords, parseIncludedRecords } from "../src/screening-review.ts";
import { renderTaskMd } from "../src/task-md.ts";
import { roundCauseLabel } from "../src/step-loop.ts";

function mkItem(overrides: Partial<OwnerInboxItemDto> & Pick<OwnerInboxItemDto, "id" | "kind" | "summary">): OwnerInboxItemDto {
  return {
    at: "2026-12-02T10:00:00Z",
    stepKey: "lit-notes",
    stepName: "文献精读与笔记",
    source: "mesa",
    status: "pending",
    ...overrides,
  };
}

test("selectBatchableInboxItems：同类待办合并成一轮，异类拆分；实验步绝不自动合轮", () => {
  const items: OwnerInboxItemDto[] = [
    mkItem({ id: "1", kind: "upstream_saved", summary: "上游检索保存了 included.md" }),
    mkItem({ id: "2", kind: "new_fulltext", summary: "新到全文 Smith2025.pdf" }),
    mkItem({ id: "3", kind: "instruction", source: "you", summary: "额外核对第 4 篇表 2" }),
    mkItem({ id: "4", kind: "verify_blocked", summary: "核验拦下 1 条引文缺失" }),
  ];

  // 非实验步：1、2、4 同属 sync_update 合并一轮；3（你交代）留下一轮防混改
  const batch = selectBatchableInboxItems(items, "notes");
  assert.ok(batch);
  assert.equal(batch.batchClass, "sync_update");
  assert.deepEqual(batch.items.map((i) => i.id), ["1", "2", "4"]);
  assert.equal(batch.deferredCount, 1);
  assert.equal(batch.experimentSingleOnly, false);

  // 实验步：无论同不同类，每次只取最早 1 件
  const expBatch = selectBatchableInboxItems(items, "experiment");
  assert.ok(expBatch);
  assert.deepEqual(expBatch.items.map((i) => i.id), ["1"]);
  assert.equal(expBatch.deferredCount, 3);
  assert.equal(expBatch.experimentSingleOnly, true);
});

test("decideInboxRoundMode：同连接且未超长接着做，否则新开一轮", () => {
  assert.equal(
    decideInboxRoundMode({ hasActiveSession: false, sameBinding: true, sessionTurns: 2, sessionChars: 1000 }).mode,
    "fresh",
  );
  assert.equal(
    decideInboxRoundMode({ hasActiveSession: true, sameBinding: false, sessionTurns: 2, sessionChars: 1000 }).mode,
    "fresh",
  );
  assert.equal(
    decideInboxRoundMode({
      hasActiveSession: true,
      sameBinding: true,
      sessionTurns: CONTINUE_MAX_TURNS + 1,
      sessionChars: 1000,
    }).mode,
    "fresh",
  );
  assert.equal(
    decideInboxRoundMode({
      hasActiveSession: true,
      sameBinding: true,
      sessionTurns: 5,
      sessionChars: CONTINUE_MAX_CHARS + 1,
    }).mode,
    "fresh",
  );
  assert.equal(
    decideInboxRoundMode({ hasActiveSession: true, sameBinding: true, sessionTurns: 6, sessionChars: 12000 }).mode,
    "continue",
  );
});

test("buildInboxRoundPrompt & parseHandbackSections：合轮开场话逐条列出，交差三段可解析", () => {
  const prompt = buildInboxRoundPrompt(
    "文献精读与笔记",
    [
      mkItem({ id: "1", kind: "upstream_saved", summary: "上游检索新增 2 篇" }),
      mkItem({ id: "2", kind: "instruction", source: "you", summary: "顺手核对单位" }),
    ],
    { mode: "fresh", mergedLatestNote: "开轮前已并入项目最新 1 个提交。" },
  );
  assert.match(prompt, /先读 TASK\.md/);
  assert.match(prompt, /Mesa 检测 · 上游已保存/);
  assert.match(prompt, /你交代 · 交代事项/);
  assert.match(prompt, /### 做了什么/);
  assert.match(prompt, /### 要你判断的/);
  assert.match(prompt, /### 对下游的影响/);

  const parsed = parseHandbackSections(`
### 做了什么
1. 补读了 2 篇新增机理论文并更新 references.bib。
2. 统一了电流密度单位为 mA cm-2。

### 要你判断的
- 第 3 篇仅摘要可见，是否保留为仅线索？

### 对下游的影响
- 大纲第 2.3 节新增 2 篇支撑证据（notes/smith2025.md）。
`);
  assert.equal(parsed.structured, true);
  assert.match(parsed.did, /references\.bib/);
  assert.match(parsed.needsDecision, /仅线索/);
  assert.match(parsed.downstreamImpact, /大纲第 2\.3 节/);

  const plain = parseHandbackSections("普通的非结构化回复");
  assert.equal(plain.structured, false);
  assert.equal(plain.did, "普通的非结构化回复");
});

test("formatOwnerFactStats 与 roundCauseLabel('inbox')", () => {
  assert.equal(
    formatOwnerFactStats({ deliveredRounds: 0, acceptedAsIs: 0, returnedCount: 0, verifyBlockedCount: 0 }),
    null,
  );
  assert.equal(
    formatOwnerFactStats({ deliveredRounds: 3, acceptedAsIs: 2, returnedCount: 1, verifyBlockedCount: 1 }),
    "交了 3 轮 · 原样保存 2 次 · 退回 1 次 · 核验拦下 1 次",
  );
  assert.equal(roundCauseLabel("inbox"), "处理待办");
});

test("K1 classifyToFetchItems & formatIllRequestList：必须下 / 建议下 / 可以不下 与纯文本传递清单", () => {
  const items = [
    { line: 1, title: "Hydrogen Evolution Electrocatalysis Review", url: "https://doi.org/10.1/a", done: false, venue: "Chem. Rev." },
    { line: 2, title: "Acidic OER Stability of Ruthenium Oxide Catalysts", url: "https://doi.org/10.1/b", done: false, venue: "Nat. Catal." },
    { line: 3, title: "Added Rework Paper on IrO2", url: "https://doi.org/10.1/c", done: false, venue: "JACS", addedOn: "2026-12-01" },
    { line: 4, title: "Background General Electrochemistry Notes", url: "https://doi.org/10.1/d", done: false, venue: "Electrochim. Acta" },
    { line: 5, title: "Already Downloaded Paper", url: "https://doi.org/10.1/e", done: true, venue: "Nature" },
  ];
  const outlineMd = `
## 2. 酸性 OER 催化剂稳定性
本节重点引用 Acidic OER Stability of Ruthenium Oxide Catalysts 的衰减数据。
`;
  const classified = classifyToFetchItems(items, { outlineMd });
  assert.equal(classified[0].tier, "must");
  assert.equal(classified[1].tier, "must");
  assert.deepEqual(classified[1].outlineSections, ["2. 酸性 OER 催化剂稳定性"]);
  assert.equal(classified[2].tier, "recommended");
  assert.equal(classified[3].tier, "optional");

  const ill = formatIllRequestList(classified, { onlyMissing: true });
  assert.match(ill, /\[必须下\]/);
  assert.match(ill, /\[建议下\]/);
  assert.match(ill, /\[可以不下\]/);
  assert.doesNotMatch(ill, /Already Downloaded Paper/);
});

test("K5 parseSubscriptionQueries：提取项目内 WoS/Embase/Scopus 检索式与缺省起手模板", () => {
  const md = `
## Web of Science
\`\`\`
TS=("electrocatalysis" AND "HER")
\`\`\`

## Scopus
\`\`\`
TITLE-ABS-KEY("electrocatalysis" AND "HER")
\`\`\`
`;
  const queries = parseSubscriptionQueries(md, "电催化, 析氢");
  assert.equal(queries.length, 3);
  assert.equal(queries[0].database, "Web of Science");
  assert.equal(queries[0].source, "project");
  assert.equal(queries[0].query, 'TS=("electrocatalysis" AND "HER")');
  assert.equal(queries[1].database, "Embase");
  assert.equal(queries[1].source, "starter");
  assert.match(queries[1].query, /:ti,ab,kw/);
  assert.equal(queries[2].database, "Scopus");
  assert.equal(queries[2].source, "project");
});

test("K9 partitionBorderlineRecords：边界篇优先分桶，保留高确定性明确纳入", () => {
  const json = JSON.stringify([
    { id: "10.1/clear", title: "Core High-Confidence Study", decision: "included", reason: "完全符合所有纳入标准", abstract: "Full detailed abstract here." },
    { id: "10.1/flagged", title: "Explicitly Flagged Borderline", decision: "included", reason: "相关", abstract: "Some abstract.", borderline: true },
    { id: "10.1/weak", title: "Abstract Only Paper", decision: "included", reason: "仅按摘要纳入，待核实全文", abstract: "Short abstract." },
    { id: "10.1/noabs", title: "Missing Abstract Paper", decision: "included", reason: "标题高度相关", abstract: "待补" },
  ]);
  const records = parseIncludedRecords(json);
  const part = partitionBorderlineRecords(records);
  assert.equal(part.borderline.length, 3);
  assert.equal(part.clear.length, 1);
  assert.equal(part.clear[0].id, "10.1/clear");
  assert.equal(part.borderline[0].tag, "检索标为边界");
});

test("task-md：输出固定三段交差说明与接单复述要求", () => {
  const md = renderTaskMd(
    {
      name: "文献精读与笔记",
      workspaceName: "lit-notes",
      brief: "精读纳入文献",
      skills: ["lit-notes"],
      expectedArtifacts: ["notes/index.json"],
    } as any,
    { workMode: "research", resources: [], steps: [], settings: [] } as any,
    "/tmp/demo",
  );
  assert.match(md, /做了什么/);
  assert.match(md, /要你判断的/);
  assert.match(md, /对下游的影响/);
});
