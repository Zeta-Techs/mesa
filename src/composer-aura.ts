/**
 * Mesa 输入框特效——「景深细雪 + 真分形冰霜」（ComposerAura，特效 4）：
 * - 彻底去除顶部厚重波浪，保持输入框利落的圆角轮廓与 1px 冰晶微光边；
 * - 飘雪层采用近清远柔的景深斜向微雪，随轻风缓缓飘过上方空间与整个待发队列，在输入区上缘自然淡出不挡打字；
 * - 框内边角由确定性递归分形算法在离屏/按需重绘的画布上生长 60° 细密冰霜枝晶与微霜粒（静态零每帧开销）；
 * - 切到「完全访问」时，2.4 秒内飘雪与分形霜花同步泛起克制的警示微霞色，并沿输入框上沿由中心向两侧荡开一道纤细光弧。
 */

export type Rgb = readonly [number, number, number];

export interface AuraThemeColors {
  isLight: boolean;
  /** 当前主题主文字色（--color-l1），用于微调冷雪与主题底色的融合度 */
  ink: Rgb;
  /** 当前主题次级灰（--color-l3） */
  mist: Rgb;
  /** 完全访问提醒基色（--color-warn-text） */
  caution: Rgb;
  /** 警示深色参考（--color-err-text） */
  err: Rgb;
}

export interface AuraPalette {
  isLight: boolean;
  /** 主雪粒与高光色 */
  snowColor: Rgb;
  /** 远景柔焦雪光晕色 */
  bokehColor: Rgb;
  /** 框内分形冰霜枝晶色 */
  frostColor: Rgb;
  /** 完全访问上沿扫光色 */
  sweepColor: Rgb;
  /** 当前完全访问涌动强度（0..1） */
  surge: number;
  /** 中心向两侧荡开的提醒光弧进度（0..1） */
  sweep: number;
}

export interface SnowFlake {
  /** 水平归一化坐标（-0.02..1.02） */
  u: number;
  /** 纵向归一化坐标（0..1，映射到画布顶至淡出基线） */
  v: number;
  /** 景深（0 = 远景柔焦，1 = 近景清晰） */
  depth: number;
  phase: number;
  /** 基础下落速度（px/s） */
  fallSpeed: number;
  /** 横向微风漂移基速（px/s） */
  driftSpeed: number;
  /** 完全访问提醒期激起的短暂微雪阵风 */
  burst: boolean;
  /** 仅 burst 雪粒使用的生命周期（秒） */
  age: number;
  maxAge: number;
}

export interface AuraCanvasMetrics {
  /** 输入框本体宽度 */
  boxWidth: number;
  /** 输入框本体高度 */
  boxHeight: number;
  /** 停靠在输入框上方的排队列表/引用区高度（含间隙） */
  aboveHeight: number;
  /** 整个 dock 高度（排队列表 + 输入框） */
  dockHeight: number;
  /** 画布单侧水平溢出留白 */
  bleedX: number;
  /** 最高卡片上方再向上留出的飘雪空气高度 */
  headroom: number;
  /** 画布总宽 */
  canvasWidth: number;
  /** 画布总高 */
  canvasHeight: number;
  /** 输入框顶边在画布内的 y 坐标 */
  horizonY: number;
  /** 飘雪向下自然淡出的截止 y 坐标（完整覆盖待发队列，不挡多行正文） */
  fadeEndY: number;
}

/** 与 ChatComposer / App.css ccode-tone-flash 保持完全一致的完全访问提醒时长 */
export const FULL_ACCESS_SURGE_MS = 2400;
export const AURA_BLEED_X = 18;
export const AURA_HEADROOM = 74;

