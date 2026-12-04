/**
 * Mesa 输入框极简特效——「山岚轻雾与微星尘」（ComposerAura）纯逻辑与绘制引擎：
 * - 完全去除琥珀强调色，取各主题自身的中性灰白/雾灰基调（--color-l1 / --color-l3），深浅十四套与自定义配色天然百搭；
 * - 画面语言为一眼可辨的自然极简意象：上沿双层缓缓流动的山岚轻雾脊 + 向上飘散并微微闪烁的细碎星点与微芒星屑；
 * - 停靠在输入框上方的待发队列自动并入飘散微星场，与输入框浑然一体；
 * - 切到「完全访问」时，轻雾脊与星尘短暂掠过 2.4 秒的克制警示光浪，随后平静退回素色雾光，与权限文字同频呼应。
 */

export type Rgb = readonly [number, number, number];

export interface AuraThemeColors {
  isLight: boolean;
  /** 当前主题最清晰中性前景（--color-l1） */
  ink: Rgb;
  /** 当前主题柔和雾灰（--color-l3） */
  mist: Rgb;
  /** 完全访问提醒色基色（--color-caution-text / --color-warn-text） */
  caution: Rgb;
  /** 警示深色参考（--color-err-text） */
  err: Rgb;
}

export interface AuraPalette {
  isLight: boolean;
  /** 主雾脊亮缘细线 */
  crestCore: Rgb;
  /** 主轻雾中段柔光 */
  crestMid: Rgb;
  /** 外层漫射山岚薄雾 */
  mistGlow: Rgb;
  /** 细碎微星点 */
  starColor: Rgb;
  /** 稀疏十字微芒星屑 */
  glintColor: Rgb;
  /** 当前完全访问涌动强度（0..1） */
  surge: number;
  /** 中心向两侧荡开的提醒光浪进度（0..1） */
  sweep: number;
}

export type AuraParticleKind = "star" | "glint";

export interface AuraParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  /** 星点半径，或十字星芒臂长基数 */
  size: number;
  age: number;
  maxAge: number;
  phase: number;
  twinkleSpeed: number;
  swayAmp: number;
  swayFreq: number;
  kind: AuraParticleKind;
  /** 完全访问提醒期荡起的警示微星 */
  burst: boolean;
}

export interface AuraCanvasMetrics {
  /** 输入框本身宽度（不含左右溢出留白） */
  boxWidth: number;
  /** 停靠在输入框上方的排队列表/引用区高度（无则为 0） */
  aboveHeight: number;
  /** 画布水平单侧溢出留白（让边缘微星自然飘出框外少许） */
  bleedX: number;
  /** 最高卡片上方再向上飘散的空气高度 */
  headroom: number;
  /** 向下贴合输入框顶部圆角肩部的重叠高度 */
  belowOverlap: number;
  /** 顶部圆角半径（与 Tailwind rounded-xl = 12px 对齐） */
  cornerRadius: number;
  /** 画布总宽 */
  canvasWidth: number;
  /** 画布总高 */
  canvasHeight: number;
  /** 输入框顶边在画布内的 y 坐标 */
  horizonY: number;
}

/** 与 ChatComposer / App.css ccode-tone-flash 保持完全一致的完全访问提醒时长 */
export const FULL_ACCESS_SURGE_MS = 2400;
export const AURA_BLEED_X = 20;
export const AURA_HEADROOM = 80;
export const AURA_BELOW_OVERLAP = 14;
export const AURA_CORNER_RADIUS = 12;

export const DEFAULT_DARK_INK: Rgb = [233, 236, 242];
export const DEFAULT_DARK_MIST: Rgb = [154, 164, 178];
export const DEFAULT_LIGHT_INK: Rgb = [32, 41, 56];
export const DEFAULT_LIGHT_MIST: Rgb = [116, 129, 148];
export const DEFAULT_DARK_CAUTION: Rgb = [212, 167, 89];
export const DEFAULT_LIGHT_CAUTION: Rgb = [166, 108, 12];
export const DEFAULT_DARK_ERR: Rgb = [240, 112, 112];
export const DEFAULT_LIGHT_ERR: Rgb = [184, 58, 72];

const PURE_WHITE: Rgb = [255, 255, 255];
const COOL_PEARL: Rgb = [228, 236, 248];
const LIGHT_MIST_SLATE: Rgb = [126, 144, 168];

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

