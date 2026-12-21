/**
 * 顶栏右上角自定义快捷操作（2026-12-04）：
 * 用简洁纯图标组替换原「⌘ ⌘K」文字按钮，支持在 7 个高频入口里自由开关与排顺序，
 * 全部关掉时保持极简，且仍保留快捷键与设置页恢复入口。
 */
import { DEFAULT_THEME_ID, isLightTheme } from "./themes.ts";
import { themeTwin } from "./theme-follow.ts";

export type TopbarQuickActionId =
  | "phone"
  | "assistant"
  | "palette"
  | "theme"
  | "themes"
  | "prompts"
  | "chrome";

export interface TopbarQuickActionDef {
  id: TopbarQuickActionId;
  label: string;
  desc: string;
}

export const TOPBAR_QUICK_ACTIONS: readonly TopbarQuickActionDef[] = [
  {
    id: "phone",
    label: "从手机添加",
    desc: "扫码把手机照片、文件或文字传到当前电脑",
  },
  {
    id: "assistant",
    label: "问项目助手",
    desc: "随时拉出右侧项目助手查进度、排问题或派活",
  },
  {
    id: "palette",
    label: "命令面板",
    desc: "快速搜索页面、对话、主题与全部操作",
  },
  {
    id: "theme",
    label: "深浅外观",
    desc: "一键在当前主题的深色与浅色之间切换",
  },
  {
    id: "themes",
    label: "切换主题",
    desc: "点开快速切换深浅内置主题与我的配色",
  },
  {
    id: "prompts",
    label: "常用提示词",
    desc: "打开常用提示词库查看、编辑或新建模板",
  },
  {
    id: "chrome",
    label: "隐藏或展开侧栏",
    desc: "一键完全隐藏侧栏（悬停左上侧栏图标预览），再点恢复",
  },
] as const;

export const TOPBAR_QUICK_ACTION_IDS: readonly TopbarQuickActionId[] =
  TOPBAR_QUICK_ACTIONS.map((a) => a.id);

/** 默认只露 3 个最高频纯图标，保持顶栏留白；其余 3 个可随时打开或全关 */
export const DEFAULT_TOPBAR_QUICK_ACTIONS: readonly TopbarQuickActionId[] = [
  "phone",
  "assistant",
  "palette",
];

export const TOPBAR_QUICK_ACTIONS_KEY = "ccode.topbarQuickActions";

const VALID_ID_SET = new Set<string>(TOPBAR_QUICK_ACTION_IDS);

/**
 * 规范化顶栏快捷项顺序：
 * - 非数组（未配置 / 损坏）回默认 3 项；
 * - 合法数组允许为空（用户显式全关），去重并过滤无效 id，严格保留用户顺序。
 */
export function normalizeTopbarQuickActions(raw: unknown): TopbarQuickActionId[] {
  if (!Array.isArray(raw)) return [...DEFAULT_TOPBAR_QUICK_ACTIONS];
  const seen = new Set<TopbarQuickActionId>();
  const out: TopbarQuickActionId[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !VALID_ID_SET.has(item)) continue;
    const id = item as TopbarQuickActionId;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** 开关某一项：关掉则移除，打开则追加到当前已开启列表末尾 */
export function toggleTopbarQuickAction(
  current: readonly TopbarQuickActionId[],
  id: TopbarQuickActionId,
): TopbarQuickActionId[] {
  if (!VALID_ID_SET.has(id)) return [...current];
  if (current.includes(id)) return current.filter((x) => x !== id);
  return [...current, id];
}

/** 调整某一项在顶栏中的左右顺序（-1 左移/上移，+1 右移/下移） */
export function moveTopbarQuickAction(
  current: readonly TopbarQuickActionId[],
  id: TopbarQuickActionId,
  dir: -1 | 1,
): TopbarQuickActionId[] {
  const idx = current.indexOf(id);
  if (idx < 0) return [...current];
  const target = idx + dir;
  if (target < 0 || target >= current.length) return [...current];
  const next = [...current];
  [next[idx], next[target]] = [next[target], next[idx]];
  return next;
}

/** 当前配置是否与默认顺序完全一致 */
export function isDefaultTopbarQuickActions(
  current: readonly TopbarQuickActionId[],
): boolean {
  if (current.length !== DEFAULT_TOPBAR_QUICK_ACTIONS.length) return false;
  return current.every((id, i) => id === DEFAULT_TOPBAR_QUICK_ACTIONS[i]);
}

/** 一键深浅切换的目标主题：内置主题切同名 twin；自定义主题无成对深浅时切到默认灰蓝的对应深浅 */
export function nextQuickThemeToggle(currentTheme: string | undefined): {
  theme: string;
  toLight: boolean;
  customFallback: boolean;
} {
  const effective = currentTheme || DEFAULT_THEME_ID;
  const toLight = !isLightTheme(effective);
  const twin = themeTwin(effective, toLight);
  if (twin) return { theme: twin, toLight, customFallback: false };
  return {
    theme: toLight ? "neutral-light" : "neutral",
    toLight,
    customFallback: true,
  };
}

// ── 本地存储 + 跨组件同步快照（useSyncExternalStore 消费） ──

const listeners = new Set<() => void>();
let cachedRaw: string | null | undefined = undefined;
let cachedSnapshot: TopbarQuickActionId[] = [...DEFAULT_TOPBAR_QUICK_ACTIONS];
let storageBound = false;

function readRaw(): string | null {
  try {
    return typeof localStorage !== "undefined"
      ? localStorage.getItem(TOPBAR_QUICK_ACTIONS_KEY)
      : null;
  } catch {
    return null;
  }
}

function parseRaw(raw: string | null): TopbarQuickActionId[] {
  if (raw == null) return [...DEFAULT_TOPBAR_QUICK_ACTIONS];
  try {
    return normalizeTopbarQuickActions(JSON.parse(raw));
  } catch {
    return [...DEFAULT_TOPBAR_QUICK_ACTIONS];
  }
}

export function getTopbarQuickActionsSnapshot(): TopbarQuickActionId[] {
  const raw = readRaw();
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cachedSnapshot = parseRaw(raw);
  }
  return cachedSnapshot;
}

function notifyListeners(): void {
  for (const fn of listeners) fn();
}

export function setTopbarQuickActions(next: readonly TopbarQuickActionId[]): TopbarQuickActionId[] {
  const normalized = normalizeTopbarQuickActions([...next]);
  const serialized = JSON.stringify(normalized);
  cachedRaw = serialized;
  cachedSnapshot = normalized;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(TOPBAR_QUICK_ACTIONS_KEY, serialized);
    }
  } catch {
    /* 写盘失败时仍保持本次会话内存生效 */
  }
  notifyListeners();
  return normalized;
}

export function resetTopbarQuickActions(): TopbarQuickActionId[] {
  return setTopbarQuickActions(DEFAULT_TOPBAR_QUICK_ACTIONS);
}

export function subscribeTopbarQuickActions(listener: () => void): () => void {
  listeners.add(listener);
  if (!storageBound && typeof window !== "undefined") {
    storageBound = true;
    window.addEventListener("storage", (e) => {
      if (e.key === TOPBAR_QUICK_ACTIONS_KEY) {
        cachedRaw = undefined;
        notifyListeners();
      }
    });
  }
  return () => {
    listeners.delete(listener);
  };
}
