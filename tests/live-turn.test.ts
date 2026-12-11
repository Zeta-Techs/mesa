import assert from "node:assert/strict";
import test from "node:test";
import {
  buildLiveTimeline,
  liveDiffLines,
  liveOutputTailLines,
  persistedCurrentTurnCallIds,
} from "../src/live-turn.ts";
import type { ChannelLiveTool } from "../src/chat-channel.ts";
import type { ChatMessageDto } from "../src/types.ts";

const tool = (patch: Partial<ChannelLiveTool> & { callId: string }): ChannelLiveTool => ({
  name: "Bash",
  input: '{"command":"npm test"}',
  status: "running",
  startedAt: 100,
  ...patch,
});

test("persistedCurrentTurnCallIds 只取最后一条用户消息之后的已落盘工具 id", () => {
  const msgs: ChatMessageDto[] = [
    { role: "user", blocks: [{ kind: "text", text: "第一轮", toolName: null }], timestamp: null, usage: null },
    { role: "assistant", blocks: [{ kind: "tool_use", text: "{}", toolName: "Read", callId: "old-1" }], timestamp: null, usage: null },
    { role: "user", blocks: [{ kind: "text", text: "第二轮", toolName: null }], timestamp: null, usage: null },
    { role: "assistant", blocks: [{ kind: "tool_use", text: "{}", toolName: "Bash", callId: "cur-1" }], timestamp: null, usage: null },
    { role: "user", blocks: [{ kind: "tool_result", text: "ok", toolName: null, callId: "cur-1" }], timestamp: null, usage: null },
  ];
  const ids = persistedCurrentTurnCallIds(msgs);
  assert.equal(ids.has("old-1"), false);
  assert.equal(ids.has("cur-1"), true);
});

test("buildLiveTimeline：已落盘且无实时富内容时自动让位，保留运行中/带 diff/子代理步骤", () => {
  const tools: ChannelLiveTool[] = [
    tool({ callId: "done-plain", status: "completed" }),
    tool({ callId: "done-diff", name: "Edit", status: "completed", diff: { path: "a.ts", oldText: "1", newText: "2" } }),
    tool({ callId: "task-1", name: "Agent", status: "running" }),
    tool({ callId: "sub-1", parentId: "task-1", name: "Read", status: "completed" }),
    tool({ callId: "sub-2", parentId: "task-1", name: "Bash", status: "running", outputTail: "running..." }),
    tool({ callId: "orphan-sub", parentId: "acp-child-sess", name: "Grep", status: "running" }),
  ];
  const model = buildLiveTimeline(tools, new Set(["done-plain", "done-diff"]));
  assert.deepEqual(
    model.items.map((n) => n.tool.callId),
    ["done-diff", "task-1"],
    "普通已落盘步骤应让位；带实时 diff 或正在跑的工具应保留",
  );
  assert.equal(model.items[1].children.length, 2);
  assert.equal(model.orphanSubAgents.length, 1);
  assert.equal(model.orphanSubAgents[0].parentId, "acp-child-sess");
  assert.equal(model.runningCount, 2);
  assert.equal(model.leadRunningCallId, "task-1", "最末一条进行中的顶层步骤应作为 M▁ 主角");

  const doneOnly = buildLiveTimeline(
    [tool({ callId: "done-diff", name: "Edit", status: "completed", diff: { path: "a.ts", oldText: "1", newText: "2" } })],
    new Set(),
  );
  assert.equal(doneOnly.leadRunningCallId, null, "无运行中步骤时不应有 M▁ 主角");
});

test("liveDiffLines 与 liveOutputTailLines 产出差异行并保留尾段行", () => {
  const diff = liveDiffLines({ path: "a.ts", oldText: "a\nb", newText: "a\nc" });
  assert.ok(diff.some((l) => l.op === "-" && l.text === "b"));
  assert.ok(diff.some((l) => l.op === "+" && l.text === "c"));

  const big = Array.from({ length: 50 }, (_, i) => `line-${i}`).join("\n");
  const tail = liveOutputTailLines(big, 10);
  assert.equal(tail.omitted, 40);
  assert.ok(tail.text.startsWith("line-40"));
  assert.ok(tail.text.endsWith("line-49"));
});
