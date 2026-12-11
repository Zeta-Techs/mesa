import assert from "node:assert/strict";
import test from "node:test";
import {
  applySavedReadingPosition,
  findLogicalAnchor,
  firstCrossing,
  pickAnchor,
  readLogicalAnchorKey,
  readSavedReadingPosition,
  writeSavedReadingPosition,
  type AnchorEl,
} from "../src/reading-anchor.ts";

// 假元素：只有位置和子元素，够选锚用
function box(top: number, height: number, children: AnchorEl[] = []): AnchorEl & { name?: string } {
  return { children, getBoundingClientRect: () => ({ top, bottom: top + height, height }) };
}
function column(heights: number[], start = 0): AnchorEl[] {
  let y = start;
  return heights.map((h) => {
    const b = box(y, h);
    y += h;
    return b;
  });
}

test("第一个底边越过顶线的那块；从上次的位置往两边找，结果和从头扫一样", () => {
  const kids = column([100, 100, 100, 100, 100]);
  for (const hint of [0, 2, 4, 99]) {
    assert.equal(firstCrossing(kids, 250, hint), 2);
    assert.equal(firstCrossing(kids, 200, hint), 2, "底边正好压线不算越过");
    assert.equal(firstCrossing(kids, 0, hint), 0);
  }
  assert.equal(firstCrossing(kids, 600), -1);
  assert.equal(firstCrossing([], 0), -1);
});

test("没有高度的（display:none 的位置是 0）跳过，不打乱往回找", () => {
  const kids = [box(0, 100), box(0, 0), box(100, 100), box(0, 0), box(200, 100)];
  assert.equal(firstCrossing(kids, 150, 4), 2);
  assert.equal(firstCrossing(kids, 250, 0), 4);
});

test("整块在顶线以下就锚它；跨着顶线就往里找一层，锚住里面越过顶线的那块", () => {
  const inner = column([50, 50, 50, 50], 100);
  const turn = box(100, 200, inner);
  const root = box(0, 400, [box(0, 100), turn, box(300, 100)]);
  // 顶线 100：turn 整块在下面
  assert.equal(pickAnchor(root, 100)?.el, turn);
  // 顶线 180：turn 跨线，锚它里面第二块（150–200）
  const p = pickAnchor(root, 180);
  assert.equal(p?.el, inner[1]);
  assert.equal(p?.rootIndex, 1, "hint 记的是最外一层的位置");
  // 跨线那块里面没有越过顶线的子元素（只剩内边距）：锚它自己
  const padded = box(0, 300, column([50, 50], 0));
  assert.equal(pickAnchor(box(0, 300, [padded]), 200)?.el, padded);
});

test("唯一的包装层整块在顶线以下：往里找，锚它里面的第一块（往包装层开头插内容时才跟得住）", () => {
  // 聊天：内容根 → 栏宽容器（唯一子元素，上内边距 32）→ 一轮一轮
  const turns = column([300, 300], 32);
  const wrapper = box(0, 632, turns);
  const root = box(0, 632, [wrapper]);
  assert.equal(pickAnchor(root, 0)?.el, turns[0]);
  // 有兄弟的整块照旧锚它自己
  const a = box(10, 100, column([50, 50], 10));
  const b = box(110, 100);
  assert.equal(pickAnchor(box(0, 210, [a, b]), 0)?.el, a);
});

test("逻辑消息键提取与按逻辑键重新定位（节点因隐藏/虚拟窗口脱树后可找回同一消息）", () => {
  const chatMsg = { dataset: { chatKey: "turn:a:1" } } as unknown as HTMLElement;
  const userMsg = { dataset: { outlineMsg: "12" } } as unknown as HTMLElement;
  const childOfChat = { closest: () => chatMsg } as unknown as Element;
  const childOfUser = { closest: () => userMsg } as unknown as Element;

  assert.equal(readLogicalAnchorKey(childOfChat), "chat:turn:a:1");
  assert.equal(readLogicalAnchorKey(childOfUser), "msg:12");
  assert.equal(readLogicalAnchorKey(null), null);

  const root = {
    querySelectorAll: (sel: string) => (sel === "[data-chat-key]" ? [chatMsg] : [userMsg]),
  } as unknown as Element;
  assert.equal(findLogicalAnchor(root, "chat:turn:a:1"), chatMsg);
  assert.equal(findLogicalAnchor(root, "msg:12"), userMsg);
  assert.equal(findLogicalAnchor(root, "chat:missing"), null);
});

test("跨会话切回记忆：保存/读取阅读位置，按逻辑键精确落位并在更早历史未到时暂缓", () => {
  const key = "claude-code\nsess-restore-1";
  writeSavedReadingPosition(key, {
    mode: "browse",
    logicalKey: "chat:turn:mid:answer",
    logicalTop: -24,
    scrollTop: 1400,
  });
  const saved = readSavedReadingPosition(key);
  assert.ok(saved);
  assert.equal(saved.mode, "browse");
  assert.equal(saved.logicalKey, "chat:turn:mid:answer");

  // 场景 1：长对话更早历史尚未加载进 DOM，且 waitForMore=true → 暂缓落位，避免误回退到顶部
  const emptyContent = { querySelectorAll: () => [] } as unknown as Element;
  const scrollerWaiting = {
    firstElementChild: emptyContent,
    clientHeight: 600,
    clientTop: 0,
    scrollHeight: 2000,
    scrollTop: 0,
    getBoundingClientRect: () => ({ top: 100 }),
  } as unknown as HTMLElement;
  assert.equal(applySavedReadingPosition(scrollerWaiting, saved, true), false);
  assert.equal(scrollerWaiting.scrollTop, 0);

  // 场景 2：历史补齐后找到目标消息节点 → 按 (r.top - viewTop - logicalTop) 精确调整 scrollTop
  const targetNode = {
    dataset: { chatKey: "turn:mid:answer" },
    getBoundingClientRect: () => ({ top: 920, bottom: 1020, height: 100 }),
  } as unknown as HTMLElement;
  const fullContent = {
    querySelectorAll: (sel: string) => (sel === "[data-chat-key]" ? [targetNode] : []),
  } as unknown as Element;
  const scrollerReady = {
    firstElementChild: fullContent,
    clientHeight: 600,
    clientTop: 0,
    scrollHeight: 4000,
    scrollTop: 500,
    getBoundingClientRect: () => ({ top: 100 }),
  } as unknown as HTMLElement;
  assert.equal(applySavedReadingPosition(scrollerReady, saved, false), true);
  // viewTop=100, target.top=920, logicalTop=-24 -> delta = 920 - 100 - (-24) = 844 -> scrollTop = 1344
  assert.equal(scrollerReady.scrollTop, 1344);

  // 场景 3：已无更早历史且目标键已删改 → 兜底按保存的 scrollTop 落位（封顶于可滚高度）
  const scrollerFallback = {
    firstElementChild: emptyContent,
    clientHeight: 600,
    clientTop: 0,
    scrollHeight: 1800,
    scrollTop: 0,
    getBoundingClientRect: () => ({ top: 100 }),
  } as unknown as HTMLElement;
  assert.equal(applySavedReadingPosition(scrollerFallback, saved, false), true);
  assert.equal(scrollerFallback.scrollTop, 1200);
});
