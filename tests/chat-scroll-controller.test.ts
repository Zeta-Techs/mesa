import assert from "node:assert/strict";
import test from "node:test";
import {
  applyUserInput,
  applyUserUpwardIntent,
  classifyConvTransition,
  createScrollState,
  decideScrollOnConvChange,
  enterBrowseMode,
  isUpwardScrollKey,
  markProgrammaticBottom,
  MAX_RESTICK,
  NEAR_BOTTOM_PX,
  reconcileScroll,
  UPWARD_INTENT_HOLD_MS,
} from "../src/chat-scroll-controller.ts";

const box = (scrollTop: number, scrollHeight = 2000, clientHeight = 600) => ({
  scrollTop,
  scrollHeight,
  clientHeight,
});

test("向上滚动意图当场脱底：离底仅 10px（原 56px 磁铁区）也不会被吸回 follow", () => {
  let st = markProgrammaticBottom(createScrollState("follow"), 1000, 1400);
  // 用户轻划触控板向上（t=1016），只挪了 10px，仍在 NEAR_BOTTOM_PX (24px) 内
  st = applyUserUpwardIntent(st, 1016);
  assert.equal(st.mode, "browse", "向上意图必须当场退出 follow");

  const r1 = reconcileScroll(st, box(1390), 1032);
  assert.equal(r1.state.mode, "browse", "离底 10px 但刚发出向上意图，绝不吸回底部");
  assert.equal(r1.action, "none");
  assert.equal(r1.clearHasNew, false);
});

test("browse 态只有向下真正滚回底部且过了向上意图缓冲期才重新贴底", () => {
  let st = applyUserUpwardIntent(createScrollState("follow"), 1000);
  st = { ...st, lastScrollTop: 1200 };

  // 仍在缓冲期内就算到底部也不立即吸回
  const early = reconcileScroll(st, box(1400), 1000 + UPWARD_INTENT_HOLD_MS - 10);
  assert.equal(early.state.mode, "browse");

  // 过了缓冲期、用户继续往下滚到底部（离底 <= NEAR_BOTTOM_PX）才恢复 follow
  const atBottomTop = 2000 - 600 - NEAR_BOTTOM_PX;
  const settled = reconcileScroll(st, box(atBottomTop), 1000 + UPWARD_INTENT_HOLD_MS + 10);
  assert.equal(settled.state.mode, "follow");
  assert.equal(settled.clearHasNew, true);
});

test("follow 态上方内容长高（scrollTop 没往上挪）仍保持 follow；真的往上挪且离底才进 browse", () => {
  const st = { ...createScrollState("follow"), lastScrollTop: 1400 };
  // 上方前插 3000px，scrollHeight 变 5000，scrollTop 仍是 1400（没往上走）
  const grew = reconcileScroll(st, box(1400, 5000, 600), 2000);
  assert.equal(grew.state.mode, "follow");
  assert.equal(grew.action, "none");

  // 用户向上滚到 1200（明显离开底部）
  const up = reconcileScroll(st, box(1200, 2000, 600), 2100);
  assert.equal(up.state.mode, "browse");
});

test("程序贴底后 WKWebView 无用户输入退回时补贴有限次；有用户向上意图则绝不抢回", () => {
  let st = markProgrammaticBottom(createScrollState("follow"), 1000, 1400);
  for (let i = 0; i < MAX_RESTICK; i++) {
    const r = reconcileScroll(st, box(900), 1050 + i * 20);
    assert.equal(r.action, "restick");
    assert.equal(r.state.mode, "follow");
    st = r.state;
  }
  // 达到上限不再拉锯
  const over = reconcileScroll(st, box(900), 1300);
  assert.equal(over.action, "none");

  // 若用户在 1020ms 动过滚轮向上，宽限期内绝不 restick
  const userUp = applyUserUpwardIntent(markProgrammaticBottom(createScrollState("follow"), 1000, 1400), 1020);
  const res = reconcileScroll(userUp, box(900), 1040);
  assert.equal(res.action, "none");
  assert.equal(res.state.mode, "browse");

  // 若用户在程序贴底后点过内容区（普通输入），也不算浏览器误回弹
  const touched = applyUserInput(markProgrammaticBottom(createScrollState("follow"), 1000, 1400), 1020);
  const resTouched = reconcileScroll(touched, box(900), 1040);
  assert.equal(resTouched.action, "none");
});

test("classifyConvTransition 精确区分首屏、后台补齐前插与末尾追加，不再依赖 loadingOlderRef", () => {
  // 无显式 kind 时：首次加载 -> init
  assert.equal(
    classifyConvTransition({ prevFirstKey: null, prevLastKey: null, nextKeys: ["m1", "m2"] }),
    "init",
  );
  // 后台自动补齐更早记录（旧首条 m1 往后移到下标 2）-> prepend
  assert.equal(
    classifyConvTransition({ prevFirstKey: "m1", prevLastKey: "m2", nextKeys: ["old1", "old2", "m1", "m2"] }),
    "prepend",
  );
  // 末尾新来消息 -> append
  assert.equal(
    classifyConvTransition({ prevFirstKey: "m1", prevLastKey: "m2", nextKeys: ["m1", "m2", "m3"] }),
    "append",
  );
  // 显式 kind 优先
  assert.equal(
    classifyConvTransition({
      explicitKind: "prepend",
      prevFirstKey: "m1",
      prevLastKey: "m2",
      nextKeys: ["m1", "m2", "m3"],
    }),
    "prepend",
  );
});

test("decideScrollOnConvChange：后台补齐旧消息永不误亮「有新消息」", () => {
  assert.deepEqual(decideScrollOnConvChange("browse", "prepend"), {
    nextMode: "browse",
    scrollBottom: false,
    markHasNew: false,
    clearHasNew: false,
  });
  assert.deepEqual(decideScrollOnConvChange("follow", "prepend"), {
    nextMode: "follow",
    scrollBottom: true,
    markHasNew: false,
    clearHasNew: false,
  });
  assert.deepEqual(decideScrollOnConvChange("browse", "append"), {
    nextMode: "browse",
    scrollBottom: false,
    markHasNew: true,
    clearHasNew: false,
  });
  assert.deepEqual(decideScrollOnConvChange("browse", "init"), {
    nextMode: "follow",
    scrollBottom: true,
    markHasNew: false,
    clearHasNew: true,
  });
});

test("enterBrowseMode 与键盘向上浏览键识别", () => {
  assert.equal(enterBrowseMode(createScrollState("follow")).mode, "browse");
  assert.equal(isUpwardScrollKey("ArrowUp"), true);
  assert.equal(isUpwardScrollKey("PageUp"), true);
  assert.equal(isUpwardScrollKey("Home"), true);
  assert.equal(isUpwardScrollKey("ArrowDown"), false);
});
