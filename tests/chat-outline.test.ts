import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildOutlineRailSegments,
  CHAT_OUTLINE_MIN_TURNS,
  CHAT_OUTLINE_UNFOLD_LIMIT,
  computeOutlineRailHeight,
  computeSegmentCardTop,
  extractChatOutline,
  findOutlineTurnIndex,
  formatOutlineShortDate,
  formatOutlineShortTime,
  formatOutlineTimestamp,
  groupOutlineItemsByTime,
  isSystemInjectedTurn,
  migrateOutlineMarks,
  outlineMarkScopeKey,
  pickVisibleOutlineMessageIndex,
  readOutlineMarks,
  toggleOutlineMark,
  type OutlineStorageLike,
} from "../src/chat-outline.ts";
import type { ChatMessageDto } from "../src/types.ts";

function makeMemoryStorage(): OutlineStorageLike {
  const store = new Map<string, string>();
  return {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => void store.set(k, v),
    removeItem: (k) => void store.delete(k),
  };
}

describe("chat-outline pure logic & dynamic folding", () => {
  const mk = (
    role: "user" | "assistant",
    text: string,
    timestamp: string | null = null,
    id?: string,
  ): ChatMessageDto => ({
    ...(id ? { id } : {}),
    role,
    timestamp,
    usage: null,
    blocks: [{ kind: "text", text }],
  });

  it("extracts numbered user turns with stable markKeys, strips attachment path noise, and extracts AI reply previews", () => {
    const msgs: ChatMessageDto[] = [
      mk("user", "第一步：查一下登录流程", "2026-12-04T14:03:00", "u-1"),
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
    assert.equal(out[0]!.markKey, "id:u-1");
    assert.equal(out[0]!.replyPreview, "结论 登录流程位于 auth.ts，会校验 token。");
    assert.equal(out[0]!.timestamp, "2026-12-04T14:03:00");

    assert.equal(out[1]!.turn, 2);
    assert.equal(out[1]!.messageIndex, 4);
    assert.equal(out[1]!.label, "第二步： 为什么这里会重试 5 次？");
    assert.equal(out[1]!.replyPreview, "因为退避表有 5 项");
    assert.equal(out[1]!.timestamp, "2026-12-04T14:08:00");

    assert.equal(out[2]!.turn, 3);
    assert.equal(out[2]!.messageIndex, 7);
    assert.ok(!out[2]!.promptPreview.includes("/Users/demo"));
    assert.ok(out[2]!.label.endsWith("…"));

    assert.equal(out[3]!.turn, 4);
    assert.equal(out[3]!.promptPreview, "[图片] only-pic.png");
    assert.equal(out[3]!.replyPreview, "已根据你发的截图更新样式。");

    assert.equal(CHAT_OUTLINE_MIN_TURNS, 4);
    assert.equal(isSystemInjectedTurn("This session is being continued from a previous conversation."), true);
    assert.equal(isSystemInjectedTurn("正常提问一句"), false);
  });

  it("keeps <= 14 turns fully unfolded and dynamically folds above/below while retaining 10 relaxed ticks", () => {
    const shortMsgs: ChatMessageDto[] = [];
    for (let i = 0; i < CHAT_OUTLINE_UNFOLD_LIMIT; i++) {
      shortMsgs.push(mk("user", `短对话第 ${i + 1} 轮`, null, `s-${i + 1}`));
      shortMsgs.push(mk("assistant", `回复 ${i + 1}`));
    }
    const shortItems = extractChatOutline(shortMsgs);
    const shortSegs = buildOutlineRailSegments(shortItems, -1, new Set(["id:s-3"]), 680);
    assert.equal(shortSegs.length, CHAT_OUTLINE_UNFOLD_LIMIT);
    assert.ok(shortSegs.every((s) => s.kind === "tick"));
    assert.equal(shortSegs[2]!.kind === "tick" && shortSegs[2]!.marked, true);

    // 64 轮长对话，标记第 11、29、54 轮；在底部保留 10 根宽松横杠（55-64），上方 1-54 在第 11、29、54 轮处截断成 3 块软块
    const longMsgs: ChatMessageDto[] = [];
    for (let i = 0; i < 64; i++) {
      longMsgs.push(mk("user", `第 ${i + 1} 轮提问`, null, `l-${i + 1}`));
      longMsgs.push(mk("assistant", `第 ${i + 1} 轮回答`));
    }
    const longItems = extractChatOutline(longMsgs);
    const marks = new Set(["id:l-11", "id:l-29", "id:l-54"]);

    const atBottom = buildOutlineRailSegments(longItems, -1, marks, 680);
    assert.equal(atBottom[0]!.kind, "fold");
    assert.equal(atBottom[atBottom.length - 1]!.kind, "tick");
    const bottomFoldCount = atBottom.filter((s) => s.kind === "fold").length;
    assert.equal(bottomFoldCount, 3, "第 1-10、12-28、30-53 应形成 3 块折叠软块");
    const bottomMarkedTicks = atBottom.filter((s) => s.kind === "tick" && s.marked);
    assert.deepEqual(
      bottomMarkedTicks.map((s) => (s.kind === "tick" ? s.item.turn : -1)),
      [11, 29, 54],
    );
    // 底部连续展开 10 根横杠（55-64）加上方 3 根独立标记横杠（11、29、54）= 13 根横杠
    assert.equal(atBottom.filter((s) => s.kind === "tick").length, 13);
    for (const seg of atBottom) {
      if (seg.kind === "fold") {
        assert.ok(seg.heightPx >= 8 && seg.heightPx <= 56, "纯雾面软块高度应落在克制区间");
      }
    }

    // 上下都有软块时，持续往下滚（第 15 → 32 → 48 轮）上方软块单调变长、下方软块单调变短，不得卡死在同一高度
    const scrollHeights = [15, 32, 48].map((turn) => {
      const segs = buildOutlineRailSegments(longItems, (turn - 1) * 2, new Set(), 680);
      const folds = segs.filter((s) => s.kind === "fold");
      assert.equal(folds.length, 2);
      return { top: folds[0]!.heightPx, bottom: folds[1]!.heightPx };
    });
    assert.ok(scrollHeights[0]!.top < scrollHeights[1]!.top && scrollHeights[1]!.top < scrollHeights[2]!.top);
    assert.ok(scrollHeights[0]!.bottom > scrollHeights[1]!.bottom && scrollHeights[1]!.bottom > scrollHeights[2]!.bottom);

    // 在中间（第 31 轮 AI 回复下标 61 → 归属第 31 轮）：上下都应有折叠软块，第 11 和第 54 轮分别截断上下软块
    assert.equal(findOutlineTurnIndex(longItems, 61), 30);
    const atMid = buildOutlineRailSegments(longItems, 61, marks, 680);
    assert.equal(atMid[0]!.kind, "fold");
    assert.equal(atMid[atMid.length - 1]!.kind, "fold");
    const midActive = atMid.filter((s) => s.kind === "tick" && s.active);
    assert.equal(midActive.length, 1);
    assert.equal(midActive[0]!.kind === "tick" && midActive[0]!.item.turn, 31);
    const midMarked = atMid.filter((s) => s.kind === "tick" && s.marked);
    assert.deepEqual(
      midMarked.map((s) => (s.kind === "tick" ? s.item.turn : -1)),
      [11, 29, 54],
    );

    // 两个标记之间仅夹 1-2 轮未标记时，直接展开为横杠不生成碎块
    const tightMarks = new Set(["id:l-11", "id:l-13"]);
    const tightSegs = buildOutlineRailSegments(longItems, -1, tightMarks, 680);
    const turn12 = tightSegs.find((s) => s.kind === "tick" && s.item.turn === 12);
    assert.ok(turn12, "夹在相邻标记间仅 1 轮未标记应直接显示为横杠而非碎软块");
  });

  it("groups folded turns strictly by calendar day without splitting same-day gaps", () => {
    const timed = extractChatOutline([
      mk("user", "上午第一句", "2026-12-09T08:02:00"),
      mk("user", "上午第二句", "2026-12-09T08:15:00"),
      mk("user", "下午第一句", "2026-12-09T14:20:00"),
      mk("user", "晚上第一句", "2026-12-09T21:45:00"),
      mk("user", "次日第一句", "2026-12-10T09:10:00"),
    ]);
    const groups = groupOutlineItemsByTime(timed);
    assert.equal(groups.length, 2, "同一天跨多小时应合并为同一组，不再拆成多个时间段");
    assert.ok(groups[0]!.title.includes("12月9日") && groups[0]!.title.includes("8:02 – 21:45"));
    assert.equal(groups[0]!.items.length, 4);
    assert.ok(groups[1]!.title.includes("12月10日") && groups[1]!.title.includes("9:10"));
    assert.equal(groups[1]!.items.length, 1);

    const untimed = extractChatOutline([mk("user", "一"), mk("user", "二"), mk("user", "三")]);
    const untimedGroups = groupOutlineItemsByTime(untimed);
    assert.equal(untimedGroups.length, 1);
    assert.equal(untimedGroups[0]!.title, "第 1–3 轮");
    assert.equal(formatOutlineShortTime(null, 3), "#3");
    assert.equal(formatOutlineShortTime("2026-12-09T08:02:00", 1), "8:02");
    assert.equal(formatOutlineShortDate("2026-12-09T08:02:00"), "12月9日");
  });

  it("persists and migrates turn bookmarks across tab -> session promotion", () => {
    const storage = makeMemoryStorage();
    const tabKey = outlineMarkScopeKey({ tabId: "t-1" });
    const sessKey = outlineMarkScopeKey({ sessionId: "s-abc", tabId: "t-1" });
    assert.equal(tabKey, "tab:t-1");
    assert.equal(sessKey, "session:s-abc");

    const afterAdd = toggleOutlineMark(tabKey, "id:u-3", storage);
    assert.equal(afterAdd.has("id:u-3"), true);
    assert.equal(readOutlineMarks(tabKey, storage).has("id:u-3"), true);

    const migrated = migrateOutlineMarks(tabKey, sessKey, storage);
    assert.equal(migrated.has("id:u-3"), true);
    assert.equal(readOutlineMarks(tabKey, storage).size, 0);
    assert.equal(readOutlineMarks(sessKey, storage).has("id:u-3"), true);

    const afterRemove = toggleOutlineMark(sessKey, "id:u-3", storage);
    assert.equal(afterRemove.size, 0);
    assert.equal(readOutlineMarks(sessKey, storage).size, 0);
  });

  it("tracks visible outline turn accurately while scrolling up, middle, and bottom", () => {
    const msgs: ChatMessageDto[] = [];
    for (let i = 0; i < 6; i++) {
      msgs.push(mk("user", `问题 ${i + 1}`));
      msgs.push(mk("assistant", `回答 ${i + 1}`));
    }
    const items = extractChatOutline(msgs);

    assert.equal(
      pickVisibleOutlineMessageIndex(items, [], { scrollTop: 0, scrollHeight: 2000, clientHeight: 600 }),
      items[0]!.messageIndex,
    );
    assert.equal(
      pickVisibleOutlineMessageIndex(items, [], { scrollTop: 1400, scrollHeight: 2000, clientHeight: 600 }),
      items[5]!.messageIndex,
    );
    assert.equal(
      pickVisibleOutlineMessageIndex(items, [], { scrollTop: 0, scrollHeight: 500, clientHeight: 600 }),
      items[5]!.messageIndex,
    );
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

  it("clamps floating preview card vertically inside viewport for both ticks and folded slabs", () => {
    const msgs: ChatMessageDto[] = [];
    for (let i = 0; i < 40; i++) msgs.push(mk("user", `第 ${i + 1} 轮`, null, `c-${i + 1}`));
    const items = extractChatOutline(msgs);
    const segs = buildOutlineRailSegments(items, -1, new Set(["id:c-10"]), 600);
    const railH = computeOutlineRailHeight(segs, 8);
    assert.ok(railH > 0);

    const clampedTop = computeSegmentCardTop({
      segments: segs,
      segmentIndex: 0,
      railPaddingY: 8,
      railTopInViewport: 20,
      viewportHeight: 260,
      cardHeight: 160,
    });
    assert.ok(20 + clampedTop >= 12);

    const clampedBottom = computeSegmentCardTop({
      segments: segs,
      segmentIndex: segs.length - 1,
      railPaddingY: 8,
      railTopInViewport: 30,
      viewportHeight: 260,
      cardHeight: 160,
    });
    assert.ok(30 + clampedBottom + 160 <= 260 - 12);
  });

  it("formats Chinese local timestamps for the preview card footer", () => {
    assert.equal(formatOutlineTimestamp("2026-12-04T14:03:00"), "2026年12月4日 14:03");
    assert.equal(formatOutlineTimestamp(null), "");
    assert.equal(formatOutlineTimestamp("not-a-date"), "");
  });
});
