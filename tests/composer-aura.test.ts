import assert from "node:assert/strict";
import test from "node:test";
import {
  AURA_BELOW_OVERLAP,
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
  createInitialParticles,
  deriveMesaAuraPalette,
  fullAccessSurgeEnvelope,
  horizonEdgeEnvelope,
  parseCssColor,
  particleAlpha,
  sampleMistRidgeHeight,
  spawnFullAccessBurst,
  stepParticles,
  targetParticleCount,
} from "../src/composer-aura.ts";

function makeRng(seed = 42): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

test("parseCssColor parses 3/6 hex and rgb/rgba, falls back cleanly", () => {
  assert.deepEqual(parseCssColor("#e9ecf2", [0, 0, 0]), [233, 236, 242]);
  assert.deepEqual(parseCssColor("#abc", [0, 0, 0]), [170, 187, 204]);
  assert.deepEqual(parseCssColor("rgb(116, 129, 148)", [0, 0, 0]), [116, 129, 148]);
  assert.deepEqual(parseCssColor("rgba(240, 112, 112, 0.5)", [0, 0, 0]), [240, 112, 112]);
  assert.deepEqual(parseCssColor("color-mix(in srgb, red 50%, blue)", [1, 2, 3]), [1, 2, 3]);
  assert.deepEqual(parseCssColor(null, [7, 8, 9]), [7, 8, 9]);
});

test("computeAuraMetrics expands sky upward to fully cover docked queue tray", () => {
  const plain = computeAuraMetrics(640, 0);
  assert.equal(plain.canvasWidth, 640 + AURA_BLEED_X * 2);
  assert.equal(plain.horizonY, AURA_HEADROOM);
  assert.equal(plain.canvasHeight, AURA_HEADROOM + AURA_BELOW_OVERLAP);

  const withQueue = computeAuraMetrics(640, 132);
  assert.equal(withQueue.aboveHeight, 132);
  assert.equal(withQueue.horizonY, AURA_HEADROOM + 132);
  assert.equal(withQueue.canvasHeight, AURA_HEADROOM + 132 + AURA_BELOW_OVERLAP);
  assert.ok(
    targetParticleCount(640, 132) > targetParticleCount(640, 0),
    "待发队列展开时补足星尘密度，避免队列上空稀疏",
  );
});

test("fullAccessSurgeEnvelope rises rapidly, holds briefly, and settles back to 0 at 2400ms", () => {
  assert.equal(fullAccessSurgeEnvelope(null).surge, 0);
  assert.equal(fullAccessSurgeEnvelope(-10).surge, 0);
  const peak = fullAccessSurgeEnvelope(240);
  assert.ok(peak.surge > 0.95, `expected peak near 1, got ${peak.surge}`);
  const mid = fullAccessSurgeEnvelope(1200);
  assert.ok(mid.surge > 0.2 && mid.surge < peak.surge);
  assert.equal(fullAccessSurgeEnvelope(FULL_ACCESS_SURGE_MS).surge, 0);
});

test("deriveMesaAuraPalette stays neutral silver/slate by default and shifts on full-access surge", () => {
  const darkBase = deriveMesaAuraPalette(
    {
      isLight: false,
      ink: DEFAULT_DARK_INK,
      mist: DEFAULT_DARK_MIST,
      caution: DEFAULT_DARK_CAUTION,
      err: DEFAULT_DARK_ERR,
    },
    null,
  );
  const darkSurge = deriveMesaAuraPalette(
    {
      isLight: false,
      ink: DEFAULT_DARK_INK,
      mist: DEFAULT_DARK_MIST,
      caution: DEFAULT_DARK_CAUTION,
      err: DEFAULT_DARK_ERR,
    },
    260,
  );
  const lightBase = deriveMesaAuraPalette(
    {
      isLight: true,
      ink: DEFAULT_LIGHT_INK,
      mist: DEFAULT_LIGHT_MIST,
      caution: DEFAULT_LIGHT_CAUTION,
      err: DEFAULT_LIGHT_ERR,
    },
    null,
  );

  // 常态深浅均为低饱和中性素雾（不含高饱和黄/琥珀）
  const spread = (rgb: readonly [number, number, number]) =>
    Math.max(rgb[0], rgb[1], rgb[2]) - Math.min(rgb[0], rgb[1], rgb[2]);
  assert.ok(spread(darkBase.crestCore) <= 20, "深色主雾脊应保持清透中性素白");
  assert.ok(spread(lightBase.crestCore) <= 45, "浅色主雾脊应保持清雅淡雾灰蓝");

  const lum = (rgb: readonly [number, number, number]) =>
    rgb[0] * 0.299 + rgb[1] * 0.587 + rgb[2] * 0.114;
  assert.ok(lum(darkBase.crestCore) > lum(lightBase.crestCore));

  // 完全访问涌动期切入警示微霞色
  assert.ok(darkSurge.surge > 0.9);
  assert.notDeepEqual(darkSurge.crestMid, darkBase.crestMid);
  assert.ok(darkSurge.crestMid[0] > darkSurge.crestMid[2]);
});

test("boxTopContourOffset hugs rounded top corners and mist tapers smoothly at edges", () => {
  assert.equal(boxTopContourOffset(100, 600, AURA_CORNER_RADIUS), 0);
  assert.equal(boxTopContourOffset(0, 600, AURA_CORNER_RADIUS), AURA_CORNER_RADIUS);
  assert.equal(boxTopContourOffset(600, 600, AURA_CORNER_RADIUS), AURA_CORNER_RADIUS);
  assert.equal(horizonEdgeEnvelope(0, 600, AURA_CORNER_RADIUS), 0);
  assert.equal(horizonEdgeEnvelope(600, 600, AURA_CORNER_RADIUS), 0);
  assert.equal(horizonEdgeEnvelope(300, 600, AURA_CORNER_RADIUS), 1);

  const calmH = sampleMistRidgeHeight(300, 600, 1.5, "primary", 0, 0, 1);
  const surgeH = sampleMistRidgeHeight(300, 600, 1.5, "primary", 1, 0.05, 1);
  assert.ok(calmH > 0);
  assert.ok(surgeH > calmH * 1.35, "完全访问涌动时中心雾脊应明显抬升");
  assert.equal(sampleMistRidgeHeight(0, 600, 1.5, "primary", 1, 0.5, 1), 0);
});

test("particle system mixes star motes and glints, drifts upward, and fades smoothly at boundaries", () => {
  const rng = makeRng(7);
  const metrics = computeAuraMetrics(640, 110);
  const particles = createInitialParticles(metrics, rng);
  assert.equal(particles.length, targetParticleCount(640, 110));
  assert.ok(particles.some((p) => p.kind === "star"));
  assert.ok(particles.some((p) => p.kind === "glint"));

  const burst = spawnFullAccessBurst(metrics, rng, 10);
  assert.equal(burst.length, 10);
  assert.ok(burst.every((p) => p.burst));
  particles.push(...burst);

  const yBefore = burst[0].y;
  stepParticles(particles, metrics, 0.04, 1, rng);
  assert.ok(burst[0].y < yBefore, "微星尘应向上飘升");

  const nearTop = { ...particles[0], y: 1, age: particles[0].maxAge * 0.4 };
  const midSky = { ...particles[0], y: metrics.horizonY * 0.5, age: particles[0].maxAge * 0.4 };
  assert.ok(particleAlpha(nearTop, metrics) < particleAlpha(midSky, metrics) * 0.2);
});