export const DEFAULT_DARK_INK: Rgb = [233, 236, 242];
export const DEFAULT_DARK_MIST: Rgb = [154, 164, 178];
export const DEFAULT_LIGHT_INK: Rgb = [32, 41, 56];
export const DEFAULT_LIGHT_MIST: Rgb = [116, 129, 148];
export const DEFAULT_DARK_CAUTION: Rgb = [212, 167, 89];
export const DEFAULT_LIGHT_CAUTION: Rgb = [166, 108, 12];
export const DEFAULT_DARK_ERR: Rgb = [240, 112, 112];
export const DEFAULT_LIGHT_ERR: Rgb = [184, 58, 72];

const DARK_SNOW_BASE: Rgb = [225, 240, 255];
const DARK_FROST_BASE: Rgb = [215, 236, 255];
const LIGHT_SNOW_BASE: Rgb = [102, 152, 206];
const LIGHT_FROST_BASE: Rgb = [118, 166, 214];
const PURE_WHITE: Rgb = [255, 255, 255];

export function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  const k = clamp(t, 0, 1);
  return [
    Math.round(a[0] + (b[0] - a[0]) * k),
    Math.round(a[1] + (b[1] - a[1]) * k),
    Math.round(a[2] + (b[2] - a[2]) * k),
  ];
}

