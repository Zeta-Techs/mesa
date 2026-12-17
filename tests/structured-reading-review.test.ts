import test from "node:test";
import assert from "node:assert/strict";
import { buildStructuredFieldReview, fieldDisplayState, type ReadingField } from "../src/structured-reading-review.ts";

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
  assert.deepEqual(preview.candidateIds, ["a", "d"]);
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
