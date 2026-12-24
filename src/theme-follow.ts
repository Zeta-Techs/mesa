import {
  customThemeIdFromSeeds,
  normalizeCustomThemeCards,
  resolveCustomThemeCardId,
  type CustomThemeCard,
  type CustomThemeSeeds,
} from "./custom-theme.ts";
import { DEFAULT_THEME_ID, THEMES, isCustomThemeId, isLightTheme } from "./themes.ts";

/**
 * 主题跟随系统深浅（2026-10-17；2026-12-24 起深浅可各选一套）的纯逻辑。
 *
 * settings.theme 始终是**生效值**：跟随开着时，系统外观一变就把它换成对应那一套写回，终端调色板、
 * 原生窗口外观、浅色分支都照旧只读 theme，不必各自再判一次「现在是不是在跟随」。
 *
 * 深浅各用哪套记在 themeDark / themeLight，值是「主题键」：内置主题 id，或 `card:<色卡 id>`（自己存的配色）。
 * 没选过就取同名那套（`xxx` ↔ `xxx-light`），和以前一样。还没存成色卡的自定义配色不跟随。
 */

/** 与跟随有关的设置字段（AppSettings 的子集） */
export interface ThemeFollowSettings {
  theme?: string;
  customTheme?: CustomThemeSeeds | null;
  customThemes?: readonly Partial<CustomThemeCard>[] | null;
  customThemeCardId?: string | null;
  themeFollowSystem?: boolean;
  themeDark?: string | null;
  themeLight?: string | null;
}

/** 要写回设置的字段；themeDark / themeLight 传空串 = 清掉 */
export interface ThemePatch {
  theme?: string;
  customTheme?: CustomThemeSeeds;
  customThemeCardId?: string;
  themeFollowSystem?: boolean;
  themeDark?: string;
  themeLight?: string;
}

const CARD_PREFIX = "card:";
export const cardThemeKey = (id: string) => `${CARD_PREFIX}${id}`;

/** 同名 twin：want=light 取 `xxx-light`，否则取 `xxx`；不是内置主题返回 null */
export function themeTwin(id: string | undefined, light: boolean): string | null {
  if (!id || isCustomThemeId(id)) return null;
  const base = id.endsWith("-light") ? id.slice(0, -"-light".length) : id;
  const target = light ? `${base}-light` : base;
  return THEMES.some((t) => t.id === target) ? target : null;
}

function cardOf(s: ThemeFollowSettings, key: string): CustomThemeCard | null {
  if (!key.startsWith(CARD_PREFIX)) return null;
  const id = key.slice(CARD_PREFIX.length);
  return normalizeCustomThemeCards(s.customThemes).find((c) => c.id === id) ?? null;
}

/** 当前生效主题的键；还没存成色卡的自定义配色返回 null */
export function currentThemeKey(s: ThemeFollowSettings): string | null {
  if (!isCustomThemeId(s.theme)) return s.theme || DEFAULT_THEME_ID;
  const id = resolveCustomThemeCardId(normalizeCustomThemeCards(s.customThemes), s.customThemeCardId);
  return id ? cardThemeKey(id) : null;
}

/** 主题键是不是浅色；认不出（色卡已删、未知 id）返回 null */
export function themeKeyIsLight(s: ThemeFollowSettings, key: string): boolean | null {
  const card = cardOf(s, key);
  if (card) return isLightTheme(customThemeIdFromSeeds(card));
  return THEMES.some((t) => t.id === key) ? isLightTheme(key) : null;
}

/** 把主题键变成要写回的主题字段 */
function applyKey(s: ThemeFollowSettings, key: string): ThemePatch {
  const card = cardOf(s, key);
  if (!card) return { theme: key, customThemeCardId: "" };
  const seeds = { rail: card.rail, canvas: card.canvas, accent: card.accent };
  return { theme: customThemeIdFromSeeds(seeds), customTheme: seeds, customThemeCardId: card.id };
}