export function rgba(rgb: Rgb, alpha: number): string {
  const a = clamp(alpha, 0, 1);
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${a.toFixed(3)})`;
}

export function createSeededRng(seed = 20261204): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/** 解析 CSS 颜色串（#rgb / #rrggbb / rgb(...) / rgba(...)），解析失败退回 fallback */
export function parseCssColor(input: string | null | undefined, fallback: Rgb): Rgb {
  if (!input) return fallback;
  const s = input.trim();
  if (!s) return fallback;
  const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const raw = hex[1];
    if (raw.length === 3) {
      return [
        parseInt(raw[0] + raw[0], 16),
        parseInt(raw[1] + raw[1], 16),
        parseInt(raw[2] + raw[2], 16),
      ];
    }
    return [
      parseInt(raw.slice(0, 2), 16),
      parseInt(raw.slice(2, 4), 16),
      parseInt(raw.slice(4, 6), 16),
    ];
  }
  const rgbMatch = s.match(
    /^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)/i,
  );
  if (rgbMatch) {
    return [
      clamp(Math.round(Number(rgbMatch[1])), 0, 255),
      clamp(Math.round(Number(rgbMatch[2])), 0, 255),
      clamp(Math.round(Number(rgbMatch[3])), 0, 255),
    ];
  }
  return fallback;
}

/** 计算飘雪画布与覆盖范围：自动包住整个待发队列，并在输入框上缘柔和淡出不挡正文 */
export function computeAuraMetrics(
  boxWidth: number,
  aboveHeight: number,
  boxHeight = 48,
): AuraCanvasMetrics {
  const safeWidth = Math.max(0, Math.round(boxWidth));
  const safeAbove = Math.max(0, Math.round(aboveHeight));
  const safeBoxH = Math.max(36, Math.round(boxHeight));
  const dockHeight = safeAbove + safeBoxH;
  const horizonY = AURA_HEADROOM + safeAbove;
  // 单行输入框轻拂过约 72% 高度，多行展开时限制在顶边下 38px 内淡出，保证打字阅读清晰
  const boxPenetration = Math.min(38, Math.round(safeBoxH * 0.72));
  const fadeEndY = horizonY + boxPenetration;
  return {
    boxWidth: safeWidth,
    boxHeight: safeBoxH,
    aboveHeight: safeAbove,
    dockHeight,
    bleedX: AURA_BLEED_X,
    headroom: AURA_HEADROOM,
    canvasWidth: safeWidth + AURA_BLEED_X * 2,
    canvasHeight: AURA_HEADROOM + dockHeight,
    horizonY,
    fadeEndY,
  };
}

/**
 * 完全访问提醒包络（0..FULL_ACCESS_SURGE_MS）：
 * 0–220ms 快速点亮，220–920ms 克制驻留，920–2400ms 平滑退回清冷冰霜。
 */
export function fullAccessSurgeEnvelope(elapsedMs: number | null): {
  surge: number;
  sweep: number;
} {
  if (elapsedMs === null || elapsedMs < 0 || elapsedMs >= FULL_ACCESS_SURGE_MS) {
    return { surge: 0, sweep: 0 };
  }
  const sweep = clamp(elapsedMs / 860, 0, 1);
  if (elapsedMs < 220) {
    const t = elapsedMs / 220;
    const ease = 1 - Math.pow(1 - t, 3);
    return { surge: ease, sweep };
  }
  if (elapsedMs < 920) {
    const t = (elapsedMs - 220) / 700;
    return { surge: 1 - 0.14 * t, sweep };
  }
  const t = (elapsedMs - 920) / (FULL_ACCESS_SURGE_MS - 920);
  const ease = 1 - Math.pow(1 - t, 2.4);
  return { surge: 0.86 * (1 - ease), sweep };
}

/** 派生「景深细雪 + 真分形冰霜」深浅色及完全访问涌动调色板 */
export function deriveSnowFrostPalette(
  theme: AuraThemeColors,
  elapsedSurgeMs: number | null,
): AuraPalette {
  const { surge, sweep } = fullAccessSurgeEnvelope(elapsedSurgeMs);
  const cautionTint = theme.isLight
    ? mixRgb(theme.caution, theme.err, 0.56)
    : mixRgb(mixRgb(theme.caution, theme.err, 0.48), [245, 168, 132], 0.35);

  if (theme.isLight) {
    const baseSnow = mixRgb(LIGHT_SNOW_BASE, theme.mist, 0.14);
    const baseFrost = mixRgb(LIGHT_FROST_BASE, theme.mist, 0.12);
    return {
      isLight: true,
      snowColor: mixRgb(baseSnow, cautionTint, surge * 0.85),
      bokehColor: mixRgb(baseFrost, cautionTint, surge * 0.82),
      frostColor: mixRgb(baseFrost, cautionTint, surge * 0.84),
      sweepColor: cautionTint,
      surge,
      sweep,
    };
  }

  const baseSnow = mixRgb(DARK_SNOW_BASE, theme.ink, 0.14);
  const baseFrost = mixRgb(DARK_FROST_BASE, theme.ink, 0.12);
  const surgeBright = mixRgb(cautionTint, PURE_WHITE, 0.25);
  return {
    isLight: false,
    snowColor: mixRgb(baseSnow, surgeBright, surge * 0.84),
    bokehColor: mixRgb(baseFrost, cautionTint, surge * 0.84),
    frostColor: mixRgb(baseFrost, cautionTint, surge * 0.82),
    sweepColor: surgeBright,
    surge,
    sweep,
  };
}

/** 计算给定宽度与待发队列高度下的目标雪粒数 */
export function targetSnowCount(boxWidth: number, aboveHeight: number): number {
  const widthBase = clamp(Math.round(boxWidth / 19), 22, 42);
  const queueExtra = aboveHeight > 0 ? clamp(Math.round(aboveHeight / 11), 6, 20) : 0;
  return widthBase + queueExtra;
}

function createFlake(
  rng: () => number,
  seedV: number,
  burst: boolean,
): SnowFlake {
  const depth = burst ? 0.45 + rng() * 0.55 : rng();
  return {
    u: rng(),
    v: seedV,
    depth,
    phase: rng() * Math.PI * 2,
    fallSpeed: (burst ? 24 + rng() * 22 : 9 + rng() * 14) * (0.55 + depth * 0.72),
    driftSpeed: (burst ? 10 + rng() * 10 : 3.5 + rng() * 4.5) * (0.65 + depth * 0.5),
    burst,
    age: 0,
    maxAge: burst ? 1.8 + rng() * 1.1 : 0,
  };
}

/** 初始化预分布雪粒，挂载即刻呈现自然飘落态 */
export function createInitialSnow(
  metrics: AuraCanvasMetrics,
  rng: () => number = Math.random,
): SnowFlake[] {
  const count = targetSnowCount(metrics.boxWidth, metrics.aboveHeight);
  const list: SnowFlake[] = [];
  for (let i = 0; i < count; i++) {
    list.push(createFlake(rng, rng() * 0.92, false));
  }
  return list;
}

/** 切到完全访问时，沿上空激起一阵轻快的警示微雪 */
export function spawnFullAccessSnowGust(
  rng: () => number = Math.random,
  count = 10,
): SnowFlake[] {
  const gust: SnowFlake[] = [];
  for (let i = 0; i < count; i++) {
    gust.push(createFlake(rng, 0.04 + rng() * 0.35, true));
  }
  return gust;
}

/** 推进一步景深飘雪粒子（原地更新，零每帧大数组分配） */
export function stepSnowfall(
  flakes: SnowFlake[],
  metrics: AuraCanvasMetrics,
  dtSec: number,
  timeSec: number,
  calmScale: number,
  rng: () => number = Math.random,
): void {
  const dt = clamp(dtSec, 0, 0.05);
  const target = targetSnowCount(metrics.boxWidth, metrics.aboveHeight);
  const spanY = Math.max(60, metrics.fadeEndY);
  const spanX = Math.max(120, metrics.canvasWidth);

  let ambientCount = 0;
  for (let i = flakes.length - 1; i >= 0; i--) {
    const f = flakes[i];
    const speedScale = f.burst ? 1 : 0.7 + 0.3 * calmScale;
    const dy = f.fallSpeed * speedScale * dt;
    const breeze = Math.sin(timeSec * 0.72 + f.phase) * 7.5 + f.driftSpeed;
    const dx = breeze * speedScale * dt;

    f.v += dy / spanY;
    f.u += dx / spanX;
    if (f.burst) f.age += dt;

    if (f.u > 1.03) f.u = -0.02;
    else if (f.u < -0.03) f.u = 1.02;

    const expired = f.burst ? f.age >= f.maxAge || f.v > 0.98 : f.v > 0.98;
    if (expired) {
      if (f.burst) {
        flakes.splice(i, 1);
      } else if (ambientCount < target) {
        flakes[i] = createFlake(rng, 0.01 + rng() * 0.04, false);
        ambientCount += 1;
      } else {
        flakes.splice(i, 1);
      }
    } else if (!f.burst) {
      ambientCount += 1;
    }
  }

  while (ambientCount < target) {
    flakes.push(createFlake(rng, rng() * 0.9, false));
    ambientCount += 1;
  }
}

/** 单颗雪粒景深与上下边界柔化透明度 */
export function snowFlakeAlpha(
  f: SnowFlake,
  metrics: AuraCanvasMetrics,
  timeSec: number,
  isLight: boolean,
): number {
  const y = f.v * metrics.fadeEndY;
  const topFade = clamp(y / 26, 0, 1);
  const botFade = clamp((metrics.fadeEndY - y) / 30, 0, 1);
  const twinkle = 0.72 + 0.28 * Math.sin(timeSec * 2.0 + f.phase);
  const burstFade = f.burst
    ? clamp(f.age / 0.18, 0, 1) * (1 - clamp((f.age / Math.max(f.maxAge, 0.1) - 0.55) / 0.45, 0, 1))
    : 1;
  const depthAlpha = 0.26 + f.depth * 0.54;
  return clamp(depthAlpha * topFade * botFade * twinkle * burstFade * (isLight ? 0.86 : 0.92), 0, 1);
}

/** 绘制一帧「景深细雪」及完全访问 1.5px 顶沿扫光弧（零厚波浪） */
export function renderSnowfallFrame(
  ctx: CanvasRenderingContext2D,
  metrics: AuraCanvasMetrics,
  flakes: readonly SnowFlake[],
  palette: AuraPalette,
  timeSec: number,
  calmScale: number,
): void {
  const { canvasWidth, canvasHeight, bleedX, boxWidth, horizonY, fadeEndY } = metrics;
  ctx.clearRect(0, 0, canvasWidth, canvasHeight);
  if (boxWidth < 32) return;

  const isLight = palette.isLight;
  const surge = palette.surge;
  const sweep = palette.sweep;

  // 1. 完全访问涌动期：在输入框顶边扫过一道极纤细（1.5px）的中心扩散警示光弧，与冰霜边角同步呼应
  if (surge > 0.02) {
    const pad = 12;
    const halfSpan = Math.max(10, (boxWidth - pad * 2) * 0.5);
    const reach = halfSpan * clamp(0.18 + sweep * 0.92, 0.18, 1);
    const cx = bleedX + boxWidth * 0.5;
    const y = horizonY;

    ctx.save();
    const grad = ctx.createLinearGradient(cx - reach, y, cx + reach, y);
    const peakA = (isLight ? 0.62 : 0.85) * surge;
    grad.addColorStop(0, rgba(palette.sweepColor, 0));
    grad.addColorStop(0.2, rgba(palette.sweepColor, peakA * 0.75));
    grad.addColorStop(0.5, rgba(palette.sweepColor, peakA));
    grad.addColorStop(0.8, rgba(palette.sweepColor, peakA * 0.75));
    grad.addColorStop(1, rgba(palette.sweepColor, 0));
    ctx.strokeStyle = grad;
    ctx.lineWidth = isLight ? 1.4 : 1.6;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(cx - reach, y);
    ctx.lineTo(cx + reach, y);
    ctx.stroke();
    ctx.restore();
  }

  // 2. 近清远柔的景深斜向细雪
  const baseScale = 0.72 + 0.28 * calmScale;
  for (let i = 0; i < flakes.length; i++) {
    const f = flakes[i];
    const alpha = snowFlakeAlpha(f, metrics, timeSec, isLight) * (f.burst ? 1 : baseScale);
    if (alpha <= 0.01) continue;

    const x = f.u * canvasWidth;
    const y = f.v * fadeEndY;
    const radius = 0.62 + f.depth * 1.12;
    const rgb = f.burst ? palette.sweepColor : palette.snowColor;

    // 远景雪粒配一层轻柔散景光晕，近景雪粒保持清脆锐利
    if (f.depth < 0.45) {
      ctx.beginPath();
      ctx.arc(x, y, radius * 2.0, 0, Math.PI * 2);
      ctx.fillStyle = rgba(f.burst ? palette.sweepColor : palette.bokehColor, alpha * 0.26);
      ctx.fill();
    }
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fillStyle = rgba(rgb, alpha);
    ctx.fill();
  }
}

/** 递归绘制 60° 冰晶分枝（静态确定性分形，零运行时每帧计算） */
function drawFrostBranch(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  len: number,
  angle: number,
  depth: number,
  rng: () => number,
  color: Rgb,
  alpha: number,
): void {
  if (depth <= 0 || len < 2.2) return;
  const x2 = x + Math.cos(angle) * len;
  const y2 = y + Math.sin(angle) * len;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x2, y2);
  ctx.lineWidth = Math.max(0.35, depth * 0.2);
  ctx.strokeStyle = rgba(color, alpha);
  ctx.stroke();

  const steps = depth > 2 ? 3 : 2;
  for (let i = 1; i <= steps; i++) {
    const t = i / (steps + 0.4);
    const bx = x + (x2 - x) * t;
    const by = y + (y2 - y) * t;
    const sideLen = len * (0.42 - t * 0.12) * (0.75 + rng() * 0.4);
    const spread = (Math.PI / 3) * (0.82 + rng() * 0.25);
    drawFrostBranch(ctx, bx, by, sideLen, angle + spread, depth - 1, rng, color, alpha * 0.78);
    drawFrostBranch(ctx, bx, by, sideLen, angle - spread, depth - 1, rng, color, alpha * 0.78);
  }
  drawFrostBranch(
    ctx,
    x2,
    y2,
    len * 0.56,
    angle + (rng() - 0.5) * 0.24,
    depth - 1,
    rng,
    color,
    alpha * 0.72,
  );
}

/**
 * 在输入框内部边角绘制确定性分形冰霜枝晶与微霜粒（右上角主视觉 + 左下角轻呼应，正中文字区完全干净）。
 * 只在尺寸、主题或完全访问提醒变化时重绘一次，平时 0% CPU 占用。
 */
export function renderFrostCorners(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  palette: AuraPalette,
  calmScale = 1,
): void {
  ctx.clearRect(0, 0, width, height);
  if (width < 48 || height < 24) return;

  const isLight = palette.isLight;
  const color = palette.frostColor;
  const rng = createSeededRng(20261204);
  const scale = clamp(calmScale, 0.5, 1.2);
  const baseAlpha = (isLight ? 0.34 : 0.28) * scale;

  // 右上角柔霜底晕
  const rightRadius = Math.min(126, Math.max(90, width * 0.22));
  const rg = ctx.createRadialGradient(width - 4, 4, 2, width - 4, 4, rightRadius);
  rg.addColorStop(0, rgba(color, (isLight ? 0.15 : 0.13) * scale));
  rg.addColorStop(0.55, rgba(color, (isLight ? 0.045 : 0.038) * scale));
  rg.addColorStop(1, rgba(color, 0));
  ctx.fillStyle = rg;
  ctx.fillRect(0, 0, width, height);

  // 左下角轻霜底晕
  const leftRadius = Math.min(76, Math.max(58, width * 0.14));
  const lg = ctx.createRadialGradient(4, height - 4, 2, 4, height - 4, leftRadius);
  lg.addColorStop(0, rgba(color, (isLight ? 0.11 : 0.095) * scale));
  lg.addColorStop(1, rgba(color, 0));
  ctx.fillStyle = lg;
  ctx.fillRect(0, 0, width, height);

  ctx.save();
  ctx.lineCap = "round";

  // 右上角与右缘生长细密 60° 冰霜枝晶
  const rightSeeds: ReadonlyArray<readonly [number, number, number, number, number]> = [
    [width + 2, 0, 34, Math.PI * 0.78, 4],
    [width + 2, Math.min(12, height * 0.22), 30, Math.PI * 0.92, 4],
    [width - 14, -2, 26, Math.PI * 0.64, 3],
    [width + 2, Math.min(28, height * 0.56), 24, Math.PI * 1.04, 3],
    [width - 34, -2, 18, Math.PI * 0.56, 3],
  ];
  for (const [x, y, len, ang, d] of rightSeeds) {
    drawFrostBranch(ctx, x, y, len, ang, d, rng, color, baseAlpha);
  }

  // 左下角微霜对角呼应
  const leftSeeds: ReadonlyArray<readonly [number, number, number, number, number]> = [
    [-2, height + 2, 24, -Math.PI * 0.22, 3],
    [-2, Math.max(height - 10, height * 0.72), 18, -Math.PI * 0.08, 3],
    [14, height + 2, 16, -Math.PI * 0.36, 3],
  ];
  for (const [x, y, len, ang, d] of leftSeeds) {
    drawFrostBranch(ctx, x, y, len, ang, d, rng, color, baseAlpha * 0.85);
  }

  // 细密微霜粒散落在右缘与左下角，快速向正中淡出
  for (let i = 0; i < 60; i++) {
    const rightSide = i < 44;
    const spread = Math.pow(rng(), 1.8);
    const x = rightSide ? width - spread * 96 : spread * 56;
    const y = rightSide ? rng() * height : height - rng() * height * 0.75;
    const a = (1 - spread) * (isLight ? 0.42 : 0.36) * (0.4 + rng() * 0.6) * scale;
    ctx.beginPath();
    ctx.arc(x, y, 0.45 + rng() * 0.65, 0, Math.PI * 2);
    ctx.fillStyle = rgba(color, a);
    ctx.fill();
  }
  ctx.restore();
}
