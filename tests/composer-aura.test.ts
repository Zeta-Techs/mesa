import assert from "node:assert/strict";
import test from "node:test";
import {
  FULL_ACCESS_SURGE_MS,
  VERNIER_INDICES,
  VERNIER_MAJOR_STEP,
  VERNIER_TICK_COUNT,
  isVernierMajorTick,
  meterDisplayPercent,
  meterToneColorVar,
  vernierLitCount,
} from "../src/composer-aura.ts";

test("光学刻度尺常量与主刻度分布保持首尾对称且完全访问扫光收紧为 1.3s", () => {
  assert.equal(VERNIER_TICK_COUNT, 64);
  assert.equal(VERNIER_MAJOR_STEP, 8);
  assert.equal(VERNIER_INDICES.length, 64);
  assert.equal(FULL_ACCESS_SURGE_MS, 1300);

  assert.equal(isVernierMajorTick(0), true);
  assert.equal(isVernierMajorTick(8), true);
  assert.equal(isVernierMajorTick(56), true);
  assert.equal(isVernierMajorTick(63), true, "末格为主刻度，首尾对称");
  assert.equal(isVernierMajorTick(3), false);
  assert.equal(isVernierMajorTick(-1), false);
  assert.equal(isVernierMajorTick(64), false);
});

test("vernierLitCount 按真实占比点亮刻度格：>0 至少亮 1 格，0/无效/空全暗，超 100 钳位", () => {
  assert.equal(vernierLitCount(null), 0);
  assert.equal(vernierLitCount(undefined), 0);
  assert.equal(vernierLitCount(Number.NaN), 0);
  assert.equal(vernierLitCount(0), 0);
  assert.equal(vernierLitCount(-12), 0);
  assert.equal(vernierLitCount(0.2), 1, "只要大于 0 就至少点亮 1 格");
  assert.equal(vernierLitCount(50), 32);
  assert.equal(vernierLitCount(64), 41);
  assert.equal(vernierLitCount(100), 64);
  assert.equal(vernierLitCount(130), 64);
  assert.equal(vernierLitCount(50, 40), 20);
});

test("meterDisplayPercent 正确取整钳位并处理缺失值", () => {
  assert.equal(meterDisplayPercent(null), null);
  assert.equal(meterDisplayPercent(Number.NaN), null);
  assert.equal(meterDisplayPercent(-4), 0);
  assert.equal(meterDisplayPercent(63.6), 64);
  assert.equal(meterDisplayPercent(120), 100);
});

test("meterToneColorVar 全部映射到主题语义 CSS 令牌，不含硬编码琥珀色", () => {
  assert.equal(meterToneColorVar("normal"), "var(--color-cta)");
  assert.equal(meterToneColorVar("ok"), "var(--color-ok-text)");
  assert.equal(meterToneColorVar("warn"), "var(--color-caution-text)");
  assert.equal(meterToneColorVar("danger"), "var(--color-err-text)");
  for (const tone of ["normal", "ok", "warn", "danger"] as const) {
    assert.doesNotMatch(meterToneColorVar(tone), /amber|#f5b83d|#e39a1c/i);
  }
});
