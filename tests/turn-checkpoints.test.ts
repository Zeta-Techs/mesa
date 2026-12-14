import assert from "node:assert/strict";
import test from "node:test";
import {
  checkpointActionMeta,
  checkpointForUserTurn,
  checkpointSessionKey,
  countCheckpointUserTurns,
  formatRestoreSummary,
  isUsablePreSendCheckpoint,
  mergeCheckpoints,
  PRE_SEND_SNAPSHOT_BUDGET_MS,
  shouldCaptureCheckpointForPrompt,
  userTurnIndexMap,
  type CheckpointEntry,
} from "../src/turn-checkpoints.ts";
import type { ChatMessageDto } from "../src/types.ts";

function userMsg(text: string, queued = false): ChatMessageDto {
  return {
    role: "user",
    blocks: [{ kind: "text", text, toolName: null }],
    timestamp: null,
    usage: null,
    queued,
  };
}

function cmdMsg(cmd: string): ChatMessageDto {
  return {
    role: "user",
    blocks: [{ kind: "command", text: cmd, toolName: null }],
    timestamp: null,
    usage: null,
  };
}

function assistantMsg(text: string): ChatMessageDto {
  return {
    role: "assistant",
    blocks: [{ kind: "text", text, toolName: null }],
    timestamp: null,
    usage: null,
  };
}

function cp(patch: Partial<CheckpointEntry> & { id: string; turnIndex: number }): CheckpointEntry {
  return {
    sessionKey: "session:s1",
    label: "默认提示",
    cwd: "/repo",
    kind: "git",
    createdAtMs: 1000,
    fileCount: 3,
    ...patch,
  };
}

test("checkpointSessionKey 优先 sessionId，回落 tabId", () => {
  assert.equal(checkpointSessionKey({ sessionId: "s1", tabId: "t1" }), "session:s1");
  assert.equal(checkpointSessionKey({ sessionId: "", tabId: "t1" }), "tab:t1");
  assert.equal(checkpointSessionKey({ sessionId: null, tabId: null }), null);
});

test("countCheckpointUserTurns 与 userTurnIndexMap 跳过斜杠命令和排队消息", () => {
  const msgs: ChatMessageDto[] = [
    cmdMsg("/model"),
    userMsg("第一轮修改"),
    assistantMsg("已改好"),
    userMsg("第二轮补测试"),
    userMsg("排队中的第三句", true),
  ];
  assert.equal(countCheckpointUserTurns(msgs), 2);
  const map = userTurnIndexMap(msgs);
  assert.equal(map.get(0), undefined);
  assert.equal(map.get(1), 0);
  assert.equal(map.get(2), undefined);
  assert.equal(map.get(3), 1);
  assert.equal(map.get(4), undefined);
});

test("checkpointForUserTurn 完整历史按回合序号取最新，分页裁剪后仅按唯一标题匹配", () => {
  const list = [
    cp({ id: "cp-old", turnIndex: 0, label: "修改 demo.ts", createdAtMs: 100 }),
    cp({ id: "cp-new", turnIndex: 0, label: "修改 demo.ts", createdAtMs: 200 }),
    cp({ id: "cp-1", turnIndex: 1, label: "补单测", createdAtMs: 300 }),
  ];
  assert.equal(checkpointForUserTurn(list, 0, "修改 demo.ts", false)?.id, "cp-new");
  assert.equal(checkpointForUserTurn(list, 1, "补单测", false)?.id, "cp-1");
  // 分页裁剪时 turnIndex 不再可靠：唯一 label 命中才返回，重复 label 返回 null 避免错位
  assert.equal(checkpointForUserTurn(list, 0, "补单测", true)?.id, "cp-1");
  assert.equal(checkpointForUserTurn(list, 0, "修改 demo.ts", true), null);
});

test("mergeCheckpoints 去重并按时间升序，shouldCaptureCheckpointForPrompt 过滤斜杠命令", () => {
  const merged = mergeCheckpoints(
    [cp({ id: "a", turnIndex: 0, createdAtMs: 200 })],
    [
      cp({ id: "b", turnIndex: 1, createdAtMs: 100 }),
      cp({ id: "a", turnIndex: 0, createdAtMs: 200 }),
    ],
  );
  assert.deepEqual(
    merged.map((x) => x.id),
    ["b", "a"],
  );
  assert.equal(shouldCaptureCheckpointForPrompt("帮我修这个 bug"), true);
  assert.equal(shouldCaptureCheckpointForPrompt("/compact"), false);
  assert.equal(shouldCaptureCheckpointForPrompt("!git status"), false);
  assert.equal(shouldCaptureCheckpointForPrompt("   "), false);
});

test("checkpointActionMeta 与 formatRestoreSummary 输出中文文案", () => {
  assert.equal(checkpointActionMeta("restore").label, "恢复修改");
  assert.equal(checkpointActionMeta("create").label, "找回已删");
  assert.equal(checkpointActionMeta("delete").label, "删除新增");
  assert.equal(formatRestoreSummary({ restored: 2, deleted: 1 }), "已恢复 2 个文件，删除 1 个新增文件");
  assert.equal(formatRestoreSummary({ restored: 0, deleted: 0 }), "工作区文件已是该检查点状态");
});

test("R03：超时作废的快照标记（snapshotBeforeSend=false）不作为可回退基线，预算常量在 800ms–1s 内", () => {
  assert.ok(PRE_SEND_SNAPSHOT_BUDGET_MS >= 800 && PRE_SEND_SNAPSHOT_BUDGET_MS <= 1000);
  const timedOut = cp({
    id: "cp-late",
    turnIndex: 0,
    label: "改论文",
    snapshotBeforeSend: false,
    captureMode: "timeout_discarded",
    discardedLate: true,
  });
  assert.equal(isUsablePreSendCheckpoint(timedOut), false);
  assert.equal(checkpointForUserTurn([timedOut], 0, "改论文", false), null);
  const valid = cp({ id: "cp-ok", turnIndex: 0, label: "改论文", snapshotBeforeSend: true, captureMode: "native_pre_send" });
  assert.equal(isUsablePreSendCheckpoint(valid), true);
  assert.equal(checkpointForUserTurn([timedOut, valid], 0, "改论文", false)?.id, "cp-ok");
});
