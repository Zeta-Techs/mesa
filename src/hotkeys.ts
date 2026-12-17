/**
 * 全局快捷键的组合键纯逻辑（与 DOM 解耦，node --test 直接单测）。
 * 组合串格式："mod+shift+alt+key"，mod = macOS ⌘ / 其他平台 Ctrl；key 为小写 e.key。
 * 空串 = 该快捷键禁用。
 */

/** 页切绑定清单单一出处（App.tsx 全局监听、设置页录制 UI、命令面板同源）：
 *  顺序与展开的侧栏一致：工作台 · 对话管理 · 项目 · 连接 · 技能 · MCP · 用量 · 设置，⌘1–⌘8。
 *  「运行」不在里面（2026-10-24 用户二改：「快捷键也还有运行」）——展开的侧栏、命令面板、灵动岛都不列它，
 *  回到对话点侧栏里那一段；同日早先一版是九页、按图标态侧栏排（⌘2 运行 / ⌘3 搜对话 / ⌘4 项目），再早是 ⌘2 项目 / ⌘3 运行 / ⌘4 对话。
 *  label = 侧栏上的入口名，hint = 设置页悬停说明。combo 为该页默认绑定（settings.hotkeyPages 按页 id 覆盖） */
export const PAGE_HOTKEY_DEFS = [
  { id: "workbench", label: "专家团", combo: "mod+1", hint: "按研究流程挑专家团开项目" },
  { id: "sessions", label: "对话管理", combo: "mod+2", hint: "打开对话页，光标落在搜索框" },
  { id: "workspaces", label: "项目", combo: "mod+3", hint: "当前课题的项目页" },
  { id: "profiles", label: "连接", combo: "mod+4", hint: "API 连接与官方账号" },
  { id: "skills", label: "技能", combo: "mod+5", hint: "给 Agent 装的技能" },
  { id: "mcp", label: "MCP", combo: "mod+6", hint: "给 Agent 接的 MCP 服务" },
  { id: "stats", label: "用量", combo: "mod+7", hint: "token 与费用" },
  { id: "settings", label: "设置", combo: "mod+8", hint: "也可以用 ⌘, / Ctrl+," },
] as const;

/** 新对话（侧栏「新对话」同一入口；macOS「文件」菜单里也有，菜单那条固定 ⌘N）的默认绑定 */
export const DEFAULT_NEW_CHAT_HOTKEY = "mod+n";
/** 光标移到侧栏里正看着的那段对话，之后 ↑↓ 选、回车打开（2026-10-24；同 VS Code Ctrl+0 聚焦侧栏） */
export const DEFAULT_FOCUS_RAIL_HOTKEY = "mod+0";
/** 运行页里聊天 / 终端来回切（同右上角 >_，2026-10-25）。光标在终端里也要接——从终端切回聊天正是这时候按，
 *  所以不走 globalHotkeyAllowed：带 Shift 的 Ctrl+Shift+T 不是 shell / CLI 的键（Ctrl+T 照常进终端） */
export const DEFAULT_TOGGLE_SURFACE_HOTKEY = "mod+shift+t";
/** 新项目（侧栏顶部「新项目」，2026-10-27）：按键直接开「新建项目」；点按钮是两项菜单（新建 / 已有文件夹） */
export const DEFAULT_NEW_PROJECT_HOTKEY = "mod+shift+n";
/** 搜索对话和项目（标题栏放大镜，2026-10-27）：⌘F 留给终端搜索，⌘K 是命令面板 */
export const DEFAULT_RAIL_SEARCH_HOTKEY = "mod+shift+f";
/** 打开 / 收起项目助手（2026-11-08）：问的是项目页上次看的那个项目；同新对话，输入框里也接 */
export const DEFAULT_ASSISTANT_HOTKEY = "mod+j";

/** 关掉正看着的这段对话（2026-10-26 用户定）：macOS ⌘W（「关闭窗口」挪到 ⇧⌘W，菜单 lib.rs）；
 *  Windows / Linux 用 Ctrl+Shift+W——Ctrl+W 是终端里删前一个词，不能抢（同 Windows Terminal 关标签）。
 *  固定不可改：macOS 这一条是菜单加速键，和 ⌘N 一样写死 */
export function closeChatCombo(isMac: boolean): string {
  return isMac ? "mod+w" : "mod+shift+w";
}

