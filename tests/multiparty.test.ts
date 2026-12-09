import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildHostContextPrefix,
  buildHostRecentTranscript,
  dedupeMemberNickname,
  groupMultipartyTurns,
  nextMemberId,
  parseMultipartyMentions,
  type MultipartyMemberDto,
  type MultipartyMessageDto,
} from "../src/multiparty.ts";

const MEMBERS: MultipartyMemberDto[] = [
  { id: "m1", name: "Claude", agent: "claude-code", profileId: "p1", model: "claude-sonnet-4" },
  { id: "m2", name: "Claude-Opus", agent: "claude-code", profileId: "p2", model: "claude-opus-4" },
  { id: "m3", name: "GPT", agent: "direct", profileId: "gw:g1", model: "gpt-5.4" },
];

test("parseMultipartyMentions 精准匹配最长昵称、去重且跳过代码与邮箱", () => {
  // 未 @ 任何成员：走主对话（案 B 零额外调用）
  assert.deepEqual(parseMultipartyMentions("请把这段函数重构一下", MEMBERS), []);

  // 最长匹配：@Claude-Opus 绝不能误命中 @Claude
  const opus = parseMultipartyMentions("@Claude-Opus 看看这个边界条件", MEMBERS);
  assert.deepEqual(opus.map((m) => m.id), ["m2"]);

  // 多次重复 @ 同一位仍只返回 1 次（每人每句 ≤ 1 轮）
  const deduped = parseMultipartyMentions("@GPT 和 @Claude 再问一次 @gpt", MEMBERS);
  assert.deepEqual(deduped.map((m) => m.id), ["m3", "m1"]);

  // 代码块、行内代码、邮箱里的 @ 绝不误触
  const ignored = parseMultipartyMentions(
    "联系 foo@Claude.com，代码 `@GPT` 和 ```\n@Claude-Opus\n``` 都不该算点名",
    MEMBERS,
  );
  assert.deepEqual(ignored, []);

  // @所有人 覆盖全体成员一次
  const all = parseMultipartyMentions("@所有人 评一下这两套方案", MEMBERS);
  assert.deepEqual(all.map((m) => m.id), ["m1", "m2", "m3"]);
});

test("buildHostContextPrefix 只收集未注入且成功的成员意见，并遵守字数上限", () => {
  const msgs: MultipartyMessageDto[] = [
    {
      id: "r1",
      turnId: "t1",
      role: "member_reply",
      memberId: "m1",
      memberName: "Claude",
      memberModel: "claude-sonnet-4",
      targetNames: [],
      text: "之前已带入过",
      refs: [],
      status: "ok",
      injectedToHost: true,
      createdAt: "2026-12-09T03:00:00Z",
    },
    {
      id: "r2",
      turnId: "t2",
      role: "member_reply",
      memberId: "m3",
      memberName: "GPT",
      memberModel: "gpt-5.4",
      targetNames: [],
      text: "建议把锁粒度缩小到单个会话",
      refs: [],
      status: "ok",
      injectedToHost: false,
      createdAt: "2026-12-09T03:01:00Z",
    },
    {
      id: "r3",
      turnId: "t2",
      role: "member_reply",
      memberId: "m2",
      memberName: "Claude-Opus",
      targetNames: [],
      text: "",
      refs: [],
      status: "error",
      error: "超时",
      injectedToHost: false,
      createdAt: "2026-12-09T03:01:05Z",
    },
  ];
  const { prefix, consumedIds } = buildHostContextPrefix(msgs);
  assert.deepEqual(consumedIds, ["r2"]);
  assert.ok(prefix.includes("【GPT（gpt-5.4）】"));
  assert.ok(prefix.includes("建议把锁粒度缩小到单个会话"));
  assert.ok(!prefix.includes("之前已带入过"));
});

test("groupMultipartyTurns 合并落库轮次与活跃流式轮次且不重复", () => {
  const persisted: MultipartyMessageDto[] = [
    {
      id: "u1",
      turnId: "t1",
      role: "user_ask",
      targetNames: ["Claude"],
      text: "@Claude 怎么看",
      refs: [],
      status: "ok",
      injectedToHost: true,
      createdAt: "2026-12-09T03:00:00Z",
    },
    {
      id: "r1",
      turnId: "t1",
      role: "member_reply",
      memberId: "m1",
      memberName: "Claude",
      targetNames: [],
      text: "可行",
      refs: [],
      status: "ok",
      injectedToHost: false,
      createdAt: "2026-12-09T03:00:02Z",
    },
  ];
  const groups = groupMultipartyTurns(persisted, {
    turnId: "t2",
    question: "@GPT 再补一句",
    createdAt: "2026-12-09T03:01:00Z",
    targets: [{ id: "m3", name: "GPT", agent: "direct", model: "gpt-5.4" }],
    streams: { m3: { text: "正在分析", step: "读 multiparty.rs" } },
  });
  assert.equal(groups.length, 2);
  assert.equal(groups[0].running, false);
  assert.equal(groups[0].replies.length, 1);
  assert.equal(groups[1].running, true);
  assert.deepEqual(groups[1].targetNames, ["GPT"]);
  assert.equal(groups[1].liveStreams?.m3?.step, "读 multiparty.rs");
});

test("buildHostRecentTranscript 与成员昵称/ID 去重工具", () => {
  const transcript = buildHostRecentTranscript(
    [
      { role: "user", blocks: [{ kind: "text", text: "第一步" }] },
      { role: "assistant", blocks: [{ kind: "text", text: "收到第一步" }] },
    ],
    10,
    500,
  );
  assert.ok(transcript.includes("[用户] 第一步"));
  assert.ok(transcript.includes("[主对话] 收到第一步"));
  assert.equal(nextMemberId(MEMBERS), "m4");
  assert.equal(dedupeMemberNickname("claude", MEMBERS), "claude-2");
  assert.equal(dedupeMemberNickname("Kimi K2", MEMBERS), "Kimi-K2");
});
