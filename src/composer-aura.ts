/**
 * Mesa 输入框特效——「景深细雪 + 磨砂冰霜窗花」（ComposerAura，特效 4 精修版）：
 * - 飘雪严格落在输入框上沿以上的空间与待发队列上空，雪粒更纤细清透（0.45–1.35px），在顶边柔和消散、不落进打字区；
 * - 输入框顶边只贴一层 0.5–1.8px 极纤细的落霜晶边（零厚重雾带），自然衔接飘落的细雪与框内冰霜；
 * - 框内边角彻底摒弃直线交叉的「蜘蛛网」画法，改为两层真实窗花质感：
 *   1) 多倍频噪声生成的丝绒磨砂冰霜层 + 外沿凝霜高光（只在右上与左下边角渐隐，正中与按钮清晰可读）；
 *   2) 顺势弯曲舒展的轻柔冰羽霜纹（窄角柔羽、互不交叉缠绕），仅在尺寸/主题/提醒态变化时绘制一次（0% 常态 CPU 开销）；
 * - 切到「完全访问」时，2.4 秒内顶边扫过 1.5px 警示微霞光弧，细雪与边角冰霜同步短暂泛暖提醒。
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
  /** 框内磨砂冰霜与冰羽色 */
  frostColor: Rgb;
  /** 外沿凝霜亮边色 */
  frostHighlight: Rgb;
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
  /** 纵向归一化坐标（0..1，映射到画布顶至输入框上沿） */
  v: number;
  /** 景深（0 = 远景柔焦微尘，1 = 近景清晰小雪粒） */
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
  /** 顶部圆角半径（与 rounded-xl = 12px 对齐） */
  cornerRadius: number;
  /** 画布总宽 */
  canvasWidth: number;
  /** 画布总高 */
  canvasHeight: number;
  /** 输入框顶边在画布内的 y 坐标 */
  horizonY: number;
  /** 飘雪向下自然淡出的截止 y 坐标（停在输入框顶边，不落进打字正文） */
  fadeEndY: number;
}

/** 与 ChatComposer / App.css ccode-tone-flash 保持完全一致的完全访问提醒时长 */
export const FULL_ACCESS_SURGE_MS = 2400;
export const AURA_BLEED_X = 18;
export const AURA_HEADROOM = 76;
export const AURA_CORNER_RADIUS = 12;

export const DEFAULT_DARK_INK: Rgb = [233, 236, 242];
export const DEFAULT_DARK_MIST: Rgb = [154, 164, 178];
export const DEFAULT_LIGHT_INK: Rgb = [32, 41, 56];
export const DEFAULT_LIGHT_MIST: Rgb = [116, 129, 148];
export const DEFAULT_DARK_CAUTION: Rgb = [212, 167, 89];
export const DEFAULT_LIGHT_CAUTION: Rgb = [166, 108, 12];
export const DEFAULT_DARK_ERR: Rgb = [240, 112, 112];
export const DEFAULT_LIGHT_ERR: Rgb = [184, 58, 72];

const DARK_SNOW_BASE: Rgb = [236, 246, 255];
const DARK_FROST_BASE: Rgb = [212, 234, 255];
const DARK_FROST_HI: Rgb = [244, 250, 255];
const LIGHT_SNOW_BASE: Rgb = [108, 158, 212];
const LIGHT_FROST_BASE: Rgb = [126, 174, 222];
const LIGHT_FROST_HI: Rgb = [168, 206, 240];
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

/** 计算飘雪画布与覆盖范围：完整覆盖待发队列与上方空气，飘雪在输入框顶边柔和落尽、绝不落进正文 */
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
  // 飘雪截止于输入框顶边（+1px 贴边自然融入落霜细沿），彻底避免灰点掉进输入文字区
  const fadeEndY = horizonY + 1;
  return {
    boxWidth: safeWidth,
    boxHeight: safeBoxH,
    aboveHeight: safeAbove,
    dockHeight,
    bleedX: AURA_BLEED_X,
    headroom: AURA_HEADROOM,
    cornerRadius: AURA_CORNER_RADIUS,
    canvasWidth: safeWidth + AURA_BLEED_X * 2,
    canvasHeight: horizonY + 14,
    horizonY,
    fadeEndY,
  };
}