/**
 * 全局快捷键这次按下去该不该由 Mesa 接：Windows / Linux 上 mod 是 Ctrl，焦点在终端里时 Ctrl+N（下一条历史）、
 * Ctrl+0 这类组合是给 shell / Agent 的，不能抢；macOS 的 mod 是 ⌘，终端里也照接。`inTerminal` = 焦点在 xterm 里
 */
export function globalHotkeyAllowed(inTerminal: boolean, isMac: boolean): boolean {
  return isMac || !inTerminal;
}

/** 改不了、但要让人知道的快捷键（设置页「固定快捷键」只列出）；mac / other 分写，因为 Ctrl+Tab 在 Mac 上也是 Ctrl。
 *  label 控制在 8 个字以内：设置页双列时键帽后面还留着「恢复」「禁用」两格空位，长了会被截成「切到刚才看的那段…」 */
export const FIXED_HOTKEYS: readonly { label: string; mac: string; other: string; hint?: string }[] = [
  { label: "切回刚看的对话", mac: "⌃Tab", other: "Ctrl+Tab", hint: "在运行页里按，按最近看过的顺序往回切" },
  { label: "切到最早看的对话", mac: "⌃⇧Tab", other: "Ctrl+Shift+Tab", hint: "在运行页里按，和上一条反方向" },
  { label: "侧栏里上下选", mac: "↑ ↓ ↵", other: "↑ ↓ Enter", hint: "光标在侧栏里时：↑ ↓ 选，回车打开，← → 收起 / 展开课题" },
  {
    label: "侧栏里多选对话",
    mac: "⌘点 / ⇧点 / ⇧↑↓",
    other: "Ctrl+点 / Shift+点 / Shift+↑↓",
    hint: "⌘（Ctrl）点一段加进或拿出，⇧ 点整段选上；选好后树底下一条能一起置顶或归档，Esc 取消",
  },
  { label: "打开设置", mac: "⌘,", other: "Ctrl+," },
  {
    label: "界面放大缩小",
    mac: "⌘= / ⌘-",
    other: "Ctrl+= / Ctrl+-",
    hint: "整个界面一起放大缩小（80%–150%），恢复 100% 在设置 → 外观「界面大小」；Windows 上光标在终端里时这组键留给终端",
  },
  { label: "当前内容查找", mac: "⌘F", other: "Ctrl+F", hint: "搜索焦点所在的聊天或终端；文件阅读器与编辑器用各自的查找" },
  {
    label: "关掉这段对话",
    mac: "⌘W",
    other: "Ctrl+Shift+W",
    hint: "在运行页里按：停下正看着的这段（分屏时是光标所在那一侧），记录还在侧栏；在干活或等你确认的会先问你。macOS 关窗口改成 ⇧⌘W",
  },
];

/**
 * 已存下的绑定里互相撞车的：id → 同组合的另一条的名字（第一个撞上的）。录制时撞车会被拒，但存量绑定可能撞——
 * 页面快捷键重排后，以前改过、存成旧默认的（如「项目」⌘2）会和新默认（「对话管理」⌘2）撞，
 * 按下去只会到排在前面那页。设置页据此把两行都标出来。空串（禁用）不算撞
 */
export function hotkeyClashes(
  bindings: readonly { id: string; label: string; combo: string }[],
  opts?: { isMac?: boolean; includeFixed?: boolean },
): Map<string, string> {
  const out = new Map<string, string>();
  const fixed = opts?.includeFixed ? getReservedFixedBindings(opts.isMac ?? IS_MAC) : [];
  const normalized = bindings.map((b) => ({
    ...b,
    canon: canonicalCombo(b.combo),
  }));
  for (const b of normalized) {
    if (!b.canon) continue;
    const fixedHit = fixed.find((f) => f.combo === b.canon);
    if (fixedHit) {
      out.set(b.id, fixedHit.label);
      continue;
    }
    const other = normalized.find((x) => x.id !== b.id && x.canon === b.canon);
    if (other) out.set(b.id, other.label);
  }
  return out;
}

export interface Combo {
  mod: boolean;
  shift: boolean;
  alt: boolean;
  key: string;
}

const LEGACY_NUMPAD_KEYS: Record<string, string> = {
  add: "+",
  subtract: "-",
  multiply: "*",
  divide: "/",
  decimal: ".",
};

function normalizeEventKey(rawKey: string): string {
  const k = rawKey.toLowerCase();
  return LEGACY_NUMPAD_KEYS[k] ?? k;
}

/**
 * 解析已存组合串（支持可逆的 `plus` 键名，同时向后兼容历史遗留的末尾 `++` 写法）。
 */
