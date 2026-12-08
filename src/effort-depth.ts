/**
 * 思考强度的「深度」（docs/archive/mockups/design-chat-composer-mockup.html ②，2026-10-22）：Mesa 图标里的 M，中间那道 V
 * 随档位加深——low 几乎是平的，最高档就是图标原样；「默认」不知道 CLI 自己用哪档，画灰 M 不装作知道。
 * 滑块旁、模型芯片里用同一个小 M（EffortMark），档名照 CLI 原名不翻译。滑块下原有一句白话说这一档意味着什么，
 * 2026-10-30 用户嫌多余删掉（保持画面干净）。
 */

/** 明说不思考的档名：深度 0 */
const NO_THINK = new Set(["off", "none", "disabled", "minimal"]);

/**
 * 当前档的深度 0..1：value 在 levels（不含「默认」）里的位置，最后一档为 1；
 * 空串 / 认不出 = null（默认档，不知道深浅）
 */
export function effortDepth(value: string | null | undefined, levels: readonly string[]): number | null {
  const v = value?.trim() ?? "";
  if (!v) return null;
  if (NO_THINK.has(v.toLowerCase())) return 0;
  const scale = levels.filter((l) => l && !NO_THINK.has(l.toLowerCase()));
  const i = scale.indexOf(v);
  if (i < 0) return null;
  return (i + 1) / scale.length;
}

/** M 中间那道 V 的谷底 y（16×14 的画布里，顶 2、底 13）：深度 0 → 2.5，1 → 12 */
export function effortValleyY(depth: number): number {
  const d = Math.min(1, Math.max(0, depth));
  return Math.round((2.5 + d * 9.5) * 10) / 10;
}

/** 方案 B 随思考档位变色星尘滑块与输入框右沿微光的 5 档语义色调 */
export type EffortTone = "default" | "low" | "medium" | "high" | "extra";

/**
 * 把思考深度（0..1 | null）与原始档名映射为稳定色阶：
 * default（中性银灰）→ low（青绿）→ medium（星蓝）→ high（靛紫）→ extra（星尘紫粉）。
 */
export function effortTone(depth: number | null, value?: string | null): EffortTone {
  if (depth === null) return "default";
  const v = (value ?? "").trim().toLowerCase();
  if (v === "off" || v === "none" || v === "disabled" || v === "minimal" || v === "low") {
    return "low";
  }
  if (v === "medium") return "medium";
  if (v === "max" || v === "xhigh" || v === "extra" || v === "extra_high") return "extra";
  if (depth <= 0.35) return "low";
  if (depth <= 0.68) return "medium";
  if (depth < 0.95) return "high";
  return "extra";
}