/** 输入框顶边随圆角自然下弯的贴边基准线（localX 为相对输入框左缘 0..boxWidth） */
export function boxTopContourOffset(
  localX: number,
  boxWidth: number,
  cornerRadius: number,
): number {
  const r = Math.min(cornerRadius, boxWidth * 0.5);
  if (r <= 0) return 0;
  if (localX < r) {
    const dx = r - clamp(localX, 0, r);
    return r - Math.sqrt(Math.max(0, r * r - dx * dx));
  }
  if (localX > boxWidth - r) {
    const dx = clamp(localX, boxWidth - r, boxWidth) - (boxWidth - r);
    return r - Math.sqrt(Math.max(0, r * r - dx * dx));
  }
  return 0;
}

/** 靠近左右圆角时平滑衰减落霜厚度，自然融入圆角肩部 */
function rimEdgeEnvelope(localX: number, boxWidth: number, cornerRadius: number): number {
  const margin = Math.max(cornerRadius * 2.0, 22);
  if (boxWidth <= margin * 2) return 1;
  const edgeDist = Math.min(localX, boxWidth - localX);
  const t = clamp(edgeDist / margin, 0, 1);
  return t * t * (3 - 2 * t);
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

/** 派生「景深细雪 + 磨砂冰霜窗花」深浅色及完全访问涌动调色板 */
export function deriveSnowFrostPalette(
  theme: AuraThemeColors,
  elapsedSurgeMs: number | null,
): AuraPalette {
  const { surge, sweep } = fullAccessSurgeEnvelope(elapsedSurgeMs);
  const cautionTint = theme.isLight
    ? mixRgb(theme.caution, theme.err, 0.56)
    : mixRgb(mixRgb(theme.caution, theme.err, 0.48), [245, 168, 132], 0.35);

  if (theme.isLight) {
    const baseSnow = mixRgb(LIGHT_SNOW_BASE, theme.mist, 0.12);
    const baseFrost = mixRgb(LIGHT_FROST_BASE, theme.mist, 0.1);
    const baseHi = mixRgb(LIGHT_FROST_HI, theme.mist, 0.08);
    return {
      isLight: true,
      snowColor: mixRgb(baseSnow, cautionTint, surge * 0.85),
      bokehColor: mixRgb(baseFrost, cautionTint, surge * 0.82),
      frostColor: mixRgb(baseFrost, cautionTint, surge * 0.84),
      frostHighlight: mixRgb(baseHi, cautionTint, surge * 0.8),
      sweepColor: cautionTint,
      surge,
      sweep,
    };
  }

  const baseSnow = mixRgb(DARK_SNOW_BASE, theme.ink, 0.1);
  const baseFrost = mixRgb(DARK_FROST_BASE, theme.ink, 0.1);
  const baseHi = mixRgb(DARK_FROST_HI, PURE_WHITE, 0.25);
  const surgeBright = mixRgb(cautionTint, PURE_WHITE, 0.28);
  return {
    isLight: false,
    snowColor: mixRgb(baseSnow, surgeBright, surge * 0.84),
    bokehColor: mixRgb(baseFrost, cautionTint, surge * 0.84),
    frostColor: mixRgb(baseFrost, cautionTint, surge * 0.82),
    frostHighlight: mixRgb(baseHi, surgeBright, surge * 0.82),
    sweepColor: surgeBright,
    surge,
    sweep,
  };
}

/** 计算给定宽度与待发队列高度下的目标雪粒数 */
export function targetSnowCount(boxWidth: number, aboveHeight: number): number {
  const widthBase = clamp(Math.round(boxWidth / 20), 20, 38);
  const queueExtra = aboveHeight > 0 ? clamp(Math.round(aboveHeight / 10), 6, 22) : 0;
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
    fallSpeed: (burst ? 22 + rng() * 20 : 8 + rng() * 12.5) * (0.55 + depth * 0.7),
    driftSpeed: (burst ? 9 + rng() * 9 : 2.8 + rng() * 4.2) * (0.65 + depth * 0.5),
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
    list.push(createFlake(rng, rng() * 0.9, false));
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
  const spanY = Math.max(54, metrics.fadeEndY);
  const spanX = Math.max(120, metrics.canvasWidth);

  let ambientCount = 0;
  for (let i = flakes.length - 1; i >= 0; i--) {
    const f = flakes[i];
    const speedScale = f.burst ? 1 : 0.7 + 0.3 * calmScale;
    const dy = f.fallSpeed * speedScale * dt;
    const breeze = Math.sin(timeSec * 0.68 + f.phase) * 6.5 + f.driftSpeed;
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
    flakes.push(createFlake(rng, rng() * 0.88, false));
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
  const topFade = clamp(y / 24, 0, 1);
  // 贴近输入框顶边最后 18px 轻柔融化，绝不硬截断也不掉进输入框正文
  const botFade = clamp((metrics.fadeEndY - y) / 18, 0, 1);
  const twinkle = 0.7 + 0.3 * Math.sin(timeSec * 2.1 + f.phase);
  const burstFade = f.burst
    ? clamp(f.age / 0.18, 0, 1) * (1 - clamp((f.age / Math.max(f.maxAge, 0.1) - 0.55) / 0.45, 0, 1))
    : 1;
  const depthAlpha = 0.28 + f.depth * 0.58;
  return clamp(depthAlpha * topFade * botFade * twinkle * burstFade * (isLight ? 0.88 : 0.94), 0, 1);
}

/** 在输入框顶边描一层极纤细（0.4–1.7px）的落霜晶缘，让飘雪与冰霜自然衔接、绝不厚重 */
function drawFrostSillRim(
  ctx: CanvasRenderingContext2D,
  metrics: AuraCanvasMetrics,
  palette: AuraPalette,
  timeSec: number,
  calmScale: number,
): void {
  const { boxWidth, bleedX, horizonY, cornerRadius } = metrics;
  const isLight = palette.isLight;
  const step = Math.max(2, Math.min(4, Math.round(boxWidth / 190)));
  const topPts: Array<[number, number]> = [];

  ctx.save();
  ctx.beginPath();
  for (let lx = 0; lx <= boxWidth; lx += step) {
    const x = bleedX + lx;
    const baseY = horizonY + boxTopContourOffset(lx, boxWidth, cornerRadius);
    const env = rimEdgeEnvelope(lx, boxWidth, cornerRadius);
    // 极微小的自然落霜起伏（总高度严格控制在 0.4–1.7px），缓慢微颤如窗台薄霜
    const n =
      Math.sin(lx * 0.055 + timeSec * 0.18) * 0.45 +
      Math.sin(lx * 0.14 - timeSec * 0.26 + 1.7) * 0.35 +
      Math.sin(lx * 0.29 + 3.1) * 0.2;
    const h = (0.45 + (n + 1) * 0.5 * 1.25) * env * calmScale;
    const y = baseY - h;
    topPts.push([x, y]);
    if (lx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  for (let lx = boxWidth; lx >= 0; lx -= step) {
    const x = bleedX + lx;
    const baseY = horizonY + boxTopContourOffset(lx, boxWidth, cornerRadius);
    ctx.lineTo(x, baseY + 0.5);
  }
  ctx.closePath();

  const fillGrad = ctx.createLinearGradient(0, horizonY - 2, 0, horizonY + 1);
  fillGrad.addColorStop(0, rgba(palette.frostHighlight, (isLight ? 0.24 : 0.26) * calmScale));
  fillGrad.addColorStop(1, rgba(palette.frostColor, (isLight ? 0.08 : 0.06) * calmScale));
  ctx.fillStyle = fillGrad;
  ctx.fill();

  ctx.beginPath();
  for (let i = 0; i < topPts.length; i++) {
    const [x, y] = topPts[i];
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  const strokeGrad = ctx.createLinearGradient(bleedX, 0, bleedX + boxWidth, 0);
  const midA = (isLight ? 0.38 : 0.48) * calmScale;
  strokeGrad.addColorStop(0, rgba(palette.frostHighlight, 0));
  strokeGrad.addColorStop(0.06, rgba(palette.frostHighlight, midA * 0.65));
  strokeGrad.addColorStop(0.5, rgba(palette.frostHighlight, midA));
  strokeGrad.addColorStop(0.94, rgba(palette.frostHighlight, midA * 0.65));
  strokeGrad.addColorStop(1, rgba(palette.frostHighlight, 0));
  ctx.strokeStyle = strokeGrad;
  ctx.lineWidth = 0.7;
  ctx.stroke();
  ctx.restore();
}

/** 绘制一帧「纤细景深飘雪 + 1.5px 极薄落霜晶缘」及完全访问扫光弧 */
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

  // 1. 极纤细落霜晶缘（≤1.7px）
  drawFrostSillRim(ctx, metrics, palette, timeSec, calmScale);

  // 2. 完全访问涌动期：输入框顶边由中心向两侧扫过一道 1.5px 警示微霞光弧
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

  // 3. 纤细晶莹的景深斜向细雪（半径 0.45–1.3px，绝不糊成大灰点）
  const baseScale = 0.72 + 0.28 * calmScale;
  for (let i = 0; i < flakes.length; i++) {
    const f = flakes[i];
    const alpha = snowFlakeAlpha(f, metrics, timeSec, isLight) * (f.burst ? 1 : baseScale);
    if (alpha <= 0.01) continue;

    const x = f.u * canvasWidth;
    const y = f.v * fadeEndY;
    const radius = 0.45 + f.depth * 0.85;
    const rgb = f.burst ? palette.sweepColor : palette.snowColor;

    // 远景微雪加一层极淡柔焦微晕，近景雪粒保持清脆尖亮
    if (f.depth < 0.42) {
      ctx.beginPath();
      ctx.arc(x, y, radius * 2.1, 0, Math.PI * 2);
      ctx.fillStyle = rgba(f.burst ? palette.sweepColor : palette.bokehColor, alpha * 0.22);
      ctx.fill();
    } else if (!isLight && f.depth > 0.78) {
      ctx.beginPath();
      ctx.arc(x, y, radius * 1.85, 0, Math.PI * 2);
      ctx.fillStyle = rgba(palette.bokehColor, alpha * 0.18);
      ctx.fill();
    }
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fillStyle = rgba(rgb, alpha);
    ctx.fill();
  }
}

/** 快速确定性二维平滑值噪声（用于合成窗面凝霜的丝绒磨砂肌理，无随机闪烁） */
function hash2d(ix: number, iy: number): number {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 0x100000000;
}

function valueNoise2d(x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash2d(ix, iy);
  const b = hash2d(ix + 1, iy);
  const c = hash2d(ix, iy + 1);
  const d = hash2d(ix + 1, iy + 1);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

/**
 * 合成一块贴边丝绒磨砂冰霜肌理（微米级凝霜颗粒 + 云雾斑驳 + 边缘冰晶厚霜），
 * 通过离屏 canvas 按 1× 逻辑像素计算并平滑绘制到高分屏，单次耗时 < 1.5ms。
 */
function paintVelvetHoarfrost(
  ctx: CanvasRenderingContext2D,
  boxW: number,
  boxH: number,
  side: "right" | "left",
  palette: AuraPalette,
  calmScale: number,
): void {
  if (typeof document === "undefined") return;
  const regionW =
    side === "right"
      ? Math.min(138, Math.max(76, Math.round(boxW * 0.25)))
      : Math.min(68, Math.max(40, Math.round(boxW * 0.12)));
  const regionH = Math.max(24, Math.round(boxH));

  let off: HTMLCanvasElement;
  let octx: CanvasRenderingContext2D | null = null;
  try {
    off = document.createElement("canvas");
    off.width = regionW;
    off.height = regionH;
    octx = off.getContext("2d");
  } catch {
    return;
  }
  if (!octx || typeof octx.createImageData !== "function") return;

  const img = octx.createImageData(regionW, regionH);
  const data = img.data;
  const base = palette.frostColor;
  const hi = palette.frostHighlight;
  const isLight = palette.isLight;
  const strength = (side === "right" ? 1 : 0.72) * calmScale;
  const maxWash = (isLight ? 0.24 : 0.21) * strength;
  const maxRim = (isLight ? 0.34 : 0.3) * strength;

  for (let py = 0; py < regionH; py++) {
    const ny = py / Math.max(regionH - 1, 1); // 0 顶边, 1 底边
    for (let px = 0; px < regionW; px++) {
      // 距离外侧边的距离
      const distEdge = side === "right" ? regionW - 1 - px : px;
      const edgeProx = clamp(1 - distEdge / regionW, 0, 1);

      // 右侧以右上角与右缘为主；左侧乖巧贴在左下圆角，不漫到「+」按钮正中
      const cornerBias =
        side === "right"
          ? 0.52 + 0.48 * Math.pow(1 - ny, 0.75)
          : Math.pow(ny, 1.35);

      // 丝绒磨砂多频噪声（云霜底 + 中等晶簇 + 细碎微霜粒）
      const gx = (side === "right" ? px + 113 : px) * 0.11;
      const gy = (side === "right" ? py + 47 : py + 19) * 0.11;
      const nCloud = valueNoise2d(gx, gy);
      const nCluster = valueNoise2d(gx * 2.9 + 19.3, gy * 2.9 + 7.1);
      const nGrain = valueNoise2d(gx * 7.2 + 53.7, gy * 7.2 + 29.4);
      const fbm = nCloud * 0.5 + nCluster * 0.32 + nGrain * 0.18;

      // 让边缘呈有机凝霜渐隐，不会出现生硬方块边界
      const falloff = Math.pow(edgeProx, side === "right" ? 1.95 : 2.15) * cornerBias;
      const organicMask = clamp(falloff * (0.42 + 0.78 * fbm), 0, 1);

      // 最外侧 8px 贴边凝霜结晶亮沿
      const rimProx = Math.pow(clamp(1 - distEdge / 8.5, 0, 1), 1.6) * cornerBias;
      const rim = rimProx * (0.48 + 0.52 * nCluster);

      // 细微高光霜晶闪点（高阈值微点，营造真冰霜闪粉质感）
      const glint = nGrain > 0.84 ? (nGrain - 0.84) * 2.2 * falloff : 0;

      const alpha = clamp(organicMask * maxWash + rim * maxRim + glint * 0.25 * strength, 0, 0.54);
      if (alpha <= 0.004) continue;

      const mixT = clamp(rim * 0.7 + glint * 0.9, 0, 1);
      const idx = (py * regionW + px) * 4;
      data[idx] = Math.round(base[0] + (hi[0] - base[0]) * mixT);
      data[idx + 1] = Math.round(base[1] + (hi[1] - base[1]) * mixT);
      data[idx + 2] = Math.round(base[2] + (hi[2] - base[2]) * mixT);
      data[idx + 3] = Math.round(alpha * 255);
    }
  }

  octx.putImageData(img, 0, 0);
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  const destX = side === "right" ? boxW - regionW : 0;
  ctx.drawImage(off, destX, 0, regionW, regionH);
  ctx.restore();
}

/**
 * 绘制一缕柔美弯曲的「窗花冰羽」（二次贝塞尔主脉 + 顺势前倾 24°–30° 的极细霜羽绒毛）：
 * 不再画直线交叉分枝，彻底告别「蜘蛛网」观感。
 */
function drawIceFernPlume(
  ctx: CanvasRenderingContext2D,
  x0: number,
  y0: number,
  cx: number,
  cy: number,
  x1: number,
  y1: number,
  barbScale: number,
  color: Rgb,
  highlight: Rgb,
  baseAlpha: number,
  rng: () => number,
): void {
  const segs = 14;
  ctx.save();
  ctx.lineCap = "round";

  // 1. 柔细渐隐主叶脉（从贴边向内逐步变细、淡化入雾）
  for (let i = 0; i < segs; i++) {
    const t0 = i / segs;
    const t1 = (i + 1) / segs;
    const p0 = quadPoint(x0, y0, cx, cy, x1, y1, t0);
    const p1 = quadPoint(x0, y0, cx, cy, x1, y1, t1);
    const fade = Math.pow(1 - t0, 1.35);
    ctx.beginPath();
    ctx.moveTo(p0[0], p0[1]);
    ctx.lineTo(p1[0], p1[1]);
    ctx.lineWidth = Math.max(0.25, 0.72 * (1 - t0 * 0.7));
    ctx.strokeStyle = rgba(mixRgb(color, highlight, (1 - t0) * 0.45), baseAlpha * fade);
    ctx.stroke();
  }

  // 2. 沿主脉顺势向前轻掠的羽状微霜须（窄角 24°–32°，顺滑贴合、绝不横叉成网）
  const featherCount = 11;
  for (let i = 1; i <= featherCount; i++) {
    const t = i / (featherCount + 1.2);
    const [px, py] = quadPoint(x0, y0, cx, cy, x1, y1, t);
    const [tx, ty] = quadTangent(x0, y0, cx, cy, x1, y1, t);
    const baseAngle = Math.atan2(ty, tx);
    // 羽毛轮廓：靠近中前段略舒展，首尾收拢
    const profile = Math.sin(t * Math.PI * 0.92);
    const len = barbScale * profile * (0.78 + rng() * 0.36);
    if (len < 1.4) continue;
    const fade = Math.pow(1 - t, 1.1) * 0.76;

    for (const sign of [-1, 1] as const) {
      const sweepAng = baseAngle + sign * (0.42 + rng() * 0.14);
      const midAng = baseAngle + sign * 0.24;
      const mx = px + Math.cos(midAng) * len * 0.56;
      const my = py + Math.sin(midAng) * len * 0.56;
      const ex = px + Math.cos(sweepAng) * len;
      const ey = py + Math.sin(sweepAng) * len;
      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.quadraticCurveTo(mx, my, ex, ey);
      ctx.lineWidth = Math.max(0.22, 0.44 * (1 - t * 0.55));
      ctx.strokeStyle = rgba(color, baseAlpha * fade * (0.75 + rng() * 0.25));
      ctx.stroke();
    }
  }
  ctx.restore();
}

function quadPoint(
  x0: number,
  y0: number,
  cx: number,
  cy: number,
  x1: number,
  y1: number,
  t: number,
): [number, number] {
  const mt = 1 - t;
  return [
    mt * mt * x0 + 2 * mt * t * cx + t * t * x1,
    mt * mt * y0 + 2 * mt * t * cy + t * t * y1,
  ];
}

function quadTangent(
  x0: number,
  y0: number,
  cx: number,
  cy: number,
  x1: number,
  y1: number,
  t: number,
): [number, number] {
  const mt = 1 - t;
  return [
    2 * mt * (cx - x0) + 2 * t * (x1 - cx),
    2 * mt * (cy - y0) + 2 * t * (y1 - cy),
  ];
}

/**
 * 在输入框内部边角绘制「丝绒磨砂凝霜 + 弯曲冰羽窗花」（右上与右缘为主，左下轻柔呼应）：
 * 仅在输入框尺寸、主题或完全访问状态变化时重绘一次，平时 0% CPU 占用。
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
  const hi = palette.frostHighlight;
  const rng = createSeededRng(20261204);
  const scale = clamp(calmScale, 0.5, 1.2);

  // 1. 丝绒磨砂凝霜底肌理（真实玻璃结霜雾面 + 贴边晶粒亮沿）
  paintVelvetHoarfrost(ctx, width, height, "right", palette, scale);
  paintVelvetHoarfrost(ctx, width, height, "left", palette, scale);

  // 2. 柔美非交叉弯曲冰羽（顺边角舒展，绝不成蜘蛛网）
  const plumeAlpha = (isLight ? 0.34 : 0.28) * scale;
  const reachX = Math.min(82, Math.max(46, width * 0.14));
  const h = height;

  // 右上角主冰羽（沿上缘向内柔弯）
  drawIceFernPlume(
    ctx,
    width - 2,
    2,
    width - reachX * 0.48,
    h * 0.12,
    width - reachX * 0.96,
    h * 0.28,
    Math.min(10.5, h * 0.22),
    color,
    hi,
    plumeAlpha,
    rng,
  );
  // 右缘中段次冰羽（顺右侧弧线优雅向下弯开，与主羽分离不交叉）
  drawIceFernPlume(
    ctx,
    width + 1,
    h * 0.34,
    width - reachX * 0.36,
    h * 0.52,
    width - reachX * 0.72,
    h * 0.84,
    Math.min(9.0, h * 0.19),
    color,
    hi,
    plumeAlpha * 0.84,
    rng,
  );
  // 顶边偏右一缕短小霜羽
  drawIceFernPlume(
    ctx,
    width - reachX * 0.34,
    -1,
    width - reachX * 0.56,
    h * 0.14,
    width - reachX * 0.86,
    h * 0.16,
    Math.min(6.5, h * 0.14),
    color,
    hi,
    plumeAlpha * 0.65,
    rng,
  );

  // 左下角一缕轻柔对角冰羽（紧贴左下弯角，不干扰左侧 + 按钮）
  const leftReach = Math.min(46, Math.max(28, width * 0.08));
  drawIceFernPlume(
    ctx,
    2,
    h - 1,
    leftReach * 0.45,
    h * 0.84,
    leftReach * 0.92,
    h * 0.64,
    Math.min(7.2, h * 0.16),
    color,
    hi,
    plumeAlpha * 0.74,
    rng,
  );

  // 3. 极细晶亮微霜闪粉（点缀在磨砂雾面最外侧，提升玻璃冰晶立体感）
  ctx.save();
  for (let i = 0; i < 42; i++) {
    const rightSide = i < 30;
    const spread = Math.pow(rng(), 2.1);
    const x = rightSide ? width - spread * (reachX * 1.15) : spread * (leftReach * 1.05);
    const y = rightSide ? rng() * h : h - rng() * h * 0.68;
    const a = (1 - spread) * (isLight ? 0.46 : 0.42) * (0.45 + rng() * 0.55) * scale;
    ctx.beginPath();
    ctx.arc(x, y, 0.35 + rng() * 0.55, 0, Math.PI * 2);
    ctx.fillStyle = rgba(i % 3 === 0 ? hi : color, a);
    ctx.fill();
  }
  ctx.restore();
}