export function parseCombo(combo: string): Combo | null {
  if (!combo) return null;
  const s = combo.trim().toLowerCase();
  if (!s) return null;

  let modTokens: string[];
  let key: string;
  if (s.endsWith("++") && s.length > 2) {
    modTokens = s.slice(0, -2).split("+").filter(Boolean);
    key = "+";
  } else {
    const parts = s.split("+");
    if (parts.length < 2) return null;
    modTokens = parts.slice(0, -1);
    const rawKey = parts[parts.length - 1];
    if (!rawKey) return null;
    key = rawKey === "plus" ? "+" : normalizeEventKey(rawKey);
  }

  let mod = false;
  let shift = false;
  let alt = false;
  for (const tok of modTokens) {
    if (tok === "mod") mod = true;
    else if (tok === "shift") shift = true;
    else if (tok === "alt") alt = true;
    else return null;
  }
  if (!mod && !alt) return null;
  if (["meta", "control", "shift", "alt"].includes(key)) return null;
  return { mod, shift, alt, key };
}

/** 归一化组合串（空串或非法组合返回 ""） */
export function canonicalCombo(combo: string | null | undefined): string {
  if (!combo) return "";
  const parsed = parseCombo(combo);
  return parsed ? comboToString(parsed) : "";
}

/** 从键盘事件提取组合；输入法组词中、纯修饰键（只按了 ⌘/Shift 等）或完全无修饰键时返回 null */
export function comboFromEvent(e: {
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  key: string;
  isComposing?: boolean;
  keyCode?: number;
}): string | null {
  if (e.isComposing || e.keyCode === 229) return null;
  const mod = e.metaKey || e.ctrlKey;
  if (!mod && !e.altKey) return null; // 全局快捷键必须至少带 mod 或 alt，防普通输入被吞
  const rawLower = e.key.toLowerCase();
  if (
    ["meta", "control", "shift", "alt", "process", "dead", "unidentified", "compose"].includes(
      rawLower,
    )
  ) {
    return null;
  }
  const key = normalizeEventKey(e.key);
  return comboToString({ mod, shift: e.shiftKey, alt: e.altKey, key });
}

export function comboToString(c: Combo): string {
  const parts: string[] = [];
  if (c.mod) parts.push("mod");
  if (c.shift) parts.push("shift");
  if (c.alt) parts.push("alt");
  const normalizedKey = normalizeEventKey(c.key);
  parts.push(normalizedKey === "+" ? "plus" : normalizedKey);
  return parts.join("+");
}

/** 事件是否命中组合串；输入法组词中或 combo 为空串（禁用）时永不命中 */
export function eventMatchesCombo(
  e: {
    metaKey: boolean;
    ctrlKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
    key: string;
    isComposing?: boolean;
    keyCode?: number;
  },
  combo: string,
): boolean {
  if (!combo || e.isComposing || e.keyCode === 229) return false;
  const parsed = parseCombo(combo);
  if (!parsed) return false;
  return (
    (e.metaKey || e.ctrlKey) === parsed.mod &&
    e.shiftKey === parsed.shift &&
    e.altKey === parsed.alt &&
    normalizeEventKey(e.key) === parsed.key
  );
}

/** 全局优先接管的固定快捷键冲突表（录制器与全局运行器同源，禁止录成录了也触发不了的空头绑定） */
export function getReservedFixedBindings(
  isMac: boolean,
): readonly { id: string; label: string; combo: string }[] {
  return [
    { id: "fixed:settings", label: "打开设置", combo: "mod+," },
    { id: "fixed:zoom-in-eq", label: "界面放大缩小", combo: "mod+=" },
    { id: "fixed:zoom-in-shift-eq", label: "界面放大缩小", combo: "mod+shift+=" },
    { id: "fixed:zoom-in-plus", label: "界面放大缩小", combo: "mod+plus" },
    { id: "fixed:zoom-in-shift-plus", label: "界面放大缩小", combo: "mod+shift+plus" },
    { id: "fixed:zoom-out", label: "界面放大缩小", combo: "mod+-" },
    { id: "fixed:zoom-out-shift", label: "界面放大缩小", combo: "mod+shift+_" },
    { id: "fixed:zoom-out-shift-minus", label: "界面放大缩小", combo: "mod+shift+-" },
    { id: "fixed:find", label: "当前内容查找", combo: "mod+f" },
    { id: "fixed:reader-mode", label: "阅读 / 编辑切换", combo: READER_MODE_HOTKEY },
    { id: "fixed:close-chat", label: "关掉这段对话", combo: closeChatCombo(isMac) },
    ...(isMac
      ? [
          { id: "fixed:close-window", label: "关闭窗口", combo: "mod+shift+w" },
          { id: "fixed:nav-back", label: "后退", combo: "mod+[" },
          { id: "fixed:nav-forward", label: "前进", combo: "mod+]" },
        ]
      : [
          { id: "fixed:nav-back", label: "后退", combo: "alt+arrowleft" },
          { id: "fixed:nav-forward", label: "前进", combo: "alt+arrowright" },
        ]),
  ];
}

