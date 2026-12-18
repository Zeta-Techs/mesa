import test from "node:test";
import assert from "node:assert/strict";
import {
  canLeaveStep,
  stepWriteTargets,
} from "../src/chat-step-drag.ts";

test("只有手工记录步骤归属的对话可以移出步骤", () => {
  assert.equal(canLeaveStep({ stepName: "文献检索与筛选" }), true);
  assert.equal(canLeaveStep({ stepName: "文献检索与筛选", workspace: "lit-search" }), false);
  assert.equal(canLeaveStep({ stepName: null }), false);
});

test("接力对话写步骤归属时各段都写、不重复", () => {
  assert.deepEqual(
    stepWriteTargets({
      agent: "codex",
      sessionId: "B",
      relaySegments: [
        { agent: "claude-code", sessionId: "A" },
        { agent: "codex", sessionId: "B" },
      ],
    }),
    [
      { agent: "codex", sessionId: "B" },
      { agent: "claude-code", sessionId: "A" },
    ],
  );
});
