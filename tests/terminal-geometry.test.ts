import { test } from "node:test";
import assert from "node:assert/strict";
import { allowSpawn, launchChromeBeforeMeasure } from "../src/terminal-geometry.ts";

test("测量前的启动栏：resume 与空指令不改，能注入的新指令才收起", () => {
  assert.deepEqual(
    launchChromeBeforeMeasure({
      resume: true,
      prompt: "按意见改",
      promptInject: "positional",
    }),
    { kind: "keep" },
  );
  assert.deepEqual(
    launchChromeBeforeMeasure({
      resume: false,
      prompt: "   ",
      promptInject: "flag",
    }),
    { kind: "keep" },
  );
  assert.deepEqual(
    launchChromeBeforeMeasure({
      resume: false,
      prompt: "开工",
      promptInject: "positional",
    }),
    { kind: "collapse" },
  );
  assert.deepEqual(
    launchChromeBeforeMeasure({
      resume: false,
      prompt: "开工",
      promptInject: "flag",
    }),
    { kind: "collapse" },
  );
  assert.deepEqual(
    launchChromeBeforeMeasure({
      resume: false,
      prompt: "请粘贴",
      promptInject: "unsupported",
    }),
    { kind: "keep" },
  );
  assert.deepEqual(
    launchChromeBeforeMeasure({
      resume: true,
      prompt: "请粘贴",
      promptInject: "unsupported",
    }),
    { kind: "keep" },
  );
  assert.deepEqual(
    launchChromeBeforeMeasure({
      resume: false,
      prompt: "echo",
      promptInject: "none",
    }),
    { kind: "keep" },
  );
});

test("没量到格子不许启动", () => {
  assert.equal(allowSpawn(null), false);
  assert.equal(allowSpawn({ cols: 120, rows: 40 }), true);
});
