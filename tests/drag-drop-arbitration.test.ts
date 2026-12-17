import assert from "node:assert/strict";
import test from "node:test";
import {
  canHandleDragDrop,
  claimExclusiveDragDrop,
  type DragDropPoint,
} from "../src/drag-drop-arbitration.ts";

const inBox =
  (left: number, top: number, right: number, bottom: number) =>
  (pos: DragDropPoint): boolean =>
    pos.x >= left && pos.x <= right && pos.y >= top && pos.y <= bottom;

test("拖放仲裁 · 无占用：底层各处整窗监听均允许处理", () => {
  assert.equal(canHandleDragDrop({ x: 300, y: 240 }), true);
  assert.equal(canHandleDragDrop({ x: 300, y: 240 }, "chat-surface"), true);
  assert.equal(canHandleDragDrop({ x: 300, y: 240 }, "paywall-inline"), true);
});

test("拖放仲裁 · 有占用且命中占用区域内：仅占用者本人处理，其余监听一律忽略", () => {
  const release = claimExclusiveDragDrop("paywall-modal", inBox(100, 80, 900, 700));
  try {
    assert.equal(canHandleDragDrop({ x: 400, y: 300 }, "paywall-modal"), true);
    assert.equal(canHandleDragDrop({ x: 400, y: 300 }), false);
    assert.equal(canHandleDragDrop({ x: 400, y: 300 }, "chat-surface"), false);
    assert.equal(canHandleDragDrop({ x: 400, y: 300 }, "paywall-inline"), false);
  } finally {
    release();
  }
});

test("拖放仲裁 · 占用后释放：关闭或卸载释放后底层监听立即恢复，旧释放闭包不误删同 owner 新占用", () => {
  const releaseFirst = claimExclusiveDragDrop("paywall-modal", inBox(100, 80, 900, 700));
  assert.equal(canHandleDragDrop({ x: 400, y: 300 }), false);

  releaseFirst();
  assert.equal(canHandleDragDrop({ x: 400, y: 300 }), true);
  assert.equal(canHandleDragDrop({ x: 400, y: 300 }, "chat-surface"), true);

  // 同 ownerId 重新打开占用后，先前旧闭包的重复调用不得误释放新占用
  const releaseSecond = claimExclusiveDragDrop("paywall-modal", inBox(100, 80, 900, 700));
  try {
    releaseFirst();
    assert.equal(canHandleDragDrop({ x: 400, y: 300 }), false);
    assert.equal(canHandleDragDrop({ x: 400, y: 300 }, "paywall-modal"), true);
  } finally {
    releaseSecond();
  }
  assert.equal(canHandleDragDrop({ x: 400, y: 300 }), true);
});

test("拖放仲裁 · 命中点在占用区域外：不拦截占用矩形外的拖放坐标，多层弹窗按栈顶优先", () => {
  const releaseLower = claimExclusiveDragDrop("lower-modal", inBox(100, 100, 800, 600));
  const releaseUpper = claimExclusiveDragDrop("upper-modal", inBox(300, 200, 600, 450));
  try {
    // 1. 落在所有弹窗区域外：放行给底层监听
    assert.equal(canHandleDragDrop({ x: 40, y: 40 }), true);
    assert.equal(canHandleDragDrop({ x: 950, y: 700 }, "chat-surface"), true);

    // 2. 落在最上层弹窗内：只有最上层 upper-modal 可处理，次上层与底层均忽略
    assert.equal(canHandleDragDrop({ x: 400, y: 300 }, "upper-modal"), true);
    assert.equal(canHandleDragDrop({ x: 400, y: 300 }, "lower-modal"), false);
    assert.equal(canHandleDragDrop({ x: 400, y: 300 }), false);

    // 3. 落在最上层区域外、次上层区域内：由次上层 lower-modal 接管
    assert.equal(canHandleDragDrop({ x: 150, y: 150 }, "lower-modal"), true);
    assert.equal(canHandleDragDrop({ x: 150, y: 150 }), false);

    // 4. 最上层关闭释放后，重叠区回落给次上层 lower-modal
    releaseUpper();
    assert.equal(canHandleDragDrop({ x: 400, y: 300 }, "lower-modal"), true);
    assert.equal(canHandleDragDrop({ x: 400, y: 300 }), false);
  } finally {
    releaseUpper();
    releaseLower();
  }
});
