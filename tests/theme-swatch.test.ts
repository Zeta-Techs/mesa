import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { THEMES } from "../src/themes.ts";
import {
  EMPTY_THEME_SWATCH,
  PRESET_THEME_SWATCHES,
  themeSwatchFor,
  type ThemeSwatch,
} from "../src/theme-swatch.ts";

const css = readFileSync(new URL("../src/App.css", import.meta.url), "utf8");

function swatchFromBody(body: string | undefined): ThemeSwatch | null {
  if (!body) return null;
  const grab = (token: string) =>
    body.match(new RegExp(`--color-${token}:\\s*(#[0-9a-fA-F]{6})`))?.[1] ?? "";
  const rail = grab("rail");
  const canvas = grab("canvas");
  const accent = grab("cta");
  const ink = grab("l1");
  return rail && canvas && accent && ink ? { rail, canvas, accent, ink } : null;
}

function parseThemeSwatchesFromCss(source: string): Record<string, ThemeSwatch> {
  const out: Record<string, ThemeSwatch> = {};
  const midnight = swatchFromBody(/@theme\s*\{(.*?)\n\}/s.exec(source)?.[1]);
  if (midnight) out.midnight = midnight;
  const re = /(?:^|\n)\[data-theme="([^"]+)"\]\s*\{([^]*?)\n\}/g;
  for (const m of source.matchAll(re)) {
    const sw = swatchFromBody(m[2]);
    if (sw) out[m[1]] = sw;
  }
  return out;
}

test("PRESET_THEME_SWATCHES 与 App.css 十四套主题逐字一致（单一出处防漂移）", () => {
  const colors = parseThemeSwatchesFromCss(css);
  assert.equal(Object.keys(colors).length, THEMES.length);
  assert.deepEqual(PRESET_THEME_SWATCHES, colors);
  for (const t of THEMES) {
    const sw = PRESET_THEME_SWATCHES[t.id];
    assert.ok(sw, `缺少 ${t.id}`);
    assert.match(sw.rail, /^#[0-9a-fA-F]{6}$/);
    assert.match(sw.canvas, /^#[0-9a-fA-F]{6}$/);
    assert.match(sw.accent, /^#[0-9a-fA-F]{6}$/);
    assert.match(sw.ink, /^#[0-9a-fA-F]{6}$/);
  }
});

test("沉浸黑预览色来自 @theme，不是空块", () => {
  const midnight = parseThemeSwatchesFromCss(css).midnight;
  assert.deepEqual(midnight, {
    rail: "#070709",
    canvas: "#0e0f12",
    accent: "#f49ac8",
    ink: "#e0e2e8",
  });
});

test("不把平台覆写或浅色共享段当成一套主题", () => {
  const extra = `
@theme {
  --color-rail: #111111; --color-canvas: #222222;
  --color-cta: #333333; --color-l1: #444444;
}
[data-theme="terracotta"] {
  --color-rail: #232322; --color-canvas: #2d2d2b;
  --color-cta: #cc7d5e; --color-l1: #f9f9f7;
}
[data-platform="windows"][data-theme="terracotta"] {
  --color-rail: #ffffff; --color-canvas: #ffffff;
  --color-cta: #ffffff; --color-l1: #ffffff;
}
[data-theme$="-light"] {
  --color-rail: #000000; --color-canvas: #000000;
  --color-cta: #000000; --color-l1: #000000;
}
`;
  const colors = parseThemeSwatchesFromCss(extra);
  assert.deepEqual(Object.keys(colors).sort(), ["midnight", "terracotta"]);
  assert.equal(colors.terracotta.rail, "#232322");
  assert.equal(colors.midnight.rail, "#111111");
});

test("未知 id 回落空色卡，不编造 hex", () => {
  assert.equal(themeSwatchFor("nope", {}), EMPTY_THEME_SWATCH);
  assert.equal(themeSwatchFor("midnight"), PRESET_THEME_SWATCHES.midnight);
});
