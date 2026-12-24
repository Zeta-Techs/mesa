/**
 * 「减少动态效果」（设置 → 外观，2026-12-24）：跟随系统 / 减少 / 完整。
 *
 * 样式里的动效一直按 `prefers-reduced-motion` 媒体查询关停；用户单独选了减少或完整时，
 * 在运行时把已加载样式表里的这个条件换成恒真 / 恒假，不必给每条规则再写一份选择器。
 * 脚本里的判断统一走 prefersReducedMotion()，不要再直接问 matchMedia。
 */
export const MOTION_PREFS = ["system", "reduce", "full"] as const;
export type MotionPref = (typeof MOTION_PREFS)[number];
export const MOTION_PREF_LABEL: Record<MotionPref, string> = {
  system: "跟随系统",
  reduce: "减少",
  full: "完整",
};

export function normalizeMotionPref(v: string | null | undefined): MotionPref {
  return MOTION_PREFS.find((m) => m === v) ?? "system";
}

const CONDITION = /\(\s*prefers-reduced-motion\s*(?::\s*(reduce|no-preference)\s*)?\)/gi;

/** 把媒体条件里的「减少动态效果」换成固定答案；其余条件原样保留 */
export function motionMediaText(original: string, pref: MotionPref): string {
  if (pref === "system") return original;
  return original.replace(CONDITION, (_all, value?: string) =>
    (value?.toLowerCase() !== "no-preference") === (pref === "reduce") ? "(min-width: 0px)" : "(max-width: 0px)",
  );
}

let current: MotionPref = "system";
/** 改过的规则 → 原来的条件，选回「跟随系统」时逐条还原 */
const originals = new Map<CSSMediaRule, string>();
let doneSheets = new WeakSet<CSSStyleSheet>();
let observer: MutationObserver | null = null;

function rewriteRules(rules: CSSRuleList): void {
  for (const rule of Array.from(rules)) {
    const media = (rule as CSSMediaRule).media as MediaList | undefined;
    if (media && /prefers-reduced-motion/i.test(originals.get(rule as CSSMediaRule) ?? media.mediaText)) {
      const original = originals.get(rule as CSSMediaRule) ?? media.mediaText;
      originals.set(rule as CSSMediaRule, original);
      media.mediaText = motionMediaText(original, current);
    }
    const nested = (rule as CSSGroupingRule).cssRules as CSSRuleList | undefined;
    if (nested?.length) rewriteRules(nested);
  }
}

function rewriteNewSheets(): void {
  for (const sheet of Array.from(document.styleSheets)) {
    if (doneSheets.has(sheet)) continue;
    try {
      rewriteRules(sheet.cssRules);
      doneSheets.add(sheet);
    } catch {
      // 还没加载完或跨源的样式表读不到规则：加载完成时 load 事件会再来一次
    }
  }
}

/** 按设置生效；主窗口、文件查看窗、桌宠各自调用。重复调用无副作用 */
export function applyMotionPref(value: string | null | undefined): void {
  const next = normalizeMotionPref(value);
  if (next === current) return;
  current = next;
  if (next === "system") {
    observer?.disconnect();
    observer = null;
    document.removeEventListener("load", rewriteNewSheets, true);
    for (const [rule, text] of originals) rule.media.mediaText = text;
    originals.clear();
    doneSheets = new WeakSet();
    return;
  }
  doneSheets = new WeakSet();
  rewriteNewSheets();
  if (observer) return;
  // 按需加载的界面会带来新样式表（<link> 载入，开发窗口是 <style> 热替换）
  observer = new MutationObserver(rewriteNewSheets);
  observer.observe(document.head, { childList: true, subtree: true });
  document.addEventListener("load", rewriteNewSheets, true);
}

/** 脚本驱动的动画（换位滑动、平滑滚动、宠物动作）该不该省掉 */
export function prefersReducedMotion(): boolean {
  if (current !== "system") return current === "reduce";
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}