/** 计算画布尺寸与输入框顶边基线：有待发队列时自动向上延伸，完整覆盖队列并留出上方飘散空间 */
export function computeAuraMetrics(
  boxWidth: number,
  aboveHeight: number,
): AuraCanvasMetrics {
  const safeWidth = Math.max(0, Math.round(boxWidth));
  const safeAbove = Math.max(0, Math.round(aboveHeight));
  const horizonY = AURA_HEADROOM + safeAbove;
  return {
    boxWidth: safeWidth,
    aboveHeight: safeAbove,
    bleedX: AURA_BLEED_X,
    headroom: AURA_HEADROOM,
    belowOverlap: AURA_BELOW_OVERLAP,
    cornerRadius: AURA_CORNER_RADIUS,
    canvasWidth: safeWidth + AURA_BLEED_X * 2,
    canvasHeight: horizonY + AURA_BELOW_OVERLAP,
    horizonY,
  };
}

/**
 * 完全访问提醒光浪包络（0..FULL_ACCESS_SURGE_MS）：
 * 0–240ms 快速点亮，240–950ms 轻柔驻留，950–2400ms 平滑退回素色雾光。
 */
export function fullAccessSurgeEnvelope(elapsedMs: number | null): {
  surge: number;
  sweep: number;
} {
  if (elapsedMs === null || elapsedMs < 0 || elapsedMs >= FULL_ACCESS_SURGE_MS) {
    return { surge: 0, sweep: 0 };
  }
  const sweep = clamp(elapsedMs / 920, 0, 1);
  if (elapsedMs < 240) {
    const t = elapsedMs / 240;
    const ease = 1 - Math.pow(1 - t, 3);
    return { surge: ease, sweep };
  }
  if (elapsedMs < 950) {
    const t = (elapsedMs - 240) / 710;
    return { surge: 1 - 0.14 * t, sweep };
  }
  const t = (elapsedMs - 950) / (FULL_ACCESS_SURGE_MS - 950);
  const ease = 1 - Math.pow(1 - t, 2.4);
  return { surge: 0.86 * (1 - ease), sweep };
}

/**
 * 根据当前主题的中性前景/雾灰派生「山岚轻雾与微星尘」调色板：
 * - 深色模式：清透银白夜雾与微星（随主题底色自然带一缕极微的同色相冷暖，不引入杂色）；
 * - 浅色模式：清雅淡灰蓝/浅石青晨雾与微尘（在白卡与浅画布上干净清透、绝不发脏）；
 * - 完全访问涌动：短暂染上一缕克制的警示微霞色（caution × err 调和），2.4 秒后平静退回素雾。
 */
export function deriveMesaAuraPalette(
  theme: AuraThemeColors,
  elapsedSurgeMs: number | null,
): AuraPalette {
  const { surge, sweep } = fullAccessSurgeEnvelope(elapsedSurgeMs);
  const cautionWave = theme.isLight
    ? mixRgb(theme.caution, theme.err, 0.56)
    : mixRgb(theme.caution, theme.err, 0.48);

  if (theme.isLight) {
    // 浅色底取主题 mist 与极轻的清雾石青调和，清透雅致
    const baseCore = mixRgb(theme.mist, LIGHT_MIST_SLATE, 0.35);
    const baseMid = mixRgb(baseCore, PURE_WHITE, 0.24);
    const baseGlow = mixRgb(baseCore, COOL_PEARL, 0.32);
    const baseStar = mixRgb(theme.mist, theme.ink, 0.18);
    const baseGlint = mixRgb(theme.mist, LIGHT_MIST_SLATE, 0.42);
    return {
      isLight: true,
      crestCore: mixRgb(baseCore, cautionWave, surge * 0.78),
      crestMid: mixRgb(baseMid, cautionWave, surge * 0.68),
      mistGlow: mixRgb(baseGlow, cautionWave, surge * 0.7),
      starColor: mixRgb(baseStar, cautionWave, surge * 0.72),
      glintColor: mixRgb(baseGlint, cautionWave, surge * 0.78),
      surge,
      sweep,
    };
  }

  // 深色底取主题 ink 向月白微提，呈现澄澈银雾与星点
  const baseCore = mixRgb(theme.ink, PURE_WHITE, 0.52);
  const baseMid = mixRgb(theme.ink, theme.mist, 0.32);
  const baseGlow = mixRgb(theme.mist, COOL_PEARL, 0.42);
  const baseStar = mixRgb(theme.ink, PURE_WHITE, 0.68);
  const baseGlint = mixRgb(theme.ink, PURE_WHITE, 0.82);
  const surgeCore = mixRgb(cautionWave, PURE_WHITE, 0.38);
  return {
    isLight: false,
    crestCore: mixRgb(baseCore, surgeCore, surge * 0.8),
    crestMid: mixRgb(baseMid, cautionWave, surge * 0.76),
    mistGlow: mixRgb(baseGlow, cautionWave, surge * 0.78),
    starColor: mixRgb(baseStar, surgeCore, surge * 0.72),
    glintColor: mixRgb(baseGlint, surgeCore, surge * 0.78),
    surge,
    sweep,
  };
}

