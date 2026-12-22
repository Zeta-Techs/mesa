import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractLastUserPrompt,
  formatResumeCountdown,
  parseResetTimestampFromError,
  planResetAtForAgent,
  previewPromptSnippet,
  RESUME_SAFETY_BUFFER_MS,
  retryableUserPrompt,
} from "../src/quota-resume.ts";
import type { ChatMessageDto, PlanQuotaDto } from "../src/types.ts";

describe("parseResetTimestampFromError & planResetAtForAgent", () => {
  const now = Date.parse("2026-12-07T10:00:00Z");

  it("parses ISO timestamps and relative English/Chinese reset delays", () => {
    assert.equal(
      parseResetTimestampFromError("Usage limit reached, resets at 2026-12-07T12:00:00Z", now),
      Date.parse("2026-12-07T12:00:00Z") + RESUME_SAFETY_BUFFER_MS,
    );
    assert.equal(
      parseResetTimestampFromError("Rate limit exceeded. Try again in 1h 30m.", now),
      now + 90 * 60_000 + RESUME_SAFETY_BUFFER_MS,
    );
    assert.equal(
      parseResetTimestampFromError("额度已满，预计 25 分钟后重置", now),
      now + 25 * 60_000 + RESUME_SAFETY_BUFFER_MS,
    );
    assert.equal(parseResetTimestampFromError("Invalid API key", now), null);
  });

  it("picks the earliest near-exhausted window reset time for matching agent", () => {
    const rows = [
      {
        gatewayId: "g1",
        provider: "claude",
        windows: [
          { key: "five_hour", usedPercent: 100, resetsAt: Date.parse("2026-12-07T11:30:00Z") },
          { key: "weekly", usedPercent: 40, resetsAt: Date.parse("2026-12-10T00:00:00Z") },
        ],
      },
    ] as unknown as PlanQuotaDto[];
    assert.equal(
      planResetAtForAgent(rows, "claude-code", now),
      Date.parse("2026-12-07T11:30:00Z") + RESUME_SAFETY_BUFFER_MS,
    );
    assert.equal(planResetAtForAgent(rows, "codex", now), null);
  });
});

describe("extractLastUserPrompt & formatting", () => {
  it("extracts latest non-empty user text and formats countdowns", () => {
    const msgs: ChatMessageDto[] = [
      { role: "user", timestamp: null, blocks: [{ kind: "text", text: "第一句" }] },
      { role: "assistant", timestamp: null, blocks: [{ kind: "text", text: "好的" }] },
      { role: "user", timestamp: null, blocks: [{ kind: "text", text: "帮我继续改测试" }] },
    ];
    assert.equal(extractLastUserPrompt(msgs), "帮我继续改测试");
    assert.equal(extractLastUserPrompt([]), null);

    assert.equal(formatResumeCountdown(1000, 1000), "即将续发");
    assert.equal(formatResumeCountdown(45_000, 0), "45 秒后");
    assert.equal(formatResumeCountdown(15 * 60_000, 0), "15 分钟后");
    assert.equal(formatResumeCountdown(95 * 60_000, 0), "1 小时 35 分后");
    assert.equal(previewPromptSnippet("这是一个非常长的提示词用于验证截断", 8), "这是一个非常长的…");
  });
});

describe("retryableUserPrompt", () => {
  const user = (text: string): ChatMessageDto => ({
    role: "user",
    blocks: [{ kind: "text", text, toolName: null }],
    timestamp: null,
    usage: null,
  });
  it("只给最后一句人说的纯文字，剥掉内部提醒；带图片占位的不给", () => {
    const notice = "[Mesa 同项目并行同伴提醒：当前项目另有 1 个对话正在并行运行。\n[同项目并行同伴提醒结束]\n\n";
    assert.equal(retryableUserPrompt([user("旧的"), user(`${notice}核对引用`)]), "核对引用");
    assert.equal(retryableUserPrompt([user("旧的"), user("[Image #1] 看这张图")]), null);
    assert.equal(retryableUserPrompt([]), null);
  });
});
