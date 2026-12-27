import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import test from "node:test";
import { SINGLE_JOBS } from "../src/single-jobs.ts";

test("只做一件事：技能都是随包的，开场白点了名、最后一行留给人填材料，只看不改的写明不动稿子", () => {
  const bundled = new Set(readdirSync(new URL("../src-tauri/resources/skills/", import.meta.url)));
  assert.equal(new Set(SINGLE_JOBS.map((job) => job.id)).size, SINGLE_JOBS.length);
  for (const job of SINGLE_JOBS) {
    for (const skill of job.skills) {
      assert.ok(bundled.has(skill), `${job.label} 点名的 ${skill} 不是随包技能`);
      assert.ok(job.prompt.includes(skill), job.label);
    }
    assert.ok(job.prompt.endsWith("："), `${job.label} 的光标要停在材料那一行`);
    if (["mock-review", "stats", "citations"].includes(job.id)) assert.match(job.prompt, /只看不改/, job.label);
  }
});
