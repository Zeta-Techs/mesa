import assert from "node:assert/strict";
import test from "node:test";
import {
  AURA_BLEED_X,
  AURA_CORNER_RADIUS,
  AURA_HEADROOM,
  DEFAULT_DARK_CAUTION,
  DEFAULT_DARK_ERR,
  DEFAULT_DARK_INK,
  DEFAULT_DARK_MIST,
  DEFAULT_LIGHT_CAUTION,
  DEFAULT_LIGHT_ERR,
  DEFAULT_LIGHT_INK,
  DEFAULT_LIGHT_MIST,
  FULL_ACCESS_SURGE_MS,
  boxTopContourOffset,
  computeAuraMetrics,
  createInitialSnow,
  createSeededRng,
  deriveSnowFrostPalette,
  fullAccessSurgeEnvelope,
  parseCssColor,
  snowFlakeAlpha,
  spawnFullAccessSnowGust,
  stepSnowfall,
  targetSnowCount,
} from "../src/composer-aura.ts";

test("parseCssColor parses 3/6 hex and rgb/rgba, falls back cleanly", () => {
  assert.deepEqual(parseCssColor("#e9ecf2", [0, 0, 0]), [233, 236, 242]);
  assert.deepEqual(parseCssColor("#abc", [0, 0, 0]), [170, 187, 204]);
  assert.deepEqual(parseCssColor("rgb(116, 129, 148)", [0, 0, 0]), [116, 129, 148]);
  assert.deepEqual(parseCssColor("rgba(240, 112, 112, 0.5)", [0, 0, 0]), [240, 112, 112]);
  assert.deepEqual(parseCssColor("color-mix(in srgb, red 50%, blue)", [1, 2, 3]), [1, 2, 3]);
  assert.deepEqual(parseCssColor(null, [7, 8, 9]), [7, 8, 9]);
});

test("computeAuraMetrics expands canvas over docked queue tray and keeps snow strictly above typing area", () => {
  const plain = computeAuraMetrics(640, 0, 48);
  assert.equal(plain.canvasWidth, 640 + AURA_BLEED_X * 2);
  assert.equal(plain.horizonY, AURA_HEADROOM);
  assert.equal(plain.fadeEndY, AURA_HEADROOM + 1);
  assert.equal(plain.canvasHeight, AURA_HEADROOM + 14);

  const withQueue = computeAuraMetrics(640, 132, 48);
  assert.equal(withQueue.aboveHeight, 132);
  assert.equal(withQueue.horizonY, AURA_HEADROOM + 132);
  assert.equal(withQueue.fadeEndY, AURA_HEADROOM + 132 + 1);
  assert.ok(
    targetSnowCount(640, 132) > targetSnowCount(640, 0),
    "待发队列展开时补足细雪密度，避免队列上空稀疏",
  );

  // 无论单行或多行，飘雪均在输入框顶边消融，绝不落进正文文字区
  const tallBox = computeAuraMetrics(640, 0, 220);
  assert.equal(tallBox.fadeEndY, tallBox.horizonY + 1);
  assert.equal(boxTopContourOffset(100, 600, AURA_CORNER_RADIUS), 0);
  assert.equal(boxTopContourOffset(0, 600, AURA_CORNER_RADIUS), AURA_CORNER_RADIUS);
});

test("fullAccessSurgeEnvelope rises rapidly, holds briefly, and settles back to 0 at 2400ms", () => {
  assert.equal(fullAccessSurgeEnvelope(null).surge, 0);
  assert.equal(fullAccessSurgeEnvelope(-10).surge, 0);
  const peak = fullAccessSurgeEnvelope(220);
  assert.ok(peak.surge > 0.95, `expected peak near 1, got ${peak.surge}`);
  const mid = fullAccessSurgeEnvelope(1200);
  assert.ok(mid.surge > 0.2 && mid.surge < peak.surge);
  assert.equal(fullAccessSurgeEnvelope(FULL_ACCESS_SURGE_MS).surge, 0);
});

test("deriveSnowFrostPalette adapts dark/light frost tones and warms cleanly on full-access surge", () => {
  const darkBase = deriveSnowFrostPalette(
    {
      isLight: false,
      ink: DEFAULT_DARK_INK,
      mist: DEFAULT_DARK_MIST,
      caution: DEFAULT_DARK_CAUTION,
      err: DEFAULT_DARK_ERR,
    },
    null,
  );
  const darkSurge = deriveSnowFrostPalette(
    {
      isLight: false,
      ink: DEFAULT_DARK_INK,
      mist: DEFAULT_DARK_MIST,
      caution: DEFAULT_DARK_CAUTION,
      err: DEFAULT_DARK_ERR,
    },
    260,
  );
  const lightBase = deriveSnowFrostPalette(
    {
      isLight: true,
      ink: DEFAULT_LIGHT_INK,
      mist: DEFAULT_LIGHT_MIST,
      caution: DEFAULT_LIGHT_CAUTION,
      err: DEFAULT_LIGHT_ERR,
    },
    null,
  );

  const lum = (rgb: readonly [number, number, number]) =>
    rgb[0] * 0.299 + rgb[1] * 0.587 + rgb[2] * 0.114;
  assert.ok(lum(darkBase.snowColor) > lum(lightBase.snowColor), "深色细雪更亮，浅色冰银雪粒更清晰不发白消失");
  assert.ok(darkBase.frostColor[2] >= darkBase.frostColor[0], "常态冰霜保持清冷银蓝色调");
  assert.ok(lightBase.frostColor[2] > lightBase.frostColor[0], "浅色冰霜保持清透冷银蓝");

  assert.ok(darkSurge.surge > 0.9);
  assert.ok(darkSurge.snowColor[0] > darkSurge.snowColor[2], "完全访问涌动期细雪同步转为克制暖霞警示色");
  assert.ok(darkSurge.frostColor[0] > darkSurge.frostColor[2], "完全访问涌动期边角霜花同步暖化");
});

test("snowfall system has near/far depth layers, falls diagonally, and fades smoothly at boundaries", () => {
  const rng = createSeededRng(7);
  const metrics = computeAuraMetrics(640, 110, 48);
  const flakes = createInitialSnow(metrics, rng);
  assert.equal(flakes.length, targetSnowCount(640, 110));
  assert.ok(flakes.some((f) => f.depth < 0.45), "包含远景柔焦细雪");
  assert.ok(flakes.some((f) => f.depth >= 0.45), "包含近景清晰雪粒");

  const gust = spawnFullAccessSnowGust(rng, 10);
  assert.equal(gust.length, 10);
  assert.ok(gust.every((f) => f.burst));
  flakes.push(...gust);

  const vBefore = gust[0].v;
  stepSnowfall(flakes, metrics, 0.04, 1.0, 1, rng);
  assert.ok(gust[0].v > vBefore, "景深细雪应向下轻盈飘落");

  const nearTop = { ...flakes[0], v: 0.01, depth: 0.8, burst: false };
  const midSky = { ...flakes[0], v: 0.5, depth: 0.8, burst: false };
  const nearBot = { ...flakes[0], v: 0.99, depth: 0.8, burst: false };
  assert.ok(snowFlakeAlpha(nearTop, metrics, 1, false) < snowFlakeAlpha(midSky, metrics, 1, false) * 0.25);
  assert.ok(snowFlakeAlpha(nearBot, metrics, 1, false) < snowFlakeAlpha(midSky, metrics, 1, false) * 0.25);
});