/** 输入框顶边随圆角自然下弯的贴边基准线（x 为相对输入框左缘 0..boxWidth） */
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

/** 靠近左右圆角时平滑衰减雾脊高度，让轻雾自然贴合圆角肩部而不刺出框外 */
export function horizonEdgeEnvelope(
  localX: number,
  boxWidth: number,
  cornerRadius: number,
): number {
  const margin = Math.max(cornerRadius * 2.2, 26);
  if (boxWidth <= margin * 2) return 1;
  const edgeDist = Math.min(localX, boxWidth - localX);
  const t = clamp(edgeDist / margin, 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * 采样双层山岚轻雾轮廓高度（返回值 ≥ 0，表示向顶边上方轻柔起伏的像素高度）。
 * 使用低频柔缓的流动叠加波，呈现轻纱雾带徐徐飘过的呼吸感，不尖锐不躁动。
 */
export function sampleMistRidgeHeight(
  localX: number,
  boxWidth: number,
  timeSec: number,
  layer: "primary" | "veil",
  surge: number,
  sweep: number,
  calmScale: number,
): number {
  const env = horizonEdgeEnvelope(localX, boxWidth, AURA_CORNER_RADIUS);
  if (env <= 0.001) return 0;

  const u = localX / Math.max(boxWidth, 1);
  const dir = layer === "primary" ? 1 : -0.64;
  const t = timeSec * dir;

  // 三重柔缓雾波：长波如山岚缓流，细波如雾缘轻颤
  const w1 = Math.sin(localX * 0.016 + t * 0.58);
  const w2 = Math.sin(localX * 0.039 - t * 0.88 + 1.3);
  const w3 = Math.sin(localX * 0.088 + t * 1.24 + 2.6);
  const mist = w1 * 0.54 + w2 * 0.32 + w3 * 0.14;
  const norm = (mist + 1) * 0.5;

  // 完全访问时由中心向两侧荡开的提醒轻浪
  let sweepBoost = 0;
  if (surge > 0.001) {
    const distFromCenter = Math.abs(u - 0.5) * 2;
    const waveFront = Math.exp(-Math.pow((distFromCenter - sweep * 1.12) * 4.0, 2));
    sweepBoost = surge * (0.36 + waveFront * 0.64);
  }

  const baseMin = layer === "primary" ? 1.6 : 2.6;
  const baseAmp = layer === "primary" ? 4.2 : 5.4;
  const height = (baseMin + norm * baseAmp) * calmScale * (1 + sweepBoost);
  return height * env;
}

/** 计算给定宽度与上方覆盖高度下的星尘目标数（排队展开时适度补密，观感均匀） */
export function targetParticleCount(boxWidth: number, aboveHeight: number): number {
  const widthBase = clamp(Math.round(boxWidth / 17), 24, 50);
  const queueExtra = aboveHeight > 0 ? clamp(Math.round(aboveHeight / 10), 6, 22) : 0;
  return widthBase + queueExtra;
}

function createParticle(
  metrics: AuraCanvasMetrics,
  rng: () => number,
  seedProgress: number,
  burst: boolean,
): AuraParticle {
  const sky = metrics.horizonY;
  const pad = Math.min(AURA_CORNER_RADIUS * 0.6, metrics.boxWidth * 0.08);
  const span = Math.max(10, metrics.boxWidth - pad * 2);
  const x = metrics.bleedX + pad + rng() * span;
  // 86% 细碎圆星点 + 14% 极轻十字微芒星屑（克制点缀，清雅不花）
  const isGlint = burst ? rng() < 0.24 : rng() < 0.14;
  const heightFactor = sky / AURA_HEADROOM;
  const baseMaxAge = (burst ? 1.9 + rng() * 1.4 : 4.8 + rng() * 4.6) * Math.sqrt(heightFactor);
  const vy = -(burst ? 32 + rng() * 30 : 9.5 + rng() * 13.5) * (0.86 + 0.14 * heightFactor);
  const age = seedProgress * baseMaxAge;
  const y = metrics.horizonY - 2 + vy * age * 0.88;

  return {
    x,
    y: clamp(y, 4, metrics.horizonY),
    vx: (rng() - 0.5) * (burst ? 12 : 5.2),
    vy,
    size: isGlint
      ? (burst ? 2.4 + rng() * 1.1 : 1.9 + rng() * 1.0)
      : (burst ? 0.95 + rng() * 1.0 : 0.62 + rng() * 1.05),
    age,
    maxAge: baseMaxAge,
    phase: rng() * Math.PI * 2,
    twinkleSpeed: 1.2 + rng() * 2.0,
    swayAmp: burst ? 4.5 + rng() * 6 : 2.8 + rng() * 5.2,
    swayFreq: 0.48 + rng() * 0.9,
    kind: isGlint ? "glint" : "star",
    burst,
  };
}

/** 初始化预分布微星尘：挂载即刻呈现静谧飘散态 */
export function createInitialParticles(
  metrics: AuraCanvasMetrics,
  rng: () => number = Math.random,
): AuraParticle[] {
  const count = targetParticleCount(metrics.boxWidth, metrics.aboveHeight);
  const list: AuraParticle[] = [];
  for (let i = 0; i < count; i++) {
    list.push(createParticle(metrics, rng, rng(), false));
  }
  return list;
}

/** 切到完全访问时，沿雾脊轻扬一批克制的警示微星 */
export function spawnFullAccessBurst(
  metrics: AuraCanvasMetrics,
  rng: () => number = Math.random,
  count = 12,
): AuraParticle[] {
  const burst: AuraParticle[] = [];
  for (let i = 0; i < count; i++) {
    burst.push(createParticle(metrics, rng, rng() * 0.08, true));
  }
  return burst;
}

/** 推进一步星尘粒子系统（原地更新，零每帧大数组分配） */
export function stepParticles(
  particles: AuraParticle[],
  metrics: AuraCanvasMetrics,
  dtSec: number,
  calmScale: number,
  rng: () => number = Math.random,
): void {
  const dt = clamp(dtSec, 0, 0.05);
  const target = targetParticleCount(metrics.boxWidth, metrics.aboveHeight);
  const minX = 2;
  const maxX = Math.max(4, metrics.canvasWidth - 2);

  let ambientCount = 0;
  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    p.age += dt;
    const life = p.age / p.maxAge;
    const drag = p.burst ? 1 - life * 0.44 : 1 - life * 0.2;
    const speedScale = p.burst ? 1 : 0.72 + 0.28 * calmScale;
    p.y += p.vy * drag * speedScale * dt;
    p.x += (p.vx + Math.sin(p.age * p.swayFreq + p.phase) * p.swayAmp) * dt;

    const expired = p.age >= p.maxAge || p.y < 2 || p.x < minX - 10 || p.x > maxX + 10;
    if (expired) {
      if (p.burst) {
        particles.splice(i, 1);
      } else if (ambientCount < target) {
        particles[i] = createParticle(metrics, rng, 0, false);
        ambientCount += 1;
      } else {
        particles.splice(i, 1);
      }
    } else if (!p.burst) {
      ambientCount += 1;
    }
  }

  while (ambientCount < target) {
    particles.push(createParticle(metrics, rng, rng() * 0.85, false));
    ambientCount += 1;
  }
}

/** 单颗星尘生命周期与上下边界双重柔化透明度 */
export function particleAlpha(p: AuraParticle, metrics: AuraCanvasMetrics): number {
  const life = clamp(p.age / p.maxAge, 0, 1);
  const fadeIn = clamp(life / 0.16, 0, 1);
  const fadeOut = life < 0.56 ? 1 : 1 - Math.pow((life - 0.56) / 0.44, 1.65);
  const bottomFade = clamp((metrics.horizonY - p.y + 4) / 12, 0, 1);
  const topFade = clamp(p.y / 28, 0, 1);
  const twinkle = 0.62 + 0.38 * Math.sin(p.age * p.twinkleSpeed + p.phase);
  const base = p.burst ? 0.88 : p.kind === "glint" ? 0.72 : 0.76;
  return clamp(base * fadeIn * fadeOut * bottomFade * topFade * twinkle, 0, 1);
}

/** 绘制完整一帧「山岚轻雾与微星尘」 */
export function renderMesaAuraFrame(
  ctx: CanvasRenderingContext2D,
  metrics: AuraCanvasMetrics,
  particles: readonly AuraParticle[],
  palette: AuraPalette,
  timeSec: number,
  calmScale: number,
): void {
  const { boxWidth, bleedX, horizonY, canvasWidth, canvasHeight, cornerRadius } = metrics;
  ctx.clearRect(0, 0, canvasWidth, canvasHeight);
  if (boxWidth < 32) return;

  const isLight = palette.isLight;
  const surge = palette.surge;
  const sweep = palette.sweep;
  const step = Math.max(3, Math.min(6, Math.round(boxWidth / 140)));

  // 1. 贴边柔和山岚薄雾漫射层（向外徐徐化开）
  const haloHeight = (isLight ? 16 : 22) + surge * 9;
  const haloGrad = ctx.createLinearGradient(0, horizonY - haloHeight, 0, horizonY + 2);
  haloGrad.addColorStop(0, rgba(palette.mistGlow, 0));
  haloGrad.addColorStop(
    0.55,
    rgba(palette.mistGlow, (isLight ? 0.06 : 0.09) * calmScale + surge * 0.1),
  );
  haloGrad.addColorStop(
    1,
    rgba(palette.crestMid, (isLight ? 0.16 : 0.18) * calmScale + surge * 0.16),
  );

  ctx.save();
  ctx.beginPath();
  for (let lx = 0; lx <= boxWidth; lx += step) {
    const x = bleedX + lx;
    const baseY = horizonY + boxTopContourOffset(lx, boxWidth, cornerRadius);
    const env = horizonEdgeEnvelope(lx, boxWidth, cornerRadius);
    const y = baseY - haloHeight * (0.45 + 0.55 * env);
    if (lx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  for (let lx = boxWidth; lx >= 0; lx -= step) {
    const x = bleedX + lx;
    const baseY = horizonY + boxTopContourOffset(lx, boxWidth, cornerRadius);
    ctx.lineTo(x, baseY);
  }
  ctx.closePath();
  ctx.fillStyle = haloGrad;
  ctx.fill();
  ctx.restore();

  // 2. 远层轻纱雾带（反相慢流，营造山岚纵深）
  drawMistBand(ctx, metrics, palette, timeSec, "veil", calmScale, step);

  // 3. 近层清透雾脊（柔和半透明填充 + 纤细月白/雾灰轮廓线）
  drawMistBand(ctx, metrics, palette, timeSec, "primary", calmScale, step);

  // 4. 完全访问涌动期：沿雾脊掠过的一道克制警示光弧
  if (surge > 0.02) {
    ctx.save();
    ctx.beginPath();
    for (let lx = 0; lx <= boxWidth; lx += step) {
      const x = bleedX + lx;
      const baseY = horizonY + boxTopContourOffset(lx, boxWidth, cornerRadius);
      const h = sampleMistRidgeHeight(lx, boxWidth, timeSec, "primary", surge, sweep, calmScale);
      const y = baseY - h;
      if (lx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = rgba(palette.crestCore, (isLight ? 0.5 : 0.72) * surge);
    ctx.lineWidth = isLight ? 1.35 : 1.5;
    ctx.lineCap = "round";
    ctx.stroke();
    ctx.restore();
  }

  // 5. 飘散微星点与稀疏十字星芒（轻拂过整个待发队列与上方空气）
  for (let i = 0; i < particles.length; i++) {
    const p = particles[i];
    const alpha = particleAlpha(p, metrics) * (p.burst ? 0.96 : isLight ? 0.82 : 0.9);
    if (alpha <= 0.01) continue;

    if (p.kind === "glint") {
      const arm = p.size;
      const color = p.burst ? palette.crestCore : palette.glintColor;
      ctx.save();
      ctx.strokeStyle = rgba(color, alpha * (isLight ? 0.62 : 0.78));
      ctx.lineWidth = isLight ? 0.7 : 0.75;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(p.x - arm, p.y);
      ctx.lineTo(p.x + arm, p.y);
      ctx.moveTo(p.x, p.y - arm);
      ctx.lineTo(p.x, p.y + arm);
      ctx.stroke();
      // 星芒中心一点柔核
      ctx.beginPath();
      ctx.arc(p.x, p.y, Math.max(0.65, arm * 0.28), 0, Math.PI * 2);
      ctx.fillStyle = rgba(color, alpha * (isLight ? 0.75 : 0.92));
      ctx.fill();
      ctx.restore();
    } else {
      const r = p.size;
      const color = p.burst ? palette.crestCore : palette.starColor;
      if (!isLight && r > 0.95) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, r * 2.1, 0, Math.PI * 2);
        ctx.fillStyle = rgba(palette.mistGlow, alpha * 0.2);
        ctx.fill();
      }
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fillStyle = rgba(color, alpha * (isLight ? 0.72 : 0.92));
      ctx.fill();
    }
  }
}

function drawMistBand(
  ctx: CanvasRenderingContext2D,
  metrics: AuraCanvasMetrics,
  palette: AuraPalette,
  timeSec: number,
  layer: "primary" | "veil",
  calmScale: number,
  step: number,
): void {
  const { boxWidth, bleedX, horizonY, cornerRadius } = metrics;
  const isLight = palette.isLight;
  const surge = palette.surge;
  const sweep = palette.sweep;
  const isPrimary = layer === "primary";

  ctx.save();
  ctx.beginPath();
  const topPoints: Array<[number, number]> = [];
  for (let lx = 0; lx <= boxWidth; lx += step) {
    const x = bleedX + lx;
    const baseY = horizonY + boxTopContourOffset(lx, boxWidth, cornerRadius);
    const h = sampleMistRidgeHeight(lx, boxWidth, timeSec, layer, surge, sweep, calmScale);
    const y = baseY - h;
    topPoints.push([x, y]);
    if (lx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  if (topPoints.length === 0 || topPoints[topPoints.length - 1][0] < bleedX + boxWidth) {
    const baseY = horizonY + boxTopContourOffset(boxWidth, boxWidth, cornerRadius);
    topPoints.push([bleedX + boxWidth, baseY]);
    ctx.lineTo(bleedX + boxWidth, baseY);
  }
  for (let lx = boxWidth; lx >= 0; lx -= step) {
    const x = bleedX + lx;
    const baseY = horizonY + boxTopContourOffset(lx, boxWidth, cornerRadius);
    ctx.lineTo(x, baseY + 0.5);
  }
  ctx.closePath();

  const peakH = (isPrimary ? 7.5 : 10) + surge * 4.5;
  const fillGrad = ctx.createLinearGradient(0, horizonY - peakH, 0, horizonY + 1);
  if (isPrimary) {
    fillGrad.addColorStop(
      0,
      rgba(palette.crestCore, (isLight ? 0.26 : 0.4) * calmScale + surge * 0.22),
    );
    fillGrad.addColorStop(
      0.55,
      rgba(palette.crestMid, (isLight ? 0.16 : 0.22) * calmScale + surge * 0.14),
    );
    fillGrad.addColorStop(
      1,
      rgba(palette.mistGlow, (isLight ? 0.06 : 0.08) * calmScale + surge * 0.08),
    );
  } else {
    fillGrad.addColorStop(
      0,
      rgba(palette.mistGlow, (isLight ? 0.13 : 0.17) * calmScale + surge * 0.12),
    );
    fillGrad.addColorStop(1, rgba(palette.mistGlow, 0.015));
  }
  ctx.fillStyle = fillGrad;
  ctx.fill();

  // 雾缘柔细亮线（两端融入圆角淡出）
  ctx.beginPath();
  for (let i = 0; i < topPoints.length; i++) {
    const [x, y] = topPoints[i];
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  const strokeGrad = ctx.createLinearGradient(bleedX, 0, bleedX + boxWidth, 0);
  const midA = isPrimary
    ? (isLight ? 0.44 : 0.72) * calmScale + surge * 0.16
    : (isLight ? 0.18 : 0.26) * calmScale + surge * 0.12;
  strokeGrad.addColorStop(0, rgba(palette.crestCore, 0));
  strokeGrad.addColorStop(0.06, rgba(palette.crestCore, midA * 0.7));
  strokeGrad.addColorStop(0.5, rgba(palette.crestCore, midA));
  strokeGrad.addColorStop(0.94, rgba(palette.crestCore, midA * 0.7));
  strokeGrad.addColorStop(1, rgba(palette.crestCore, 0));
  ctx.strokeStyle = strokeGrad;
  ctx.lineWidth = isPrimary ? (isLight ? 0.95 : 1.05) : 0.7;
  ctx.stroke();
  ctx.restore();
}
