import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CHAT_OUTLINE_MAX_TICKS,
  CHAT_OUTLINE_MIN_TURNS,
  computeOutlineTickLayout,
  computePreviewCardTop,
  extractChatOutline,
  findOutlineTurnIndex,
  formatOutlineTimestamp,
  isSystemInjectedTurn,
  pickVisibleOutlineMessageIndex,
  sampleOutlineTicks,
} from "../src/chat-outline.ts";
import type { ChatMessageDto } from "../src/types.ts";

describe("extractChatOutline & sampleOutlineTicks", () => {
  const mk = (
    role: "user" | "assistant",
    text: string,
    timestamp: string | null = null,
  ): ChatMessageDto => ({
    role,
    timestamp,
    usage: null,
    blocks: [{ kind: "text", text }],
  });

  it("extracts numbered user turns, strips attachment path noise, and extracts AI reply previews", () => {
    const msgs: ChatMessageDto[] = [
      mk("user", "第一步：查一下登录流程", "2026-12-04T14:03:00"),
      {
        role: "assistant",
        timestamp: "2026-12-04T14:03:12",
        usage: null,
        blocks: [
          { kind: "thinking", text: "内部思考过程不应进预览" },
          { kind: "tool_use", text: "Read auth.ts" },
          { kind: "tool_result", text: "ok" },
          { kind: "text", text: "## 结论\n**登录流程**位于 [auth.ts](file:///auth.ts)，会校验 token。" },
        ],
      },
      { role: "user", timestamp: null, usage: null, blocks: [{ kind: "command", text: "/compact" }] },
      mk(
        "user",
        "This session is being continued from a previous conversation that ran out of context. The summary below covers earlier turns.",
      ),
      mk(
        "user",
        "<system-reminder>The user forked this conversation.</system-reminder>\n\n第二步：\n为什么这里会重试 5 次？",
      ),
      mk("assistant", "因为退避表有 5 项", "2026-12-04T14:08:00"),
      mk("user", "<task-notification><output>Build done</output></task-notification>"),
      mk("user", `/Users/demo/Desktop/shot1.png\n/Users/demo/Desktop/shot2.png\n${"第三步：帮我改成 3 次并补上单元测试验证不会超长截断".repeat(2)}`),
      mk("user", "/Users/demo/Desktop/only-pic.png"),
      mk("assistant", "已根据你发的截图更新样式。"),
    ];
    const out = extractChatOutline(msgs);
    assert.equal(out.length, 4);
    assert.equal(out[0]!.turn, 1);
    assert.equal(out[0]!.messageIndex, 0);
    assert.equal(out[0]!.endMessageIndex, 3);
    assert.equal(out[0]!.replyPreview, "结论 登录流程位于 auth.ts，会校验 token。");
    assert.equal(out[0]!.timestamp, "2026-12-04T14:03:00");

    assert.equal(out[1]!.turn, 2);
    assert.equal(out[1]!.messageIndex, 4);
    assert.equal(out[1]!.label, "第二步： 为什么这里会重试 5 次？");
    assert.equal(out[1]!.replyPreview, "因为退避表有 5 项");
    // 用户消息没时间戳时回落该轮回复的时间戳
    assert.equal(out[1]!.timestamp, "2026-12-04T14:08:00");

    // 带截图路径 + 文字：剥掉整行路径，只保留用户说的话
    assert.equal(out[2]!.turn, 3);
    assert.equal(out[2]!.messageIndex, 7);
    assert.ok(!out[2]!.promptPreview.includes("/Users/demo"));
    assert.ok(out[2]!.label.endsWith("…"));

    // 纯图片无配文：展示可读附件占位而非原始路径
    assert.equal(out[3]!.turn, 4);
    assert.equal(out[3]!.promptPreview, "[图片] only-pic.png");
    assert.equal(out[3]!.replyPreview, "已根据你发的截图更新样式。");

    assert.equal(CHAT_OUTLINE_MIN_TURNS, 4);
    assert.equal(isSystemInjectedTurn("This session is being continued from a previous conversation."), true);
    assert.equal(isSystemInjectedTurn("正常提问一句"), false);
  });

  it("samples long turn lists while preserving active range even when active message is an AI reply", () => {
    const msgs: ChatMessageDto[] = [];
    for (let idx = 0; idx < 60; idx++) {
      msgs.push(mk("user", `第 ${idx + 1} 轮问题`));
      msgs.push(mk("assistant", `第 ${idx + 1} 轮回答`));
    }
    const items = extractChatOutline(msgs);
    // 第 26 轮 AI 回复（下标 51）仍归属第 26 轮
    assert.equal(findOutlineTurnIndex(items, 51), 25);

    const ticks = sampleOutlineTicks(items, 51);
    assert.equal(ticks.length, CHAT_OUTLINE_MAX_TICKS);
    assert.equal(ticks[0]!.item.turn, 1);
    assert.equal(ticks[ticks.length - 1]!.item.turn, 60);
    const activeTicks = ticks.filter((t) => t.active);
    assert.equal(activeTicks.length, 1);
    assert.ok(activeTicks[0]!.startTurn <= 26 && activeTicks[0]!.endTurn >= 26);
  });

  it("dynamically scales tick density so medium-long chats keep every turn clickable", () => {
    const medium = computeOutlineTickLayout(30, 680);
    assert.ok(medium.maxTicks >= 30);
    assert.ok(medium.rowHeightPx >= 6 && medium.rowHeightPx <= 10);

    const huge = computeOutlineTickLayout(120, 680);
    assert.ok(huge.maxTicks <= 64);
    assert.equal(huge.rowHeightPx, 6);
  });

  it("tracks visible outline turn accurately while scrolling up, middle, and bottom", () => {
    const msgs: ChatMessageDto[] = [];
    for (let i = 0; i < 6; i++) {
      msgs.push(mk("user", `问题 ${i + 1}`));
      msgs.push(mk("assistant", `回答 ${i + 1}`));
    }
    const items = extractChatOutline(msgs);

    // 贴顶归首轮
    assert.equal(
      pickVisibleOutlineMessageIndex(items, [], { scrollTop: 0, scrollHeight: 2000, clientHeight: 600 }),
      items[0]!.messageIndex,
    );
    // 贴底归末轮
    assert.equal(
      pickVisibleOutlineMessageIndex(items, [], { scrollTop: 1400, scrollHeight: 2000, clientHeight: 600 }),
      items[5]!.messageIndex,
    );
    // 整段不满一屏归末轮
    assert.equal(
      pickVisibleOutlineMessageIndex(items, [], { scrollTop: 0, scrollHeight: 500, clientHeight: 600 }),
      items[5]!.messageIndex,
    );
    // 滚动到第 3 轮 AI 长回复中段（user=4 已滑过，assistant=5 跨越阅读基线 140px）→ 仍高亮第 3 轮（msgIdx=4）
    assert.equal(
      pickVisibleOutlineMessageIndex(
        items,
        [
          { messageIndex: 4, top: -320, bottom: -260 },
          { messageIndex: 5, top: -240, bottom: 380 },
          { messageIndex: 6, top: 410, bottom: 470 },
        ],
        { scrollTop: 700, scrollHeight: 2000, clientHeight: 600 },
      ),
      4,
    );
    // 再往下滑，第 4 轮（msgIdx=6）进入阅读基线 → 切换到第 4 轮
    assert.equal(
      pickVisibleOutlineMessageIndex(
        items,
        [
          { messageIndex: 5, top: -540, bottom: 80 },
          { messageIndex: 6, top: 110, bottom: 170 },
          { messageIndex: 7, top: 190, bottom: 520 },
        ],
        { scrollTop: 1000, scrollHeight: 2000, clientHeight: 600 },
      ),
      6,
    );
  });

  it("clamps single preview card vertically to stay aligned with hovered tick and inside viewport", () => {
    const middle = computePreviewCardTop({
      tickIndex: 5,
      rowHeightPx: 10,
      railPaddingY: 6,
      railTopInViewport: 240,
      viewportHeight: 640,
      cardHeight: 130,
    });
    // 6 + 5.5*10 - 65 = -4
    assert.equal(middle, -4);

    // 极矮窗口下首格不会冲出视口上缘（railTopInViewport + top >= 12）
    const clampedTop = computePreviewCardTop({
      tickIndex: 0,
      rowHeightPx: 10,
      railPaddingY: 6,
      railTopInViewport: 20,
      viewportHeight: 240,
      cardHeight: 140,
    });
    assert.ok(20 + clampedTop >= 12);

    // 末格不会冲出视口底缘（railTopInViewport + top + cardHeight <= viewportHeight - 12）
    const clampedBottom = computePreviewCardTop({
      tickIndex: 19,
      rowHeightPx: 10,
      railPaddingY: 6,
      railTopInViewport: 30,
      viewportHeight: 260,
      cardHeight: 140,
    });
    assert.ok(30 + clampedBottom + 140 <= 260 - 12);
  });

  it("formats Chinese local timestamps for the preview card footer", () => {
    assert.equal(formatOutlineTimestamp("2026-12-04T14:03:00"), "2026年12月4日 14:03");
    assert.equal(formatOutlineTimestamp(null), "");
    assert.equal(formatOutlineTimestamp("not-a-date"), "");
  });
});
