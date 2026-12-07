import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CHAT_OUTLINE_MIN_TURNS,
  extractChatOutline,
  filterChatOutline,
} from "../src/chat-outline.ts";
import type { ChatMessageDto } from "../src/types.ts";

describe("extractChatOutline & filterChatOutline", () => {
  const mk = (role: "user" | "assistant", text: string): ChatMessageDto => ({
    role,
    timestamp: null,
    blocks: [{ kind: "text", text }],
  });

  it("extracts numbered user turns with exact message indices and skips empty/assistant rows", () => {
    const msgs: ChatMessageDto[] = [
      mk("user", "第一步：查一下登录流程"),
      mk("assistant", "好的，正在查看 auth.ts"),
      { role: "user", timestamp: null, blocks: [{ kind: "command", text: "/compact" }] },
      mk("user", "第二步：\n为什么这里会重试 5 次？"),
      mk("assistant", "因为退避表有 5 项"),
      mk("user", "第三步：帮我改成 3 次并补上单元测试验证不会超长截断".repeat(2)),
    ];
    const out = extractChatOutline(msgs);
    assert.equal(out.length, 3);
    assert.equal(out[0].turn, 1);
    assert.equal(out[0].messageIndex, 0);
    assert.equal(out[1].turn, 2);
    assert.equal(out[1].messageIndex, 3);
    assert.equal(out[1].label, "第二步： 为什么这里会重试 5 次？");
    assert.equal(out[2].turn, 3);
    assert.equal(out[2].messageIndex, 5);
    assert.ok(out[2].label.endsWith("…"));
    assert.equal(CHAT_OUTLINE_MIN_TURNS, 4);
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
});