/** 快捷键录制态的按键决议（SettingsPage HotkeyCapture 用；与 DOM 解耦可单测）：
 *  输入法组词期间忽略；Esc 取消；纯修饰键/无修饰键忽略；与全局固定键或任一在用绑定冲突则拒绝；其余保存 */
export function captureDecision(
  e: {
    metaKey: boolean;
    ctrlKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
    key: string;
    isComposing?: boolean;
    keyCode?: number;
  },
  conflictsWith: readonly string[],
  opts?: { isMac?: boolean },
):
  | { action: "cancel" }
  | { action: "save"; combo: string }
  | { action: "conflict"; combo: string }
  | { action: "ignore" } {
  if (e.isComposing || e.keyCode === 229) return { action: "ignore" };
  if (e.key === "Escape") return { action: "cancel" };
  const combo = comboFromEvent(e);
  if (!combo) return { action: "ignore" };
  const reserved = getReservedFixedBindings(opts?.isMac ?? IS_MAC);
  if (
    reserved.some((r) => r.combo === combo) ||
    conflictsWith.some((c) => {
      const canon = canonicalCombo(c);
      return Boolean(canon) && canon === combo;
    })
  ) {
    return { action: "conflict", combo };
  }
  return { action: "save", combo };
}

/** 平台判定（App 标题栏收件箱等 mac 专属 chrome 用） */
export const IS_MAC =
  typeof navigator !== "undefined" && /mac/i.test(navigator.platform || "");

/** Windows 判定（字体光栅化差异需要 CSS 按平台区分，见 App.css） */
export const IS_WINDOWS =
  typeof navigator !== "undefined" &&
  (navigator.platform || "").startsWith("Win");

/** 组合串 → 展示标签（mod+k → ⌘K；非 mac 显示 Ctrl+K） */
export function comboLabel(combo: string): string {
  if (!combo) return "已禁用";
  const parsed = parseCombo(combo);
  if (!parsed) return "已禁用";
  const mods: string[] = [];
  if (parsed.mod) mods.push(IS_MAC ? "⌘" : "Ctrl+");
  if (parsed.shift) mods.push(IS_MAC ? "⇧" : "Shift+");
  if (parsed.alt) mods.push(IS_MAC ? "⌥" : "Alt+");
  const key = parsed.key;
  const keyLabel =
    key === "\\" ? "\\" : key === "+" ? "+" : key.length === 1 ? key.toUpperCase() : key;
  return mods.join("") + keyLabel;
}

/**
 * 计算当前真正生效的自定义快捷键映射（按 App.tsx 实际监听优先级扣掉固定键遮蔽与同组合后续被遮蔽项），
 * 供命令面板、顶栏提示与设置页统一展示（M15：已禁用或被抢先拦截的绑定不再对外冒充生效）。
 */
export function resolveEffectiveHotkeys(
  bindings: readonly { id: string; combo: string; enabled?: boolean }[],
  isMac = IS_MAC,
): Map<string, string> {
  const claimed = new Set<string>(getReservedFixedBindings(isMac).map((f) => f.combo));
  const effective = new Map<string, string>();
  for (const b of bindings) {
    if (b.enabled === false) {
      effective.set(b.id, "");
      continue;
    }
    const canon = canonicalCombo(b.combo);
    if (!canon || claimed.has(canon)) {
      effective.set(b.id, "");
      continue;
    }
    claimed.add(canon);
    effective.set(b.id, canon);
  }
  return effective;
}

/** 阅读区笔记栏「阅读/编辑」切换（ReaderOverlay 监听 → FilePreviewEditor modeTick 翻转）。
 *  mod = macOS ⌘ / Win·Linux Ctrl；焦点在右栏终端时不拦（Ctrl+E 是 readline 行尾） */
export const READER_MODE_HOTKEY = "mod+e";
