import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  addCompareKeys,
  buildOutlineRailSegments,
  CHAT_OUTLINE_CAPSULE_ROW_PX,
  CHAT_OUTLINE_DOT_ROW_PX,
  CHAT_OUTLINE_MIN_TURNS,
  CHAT_OUTLINE_MAX_PAGE_CAPSULES,
  CHAT_OUTLINE_PAGE_SIZE,
  computeSegmentCardTop,
  extractOutlineTurnContent,
  formatCompareTurnForCopy,
  formatCompareTurnsForCopy,
  isPointerHeadingToCard,
  measureOutlineRailLayout,
  pickSegmentIndexAtY,
  removeCompareKey,
  resolveCompareTurns,
  splitOutlinePages,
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

  it("splits pages back from the latest turn and folds a tiny oldest tail into its neighbour", () => {
    assert.deepEqual(splitOutlinePages(15, 15), [[0, 15]]);
    // 64 轮：最早零头 4 轮（< 5）并入相邻页 → 1–19 / 20–34 / 35–49 / 50–64
    assert.deepEqual(splitOutlinePages(64, 15), [[0, 19], [19, 34], [34, 49], [49, 64]]);
    // 70 轮：零头 10 轮单独成页
    assert.deepEqual(splitOutlinePages(70, 15), [[0, 10], [10, 25], [25, 40], [40, 55], [55, 70]]);
    assert.deepEqual(splitOutlinePages(18, 15), [[0, 18]]);
  });

  it("shows only the reading page as dots, folds other pages into capsules and keeps off-page marks standalone", () => {
    const shortMsgs: ChatMessageDto[] = [];
    for (let i = 0; i < CHAT_OUTLINE_PAGE_SIZE; i++) {
      shortMsgs.push(mk("user", `短对话第 ${i + 1} 轮`, null, `s-${i + 1}`));
      shortMsgs.push(mk("assistant", `回复 ${i + 1}`));
    }
    const shortItems = extractChatOutline(shortMsgs);
    const shortSegs = buildOutlineRailSegments(shortItems, -1, new Set(["id:s-3"]), 680);
    assert.equal(shortSegs.length, CHAT_OUTLINE_PAGE_SIZE);
    assert.ok(shortSegs.every((s) => s.kind === "tick"));
    assert.equal(shortSegs[2]!.kind === "tick" && shortSegs[2]!.marked, true);

    // 64 轮长对话，标记第 11、29、54 轮；页为 1–19 / 20–34 / 35–49 / 50–64
    const longMsgs: ChatMessageDto[] = [];
    for (let i = 0; i < 64; i++) {
      longMsgs.push(mk("user", `第 ${i + 1} 轮提问`, null, `l-${i + 1}`));
      longMsgs.push(mk("assistant", `第 ${i + 1} 轮回答`));
    }
    const longItems = extractChatOutline(longMsgs);
    const marks = new Set(["id:l-11", "id:l-29", "id:l-54"]);
    const turnsOf = (segs: ReturnType<typeof buildOutlineRailSegments>) =>
      segs.map((s) => (s.kind === "tick" ? s.item.turn : `${s.startTurn}-${s.endTurn}`));

    // 停在最新一轮：上方 3 根胶囊，第 11、29 轮作为页外标记独立圆点，第 50–64 轮全展开
    const atBottom = buildOutlineRailSegments(longItems, -1, marks, 680);
    assert.deepEqual(turnsOf(atBottom), ["1-19", "20-34", "35-49", 11, 29, ...Array.from({ length: 15 }, (_, i) => 50 + i)]);
    assert.ok(atBottom.slice(0, 3).every((s) => s.kind === "fold" && s.side === "above"));
    assert.deepEqual(
      atBottom.filter((s) => s.kind === "tick" && s.marked).map((s) => (s.kind === "tick" ? s.item.turn : -1)),
      [11, 29, 54],
    );
    assert.equal(atBottom.filter((s) => s.kind === "tick" && s.active).length, 1);

    // 读到第 31 轮（AI 回复下标 61）：展开 20–34 页，上 1 根、下 2 根胶囊，第 54 轮排在下方胶囊内侧
    assert.equal(findOutlineTurnIndex(longItems, 61), 30);
    const atMid = buildOutlineRailSegments(longItems, 61, marks, 680);
    assert.deepEqual(turnsOf(atMid), ["1-19", 11, ...Array.from({ length: 15 }, (_, i) => 20 + i), 54, "35-49", "50-64"]);
    const midActive = atMid.filter((s) => s.kind === "tick" && s.active);
    assert.equal(midActive.length, 1);
    assert.equal(midActive[0]!.kind === "tick" && midActive[0]!.item.turn, 31);

    // 同一页内往下读：分段不变，只有白点换位置；读出这一页才整页翻
    const atMid2 = buildOutlineRailSegments(longItems, 2 * 33, marks, 680);
    assert.deepEqual(turnsOf(atMid2), turnsOf(atMid));
    const flipped = buildOutlineRailSegments(longItems, 2 * 34, marks, 680);
    assert.deepEqual(turnsOf(flipped).slice(0, 3), ["1-19", "20-34", 11]);

    // 停在第 1 轮：展开 1–19 页，下方 3 根胶囊
    const atTop = buildOutlineRailSegments(longItems, 0, marks, 680);
    assert.equal(atTop[0]!.kind, "tick");
    assert.deepEqual(
      atTop.filter((s) => s.kind === "fold").map((s) => (s.kind === "fold" ? `${s.side}:${s.startTurn}-${s.endTurn}` : "")),
      ["below:20-34", "below:35-49", "below:50-64"],
    );
  });

  it("caps capsules per side by merging the farthest pages and uses smaller pages on short viewports", () => {
    const msgs: ChatMessageDto[] = [];
    for (let i = 0; i < 150; i++) msgs.push(mk("user", `第 ${i + 1} 轮`, null, `m-${i + 1}`));
    const items = extractChatOutline(msgs);
    const atBottom = buildOutlineRailSegments(items, -1, undefined, 680);
    const folds = atBottom.filter((s) => s.kind === "fold");
    assert.equal(folds.length, CHAT_OUTLINE_MAX_PAGE_CAPSULES);
    assert.deepEqual(
      folds.map((s) => (s.kind === "fold" ? `${s.startTurn}-${s.endTurn}` : "")),
      ["1-90", "91-105", "106-120", "121-135"],
    );
    const atTop = buildOutlineRailSegments(items, 0, undefined, 680);
    assert.deepEqual(
      atTop.filter((s) => s.kind === "fold").map((s) => (s.kind === "fold" ? `${s.startTurn}-${s.endTurn}` : "")),
      ["16-30", "31-45", "46-60", "61-150"],
    );

    const compact = buildOutlineRailSegments(items, -1, undefined, 300);
    assert.equal(compact.filter((s) => s.kind === "tick").length, 8);
    assert.equal(compact.filter((s) => s.kind === "fold").length, 2);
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
    const railH = measureOutlineRailLayout(segs, 8).totalHeight;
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

  it("keeps capsule-to-capsule and capsule-to-dot clear spacing uniform and maps scrub Y coordinates accurately", () => {
    const msgs: ChatMessageDto[] = [];
    for (let i = 0; i < 40; i++) msgs.push(mk("user", `第 ${i + 1} 轮`, null, `g-${i + 1}`));
    const items = extractChatOutline(msgs);
    // 40 轮停在底部：上方 2 根胶囊（1–10 / 11–25）+ 当前页 15 颗圆点（26–40）
    const segs = buildOutlineRailSegments(items, -1, undefined, 680);
    assert.equal(segs[0]!.kind, "fold");
    assert.equal(segs[1]!.kind, "fold");
    assert.equal(segs[2]!.kind, "tick");

    const layout = measureOutlineRailLayout(segs, 7);
    // 胶囊高 10px 占 16px 行（上下各 3px）、圆点 5px 占 11px 行（上下各 3px）：
    // 胶囊之间、胶囊到圆点、圆点之间净空完全一致均为 6px
    const capsuleToCapsuleClearGap = (layout.boxes[1]!.top + 3) - (layout.boxes[0]!.top + 13);
    const capsuleToDotClearGap = (layout.boxes[2]!.top + 3) - (layout.boxes[1]!.top + 13);
    assert.equal(capsuleToCapsuleClearGap, 6);
    assert.equal(capsuleToDotClearGap, capsuleToCapsuleClearGap);
    assert.equal(
      layout.totalHeight,
      7 * 2 + 2 * CHAT_OUTLINE_CAPSULE_ROW_PX + 15 * CHAT_OUTLINE_DOT_ROW_PX,
    );

    // 拖拽扫读坐标命中：超顶夹第 0 项、超底夹末项、每个中心精确命中自身
    assert.equal(pickSegmentIndexAtY(segs, 7, -20), 0);
    assert.equal(pickSegmentIndexAtY(segs, 7, layout.totalHeight + 40), segs.length - 1);
    for (const box of layout.boxes) {
      assert.equal(pickSegmentIndexAtY(segs, 7, box.centerY), box.index);
    }
  });

  it("detects rightward diagonal pointer movement toward the open floating card without blocking vertical scans", () => {
    const card = { left: 42, top: 100, bottom: 260 };
    // 右斜向朝浮卡移动：应锁定当前卡片防串台
    assert.equal(isPointerHeadingToCard({ x: 18, y: 180 }, { x: 24, y: 165 }, card), true);
    assert.equal(isPointerHeadingToCard({ x: 18, y: 180 }, { x: 26, y: 200 }, card), true);
    // 纯竖直上下扫读或向左移：不锁定，保持 0 延迟切换
    assert.equal(isPointerHeadingToCard({ x: 18, y: 180 }, { x: 18, y: 168 }, card), false);
    assert.equal(isPointerHeadingToCard({ x: 18, y: 180 }, { x: 15, y: 192 }, card), false);
    // 明显偏出浮卡上下范围的陡斜移动：不锁定
    assert.equal(isPointerHeadingToCard({ x: 18, y: 180 }, { x: 20, y: 80 }, card), false);
    // 未测量或已到达浮卡：不锁定
    assert.equal(isPointerHeadingToCard({ x: 18, y: 180 }, { x: 24, y: 165 }, { left: 0, top: 0, bottom: 0 }), false);
  });

  it("extracts full markdown turns for right-pane comparison, manages compare keys, and formats clipboard text", () => {
    const msgs: ChatMessageDto[] = [
      mk("user", "第一轮问题\n带第二行说明", "2026-12-10T10:00:00", "u-1"),
      {
        role: "assistant",
        timestamp: "2026-12-10T10:00:10",
        usage: null,
        blocks: [
          { kind: "thinking", text: "内部思考不进对照" },
          { kind: "tool_use", text: "Read plan.md" },
          { kind: "text", text: "## 方案一\n- 保持干净\n```ts\nconst ok = true;\n```" },
        ],
      },
      mk("user", "第二轮问题", "2026-12-10T10:05:00", "u-2"),
      {
        role: "assistant",
        timestamp: "2026-12-10T10:05:10",
        usage: null,
        blocks: [
          { kind: "text", text: "工具调用前的文字说明" },
          { kind: "tool_use", text: "Run check" },
        ],
      },
      mk("user", "第三轮问题", "2026-12-10T10:10:00", "u-3"),
      mk("assistant", "第三轮最终回答", "2026-12-10T10:10:15"),
    ];
    const items = extractChatOutline(msgs);
    const turn1 = extractOutlineTurnContent(msgs, items[0]!);
    assert.equal(turn1.promptText, "第一轮问题\n带第二行说明");
    assert.ok(turn1.replyMarkdown.includes("## 方案一") && turn1.replyMarkdown.includes("```ts"));

    // 工具调用后无正文时回退保留该轮已有说明正文
    const turn2 = extractOutlineTurnContent(msgs, items[1]!);
    assert.equal(turn2.replyMarkdown, "工具调用前的文字说明");

    // 对照键集合去重、按原对话轮次自然排序并自动忽略失效键
    let keys = addCompareKeys([], ["id:u-3", "id:u-1", "id:u-3", "id:missing"]);
    assert.deepEqual(keys, ["id:u-3", "id:u-1", "id:missing"]);
    const resolved = resolveCompareTurns(msgs, items, keys);
    assert.deepEqual(
      resolved.map((t) => t.turn),
      [1, 3],
    );
    const singleCopy = formatCompareTurnForCopy(resolved[0]!);
    assert.ok(singleCopy.includes("### 第 1 轮") && singleCopy.includes("const ok = true;"));
    const allCopy = formatCompareTurnsForCopy(resolved);
    assert.ok(allCopy.includes("---") && allCopy.includes("第三轮最终回答"));

    keys = removeCompareKey(keys, "id:u-1");
    assert.deepEqual(keys, ["id:u-3", "id:missing"]);
  });
});
