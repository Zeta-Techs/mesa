import test from "node:test";
import assert from "node:assert/strict";
import { buildStructuredFieldReview, extractStructuredReadingFields, fieldDisplayState, readingEvidenceKind, type ReadingField } from "../src/structured-reading-review.ts";

const fields: ReadingField[] = [
  { candidateId: "a", field: "duration", value: 100, unit: "h", state: "value", source: "primary-fulltext", location: "p.8", sourceVersion: "sha-a", verified: true },
  { candidateId: "b", field: "duration", value: null, unit: "h", state: "unreported", source: "primary-abstract", location: "摘要", sourceVersion: "sha-b", verified: false },
  { candidateId: "c", field: "duration", value: 0, unit: "h", state: "zero", source: "review", location: "表 2", sourceVersion: "sha-c", verified: true },
  { candidateId: "d", field: "duration", value: null, unit: "h", state: "missing-source", source: "primary-fulltext", location: null, sourceVersion: null, verified: false },
];

test("R43 字段修正只作用于同字段的一手全文候选", () => {
  const preview = buildStructuredFieldReview(fields, {
    candidateId: "a", field: "duration", value: 120, unit: "h", state: "value", location: "p.9",
  }).preview;
  assert.deepEqual(preview.candidateIds, ["a"]);
  assert.deepEqual(preview.blockedIds, ["b", "c", "d"]);
  assert.equal(preview.after[0].value, 120);
  assert.equal(preview.after[0].verified, false);
});

test("R43 明确区分零值、未报告和缺原件", () => {
  assert.equal(fieldDisplayState({ value: 0, state: "zero" }), "0（已报告）");
  assert.equal(fieldDisplayState({ value: null, state: "unreported" }), "未报告");
  assert.equal(fieldDisplayState({ value: null, state: "missing-source" }), "缺原件");
  assert.deepEqual(buildStructuredFieldReview(fields, { candidateId: "a", field: "duration", value: 0, unit: "h", state: "zero", location: "p.9" }).comparable.map((field) => field.candidateId), ["a"]);
});

test("R43 单位换算保留待核实状态", () => {
  const converted = buildStructuredFieldReview(fields, { candidateId: "a", field: "duration", value: 6000, unit: "min", state: "value", location: "p.9" }, { targetUnit: "min", factor: 60 }).converted!;
  assert.equal(converted.value, 6000);
  assert.equal(converted.unit, "min");
  assert.equal(converted.state, "pending");
  assert.equal(converted.verified, false);
});

test("R43 从结构化笔记提取五类字段及真实零值、来源版本、原文定位", () => {
  const fields = extractStructuredReadingFields([
    "原文版本：正式版 v2", "## 研究问题", "材料 A 的稳定性如何？", "## 方法", "| 时长 | 100 h |", "| 对照 | 材料 B |",
    "## 主要结果", "0 mA/cm²（第 8 页）", "## 局限", "原文未报告", "与主题的关系：无法识别",
  ].join("\n"), { candidateId: "a", source: "primary-fulltext" });
  assert.deepEqual(fields.map((row) => row.state), ["value", "value", "zero", "unreported", "unreadable"]);
  assert.match(String(fields[1].value), /100 h[\s\S]*材料 B/);
  assert.equal(fields[2].value, 0);
  assert.equal(fields[2].unit, "mA/cm²");
  assert.equal(fields[2].location, "第 8 页");
  assert.equal(fields[2].sourceVersion, "正式版 v2");
  for (const row of fields) assert.equal(row.verified, false);
});

test("R43 原件缺失和未核实分态，撤回材料永远不进入换算", () => {
  const markdown = "| 研究问题 | 主要结果 |\n|---|---|\n| 观察稳定性 | 12 s |";
  const missing = extractStructuredReadingFields(markdown, { candidateId: "a", source: readingEvidenceKind(true, false, null) });
  assert.ok(missing.every((row) => row.state === "missing-source"));
  const withdrawn = extractStructuredReadingFields(markdown, { candidateId: "b", source: readingEvidenceKind(true, true, "withdrawn") });
  assert.equal(withdrawn.find((row) => row.field === "局限")?.state, "pending");
  const selected = withdrawn.find((row) => row.field === "核心发现")!;
  const review = buildStructuredFieldReview(withdrawn, selected, { targetUnit: "min", factor: 1 / 60 });
  assert.deepEqual(review.preview.candidateIds, []);
  assert.equal(review.converted, null);
});
