import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  addCustomThemeCard,
  canvasIsLight,
  contrast,
  CUSTOM_THEME_CARDS_MAX,
  customThemeIdFromSeeds,
  DEFAULT_CUSTOM_THEME,
  deriveThemeTokens,
  exportThemeCode,
  formatHex,
  highContrastTokens,
  lum,
  nextCardName,
  normalizeCustomTheme,
  normalizeCustomThemeCards,
  normalizeHex,
  monacoEditorColors,
  parseHex,
  parseThemeCode,
  relLum,
  removeCustomThemeCard,
  renameCustomThemeCard,
  resolveCustomThemeCardId,
  sanitizeCardName,
} from "../src/custom-theme.ts";
import { CUSTOM_LIGHT_THEME_ID, CUSTOM_THEME_ID, monacoThemeData } from "../src/themes.ts";

function rgb(hex: string) {
  const c = parseHex(hex);
  assert.ok(c, hex);
  return c;
}

test("parseHex / normalizeHex：#rgb、#rrggbb、rgb()、非法", () => {
  assert.deepEqual(parseHex("#abc"), { r: 170, g: 187, b: 204 });
  assert.equal(normalizeHex("#ABC"), "#aabbcc");
  assert.equal(normalizeHex("0a0b0e"), "#0a0b0e");
  assert.equal(normalizeHex("rgb(10, 11, 14)"), "#0a0b0e");
  assert.equal(normalizeHex("nope"), null);
  assert.equal(normalizeHex(""), null);
  assert.equal(formatHex({ r: 250, g: 168, b: 212 }), "#faa8d4");
});

test("Monaco 面色一律给 #rrggbb：打包压缩成 #fff/#111 的令牌也要展开，认不出用兜底", () => {
  const tokens: Record<string, string> = {
    "--color-editor-bg": " #fff",
    "--color-editor-fg": "#111",
    "--color-editor-line": "var(--x)",
  };
  const colors = monacoEditorColors((name) => tokens[name] ?? "");
  assert.deepEqual(colors, {
    "editor.background": "#ffffff",
    "editor.foreground": "#111111",
    "editorLineNumber.foreground": "#525a6b",
    "diffEditor.insertedLineBackground": "#4cc38a26",
    "diffEditor.removedLineBackground": "#f0707026",
    "diffEditor.insertedTextBackground": "#4cc38a4d",
    "diffEditor.removedTextBackground": "#f070704d",
    "diffEditorGutter.insertedLineBackground": "#4cc38a40",
    "diffEditorGutter.removedLineBackground": "#f0707040",
  });
  for (const v of Object.values(colors)) assert.match(v, /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/);
});

