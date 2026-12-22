import assert from "node:assert/strict";
import test from "node:test";
import { titlebarFitLevel } from "../src/titlebar-fit.ts";

const base = { rightPane: 0, windowControls: 138, rail: 0, railExpanded: false };

test("宽窗口不收，越窄收得越多，且单调", () => {
  assert.equal(titlebarFitLevel({ ...base, bar: 1440 }), 0);
  let prev = 3;
  for (let bar = 400; bar <= 1600; bar += 20) {
    const lv = titlebarFitLevel({ ...base, bar });
    assert.ok(lv <= prev, `bar=${bar}`);
    prev = lv;
  }
});

test("窄窗打开右栏时收到底，关掉右栏就放回来", () => {
  assert.equal(titlebarFitLevel({ ...base, bar: 709, rightPane: 222 }), 3);
  assert.equal(titlebarFitLevel({ ...base, bar: 709 }), 1);
  assert.equal(titlebarFitLevel({ ...base, bar: 900, rightPane: 360 }), 3, "这一档不收到底，标题只剩两三个字");
});

test("还没量到宽度时按全部显示处理", () => {
  assert.equal(titlebarFitLevel({ ...base, bar: 0 }), 0);
});
