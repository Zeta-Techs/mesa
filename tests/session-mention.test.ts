import assert from "node:assert/strict";
import test from "node:test";
import {
  extractSessionExcerpt,
  formatSessionMentionsContext,
  matchSessionMentions,
  removeMentionToken,
  sessionRefKey,
} from "../src/session-mention.ts";
import type { ChatMessageDto, SessionMetaDto } from "../src/types.ts";

function fakeSession(partial: Partial<SessionMetaDto> & { sessionId: string }): SessionMetaDto {
  return {
    agent: "claude-code",
    projectPath: "/Users/alice/paper",
    cwd: "/Users/alice/paper",
    title: "默认标题",
    createdAt: "2026-12-01T10:00:00Z",
    updatedAt: "2026-12-06T10:00:00Z",
    filePath: `/tmp/${partial.sessionId}.jsonl`,
    tokenUsage: null,
    cliVersion: null,
    pinned: false,
    archived: false,
    customTitle: null,
    tags: [],
    alive: true,
    chainCount: 1,
    workspace: null,
    stepName: null,
    summary: null,
    live: false,
    source: "cli",
    internal: false,
    handoffFromAgent: null,
    handoffFromSession: null,
    ...partial,
  };
}

test("matchSessionMentions 同项目优先、排除当前与内部/归档会话，并支持关键词匹配", () => {
  const list = [
    fakeSession({ sessionId: "cur", title: "当前对话", updatedAt: "2026-12-07T12:00:00Z" }),
    fakeSession({ sessionId: "internal", title: "内部任务", internal: true }),
    fakeSession({ sessionId: "arch", title: "已归档文献讨论", archived: true }),
    fakeSession({
      sessionId: "other-new",
      projectPath: "/Users/alice/other",
      cwd: "/Users/alice/other",
      title: "文献筛选讨论",
      updatedAt: "2026-12-07T11:00:00Z",
    }),
    fakeSession({
      sessionId: "same-old",
      projectPath: "/Users/alice/paper",
      cwd: "/Users/alice/paper",
      customTitle: "文献纳入排除标准",
      updatedAt: "2026-12-05T09:00:00Z",
    }),
  ];

  const hits = matchSessionMentions(list, "文献", {
    cwd: "/Users/alice/paper",
    excludeSessionId: "cur",
  });
  assert.deepEqual(
    hits.map((s) => s.sessionId),
    ["same-old", "other-new"],
  );

  const excluded = matchSessionMentions(list, "文献", {
    cwd: "/Users/alice/paper",
    excludeKeys: new Set([sessionRefKey("claude-code", "same-old")]),
  });
  assert.deepEqual(
    excluded.map((s) => s.sessionId),
    ["other-new"],
  );
});

test("removeMentionToken 剥离刚打出的 @查询 并保持光标位置自然", () => {
  const res = removeMentionToken("按 @文献筛选 继续写", 7, { start: 2, query: "文献筛选" });
  assert.equal(res.value, "按  继续写");
  assert.equal(res.caret, 2);
});

test("extractSessionExcerpt 与 formatSessionMentionsContext 跳过系统续聊并提取精简问答", () => {
  const msgs: ChatMessageDto[] = [
    {
      role: "user",
      timestamp: null,
      blocks: [{ kind: "text", text: "This session is being continued from a previous conversation." }],
    },
    { role: "user", timestamp: null, blocks: [{ kind: "text", text: "请总结纳入标准" }] },
    { role: "assistant", timestamp: null, blocks: [{ kind: "text", text: "最终纳入标准为近 5 年原位表征研究。" }] },
  ];
  const excerpt = extractSessionExcerpt(msgs);
  assert.ok(!excerpt.includes("being continued"));
  assert.ok(excerpt.includes("问：请总结纳入标准"));
  assert.ok(excerpt.includes("答：最终纳入标准为近 5 年原位表征研究。"));

  const ctx = formatSessionMentionsContext([
    { title: "文献纳入排除标准", agent: "claude-code", excerpt },
  ]);
  assert.ok(ctx.includes("〔引用历史对话上下文"));
  assert.ok(ctx.includes("文献纳入排除标准"));
  assert.ok(ctx.includes("Claude Code"));
});