test("App.css 里每套主题的编辑器色，原样或压缩成三位后都能给 Monaco 用", () => {
  const css = readFileSync(new URL("../src/App.css", import.meta.url), "utf8");
  const values = [...css.matchAll(/--color-editor-(?:bg|fg|line):\s*([^;]+);/g)].map((m) => m[1].trim());
  assert.ok(values.length >= 30, `只找到 ${values.length} 个编辑器色`);
  // 压缩器的写法：#aabbcc → #abc
  const minify = (v: string) => v.replace(/^#([0-9a-f])\1([0-9a-f])\2([0-9a-f])\3$/i, "#$1$2$3");
  for (const v of values) {
    for (const form of [v, minify(v)]) {
      const out = monacoEditorColors(() => form)["editor.background"];
      assert.match(out, /^#[0-9a-f]{6}$/, `${form} → ${out}`);
      assert.notEqual(out, "#11131a", `${form} 被当成读不懂、落回默认色`);
    }
  }
});

test("Monaco 主题底子跟 Mesa 主题深浅走：浅色配 vs（深色底子会字色发淡、当前行带深色框），认不出的令牌按深浅兜底", () => {
  const none = () => "";
  assert.equal(monacoThemeData("neutral", none).base, "vs-dark");
  assert.equal(monacoThemeData("neutral-light", none).base, "vs");
  assert.equal(monacoThemeData(CUSTOM_LIGHT_THEME_ID, none).base, "vs");
  assert.equal(monacoThemeData(CUSTOM_THEME_ID, none).base, "vs-dark");
  assert.equal(monacoThemeData("neutral-light", none).colors["editor.background"], "#ffffff");
  assert.equal(monacoThemeData("neutral", none).colors["editor.background"], "#11131a");
});

test("Monaco 差异配色与应用增删令牌同源，行与字分别有底色，浅色同样区分红绿", () => {
  const tokens: Record<string, string> = { "--color-diff-add-fg": "#0a4", "--color-diff-del-fg": "#b24" };
  for (const theme of ["neutral", "neutral-light", CUSTOM_THEME_ID, CUSTOM_LIGHT_THEME_ID]) {
    const colors = monacoThemeData(theme, (name) => tokens[name] ?? "").colors;
    assert.equal(colors["diffEditor.insertedLineBackground"], "#00aa4426");
    assert.equal(colors["diffEditor.removedLineBackground"], "#bb224426");
    assert.equal(colors["diffEditor.insertedTextBackground"], "#00aa444d");
    assert.equal(colors["diffEditor.removedTextBackground"], "#bb22444d");
    assert.notEqual(colors["diffEditor.insertedLineBackground"], colors["diffEditor.removedLineBackground"]);
  }
  const fallback = monacoThemeData("neutral-light", () => "").colors;
  assert.equal(fallback["diffEditor.insertedLineBackground"], "#17724526");
  assert.equal(fallback["diffEditor.removedLineBackground"], "#b02a4226");
});

test("normalizeCustomTheme：三色齐且合法才过", () => {
  assert.equal(normalizeCustomTheme(null), null);
  assert.equal(normalizeCustomTheme({ rail: "#111", canvas: "xyz", accent: "#f00" }), null);
  assert.deepEqual(normalizeCustomTheme({ rail: "#111", canvas: "#222", accent: "#f00" }), {
    rail: "#111111",
    canvas: "#222222",
    accent: "#ff0000",
  });
});

test("默认自定义三色派生为深色，画布与左浅右深方向保持用户值，文字可读", () => {
  const d = deriveThemeTokens(DEFAULT_CUSTOM_THEME);
  assert.equal(d.light, false);
  assert.equal(d.themeId, "custom");
  assert.equal(d.tokens.canvas, "#181818");
  assert.equal(d.tokens.cta, "#faa8d4");
  assert.ok(lum(rgb(d.tokens.rail)) > lum(rgb(d.tokens.canvas)));
  assert.ok(contrast(rgb(d.tokens.l1), rgb(d.tokens.canvas)) >= 7);
  assert.ok(contrast(rgb(d.tokens.l2), rgb(d.tokens.canvas)) >= 4.5);
  assert.ok(contrast(rgb(d.tokens["cta-text"]), rgb(d.tokens.cta)) >= 4.5);
  assert.ok(lum(rgb(d.tokens.strip)) > lum(rgb(d.tokens.canvas)));
  assert.ok(lum(rgb(d.tokens.inset)) > lum(rgb(d.tokens.strip)));
  assert.ok(lum(rgb(d.tokens.raised)) > lum(rgb(d.tokens.inset)));
});

test("浅色纸面派生：rail < canvas < rail2 < strip < inset < raised，选中/线条更深", () => {
  const d = deriveThemeTokens({
    rail: "#e5e5dd",
    canvas: "#edede9",
    accent: "#c2447f",
  });
  assert.equal(d.light, true);
  assert.equal(d.themeId, "custom-light");
  const t = d.tokens;
  const order = ["rail", "canvas", "rail2", "strip", "inset", "raised"] as const;
  for (let i = 0; i < order.length - 1; i++) {
    assert.ok(
      lum(rgb(t[order[i]])) < lum(rgb(t[order[i + 1]])),
      `${order[i]} 应比 ${order[i + 1]} 暗`,
    );
  }
  for (let i = 1; i < 4; i++) {
    const step = lum(rgb(t[order[i + 1]])) - lum(rgb(t[order[i]]));
    assert.ok(step >= 3, `${order[i]}→${order[i + 1]} 只差 ${step.toFixed(1)}`);
  }
  assert.ok(lum(rgb(t["rail-sel"])) < lum(rgb(t.rail)));
  assert.ok(lum(rgb(t.hairline)) < lum(rgb(t.canvas)));
  assert.ok(lum(rgb(t.field)) < lum(rgb(t.hairline)));
  assert.ok(lum(rgb(t.bubble)) < lum(rgb(t.canvas)));
  assert.ok(contrast(rgb(t.l1), rgb(t.canvas)) >= 7);
  assert.ok(contrast(rgb(t.l2), rgb(t.canvas)) >= 4.5);
  assert.ok(contrast(rgb(t.l3), rgb(t.canvas)) >= 4.5);
  assert.ok(contrast(rgb(t["cta-text"]), rgb(t.cta)) >= 4.5);
});

test("左栏和画布同色时自动拉开，并给警告；深色自选更暗左栏也保留", () => {
  const d = deriveThemeTokens({
    rail: "#151515",
    canvas: "#151515",
    accent: "#faa8d4",
  });
  assert.ok(lum(rgb(d.tokens.rail)) > lum(rgb(d.tokens.canvas)) + 2);
  assert.ok(d.warnings.some((w) => w.includes("左栏")));
  const darker = deriveThemeTokens({
    rail: "#0b0b0b",
    canvas: "#151515",
    accent: "#faa8d4",
  });
  assert.equal(darker.tokens.rail, "#0b0b0b");
  assert.equal(darker.warnings.length, 0);
});

test("高饱和黄强调色仍有可读按钮字", () => {
  const d = deriveThemeTokens({
    rail: "#0a0b0e",
    canvas: "#101218",
    accent: "#ffe100",
  });
  assert.ok(contrast(rgb(d.tokens["cta-text"]), rgb(d.tokens.cta)) >= 4.5);
});

test("近白画布标浅色并警告层次弱，画布值不改", () => {
  const d = deriveThemeTokens({
    rail: "#f0f0f0",
    canvas: "#fcfcfc",
    accent: "#0169cc",
  });
  assert.equal(d.light, true);
  assert.equal(d.tokens.canvas, "#fcfcfc");
  assert.ok(d.warnings.some((w) => w.includes("太浅") || w.includes("左栏")));
  assert.ok(contrast(rgb(d.tokens.l1), rgb(d.tokens.canvas)) >= 7);
});

test("sanitizeCardName / nextCardName：空白回落、跳过已用序号", () => {
  assert.equal(sanitizeCardName("  实验  一  ", "色卡"), "实验 一");
  assert.equal(sanitizeCardName("   ", "色卡 2"), "色卡 2");
  assert.equal(sanitizeCardName("一二三四五六七八九十一二多余", "色卡").length, 12);
  assert.equal(nextCardName([]), "色卡 1");
  assert.equal(nextCardName([{ name: "色卡 1" }, { name: "色卡 3" }]), "色卡 2");
});

test("另存色卡：校验、上限、改名、删除、选中失效", () => {
  const seeds = DEFAULT_CUSTOM_THEME;
  const a = addCustomThemeCard([], seeds, "  实验室  ", "c1");
  assert.equal(a.ok, true);
  if (!a.ok) return;
  assert.equal(a.card.name, "实验室");
  assert.equal(a.list.length, 1);
  const dup = addCustomThemeCard(a.list, seeds, "二", "c1");
  assert.equal(dup.ok, false);
  const b = addCustomThemeCard(a.list, seeds, "", "c2");
  assert.equal(b.ok, true);
  if (!b.ok) return;
  assert.equal(b.card.name, "色卡 1");
  const renamed = renameCustomThemeCard(b.list, "c1", "新名");
  assert.equal(renamed.find((c) => c.id === "c1")?.name, "新名");
  const removed = removeCustomThemeCard(renamed, "c1");
  assert.deepEqual(
    removed.map((c) => c.id),
    ["c2"],
  );
  assert.equal(resolveCustomThemeCardId(removed, "c1"), null);
  assert.equal(resolveCustomThemeCardId(removed, "c2"), "c2");
  const full = Array.from({ length: CUSTOM_THEME_CARDS_MAX }, (_, i) => ({
    id: `c${i}`,
    name: `色卡 ${i + 1}`,
    ...seeds,
  }));
  const overflow = addCustomThemeCard(full, seeds, "满", "cx");
  assert.equal(overflow.ok, false);
  assert.equal(normalizeCustomThemeCards([{ id: "bad id", ...seeds }]).length, 0);
});

test("canvasIsLight / customThemeIdFromSeeds 跟画布走", () => {
  assert.equal(canvasIsLight(rgb("#101218")), false);
  assert.equal(canvasIsLight(rgb("#edede9")), true);
  assert.ok(relLum(rgb("#edede9")) > 0.7);
  assert.equal(
    customThemeIdFromSeeds({ rail: "#111", canvas: "#eee", accent: "#f00" }),
    "custom-light",
  );
  assert.equal(customThemeIdFromSeeds(DEFAULT_CUSTOM_THEME), "custom");
});

test("提高对比度：十四套内置主题与自定义配色的次级文字都过线，次序不乱", () => {
  const css = readFileSync(new URL("../src/App.css", import.meta.url), "utf8");
  const keys = ["l1", "l2", "l3", "l4", "canvas", "raised", "hairline", "field"] as const;
  type Input = Parameters<typeof highContrastTokens>[0];
  const check = (name: string, input: Input) => {
    const out = highContrastTokens(input);
    assert.ok(out, `${name} 没算出结果`);
    const bg = parseHex(input.canvas)!;
    const ratio = (k: "l2" | "l3" | "l4") => contrast(parseHex(out[k]!)!, bg);
    const before = (k: "l2" | "l3" | "l4") => contrast(parseHex(input[k])!, bg);
    assert.ok(ratio("l4") >= 4.5, `${name} l4 只有 ${ratio("l4").toFixed(2)}`);
    assert.ok(ratio("l3") >= 5.5, `${name} l3 只有 ${ratio("l3").toFixed(2)}`);
    assert.ok(ratio("l2") >= ratio("l3") && ratio("l3") >= ratio("l4"), `${name} 文字梯队乱了`);
    for (const k of ["l2", "l3", "l4"] as const) assert.ok(ratio(k) >= before(k) - 0.01, `${name} ${k} 反而变淡`);
  };
  let presets = 0;
  for (const m of css.matchAll(/^\[data-theme="([\w-]+)"\]\s*\{([\s\S]*?)^\}/gm)) {
    const read = (k: string) => normalizeHex(new RegExp(`--color-${k}:\\s*(#[0-9a-fA-F]{3,6})`).exec(m[2])?.[1]);
    const input = Object.fromEntries(keys.map((k) => [k, read(k)]));
    if (keys.some((k) => !input[k])) continue;
    presets++;
    check(m[1], input as Input);
  }
  assert.ok(presets >= 10, `只从 App.css 抠出 ${presets} 套主题，核对正则`);
  for (const seeds of [DEFAULT_CUSTOM_THEME, { rail: "#efe9dd", canvas: "#faf6ee", accent: "#b4532a" }]) {
    check(seeds.canvas, deriveThemeTokens(seeds).tokens);
  }
  assert.equal(highContrastTokens({ l1: "", l2: "", l3: "", l4: "", canvas: "", raised: "", hairline: "", field: "" }), null);
});

test("配色文字：复制再导入得到同一套；带聊天前后缀也认，缺颜色或乱写不收", () => {
  const seeds = { rail: "#1f2937", canvas: "#111827", accent: "#38bdf8" };
  const code = exportThemeCode("青瓷", seeds);
  assert.ok(!code.includes("\n"));
  assert.deepEqual(parseThemeCode(code), { name: "青瓷", seeds });
  assert.deepEqual(parseThemeCode(`给你：${code} `), { name: "青瓷", seeds });
  assert.equal(parseThemeCode('{"rail":"#fff","canvas":"#000"}'), null);
  assert.equal(parseThemeCode('{"rail":"red","canvas":"#000","accent":"#111"}'), null);
  assert.equal(parseThemeCode("mesa-theme:"), null);
  assert.equal(parseThemeCode(""), null);
});
