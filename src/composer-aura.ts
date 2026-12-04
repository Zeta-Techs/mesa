/**
 * Mesa 输入框特效——「打字随行光学刻度尺（方案 A）」+「用量悬停仪表」+「1.8s 沿框完全访问扫光」：
 * - 平时（输入框为空且未悬停圆环）：界面 100% 素净，零静态小点、零常驻游标、零视觉噪音；
 * - 输入文字时：顶沿 64 格光学刻度仅在文字对应长度内由左向右平滑生长（前方留白不画暗格），删字回缩、清空隐退；
 * - 悬停底部「上下文 / 订阅额度 / 钱包余额」圆环：展开整条 64 格刻度尺并按真实占比点亮 + 浮出一行精简读数，点一下再展开详情卡；
 * - 关掉常驻特效后：打字不显示随行刻度，悬停圆环仍可在输入框上方干净呼出刻度尺与读数；
 * - 切到「完全访问」：沿输入框圆角外圈从容扫过一圈 1.8 秒警示微光即收尾。
 */

/** 光学刻度尺总格数（8 格一大格 + 末格收尾，呈对称科研标尺节奏） */
export const VERNIER_TICK_COUNT = 64;

/** 每隔多少格出现一根主刻度线 */
export const VERNIER_MAJOR_STEP = 8;

/** 切到「完全访问」沿框单圈扫光的持续时长（毫秒，与 App.css 动画完全同步） */
export const FULL_ACCESS_SURGE_MS = 1800;

export type ComposerMeterKind = "context" | "plan" | "wallet";

export type ComposerMeterTone = "normal" | "ok" | "warn" | "danger";

export interface ComposerMeterPreview {
  /** 数据来源：上下文 / 订阅额度 / 网关钱包 */
  kind: ComposerMeterKind;
  /** 0–100 刻度点亮占比（上下文 = 已用比例，订阅/钱包 = 剩余比例；窗口未知时为 null） */
  pct: number | null;
  /** 读数主标题，如 "上下文已用 64%" / "5h 额度剩余 52%" / "Zeta 余额 ¥50.00" */
  title: string;
  /** 补充读数，如 "128K / 200K" / "7d 剩 36% · 16:30 重置" / "累计已用 ¥450.00" */
  detail: string;
  /** 语义分档：normal=主题强调色，ok=语义绿，warn=警示黄，danger=危急红 */
  tone: ComposerMeterTone;
  /** 右侧轻提示，默认「点击查看详情」 */
  hint?: string;
}

/** 固定长度索引数组，供组件零分配渲染 64 根刻度线 */
export const VERNIER_INDICES: readonly number[] = Array.from(
  { length: VERNIER_TICK_COUNT },
  (_, i) => i,
);

/** 判断第 index 根刻度是否为主刻度（首尾对称 + 每 8 格一根） */
export function isVernierMajorTick(
  index: number,
  total: number = VERNIER_TICK_COUNT,
): boolean {
  if (index < 0 || index >= total) return false;
  return index % VERNIER_MAJOR_STEP === 0 || index === total - 1;
}

/** 将百分比钳位并取整为 0–100，无效或缺失返回 null */
export function meterDisplayPercent(pct: number | null | undefined): number | null {
  if (pct == null || !Number.isFinite(pct)) return null;
  return Math.min(100, Math.max(0, Math.round(pct)));
}

/** 计算给定占比（0–100）应点亮多少根刻度：>0 至少亮 1 格，0 或无效全暗 */
export function vernierLitCount(
  pct: number | null | undefined,
  total: number = VERNIER_TICK_COUNT,
): number {
  if (pct == null || !Number.isFinite(pct) || pct <= 0 || total <= 0) return 0;
  const clamped = Math.min(100, pct);
  return Math.max(1, Math.min(total, Math.round((clamped / 100) * total)));
}

/** 按语义分档映射当前主题 CSS 令牌（全套 14 主题与自定义配色自动适配，不使用硬编码琥珀色） */
export function meterToneColorVar(tone: ComposerMeterTone): string {
  switch (tone) {
    case "danger":
      return "var(--color-err-text)";
    case "warn":
      return "var(--color-caution-text)";
    case "ok":
      return "var(--color-ok-text)";
    case "normal":
    default:
      return "var(--color-cta)";
  }
}

/** 估算输入文本的视觉宽度单位（全角/中文=1.0，ASCII/半角=0.52，换行=12），用于让刻度跟随文字真实视觉长度生长 */
export function typingVisualUnits(text: string): number {
  if (!text || text.trim().length === 0) return 0;
  let units = 0;
  for (const ch of text) {
    if (ch === "\n") {
      units += 12;
    } else if ((ch.codePointAt(0) ?? 0) > 0x2e7f) {
      units += 1;
    } else {
      units += 0.52;
    }
  }
  return units;
}

/**
 * 将输入框当前文字长度平滑映射为 0–100 刻度占比：
 * - 空内容或纯空白返回 0（平时完全隐形、零视觉噪音）；
 * - 首行（约 0–36 个汉字 / ~69 个英文字符）线性贴合文字视觉长度生长到 84%；
 * - 多行长文本柔和渐近至 100%，既有打字呼吸感又不会过早顶死。
 */
export function typingVernierPercent(text: string): number {
  const units = typingVisualUnits(text);
  if (units <= 0) return 0;
  if (units <= 36) {
    return Math.min(84, (units / 36) * 84);
  }
  const tail = 16 * (1 - Math.exp(-(units - 36) / 60));
  return Math.min(100, 84 + tail);
}
