import { test } from "node:test";
import assert from "node:assert/strict";
import { readableBrief } from "../src/acceptance-text.ts";

test("readableBrief：技能占位写成技能名", () => {
  assert.equal(readableBrief("按 {skill:lit-notes} 技能执行"), "按 「lit-notes」技能执行");
  assert.equal(readableBrief("全程按 {skill:lit-notes} 执行"), "全程按 「lit-notes」技能 执行");
});