/** 深、浅两边各用哪套。选过的优先；没选过的按当前主题推：内置取同名那套，自己的配色只算它自己那一边 */
export function followSlots(s: ThemeFollowSettings): { dark: string | null; light: string | null } {
  const current = currentThemeKey(s);
  const slot = (stored: string | null | undefined, light: boolean): string | null => {
    if (stored && themeKeyIsLight(s, stored) === light) return stored;
    if (!current) return null;
    if (current.startsWith(CARD_PREFIX)) return themeKeyIsLight(s, current) === light ? current : null;
    return themeTwin(current, light);
  };
  return { dark: slot(s.themeDark, false), light: slot(s.themeLight, true) };
}

/** 这一刻是否真的在跟随：开关开着，且当前主题是跟随里的一套（临时调的配色不算，窗口外观仍按它自己的深浅定）。
 *  自己存的配色要选进深 / 浅其中一边才算——后端 `current_theme_follows_system` 同一口径 */
export function themeFollowsSystem(s: ThemeFollowSettings | null | undefined): boolean {
  if (!s?.themeFollowSystem) return false;
  const current = currentThemeKey(s);
  if (!current) return false;
  return !current.startsWith(CARD_PREFIX) || s.themeDark === current || s.themeLight === current;
}

/** 系统深浅变了该换成什么；已经对了、没在跟随，返回 null */
export function followTarget(s: ThemeFollowSettings, systemDark: boolean): ThemePatch | null {
  if (!themeFollowsSystem(s)) return null;
  const slots = followSlots(s);
  const want = systemDark ? slots.dark : slots.light;
  return want && want !== currentThemeKey(s) ? applyKey(s, want) : null;
}

/** 点选一套主题。没跟随：直接换上。跟随开着：记成它那一边（深 / 浅）用的，另一边保持不变；
 *  当前生效的始终是与系统同深浅的那套 */
export function pickTheme(s: ThemeFollowSettings, key: string, systemDark: boolean): ThemePatch {
  const light = themeKeyIsLight(s, key);
  if (!s.themeFollowSystem || light === null) return applyKey(s, key);
  const slots = followSlots(s);
  if (light) slots.light = key;
  else slots.dark = key;
  const active = (systemDark ? slots.dark : slots.light) ?? (systemDark ? DEFAULT_THEME_ID : `${DEFAULT_THEME_ID}-light`);
  return { ...applyKey(s, active), themeDark: slots.dark ?? "", themeLight: slots.light ?? "" };
}

/** 顶栏与命令面板的点选：点了就要立刻看到。选到和系统相反的一套 = 退出跟随直接换上，其余同 pickTheme */
export function pickThemeNow(s: ThemeFollowSettings, key: string, systemDark: boolean): ThemePatch {
  const opposite = s.themeFollowSystem === true && themeKeyIsLight(s, key) === systemDark;
  return opposite ? { ...applyKey(s, key), themeFollowSystem: false } : pickTheme(s, key, systemDark);
}

/** 打开「跟随系统深浅」：当前这套记成它那一边的；另一边用以前选过的，没选过取同名那套，
 *  自己的配色没有同名的就用默认主题 */
export function enableFollow(s: ThemeFollowSettings): ThemePatch {
  const current = currentThemeKey(s);
  if (!current) return { themeFollowSystem: true };
  const light = themeKeyIsLight(s, current) === true;
  const slots = followSlots(s);
  const fallback = light ? DEFAULT_THEME_ID : `${DEFAULT_THEME_ID}-light`;
  const other = (light ? slots.dark : slots.light) ?? fallback;
  return {
    themeFollowSystem: true,
    themeDark: light ? other : current,
    themeLight: light ? current : other,
  };
}

/** 删色卡时一并清掉它在跟随里的位置；没用到返回空对象 */
export function dropCardFromFollow(s: ThemeFollowSettings, cardId: string): ThemePatch {
  const key = cardThemeKey(cardId);
  return {
    ...(s.themeDark === key ? { themeDark: "" } : {}),
    ...(s.themeLight === key ? { themeLight: "" } : {}),
  };
}
