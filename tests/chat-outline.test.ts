import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CHAT_OUTLINE_MAX_TICKS,
  CHAT_OUTLINE_MIN_TURNS,
  extractChatOutline,
  filterChatOutline,
  isSystemInjectedTurn,
  sampleOutlineTicks,
} from "../src/chat-outline.ts";
import type { ChatMessageDto } from "../src/types.ts";

describe("extractChatOutline & filterChatOutline & sampleOutlineTicks", () => {
  const mk = (role: "user" | "assistant", text: string): ChatMessageDto => ({
    role,
    timestamp: null,
    blocks: [{ kind: "text", text }],
  });

  it("extracts numbered user turns with exact message indices and skips system/continuation prompts", () => {
    const msgs: ChatMessageDto[] = [
      mk("user", "第一步：查一下登录流程"),
      mk("assistant", "好的，正在查看 auth.ts"),
      { role: "user", timestamp: null, blocks: [{ kind: "command", text: "/compact" }] },
      mk(
        "user",
        "This session is being continued from a previous conversation that ran out of context. The summary below covers earlier turns.",
      ),
      mk(
        "user",
        "<system-reminder>The user forked this conversation.</system-reminder>\n\n第二步：\n为什么这里会重试 5 次？",
      ),
      mk("assistant", "因为退避表有 5 项"),
      mk("user", "<task-notification><output>Build done</output></task-notification>"),
      mk("user", "第三步：帮我改成 3 次并补上单元测试验证不会超长截断".repeat(2)),
    ];
    const out = extractChatOutline(msgs);
    assert.equal(out.length, 3);
    assert.equal(out[0].turn, 1);
    assert.equal(out[0].messageIndex, 0);
    assert.equal(out[1].turn, 2);
    assert.equal(out[1].messageIndex, 4);
    assert.equal(out[1].label, "第二步： 为什么这里会重试 5 次？");
    assert.equal(out[2].turn, 3);
    assert.equal(out[2].messageIndex, 7);
    assert.ok(out[2].label.endsWith("…"));
    assert.equal(CHAT_OUTLINE_MIN_TURNS, 4);
    assert.equal(isSystemInjectedTurn("This session is being continued from a previous conversation."), true);
    assert.equal(isSystemInjectedTurn("正常提问一句"), false);
  });

  it("filters by turn number or keyword substring", () => {
    const items = extractChatOutline([
      mk("user", "排查登录超时"),
      mk("assistant", "已排查"),
      mk("user", "优化数据库索引"),
      mk("assistant", "已优化"),
      mk("user", "补充登录单测"),
    ]);
    assert.equal(filterChatOutline(items, "").length, 3);
    assert.deepEqual(
      filterChatOutline(items, "#2").map((x) => x.turn),
      [2],
    );
    assert.deepEqual(
      filterChatOutline(items, "登录").map((x) => x.turn),
      [1, 3],
    );
  });

  it("samples long turn lists into at most CHAT_OUTLINE_MAX_TICKS ticks while preserving active range", () => {
    const msgs: ChatMessageDto[] = Array.from({ length: 60 }, (_, idx) =>
      mk("user", `第 ${idx + 1} 轮问题`),
    );
    const items = extractChatOutline(msgs);
    const ticks = sampleOutlineTicks(items, 25);
    assert.equal(ticks.length, CHAT_OUTLINE_MAX_TICKS);
    assert.equal(ticks[0]!.item.turn, 1);
    assert.equal(ticks[ticks.length - 1]!.item.turn, 60);
    assert.equal(ticks.filter((t) => t.active).length, 1);
  });
});
