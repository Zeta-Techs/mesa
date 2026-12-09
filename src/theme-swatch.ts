/** 设置页 / 顶栏 / 命令面板的主题色卡预览色：左栏 / 画布 / 强调 / 标题字。
 *  与 src/App.css 的 @theme 与行首 `[data-theme]` 块保持 1:1 一致（由 tests/theme-swatch.test.ts 逐字段对账），
 *  避免把 256 KB 原始 App.css?raw 打进前端 JS 包，也禁止临时改 :root 的 data-theme 逼整页回流。 */

export type ThemeSwatch = {
  rail: string;
  canvas: string;
  accent: string;
  ink: string;
};

export const EMPTY_THEME_SWATCH: ThemeSwatch = {
  rail: "transparent",
  canvas: "transparent",
  accent: "transparent",
  ink: "inherit",
};

export const PRESET_THEME_SWATCHES: Record<string, ThemeSwatch> = {
  midnight: { rail: "#070709", canvas: "#0e0f12", accent: "#f49ac8", ink: "#e0e2e8" },
  terracotta: { rail: "#0c0c0b", canvas: "#151514", accent: "#d9825f", ink: "#e6e4e0" },
  ayu: { rail: "#0a0a09", canvas: "#141413", accent: "#efb238", ink: "#e6e4df" },
  mocha: { rail: "#0b0b0f", canvas: "#131318", accent: "#c6a0f6", ink: "#e4e6ef" },
  neutral: { rail: "#0a0b0d", canvas: "#111215", accent: "#5b93d1", ink: "#e3e5ea" },
  dracula: { rail: "#0a0b10", canvas: "#121319", accent: "#f06eb8", ink: "#e3e6f0" },
  shadcn: { rail: "#090b0f", canvas: "#111319", accent: "#f25555", ink: "#e3e7ee" },
  "midnight-light": { rail: "#e7e7e7", canvas: "#f0f0f0", accent: "#b33672", ink: "#202022" },
  "terracotta-light": { rail: "#ebe6e0", canvas: "#f3efe9", accent: "#a44d31", ink: "#26211d" },
  "ayu-light": { rail: "#ece8e1", canvas: "#f4f0e8", accent: "#d98e14", ink: "#2a231b" },
  "mocha-light": { rail: "#e7e6ed", canvas: "#f1f0f5", accent: "#7c34dd", ink: "#2a2934" },
  "neutral-light": { rail: "#e7e9ee", canvas: "#f0f2f5", accent: "#2e5d91", ink: "#1e2229" },
  "dracula-light": { rail: "#e9e5f1", canvas: "#f2eff7", accent: "#c0265e", ink: "#252031" },
  "shadcn-light": { rail: "#e4e9f1", canvas: "#eef1f6", accent: "#c62424", ink: "#1b2230" },
};

export function themeSwatchFor(
  id: string,
  colors: Record<string, ThemeSwatch> = PRESET_THEME_SWATCHES,
): ThemeSwatch {
  return colors[id] ?? EMPTY_THEME_SWATCH;
}
