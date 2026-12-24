import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  cardThemeKey,
  dropCardFromFollow,
  enableFollow,
  followSlots,
  followTarget,
  pickTheme,
  pickThemeNow,
  themeFollowsSystem,
  themeTwin,
  type ThemeFollowSettings,
} from "../src/theme-follow.ts";
import { THEMES } from "../src/themes.ts";

const DARK_CARD = { id: "c1", name: "青瓷", rail: "#1f2937", canvas: "#111827", accent: "#38bdf8" };
const LIGHT_CARD = { id: "c2", name: "宣纸", rail: "#efe9dd", canvas: "#faf6ee", accent: "#b4532a" };
const cards = [DARK_CARD, LIGHT_CARD];
const onCard = (c: typeof DARK_CARD, light: boolean): ThemeFollowSettings => ({
  theme: light ? "custom-light" : "custom",
  customTheme: { rail: c.rail, canvas: c.canvas, accent: c.accent },
  customThemes: cards,
  customThemeCardId: c.id,
});

test("十四套内置主题两两成对：深色的 twin 是浅色，浅色的 twin 是深色", () => {
  for (const t of THEMES) {
    const light = "light" in t && t.light;
    const other = themeTwin(t.id, !light);
    assert.ok(other, `${t.id} 找不到成对的另一套`);
    assert.equal(themeTwin(other, !!light), t.id, `${t.id} ↔ ${other} 不可逆`);
  }
  assert.equal(themeTwin("custom", true), null);
});

test("没单独选过：和以前一样换同名那套，已经对了就不动", () => {
  const s = (theme?: string): ThemeFollowSettings => ({ theme, themeFollowSystem: true });
  assert.equal(followTarget(s("terracotta"), false)?.theme, "terracotta-light");
  assert.equal(followTarget(s("terracotta-light"), true)?.theme, "terracotta");
  assert.equal(followTarget(s("ayu"), true), null);
  assert.equal(followTarget(s("ayu-light"), false), null);
  assert.equal(followTarget(s(undefined), false)?.theme, "neutral-light", "没设置时按默认极简灰蓝取同名那套");
  assert.equal(followTarget({ theme: "ayu" }, false), null, "没开跟随不换");
});

test("深浅各选一套：选一边不动另一边，来回切换都回到选定的那套", () => {
  let s: ThemeFollowSettings = { theme: "neutral", customThemes: cards, themeFollowSystem: true };
  // 系统深色时选浅色一排的琥珀：眼前不变，只记下来
  const p = pickTheme(s, "ayu-light", true);
  assert.deepEqual(p, { theme: "neutral", customThemeCardId: "", themeDark: "neutral", themeLight: "ayu-light" });
  s = { ...s, ...p };
  s = { ...s, ...followTarget(s, false) };
  assert.equal(s.theme, "ayu-light");
  s = { ...s, ...followTarget(s, true) };
  assert.equal(s.theme, "neutral", "切回深色要回到原来选的，不是琥珀的同名深色");
  // 自己存的配色也能选进去
  s = { ...s, ...pickTheme(s, cardThemeKey("c1"), true) };
  assert.equal(s.theme, "custom");
  assert.equal(s.customThemeCardId, "c1");
  assert.equal(s.themeLight, "ayu-light");
  assert.equal(themeFollowsSystem(s), true);
  s = { ...s, ...followTarget(s, false) };
  assert.equal(s.theme, "ayu-light");
  assert.equal(s.customThemeCardId, "");
  s = { ...s, ...followTarget(s, true) };
  assert.deepEqual([s.theme, s.customThemeCardId, s.customTheme?.canvas], ["custom", "c1", DARK_CARD.canvas]);
  assert.equal(followTarget(s, true), null, "换到位后不再写回");
});

test("自定义配色：没存成色卡、或色卡没选进深浅位，都不跟随", () => {
  assert.equal(followTarget({ theme: "custom", themeFollowSystem: true }, false), null);
  assert.equal(themeFollowsSystem({ theme: "custom", themeFollowSystem: true }), false);
  const stale = { ...onCard(DARK_CARD, false), themeFollowSystem: true };
  assert.equal(themeFollowsSystem(stale), false, "老设置：开着跟随又用着色卡，外观保持不变");
  assert.equal(followTarget(stale, false), null);
});

test("打开跟随：当前这套记成它那一边的，自己的配色另一边用默认主题", () => {
  assert.deepEqual(enableFollow({ theme: "terracotta" }), {
    themeFollowSystem: true,
    themeDark: "terracotta",
    themeLight: "terracotta-light",
  });
  assert.deepEqual(enableFollow(onCard(LIGHT_CARD, true)), {
    themeFollowSystem: true,
    themeDark: "neutral",
    themeLight: "card:c2",
  });
  // 以前选过另一边的，继续用
  assert.equal(enableFollow({ theme: "mocha", themeLight: "ayu-light" }).themeLight, "ayu-light");
  assert.deepEqual(enableFollow({ theme: "custom" }), { themeFollowSystem: true });
});

test("顶栏与命令面板点选：点到和系统相反的一套立刻换上并退出跟随", () => {
  const s: ThemeFollowSettings = { theme: "neutral", customThemes: cards, themeFollowSystem: true };
  assert.deepEqual(pickThemeNow(s, "ayu-light", true), {
    theme: "ayu-light",
    customThemeCardId: "",
    themeFollowSystem: false,
  });
  assert.equal(pickThemeNow(s, "ayu", true).themeDark, "ayu");
  assert.equal(pickThemeNow(s, cardThemeKey("c2"), true).themeFollowSystem, false);
  assert.equal(pickThemeNow({ theme: "neutral" }, "ayu-light", true).themeFollowSystem, undefined);
});

test("存的值失效（色卡删了、深浅放反）回到同名那套；删色卡时清掉它的位置", () => {
  const s: ThemeFollowSettings = { theme: "ayu", themeFollowSystem: true, themeDark: "card:gone", themeLight: "ayu" };
  assert.deepEqual(followSlots(s), { dark: "ayu", light: "ayu-light" });
  assert.deepEqual(dropCardFromFollow({ themeDark: "card:c1", themeLight: "ayu-light" }, "c1"), { themeDark: "" });
  assert.deepEqual(dropCardFromFollow({ themeDark: "neutral" }, "c1"), {});
});

test("是否在跟随：与后端 theme_follows_system 共读同一份用例", () => {
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/theme-follow.json", import.meta.url), "utf8"));
  for (const c of fixture.cases) {
    const settings = { customThemes: fixture.customThemes, customTheme: fixture.customTheme, ...c.settings };
    assert.equal(themeFollowsSystem(settings), c.follows, c.name);
  }
});
