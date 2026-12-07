import BackgroundTasksPanel from "../components/BackgroundTasksPanel";
import { classifierNoticeAutoSkip, setClassifierNoticeAutoSkip } from "../cli-notices";
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  ArrowDown,
  ArrowUp,
  BookUser,
  Cat,
  ChartColumn,
  Globe,
  HardDrive,
  Info,
  Keyboard,
  LoaderCircle,
  MessageSquare,
  MessageSquareText,
  Palette,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  SquareTerminal,
  Stethoscope,
  X,
  type LucideIcon,
} from "lucide-react";
import appIconDark from "../assets/app-icon/dark.png";
import appIconLight from "../assets/app-icon/light.png";
import { resolveSettingSection, searchSettings, type SettingSectionId } from "../settings-search.ts";
import { PROFILES_PANE_REQ_KEY } from "../profiles-pane";
import FeishuSettingsCard from "../components/FeishuSettingsCard";
import MobileWorkbenchCard from "../components/MobileWorkbenchCard";
import MesaBuddy from "../components/MesaBuddy";
import { MesaMark } from "../components/MesaMark";
import { topbarQuickActionIcon } from "../components/TopbarQuickActions";
import {
  getTopbarQuickActionsSnapshot,
  isDefaultTopbarQuickActions,
  moveTopbarQuickAction,
  resetTopbarQuickActions,
  setTopbarQuickActions,
  subscribeTopbarQuickActions,
  toggleTopbarQuickAction,
  TOPBAR_QUICK_ACTIONS,
} from "../topbar-quick-actions";
import { normalizeBuddyStyle, type BuddyStyle } from "../buddy-sprite";
import RouteCheckCard from "../components/RouteCheckCard";
import { formatNoProxyLines, normalizeNoProxyInput } from "../route-check";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { isPermissionGranted, requestPermission } from "@tauri-apps/plugin-notification";
import { exit } from "@tauri-apps/plugin-process";
import { openSystemPermissionGuide, SystemPermissionsPanel } from "../components/SystemPermissionDialog";
import { applyTheme, useAppStore } from "../store";
import type { AppSettings } from "../store";
import {
  compactPrimaryActionClass,
  fieldClass,
  hoverRevealClass,
  MenuSelect,
  PageFrame,
  PageHeader,
  PaneNav,
  PaneSplit,
  PaneSearch,
  paneOutlineButtonClass,
  primaryActionClass,
  SegTabs,
  Toggle,
  InlineNotice,
} from "../components/PageFrame";
import {
  captureDecision,
  comboLabel,
  DEFAULT_FOCUS_RAIL_HOTKEY,
  DEFAULT_TOGGLE_SURFACE_HOTKEY,
  DEFAULT_NEW_PROJECT_HOTKEY,
  DEFAULT_RAIL_SEARCH_HOTKEY,
  DEFAULT_ASSISTANT_HOTKEY,
  DEFAULT_NEW_CHAT_HOTKEY,
  FIXED_HOTKEYS,
  hotkeyClashes,
  IS_MAC,
  IS_WINDOWS,
  PAGE_HOTKEY_DEFS,
} from "../hotkeys";
import { normalizeStartPage, START_PAGE_OPTIONS, type StartPageId } from "../start-page";
import { formatUiZoom, normalizeUiZoom, UI_ZOOM_STEPS } from "../ui-zoom";
import {
  canOneClickInstall,
  depMissingReason,
  installButtonHint,
  installGuidance,
  type DepItemDto,
  type DepPlatform,
  type DepTool,
} from "../dep-check";
import { DepInstallLog, useDepInstall, type DepInstallEntry } from "../dep-install";
import {
  NAV_CAPSULE_ITEM_IDS,
  normalizeNavCapsuleDelay,
  normalizeNavCapsuleDisplayMode,
  normalizeNavCapsuleVisibleItems,
  resolveStartupNavMode,
  type NavCapsuleItemId,
} from "../nav-capsule";
import {
  aiGatewayChoices,
  aiProfileChoices,
  parseAiProfileChoice,
  selectedAiProfileChoice,
} from "../ai-profile-choice";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { open as openDirectory } from "@tauri-apps/plugin-dialog";
import {
  TERMINAL_FONT_CHOICES,
  isKnownTerminalFont,
  monoFallbackStack,
  terminalFontStack,
} from "../terminal-font";
import type { CustomRuntimeDto, PricingPreviewDto, StorageEntryDto, UnpricedModelDto } from "../types";
import {
  emptyPricingRow,
  parsePricingFile,
  priceLabel,
  pricingRowProblem,
  serializePricingRows,
  type PricingRow,
} from "../pricing-rows";
import { AGENTS } from "../types";
import { getVersion } from "@tauri-apps/api/app";
import {
  collectFrontendDiagnostics,
  formatLogText,
  logLocalTime,
} from "../diagnostics";
import { setDevUpdatePreview, useAppUpdateInstall } from "../app-update-install";
import UpdateNotes from "../components/UpdateNotes";
import {
  UPDATE_ACTION_BUSY_CLASS,
  UpdateActionContent,
  UpdateInstallProgress,
  useUpdateProgressPreview,
} from "../components/UpdateProgressBar";
import { enableCodexWinSandbox } from "../components/CodexWinSandboxNotice";
import {
  appUpdateCheckedAtLabel,
  appUpdateRailLabel,
  appUpdateStatusHint,
  isDevPreviewUpdate,
} from "../app-update";

/** 七套深色主题：色板双格预览（左=侧栏色，右=内容底色）+ 名称 */
import {
  XTERM_PALETTES,
  PALETTE_PREVIEW_KEYS,
  AUTO_PALETTE,
  PALETTE_LIST,
  resolvePaletteId,
  themeDefaultPalette,
} from "../terminal-palettes";
import { THEMES, isCustomThemeId, isLightTheme } from "../themes";
import { followedTheme } from "../theme-follow";
import {
  CARSI_URL,
  instSessionLabel,
  type InstSessionStatus,
} from "../inst-access";
import appCss from "../App.css?raw";
import {
  parseThemeSwatchesFromCss,
  themeSwatchFor,
} from "../theme-swatch";
import { alertDialog, confirmDialog } from "../components/ConfirmDialog";
import FeedbackModal from "../components/FeedbackModal";
import ResearchProfileSection from "../components/ResearchProfileSection";
import {
  ThirdPartyNotices,
  loadThirdPartyNotices,
} from "../components/ThirdPartyNotices";
import { Modal } from "../components/Modal";
import {
  addCustomThemeCard,
  CUSTOM_THEME_CARDS_MAX,
  customThemeIdFromSeeds,
  DEFAULT_CUSTOM_THEME,
  deriveThemeTokens,
  nextCardName,
  normalizeCustomTheme,
  normalizeCustomThemeCards,
  normalizeHex,
  removeCustomThemeCard,
  renameCustomThemeCard,
  resolveCustomThemeCardId,
  seedsFromComputed,
  type CustomThemeCard,
  type CustomThemeSeeds,
} from "../custom-theme";
import { NAV_GROUPS, NAV_BOTTOM } from "../navigation";
import { NAV_ICONS } from "../navigation-icons";
import {
  CHROME_OPACITIES,
  chromeOpacityLabel,
  chromeOpacityShortLabel,
  normalizeChromeOpacity,
} from "../chrome-opacity";
import {
  CHAT_ACCENTS,
  CHAT_ACCENT_LABEL,
  CHAT_FONT_FAMILIES,
  CHAT_FONT_FAMILY_LABEL,
  CHAT_FONT_SIZES,
  CHAT_FONT_SIZE_LABEL,
  CHAT_SCROLLBARS,
  CHAT_SCROLLBAR_LABEL,
  normalizeChatAccent,
  normalizeChatFontFamily,
  normalizeChatFontSize,
  normalizeChatScrollbar,
  type ChatAccent,
  type ChatFontFamily,
  type ChatFontSize,
  type ChatScrollbar,
} from "../chat-style";
import { toast } from "../toast";
import { compact as compactTokens } from "../stats-insight";
import {
  reclaimableCacheEntries,
  storageClearConfirmText,
  storageSegments,
  summarizeStorage,
} from "../settings-storage";
import InternalSessionsCard from "../components/InternalSessionsCard";
import { collapseCarriageReturns } from "../stream-text";

// 调色板清单单一出处在 ../terminal-palettes（PALETTE_LIST，含亮暗标记）

/** 色卡预览：取共享调色板表的前 8 个 ANSI 标准色（与终端实际生效色一致） */
function paletteDots(id: string): string[] {
  const p = XTERM_PALETTES[id] ?? XTERM_PALETTES["dark-plus"];
  return PALETTE_PREVIEW_KEYS.map((k) => p[k]);
}

// 主题清单单一出处在 ../themes（命令面板共用）



/** 调色块：做成输入框形态（色块 + 名称 + 色值），整块点开系统取色器。
 *  不与主题小窗同形——原先同尺寸同版式，被看成又一排可选主题（2026-10-17） */
function ColorChip({
  label,
  value,
  onLive,
}: {
  label: string;
  value: string;
  onLive: (hex: string) => void;
}) {
  const hex = normalizeHex(value) ?? "#000000";
  return (
    <label className="relative inline-flex h-8 shrink-0 cursor-pointer items-center gap-2 rounded-md border border-field bg-canvas pl-1 pr-2.5 text-xs hover:border-l4">
      <span
        aria-hidden="true"
        className="h-6 w-6 shrink-0 rounded-sm ring-1 ring-hairline"
        style={{ background: hex }}
      />
      <span className="text-l3">{label}</span>
      <span className="font-mono text-micro text-l2">{hex}</span>
      <input
        type="color"
        aria-label={label}
        className="absolute inset-0 m-0 h-full w-full cursor-pointer border-0 p-0 opacity-0"
        value={hex}
        onInput={(e) => onLive((e.target as HTMLInputElement).value)}
        onChange={(e) => onLive(e.target.value)}
      />
    </label>
  );
}

/** 主题小窗：左栏竖条 + 画布 + 强调点，名称写在画布上用该主题自己的标题色。
 *  内置主题、另存色卡、未存自定义三处共用（原先三份手抄） */
function ThemeTile({
  name,
  rail,
  canvas,
  accent,
  ink,
  selected,
  title,
  onClick,
  onDoubleClick,
  nameSlot,
}: {
  name: string;
  rail: string;
  canvas: string;
  accent: string;
  ink: string;
  selected: boolean;
  title: string;
  onClick: () => void;
  onDoubleClick?: () => void;
  /** 替换名称位（色卡改名输入框） */
  nameSlot?: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      onDoubleClick={
        onDoubleClick
          ? (e) => {
              e.preventDefault();
              onDoubleClick();
            }
          : undefined
      }
      title={title}
      aria-pressed={selected}
      className={`h-14 w-full min-w-0 overflow-hidden rounded-md text-left ${
        selected ? "ring-2 ring-l1" : "ring-1 ring-hairline hover:ring-field"
      }`}
      style={{ background: canvas }}
    >
      <span className="flex h-full">
        <span className="w-2.5 shrink-0" style={{ background: rail }} aria-hidden="true" />
        <span className="flex min-w-0 flex-1 flex-col justify-between px-1.5 py-1.5">
          <span
            className="h-1.5 w-1.5 self-end rounded-full"
            style={{ background: accent }}
            aria-hidden="true"
          />
          {nameSlot ?? (
            <span className="truncate text-micro font-medium" style={{ color: ink }}>
              {name}
            </span>
          )}
        </span>
      </span>
    </button>
  );
}

/** 系统当前是否深色。跟随态下窗口外观交还系统，媒体查询读到的就是系统值 */
function systemIsDark(): boolean {
  return typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)").matches
    : true;
}

/** 终端分区顶部的预览：字体 / 字号 / 调色板改了当场看得到，不必切到运行页开一个标签。
 *  底与字色取主题的 editor-bg/fg 令牌（深色主题与终端 XTERM_BG_FG 逐字相同，浅色主题终端
 *  另取近白，差在肉眼分辨以下），ANSI 色取实际生效的调色板；中文行验证 CJK 回退 */
function TerminalPreview({
  family,
  fontSize,
  paletteId,
}: {
  family: string;
  fontSize: number;
  paletteId: string;
}) {
  const p = XTERM_PALETTES[paletteId] ?? XTERM_PALETTES["dark-plus"];
  const lines: { text: string; color?: string }[][] = [
    [{ text: "~/thesis ", color: p.blue }, { text: "$ ", color: p.brightBlack }, { text: "git status --short" }],
    [{ text: " M ", color: p.red }, { text: "manuscript/intro.md" }],
    [{ text: "?? ", color: p.red }, { text: "data/cleaned.csv" }],
    [{ text: "✓ ", color: p.green }, { text: "12 项检查通过  " }, { text: "⚠ 1 条警告", color: p.yellow }],
    [{ text: "→ ", color: p.cyan }, { text: "读取 references.bib  " }, { text: "0O 1lI {}[]", color: p.magenta }],
  ];
  return (
    <div
      aria-label="终端预览"
      role="img"
      className="mb-3 overflow-hidden rounded-xl px-4 py-3 ring-1 ring-hairline"
      style={{
        background: "var(--color-editor-bg)",
        color: "var(--color-editor-fg)",
        fontFamily: terminalFontStack(family, monoFallbackStack()),
        fontSize: `${Math.min(18, Math.max(11, fontSize))}px`,
        lineHeight: 1.35,
      }}
    >
      {lines.map((segs, i) => (
        <div key={i} className="whitespace-pre">
          {segs.map((seg, j) => (
            <span key={j} style={seg.color ? { color: seg.color } : undefined}>
              {seg.text}
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}

// fieldClass 自带 w-full：本页 Row 右列是收缩到内容的 auto 列，定宽控件（w-20/w-24/w-40）
// 追加的宽度类在 Tailwind 排序中会被 w-full 覆盖，故用去掉 w-full 的本页变体保持原宽度
// 2026-10-29 起设置页借鉴 Claude 设置页：输入 / 下拉为细边框、透明底、32px（原 10-18 的抬底胶囊 36px）
const fieldFixed = fieldClass
  .replace("w-full ", "")
  .replace("rounded-md", "rounded-lg")
  .replace("bg-canvas", "bg-canvas/75")
  .replace("py-1.5", "h-8");

/** 设置页按钮：细边按钮（同 Claude 设置页），行内操作与节标题动作统一一档 */
const ghostActionClass = paneOutlineButtonClass;
const secondaryActionClass = paneOutlineButtonClass;
const rowActionClass = paneOutlineButtonClass;

/** 自定义定价表格的列：前缀 · 币种 · 输入 / 输出 / 缓存读 / 缓存写 · 删除（表头与每行共用） */
const PRICING_GRID =
  "grid grid-cols-[minmax(120px,1fr)_6.5rem_repeat(4,4.75rem)_28px] items-center gap-2";

/** 「外部终端」下拉的选项按平台给（navigator.platform 在 WKWebView/Chromium 均可用） */
const EXTERNAL_TERMINALS: { id: string; label: string }[] = (() => {
  const p = navigator.platform || "";
  if (p.startsWith("Mac"))
    return [
      { id: "auto", label: "自动（Ghostty → iTerm → 终端）" },
      { id: "ghostty", label: "Ghostty" },
      { id: "iterm", label: "iTerm2" },
      { id: "terminal", label: "终端 Terminal.app" },
    ];
  if (p.startsWith("Win"))
    return [
      { id: "cmd", label: "命令提示符 (cmd)" },
      { id: "powershell", label: "PowerShell" },
    ];
  return [
    { id: "auto", label: "自动（按优先级探测）" },
    { id: "gnome-terminal", label: "GNOME Terminal" },
    { id: "konsole", label: "Konsole" },
    { id: "xfce4-terminal", label: "Xfce Terminal" },
    { id: "xterm", label: "XTerm" },
  ];
})();

/** 下拉当前值必须落在本平台选项里：Windows 旧存档 auto 回落到 cmd。 */
function externalTerminalSelectValue(stored: string | undefined): string {
  const ids = EXTERNAL_TERMINALS.map((t) => t.id);
  if (stored && ids.includes(stored)) return stored;
  return ids[0] ?? "auto";
}

/** 内置 AI 功能按功能独立配置的行（key 与后端 ai.rs FN_* 常量对应）。
 *  按用在哪里分三组，每行一句说明——「雷达解读」这类名字不说用在哪，新用户无从判断要不要单配 */
const AI_FN_GROUPS: { title: string; rows: { key: string; label: string; hint: string }[] }[] = [
  {
    title: "编程",
    rows: [
      { key: "commit", label: "提交信息", hint: "提交改动时起草说明" },
      { key: "pr", label: "PR 描述", hint: "开拉取请求时起草描述" },
      { key: "conflict", label: "冲突建议", hint: "合并冲突时给出选哪边的建议" },
    ],
  },
  {
    title: "对话与技能",
    rows: [
      { key: "summarize", label: "会话摘要 / 起名", hint: "对话列表的标题与摘要" },
      { key: "digest", label: "结论提炼", hint: "融合任务书" },
      { key: "distill", label: "沉淀为技能", hint: "把一段对话整理成技能" },
      { key: "skill-optimize", label: "优化合成技能", hint: "合并、改写已有技能" },
    ],
  },
  {
    title: "科研",
    rows: [
      { key: "translate", label: "翻译", hint: "阅读文献、技能页里的翻译" },
      { key: "watch-explain", label: "雷达解读", hint: "定时文献雷达命中后的解读" },
    ],
  },
];

/** 「启动时进入」每个去处的一句说明（下次启动生效） */
const START_PAGE_HINT: Record<StartPageId, string> = {
  "last-place": "下次启动生效；回到上次停着的课题、负责人私聊或对话，还没有项目时进专家团",
  workbench: "下次启动生效；每次先看专家团页",
  "last-chat": "下次启动生效；回到上次正看的对话",
  "last-project": "下次启动生效；回到最后那段对话所在的项目页",
  "new-chat": "下次启动生效；直接开一段空白对话",
};

/** 顺序同岛上：新对话插在工作台后面（2026-10-24 侧栏改版同步）；「运行」不上岛，这里也不列 */
const NAV_CAPSULE_SETTING_ITEMS: { id: NavCapsuleItemId; label: string; Icon: LucideIcon }[] = [
  ...NAV_GROUPS.flatMap((group) =>
    group.items.filter((item) => item.id !== "terminal").flatMap((item) => [
      { id: item.id as NavCapsuleItemId, label: item.label, Icon: item.Icon },
      ...(item.id === "workbench"
        ? [{ id: "quick-chat" as NavCapsuleItemId, label: "新对话", Icon: NAV_ICONS.quickChat }]
        : []),
    ]),
  ),
  ...NAV_BOTTOM.map((item) => ({
    id: item.id as NavCapsuleItemId,
    label: item.label,
    Icon: item.Icon,
  })),
];

/** 诊断日志条目（与后端 logbuf::LogEntryDto 对应） */
type LogEntry = { ts: string; level: string; source: string; message: string };

/** 精确注意力标记支持清单条目（与后端 hooks::HookSupportDto 对应） */
type HookSupport = {
  agent: string;
  supported: boolean;
  note?: string | null;
  configPath?: string | null;
  /** Mesa 拉起时自动带精确事件（启动参数 / CLI 自带通道，不改用户配置），不给开关 */
  auto?: boolean;
};

/** 可一键安装的字体预设：下拉字体名 → 后端字体 id（内置/系统/自定义不在安装范围） */
const INSTALLABLE_FONTS: Record<string, string> = {
  "Maple Mono NF CN": "maple",
  "Sarasa Mono SC": "sarasa",
  Iosevka: "iosevka",
};

/** 与后端 fonts::FontStatusDto / FontInstallDto 对应 */
type FontStatus = { id: string; family: string; installed: boolean };
type FontInstallResult = { ok: boolean; output: string };

/** 「本机占用」条形图色阶：取主题令牌，换主题自动跟随；最后一档（灰）给「其他」 */
const STORAGE_TONES = [
  "var(--color-cta)",
  "var(--color-ok-text)",
  "var(--color-link)",
  "var(--color-warn-text)",
  "var(--color-err-text)",
  "var(--color-l4)",
];

/** 字节数白话：设置页「数据与存储」用（1 位小数，KB 起跳） */
function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 10 ? 0 : 1)} ${units[i]}`;
}

/** 分区清单：顺序即导航顺序。description 是分区标题下那一行，回答「这里管什么」 */
const SETTING_NAV: {
  id: SettingSectionId;
  label: string;
  group: "basic" | "ai" | "system";
  icon: LucideIcon;
  description: string;
}[] = [
  { id: "appearance", label: "外观", group: "basic", icon: Palette, description: "主题配色、窗口透明度、界面大小、应用图标与顶栏快捷按钮" },
  { id: "chat", label: "聊天", group: "basic", icon: MessageSquareText, description: "对话字体排版、行内代码配色、默认工作界面与新对话显示" },
  { id: "pet", label: "宠物与助手", group: "basic", icon: Cat, description: "助手形象、桌面悬浮宠物与聊天输入框栖息宠物" },
  { id: "terminal", label: "终端", group: "basic", icon: SquareTerminal, description: "内置终端显示与字体、外部终端与自定义运行时" },
  { id: "startup", label: "通用", group: "basic", icon: SlidersHorizontal, description: "启动页面、关闭行为、导航与顶部灵动岛、系统通知与权限" },
  { id: "hotkeys", label: "快捷键", group: "basic", icon: Keyboard, description: "点绑定钮后按下新组合即保存，Esc 取消" },
  { id: "integration", label: "AI 与 Agent", group: "ai", icon: Sparkles, description: "内置 AI 模型、会话自动命名、出图、环境变量与注意力标记" },
  { id: "collab", label: "手机与协作", group: "ai", icon: Smartphone, description: "手机工作台、给导师或同门的只读围观链接与飞书机器人" },
  { id: "profile", label: "研究档案", group: "ai", icon: BookUser, description: "跨项目的研究习惯（AI 开工时带上）与读过的文献总表" },
  { id: "stats", label: "用量与预算", group: "ai", icon: ChartColumn, description: "汇率折算、每日安全上限、防超额拦截与自定义价目" },
  { id: "network", label: "网络", group: "system", icon: Globe, description: "出网代理、线路体检、下载镜像与学校图书馆" },
  { id: "diag", label: "诊断", group: "system", icon: Stethoscope, description: "排障用的诊断包、生效配置、依赖体检、后台任务与应用日志" },
  { id: "storage", label: "数据与存储", group: "system", icon: HardDrive, description: "工作副本位置、本机磁盘占用、缓存清理、内部对话与卸载" },
  { id: "about", label: "更新与关于", group: "system", icon: Info, description: "版本更新、开源许可、隐私说明与发送反馈" },
];

const SETTING_NAV_GROUPS: readonly { id: "basic" | "ai" | "system"; label: string }[] = [
  { id: "basic", label: "常用" },
  { id: "ai", label: "AI 与协作" },
  { id: "system", label: "系统" },
];

/** 依赖体检指引文案的平台参数（installGuidance 显式传参，纯逻辑不读平台） */
const DEP_PLATFORM: DepPlatform = IS_MAC ? "mac" : IS_WINDOWS ? "win" : "linux";

/** 依赖体检单行状态：ok = ✓ + 版本 + 路径；缺失/CLT stub = ✗ + 说明 +
 *  一键安装钮（渠道允许时）或指引文案；安装进行/结果跟随该行展示 */
function DepStatusLine({
  label,
  purpose,
  busy = false,
  item,
  tool,
  channel,
  entry,
  onInstall,
}: {
  label: string;
  /** 白话用途（普通用户不认识 PyMuPDF / Pillow 这类名字），缺失时跟在名字后面 */
  purpose?: string;
  /** 同一批安装正在别的行进行（拼图两库一起装），本行按钮也锁住 */
  busy?: boolean;
  item: DepItemDto;
  tool: DepTool;
  channel: string;
  entry: DepInstallEntry;
  onInstall: (tool: DepTool) => void;
}) {
  if (item.status === "ok") {
    return (
      <div className="flex items-center gap-2 py-1 text-xs">
        <span className="text-ok-text">✓</span>
        <span className="text-l2">{label}</span>
        <span className="text-l4">{item.version ?? "版本未知"}</span>
        {item.path && (
          <span className="min-w-0 truncate font-mono text-l4" title={item.path}>
            {item.path}
          </span>
        )}
      </div>
    );
  }
  const reason = depMissingReason(item);
  const hint = installButtonHint(tool, item.prereq, channel);
  return (
    <div className="py-1 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-err-text">✗</span>
        <span className="text-l2">{label}</span>
        {purpose && <span className="text-l3">{purpose}</span>}
        <span className="text-l4">{reason}</span>
        {/* 有具体原因（如残留环境变量）时装不装都一样，不给安装按钮误导人去重装 */}
        {item.note ? null : canOneClickInstall(tool, channel, item.prereq) ? (
          <>
            <button
              onClick={() => onInstall(tool)}
              disabled={entry.running || busy}
              className={`${rowActionClass} shrink-0`}
            >
              {entry.running || busy
                ? "安装中…"
                : item.status === "clt_stub"
                  ? "安装"
                  : "一键安装"}
            </button>
            {hint && !entry.running && !busy && <span className="text-l4">{hint}</span>}
          </>
        ) : (
          <span className="text-l4">
            {installGuidance(tool, channel, DEP_PLATFORM, item.prereq)}
          </span>
        )}
      </div>
      <DepInstallLog entry={entry} />
    </div>
  );
}

/** 版本行的构建信息：macOS aarch64 标「Apple 芯片」——用户看得懂的叫法；
 *  Intel 自构建版在这里就能认出来，不用撞「平台不在更新清单」的错 */
function buildInfoSuffix(
  b: { os: string; arch: string; channel: string } | null,
): string | undefined {
  if (!b) return undefined;
  const os = b.os === "macos" ? "macOS" : b.os === "windows" ? "Windows" : b.os;
  const arch =
    b.os === "macos" && b.arch === "aarch64"
      ? "Apple 芯片"
      : b.arch === "x86_64"
        ? "x64"
        : b.arch;
  return `${os} · ${arch}${b.channel === "dev" ? " · 开发模式" : ""}`;
}

/** 「开源许可与致谢」只读浮层：复用全站 Modal 壳（Esc / 遮罩 / 关闭钮 + 焦点陷阱）。
 *  内容与帮助菜单 → 关于的许可内页同一个组件（ThirdPartyNotices）：致谢与数据来源一页、
 *  组件许可一页（可搜索） */
function NoticesOverlay({ text, onClose }: { text: string; onClose: () => void }) {
  return (
    <Modal
      open
      onClose={onClose}
      title="开源许可与致谢"
      description="Mesa 按 Apache-2.0 发布；下面是它用到的开源组件、字体与数据来源。"
      size="lg"
    >
      <ThirdPartyNotices text={text} />
    </Modal>
  );
}

/** modal 模式下右栏顶部已画出分区大标题与副说明，Section 内不再重复画 h2 */
const HideSectionHeaderContext = React.createContext(false);

/** 导航选中的分区始终展开；分区标题不是折叠操作。标题与说明取自 SETTING_NAV，两处不会写岔 */
function Section({
  id,
  active,
  children,
}: {
  id: SettingSectionId;
  active: string;
  children: React.ReactNode;
}) {
  const hideHeader = React.useContext(HideSectionHeaderContext);
  if (id !== active) return null;
  const nav = SETTING_NAV.find((n) => n.id === id);
  return (
    <section>
      {!hideHeader && (
        <header className="mb-4 px-0.5">
          <h2 className="text-base font-semibold text-l1">{nav?.label}</h2>
        </header>
      )}
      <div>{groupRows(children)}</div>
    </section>
  );
}

/** 分区内的小节标题：紧贴下方圆角分组设置卡 */
function SubHeading({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="mb-2 mt-6 px-0.5 first:mt-0">
      <h3 className="text-xs font-semibold tracking-wide text-l2">{title}</h3>
      {hint && <p className="mt-0.5 text-xs leading-5 text-l3">{hint}</p>}
    </div>
  );
}

/** 标签旁的 ⓘ：说不完的说明挂在它的悬浮上，可聚焦，键盘与读屏也拿得到全文（Row 与 Card 共用） */
function InfoTip({ text }: { text: string }) {
  return (
    <span
      tabIndex={0}
      role="img"
      aria-label={text}
      title={text}
      className="inline-flex shrink-0 cursor-help rounded-sm text-l4 outline-none hover:text-l2 focus-visible:text-l1 focus-visible:ring-1 focus-visible:ring-field"
    >
      <Info aria-hidden="true" className="h-3 w-3" />
    </span>
  );
}

/** 成组编辑器：头 = 标题 + 一句说明 + 右侧动作，下面收进圆角 .ccode-well 卡片 */
function Card({
  title,
  hint,
  hintTitle,
  action,
  children,
}: {
  title?: React.ReactNode;
  hint?: React.ReactNode;
  /** 同 Row 的 labelTitle：一句 hint 说不完的，挂在标题旁的 ⓘ 上 */
  hintTitle?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="mt-6 first:mt-0">
      {(title || action) && (
        <div className="mb-2 flex items-start justify-between gap-3 px-0.5">
          <div className="min-w-0">
            {title && (
              <div className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-l2">
                <span>{title}</span>
                {hintTitle && <InfoTip text={hintTitle} />}
              </div>
            )}
            {hint && <p className="mt-0.5 text-xs leading-5 text-l3">{hint}</p>}
          </div>
          {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
        </div>
      )}
      <div className="ccode-well overflow-hidden rounded-xl border border-hairline px-4 py-1.5">{children}</div>
    </div>
  );
}

/** 卡内列表行：功能名在左、控件靠右，宽屏由外层 grid 排成双列 */
function CardRow({
  label,
  hint,
  title,
  children,
}: {
  label: string;
  hint?: string;
  title?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="group flex min-h-11 items-center justify-between gap-3 border-b border-hairline py-2.5 last:border-b-0">
      <div className="min-w-0" title={title}>
        <div className="truncate text-sm font-medium text-l1">{label}</div>
        {hint && <p className="mt-0.5 truncate text-xs leading-4 text-l3">{hint}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}

function Row({
  label,
  hint,
  labelTitle,
  extra,
  align = "center",
  disabled = false,
  children,
}: {
  label: string;
  hint?: string;
  /** 文案克制（v3.88）：说不完的机制说明压成一句 hint，全文挂标签旁的 ⓘ 上悬浮可读 */
  labelTitle?: string;
  /** 行下方全宽区域（如字体安装的流式输出），不传不渲染 */
  extra?: React.ReactNode;
  /** 右侧控件高于一行（按钮 + 折叠 / 候选列表 / 图标块）时用 start：
   *  居中会让左标签掉到控件中段，看着和首个控件对不齐 */
  align?: "center" | "start";
  /** 前置条件不满足：整行弱化且不可点（灵动岛组在非隐藏导航形态下） */
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      aria-disabled={disabled || undefined}
      className={`flex flex-wrap gap-x-6 gap-y-2 py-3 ${
        align === "center" ? "items-center" : "items-start"
      } ${disabled ? "pointer-events-none opacity-50" : ""}`}
    >
      <div className={`min-w-[12rem] flex-1 ${align === "start" ? "pt-1" : ""}`}>
        <div className="flex items-center gap-1.5 text-sm font-medium text-l1">
          <span>{label}</span>
          {labelTitle && <InfoTip text={labelTitle} />}
        </div>
        {hint && <p className="mt-0.5 max-w-xl text-xs leading-relaxed text-l3">{hint}</p>}
      </div>
      <div className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">{children}</div>
      {extra && <div className="basis-full">{extra}</div>}
    </div>
  );
}

/** 连续的 Row 收进圆角 .ccode-well 设置分组卡，内部发丝线分隔 */
function RowGroup({ children }: { children: React.ReactNode }) {
  return (
    <div className="ccode-well mt-2 divide-y divide-hairline overflow-hidden rounded-xl border border-hairline px-4">
      {children}
    </div>
  );
}

/** 展开 Fragment 后，把相邻的 Row / TerminalShellRow 合成一个 RowGroup；其余（SubHeading / Card / 自定义块）原样。 */
function groupRows(children: React.ReactNode): React.ReactNode[] {
  const flat: React.ReactNode[] = [];
  const collect = (nodes: React.ReactNode) => {
    React.Children.forEach(nodes, (child) => {
      if (React.isValidElement<{ children?: React.ReactNode }>(child) && child.type === React.Fragment) {
        collect(child.props.children);
      } else if (child !== null && child !== undefined && typeof child !== "boolean") {
        flat.push(child);
      }
    });
  };
  collect(children);
  const out: React.ReactNode[] = [];
  let run: React.ReactElement[] = [];
  const flush = () => {
    if (run.length === 0) return;
    out.push(<RowGroup key={`rows-${out.length}`}>{run}</RowGroup>);
    run = [];
  };
  for (const child of flat) {
    if (React.isValidElement(child) && (child.type === Row || child.type === TerminalShellRow)) {
      run.push(child);
    } else {
      flush();
      out.push(child);
    }
  }
  flush();
  return out;
}

/** 应用图标外观三选一（设置 → 外观）。「跟随系统」预览深浅各半，说明它会自己变 */
const APP_ICON_STYLES: { id: "system" | "dark" | "light"; label: string }[] = [
  { id: "system", label: "跟随系统" },
  { id: "dark", label: "深色" },
  { id: "light", label: "浅色" },
];

function AppIconPicker({
  value,
  onChange,
}: {
  value: "system" | "dark" | "light";
  onChange: (style: "system" | "dark" | "light") => void;
}) {
  return (
    <div role="radiogroup" aria-label="应用图标" className="flex flex-wrap gap-2">
      {APP_ICON_STYLES.map((opt) => {
        const selected = value === opt.id;
        return (
          <button
            key={opt.id}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => onChange(opt.id)}
            className={`flex w-[5.5rem] flex-col items-center gap-1.5 rounded-md px-2 pb-1.5 pt-2.5 text-xs transition-colors ${
              selected
                ? "bg-seg-sel text-l1 ring-2 ring-l1"
                : "text-l3 ring-1 ring-hairline hover:bg-hover hover:text-l1"
            }`}
          >
            {opt.id === "system" ? (
              <span aria-hidden="true" className="relative h-10 w-10">
                <img src={appIconDark} alt="" className="absolute inset-0 h-10 w-10 [clip-path:inset(0_50%_0_0)]" />
                <img src={appIconLight} alt="" className="absolute inset-0 h-10 w-10 [clip-path:inset(0_0_0_50%)]" />
              </span>
            ) : (
              <img
                src={opt.id === "dark" ? appIconDark : appIconLight}
                alt=""
                aria-hidden="true"
                className="h-10 w-10"
              />
            )}
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/** 快捷键录制钮：点击进入监听态，按下新组合即保存；Esc 或点击别处取消，与另一绑定冲突时拒绝并提示。
 *  macOS WKWebView 点击 button 默认不给键盘焦点，onKeyDown 挂按钮上永远收不到按键；
 *  监听态改挂 window 级 capture 监听（capture 先于 App.tsx 的 bubble 全局快捷键触发，
 *  stopImmediatePropagation 把同节点其余监听一并压过），退出监听态即卸载。
 *  监听态由父级 capturing id 受控：全页同时最多一行在录，点击行外即取消
 *  （否则残留的窗口级监听会一直吞掉全部按键） */
function HotkeyCapture({
  id,
  value,
  defaultValue,
  conflictsWith,
  clashWith,
  onSave,
  capturing,
  setCapturing,
}: {
  id: string;
  /** 当前绑定（"" = 已禁用） */
  value: string;
  defaultValue: string;
  /** 其余在用的绑定值，用于防冲突（空串不计） */
  conflictsWith: string[];
  /** 存下的绑定已经和这一条撞了（hotkeyClashes 给的另一条名字）：按下去只会到排在前面那条 */
  clashWith?: string;
  onSave: (combo: string) => void;
  /** 当前处于监听态的行 id（null = 没有行在录） */
  capturing: string | null;
  setCapturing: (id: string | null) => void;
}) {
  const listening = capturing === id;
  const [conflict, setConflict] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!listening) return;
    const onKey = (e: KeyboardEvent) => {
      // 录制期间吞掉全部按键：防默认行为（如 ⌘K 的浏览器动作）与全局快捷键触发
      e.preventDefault();
      e.stopImmediatePropagation();
      const d = captureDecision(e, conflictsWith);
      if (d.action === "cancel") {
        setCapturing(null);
        setConflict(false);
      } else if (d.action === "conflict") {
        // 留在监听态，可继续按其他组合
        setConflict(true);
      } else if (d.action === "save") {
        onSave(d.combo);
        setConflict(false);
        setCapturing(null);
      }
      // ignore：纯修饰键/无修饰键，继续等待
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [listening, conflictsWith, onSave, setCapturing]);

  useEffect(() => {
    if (!listening) return;
    const onMouseDown = (e: MouseEvent) => {
      if (
        rootRef.current &&
        e.target instanceof Node &&
        !rootRef.current.contains(e.target)
      ) {
        setCapturing(null);
        setConflict(false);
      }
    };
    window.addEventListener("mousedown", onMouseDown, true);
    return () => window.removeEventListener("mousedown", onMouseDown, true);
  }, [listening, setCapturing]);

  return (
    <span
      ref={rootRef}
      className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs"
    >
      {conflict && <span className="text-err-text">与其他快捷键冲突</span>}
      {!conflict && clashWith && !listening && (
        <span className="text-err-text">和「{clashWith}」重复</span>
      )}
      {/* 「恢复」放在按键左侧占位，「禁用」紧贴按键右侧：既保证各行按键竖向对齐，又避免未修改行在按键与「禁用」之间裂出大段空隙 */}
      <button
        type="button"
        tabIndex={value !== defaultValue ? undefined : -1}
        aria-hidden={value !== defaultValue ? undefined : true}
        onClick={() => {
          setCapturing(null);
          onSave(defaultValue);
        }}
        className={`${ghostActionClass} shrink-0 ${value !== defaultValue ? "" : "invisible"}`}
        title={`恢复默认 ${comboLabel(defaultValue)}`}
      >
        恢复
      </button>
      <button
        type="button"
        onClick={() => setCapturing(id)}
        className={`inline-flex h-7 min-w-14 shrink-0 items-center justify-center rounded-md border px-2 font-mono ${
          listening
            ? "border-cta-bd bg-inset text-cta-pill-text"
            : conflict || clashWith
              ? "border-err-text/50 text-err-text"
              : value === ""
                ? "border-dashed border-hairline bg-transparent text-l4"
                : "border-field bg-inset text-l2"
        }`}
        title={clashWith && !listening ? `和「${clashWith}」重复，按下去只会到排在前面的那一个；点这里换一个，或点「恢复」` : undefined}
      >
        {listening ? "按下新快捷键…" : comboLabel(value)}
      </button>
      <button
        type="button"
        tabIndex={value !== "" ? undefined : -1}
        aria-hidden={value !== "" ? undefined : true}
        onClick={() => {
          setCapturing(null);
          onSave("");
        }}
        className={`${ghostActionClass} shrink-0 ${value !== "" ? hoverRevealClass : "invisible"}`}
      >
        禁用
      </button>
    </span>
  );
}

/** 快捷键分区内容：页切八行 + 全局四行 + 固定的几个（只列出）；录制互斥态 capturing 在此层持有。
 *  2026-10-24 侧栏改版同步：页切顺序与字同侧栏（工作台 · 运行 · 搜对话 · 项目…），新增新对话、光标移到侧栏 */
function HotkeysSection({
  settings,
  patch,
}: {
  settings: AppSettings | null;
  patch: (p: Partial<AppSettings>) => void;
}) {
  const [capturing, setCapturing] = useState<string | null>(null);
  const palette = settings?.hotkeyPalette ?? "mod+k";
  const chrome = settings?.hotkeyHideChrome ?? "mod+\\";
  const newChat = settings?.hotkeyNewChat ?? DEFAULT_NEW_CHAT_HOTKEY;
  const focusRail = settings?.hotkeyFocusRail ?? DEFAULT_FOCUS_RAIL_HOTKEY;
  const toggleSurface = settings?.hotkeyToggleSurface ?? DEFAULT_TOGGLE_SURFACE_HOTKEY;
  const newProject = settings?.hotkeyNewProject ?? DEFAULT_NEW_PROJECT_HOTKEY;
  const railSearch = settings?.hotkeyRailSearch ?? DEFAULT_RAIL_SEARCH_HOTKEY;
  const assistant = settings?.hotkeyAssistant ?? DEFAULT_ASSISTANT_HOTKEY;
  const pageSwitchOn = settings?.hotkeyPageSwitch !== false;
  const pageCombo = (id: string) =>
    settings?.hotkeyPages?.[id] ??
    PAGE_HOTKEY_DEFS.find((p) => p.id === id)?.combo ??
    "";
  const pageCombos = PAGE_HOTKEY_DEFS.map((p) => pageCombo(p.id));
  // 存量撞车（录制时会拒，但重排前存下的旧绑定会撞）：页面八条只在总开关开着时参与，关着它们本就不生效
  const clashes = hotkeyClashes([
    ...(pageSwitchOn
      ? PAGE_HOTKEY_DEFS.map((p) => ({ id: p.id, label: p.label, combo: pageCombo(p.id) }))
      : []),
    { id: "newChat", label: "新对话", combo: newChat },
    { id: "newProject", label: "新项目", combo: newProject },
    { id: "railSearch", label: "搜索对话和项目", combo: railSearch },
    { id: "assistant", label: "项目助手", combo: assistant },
    { id: "focusRail", label: "在侧栏里选对话", combo: focusRail },
    { id: "toggleSurface", label: "聊天 / 终端", combo: toggleSurface },
    { id: "palette", label: "命令面板", combo: palette },
    { id: "chrome", label: "隐藏侧栏", combo: chrome },
  ]);

  return (
    <>
      {/* 成组编辑器统一内容卡（design-system 设置页条目）：「页面快捷键」「全局快捷键」
          各收一张卡，卡内标准列表行 = 功能名在左、控件靠右，宽屏双列；行不铺底色块。
          「页面切换」总开关管的就是这张卡，放进卡头，不再单独占一行悬在卡外 */}
      <Card
        title="页面快捷键"
        hint={
          pageSwitchOn
            ? "一键直达下面八个页面，编号同侧栏从上到下"
            : "已关闭：下面八个绑定暂不生效，仍可先改好"
        }
        hintTitle="「运行」不占编号，回到对话点侧栏里那一段"
        action={
          <Toggle
            checked={pageSwitchOn}
            onChange={(v) => void patch({ hotkeyPageSwitch: v })}
            label="页面切换"
          />
        }
      >
        {/* 总开关关闭时整组弱化示意（仍可编辑，方便先配好再开）；按内容区自身宽度切双列 */}
        <div className={`grid grid-cols-1 gap-x-8 @min-[42rem]/settings:grid-cols-2 @min-[42rem]/settings:[&>*:nth-last-child(2):nth-child(odd)]:border-b-0 ${pageSwitchOn ? "" : "opacity-50"}`}>
          {PAGE_HOTKEY_DEFS.map((p) => (
            <CardRow key={p.id} label={p.label} title={p.hint}>
              <HotkeyCapture
                id={p.id}
                value={pageCombo(p.id)}
                clashWith={clashes.get(p.id)}
                defaultValue={p.combo}
                conflictsWith={[
                  palette,
                  chrome,
                  newChat,
                  focusRail,
                  toggleSurface,
                  newProject,
                  railSearch,
                  assistant,
                  ...PAGE_HOTKEY_DEFS.filter((x) => x.id !== p.id).map(
                    (x) => pageCombo(x.id),
                  ),
                ]}
                onSave={(combo) =>
                  void patch({
                    hotkeyPages: {
                      ...(settings?.hotkeyPages ?? {}),
                      [p.id]: combo,
                    },
                  })
                }
                capturing={capturing}
                setCapturing={setCapturing}
              />
            </CardRow>
          ))}
        </div>
      </Card>
      <Card title="全局快捷键" hint="在任何页面都生效；「聊天 / 终端」只在运行页">
        <div className="grid grid-cols-1 gap-x-8 @min-[42rem]/settings:grid-cols-2 @min-[42rem]/settings:[&>*:nth-last-child(2):nth-child(odd)]:border-b-0">
          <CardRow
            label="新对话"
            title={
              IS_MAC
                ? "同侧栏「新对话」：开一段空白对话。正在输入框里写字时也能按；菜单栏「文件 → 新对话」固定是 ⌘N"
                : "同侧栏「新对话」：开一段空白对话。正在输入框里写字时也能按；光标在终端里时让给终端"
            }
          >
            <HotkeyCapture
              id="newChat"
              value={newChat}
              clashWith={clashes.get("newChat")}
              defaultValue={DEFAULT_NEW_CHAT_HOTKEY}
              conflictsWith={[palette, chrome, focusRail, toggleSurface, newProject, railSearch, assistant, ...pageCombos]}
              onSave={(combo) => void patch({ hotkeyNewChat: combo })}
              capturing={capturing}
              setCapturing={setCapturing}
            />
          </CardRow>
          <CardRow
            label="新项目"
            title="同侧栏「新项目」里的「新建项目…」：起个名字建一个新文件夹；添加已有文件夹在侧栏按钮的菜单里"
          >
            <HotkeyCapture
              id="newProject"
              value={newProject}
              clashWith={clashes.get("newProject")}
              defaultValue={DEFAULT_NEW_PROJECT_HOTKEY}
              conflictsWith={[palette, chrome, newChat, focusRail, toggleSurface, railSearch, assistant, ...pageCombos]}
              onSave={(combo) => void patch({ hotkeyNewProject: combo })}
              capturing={capturing}
              setCapturing={setCapturing}
            />
          </CardRow>
          <CardRow
            label="搜索对话和项目"
            title="同标题栏放大镜：按名字找对话和项目；侧栏收成图标或隐藏时项目树临时探出来"
          >
            <HotkeyCapture
              id="railSearch"
              value={railSearch}
              clashWith={clashes.get("railSearch")}
              defaultValue={DEFAULT_RAIL_SEARCH_HOTKEY}
              conflictsWith={[palette, chrome, newChat, focusRail, toggleSurface, newProject, assistant, ...pageCombos]}
              onSave={(combo) => void patch({ hotkeyRailSearch: combo })}
              capturing={capturing}
              setCapturing={setCapturing}
            />
          </CardRow>
          <CardRow
            label="项目助手"
            title="打开 / 收起项目助手：问的是项目页上次看的那个项目；同命令面板里的「问项目助手」"
          >
            <HotkeyCapture
              id="assistant"
              value={assistant}
              clashWith={clashes.get("assistant")}
              defaultValue={DEFAULT_ASSISTANT_HOTKEY}
              conflictsWith={[palette, chrome, newChat, focusRail, toggleSurface, newProject, railSearch, ...pageCombos]}
              onSave={(combo) => void patch({ hotkeyAssistant: combo })}
              capturing={capturing}
              setCapturing={setCapturing}
            />
          </CardRow>
          <CardRow
            label="在侧栏里选对话"
            title="光标移到侧栏里正看着的那段，之后 ↑ ↓ 选、回车打开、← → 收起 / 展开课题；侧栏收成图标或隐藏时项目树临时探出来"
          >
            <HotkeyCapture
              id="focusRail"
              value={focusRail}
              clashWith={clashes.get("focusRail")}
              defaultValue={DEFAULT_FOCUS_RAIL_HOTKEY}
              conflictsWith={[palette, chrome, newChat, toggleSurface, newProject, railSearch, assistant, ...pageCombos]}
              onSave={(combo) => void patch({ hotkeyFocusRail: combo })}
              capturing={capturing}
              setCapturing={setCapturing}
            />
          </CardRow>
          <CardRow
            label="聊天 / 终端"
            title="在运行页里按：同右上角 >_，在聊天和这段对话的终端之间来回切；光标在终端里也能按"
          >
            <HotkeyCapture
              id="toggleSurface"
              value={toggleSurface}
              clashWith={clashes.get("toggleSurface")}
              defaultValue={DEFAULT_TOGGLE_SURFACE_HOTKEY}
              conflictsWith={[palette, chrome, newChat, focusRail, newProject, railSearch, assistant, ...pageCombos]}
              onSave={(combo) => void patch({ hotkeyToggleSurface: combo })}
              capturing={capturing}
              setCapturing={setCapturing}
            />
          </CardRow>
          <CardRow label="命令面板" title="页面跳转 / 主题 / 侧栏">
            <HotkeyCapture
              id="palette"
              value={palette}
              clashWith={clashes.get("palette")}
              defaultValue="mod+k"
              conflictsWith={[chrome, newChat, focusRail, toggleSurface, newProject, railSearch, assistant, ...pageCombos]}
              onSave={(combo) => void patch({ hotkeyPalette: combo })}
              capturing={capturing}
              setCapturing={setCapturing}
            />
          </CardRow>
          <CardRow label="隐藏侧栏" title="界面只剩工作内容">
            <HotkeyCapture
              id="chrome"
              value={chrome}
              clashWith={clashes.get("chrome")}
              // JSX 属性里的字符串不认反斜杠转义："mod+\\" 会是两个反斜杠，和真绑定对不上（原先「恢复」常亮、点了还会存坏）
              defaultValue={"mod+\\"}
              conflictsWith={[palette, newChat, focusRail, toggleSurface, newProject, railSearch, assistant, ...pageCombos]}
              onSave={(combo) => void patch({ hotkeyHideChrome: combo })}
              capturing={capturing}
              setCapturing={setCapturing}
            />
          </CardRow>
        </div>
      </Card>
      {/* 改不了的几个也列出来（Ctrl+Tab 换对话、侧栏里 ↑↓ 等），免得只能在说明书里找 */}
      <Card title="固定快捷键">
        <div className="grid grid-cols-1 gap-x-8 @min-[42rem]/settings:grid-cols-2 @min-[42rem]/settings:[&>*:nth-last-child(2):nth-child(odd)]:border-b-0">
          {FIXED_HOTKEYS.map((k) => (
            <CardRow key={k.label} label={k.label} title={k.hint}>
              {/* 只读：左右镜像「恢复 / 禁用」占位，与上方两张卡的绑定钮竖向对齐 */}
              <span className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs">
                <span className={`${ghostActionClass} invisible shrink-0`} aria-hidden="true">恢复</span>
                <kbd className="inline-flex h-7 min-w-14 items-center justify-center rounded-md border border-hairline px-2 font-mono text-l3">
                  {IS_MAC ? k.mac : k.other}
                </kbd>
                <span className={`${ghostActionClass} invisible shrink-0`} aria-hidden="true">禁用</span>
              </span>
            </CardRow>
          ))}
        </div>
      </Card>
    </>
  );
}

/** 内置终端用哪个 shell：候选只列本机找得到的（后端 terminal_shell_options），选了没装的启动时回落自动 */
function TerminalShellRow({
  value,
  onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}) {
  const [options, setOptions] = useState<{ id: string; label: string; path: string }[]>([]);
  useEffect(() => {
    invoke<{ id: string; label: string; path: string }[]>("terminal_shell_options")
      .then(setOptions)
      .catch(() => setOptions([]));
  }, []);
  const missing = value !== "auto" && options.length > 0 && !options.some((o) => o.id === value);
  return (
    <Row
      label="内置终端 shell"
      hint={
        missing
          ? "选的 shell 本机找不到，新开的终端用自动"
          : IS_WINDOWS
            ? "新开的终端生效。自动 = Windows PowerShell；运行脚本固定用 Git Bash"
            : "新开的终端生效。自动 = 系统默认 shell"
      }
      labelTitle={options.map((o) => `${o.label}：${o.path}`).join("\n") || undefined}
    >
      <MenuSelect
        aria-label="内置终端 shell"
        className="w-48 max-w-full"
        value={missing ? "auto" : value}
        onChange={onChange}
        options={[
          { value: "auto", label: "自动" },
          ...options.map((o) => ({ value: o.id, label: o.label })),
        ]}
      />
    </Row>
  );
}

/** 一键卸载：清 Mesa 自己的数据，课题文件夹不动。确认两次，第二次要原样输入「卸载」。 */
function UninstallRow() {
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState(false);
  const [typed, setTyped] = useState("");
  async function uninstall() {
    if (busy || typed.trim() !== "卸载") return;
    setBusy(true);
    try {
      const result = await invoke<{
        trashed: string[];
        errors: string[];
        deferred: string[];
      }>("uninstall_mesa");
      if (result.errors.length > 0 && result.trashed.length === 0) {
        // 一个目录都没移走：应用还完整，留在原处让人处理后重试
        await alertDialog(
          `卸载没有完成，Mesa 的目录一个都没移走：\n${result.errors.join("\n")}`,
        );
        setBusy(false);
        return;
      }
      // 移走过任何目录就必须退出（配置目录可能已在回收站，继续跑会写出半套新数据），没清掉的列给人退出后手动处理。
      // 界面记忆（最近项目、偏好等 ccode.* 键）在 WebView 的 localStorage 里，后端够不到；
      // 后端中途拒绝（如 Windows 上还有终端开在 Mesa 目录里）时会走 catch，设置不丢
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (key?.startsWith("ccode.")) localStorage.removeItem(key);
      }
      const notes: string[] = [];
      if (result.errors.length > 0) {
        notes.push(`有 ${result.errors.length} 项没能清掉，退出后请手动处理：\n${result.errors.join("\n")}`);
      }
      // Windows：网页数据目录被 Mesa 自己占着，运行中删不掉
      if (result.deferred.length > 0) {
        notes.push(`以下目录 Mesa 运行时被自身占用，退出后请手动删除：\n${result.deferred.join("\n")}`);
      }
      if (notes.length > 0) await alertDialog(notes.join("\n\n"));
      await exit(0);
    } catch (reason) {
      await alertDialog(`卸载没有完成：${String(reason)}`);
      setBusy(false);
    }
  }
  return (
    <div className="ccode-well mt-2 rounded-xl border border-hairline px-4 py-3">
      <div className="flex items-center gap-3">
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium text-l1">卸载 Mesa</span>
          <span className="mt-0.5 block text-xs leading-relaxed text-l3">
            本机数据移入回收站，课题文件夹保留
          </span>
        </span>
        <button
          type="button"
          disabled={busy}
          onClick={() => void (async () => {
            const ok = await confirmDialog(
              "卸载 Mesa 的本机数据？\n\n" +
                "配置、密钥、技能库、会话索引和工作副本移入回收站；课题文件夹、论文和各家 AI 自己的会话不动。\n\n" +
                "应用本身要另外删：Mac 把 Mesa.app 拖进废纸篓，Windows 在「设置 → 应用」里卸载。",
              { danger: true, confirmText: "继续", focusCancel: true },
            );
            if (ok) setArmed(true);
          })()}
          className="inline-flex h-8 shrink-0 items-center justify-center rounded-lg border border-err-text/40 px-3.5 text-xs font-medium text-err-text transition-colors hover:bg-hover disabled:opacity-50"
        >
          卸载…
        </button>
      </div>
      {armed && (
        <form
          className="mt-2 flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void uninstall();
          }}
        >
          <input
            autoFocus
            value={typed}
            disabled={busy}
            onChange={(event) => setTyped(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setArmed(false);
                setTyped("");
              }
            }}
            placeholder="输入「卸载」"
            aria-label="输入卸载以确认"
            className={`${fieldClass} min-w-0 flex-1`}
          />
          <button
            type="submit"
            disabled={busy || typed.trim() !== "卸载"}
            className="inline-flex h-8 shrink-0 items-center justify-center rounded-md border border-err-text/40 px-3 text-xs font-medium text-err-text transition-colors hover:bg-hover disabled:opacity-50"
          >
            {busy ? "正在卸载…" : "确认卸载"}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setArmed(false);
              setTyped("");
            }}
            className={`${ghostActionClass} shrink-0`}
          >
            取消
          </button>
        </form>
      )}
    </div>
  );
}

/** 自定义运行时：低频功能，平时只列已登记的条目；表单点「＋ 添加」或「编辑」才展开
 *  （原先五个空输入框常驻，是终端分区最占地方的东西，「添加」还被挤出首屏，2026-10-17） */
function CustomRuntimeBlock({
  onError,
  onNotice,
}: {
  onError: (msg: string) => void;
  onNotice: (msg: string) => void;
}) {
  const [list, setList] = useState<CustomRuntimeDto[]>([]);
  const [name, setName] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [cwd, setCwd] = useState("");
  const [envText, setEnvText] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  async function reload() {
    try {
      setList(await invoke<CustomRuntimeDto[]>("list_custom_runtimes"));
    } catch (e) {
      onError(String(e));
    }
  }

  useEffect(() => {
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function closeForm() {
    setEditingId(null);
    setName("");
    setCommand("");
    setArgs("");
    setCwd("");
    setEnvText("");
    setFormOpen(false);
  }

  async function save() {
    setBusy(true);
    try {
      const argList = args
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const lines = envText
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line && !line.startsWith("#"));
      const invalid = lines.find((line) => {
        const i = line.indexOf("=");
        return i <= 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(line.slice(0, i).trim());
      });
      if (invalid) throw new Error(`环境变量格式无效：${invalid}`);
      const env = Object.fromEntries(
        lines
          .filter((line) => line.includes("="))
          .map((line) => {
            const i = line.indexOf("=");
            return [line.slice(0, i).trim(), line.slice(i + 1)];
          }),
      );
      await invoke("save_custom_runtime", {
        id: editingId,
        name,
        command,
        args: argList,
        env,
        cwd: cwd.trim() || null,
      });
      closeForm();
      onNotice("已保存自定义运行时");
      await reload();
    } catch (e) {
      onError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="自定义运行时"
      hint="把本机一条命令登记成终端里可选的一项"
      hintTitle="当普通终端跑：不提供密钥、不解析会话。命令写绝对路径，或终端里直接能运行的命令名"
      action={
        !formOpen && (
          <button
            type="button"
            className={`${ghostActionClass} shrink-0`}
            onClick={() => setFormOpen(true)}
          >
            ＋ 添加
          </button>
        )
      }
    >
      {list.length === 0 && !formOpen && (
        <p className="px-1 py-1 text-xs text-l4">
          还没有登记
        </p>
      )}
      {list.length > 0 && (
        <ul className="space-y-0.5">
          {list.map((r) => (
            <li
              key={r.id}
              className="group flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-hover"
            >
              <span className="min-w-0 flex-1 truncate text-sm text-l2">
                {r.name}
                <span className="ml-2 font-mono text-micro text-l4">
                  {[r.command, ...r.args].join(" ")}
                </span>
              </span>
              <button
                type="button"
                className={`${ghostActionClass} ${hoverRevealClass} shrink-0 text-micro`}
                onClick={() => {
                  setEditingId(r.id);
                  setName(r.name);
                  setCommand(r.command);
                  setArgs(r.args.join(" "));
                  setCwd(r.cwd ?? "");
                  setEnvText(Object.entries(r.env ?? {}).map(([k, v]) => `${k}=${v}`).join("\n"));
                  setFormOpen(true);
                }}
              >
                编辑
              </button>
              <button
                type="button"
                className={`${ghostActionClass} ${hoverRevealClass} shrink-0 text-micro`}
                onClick={() => {
                  void (async () => {
                    if (
                      !(await confirmDialog(
                        `删除自定义运行时「${r.name}」？登记的命令会从列表里去掉，已有终端标签不受影响。`,
                        { danger: true },
                      ))
                    )
                      return;
                    try {
                      await invoke("delete_custom_runtime", { id: r.id });
                      await reload();
                      onNotice(`已删除自定义运行时「${r.name}」`);
                    } catch (e) {
                      onError(String(e));
                    }
                  })();
                }}
              >
                删除
              </button>
            </li>
          ))}
        </ul>
      )}
      {formOpen && (
        <form
          className={list.length > 0 ? "mt-3" : ""}
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && name.trim() && command.trim()) void save();
          }}
        >
          {/* 表单按「是什么 → 怎么跑 → 在哪跑」排成两列，环境变量多行占整宽 */}
          <div className="grid grid-cols-1 gap-2 @min-[36rem]/settings:grid-cols-2">
            <input
              className={`${fieldFixed} w-full`}
              placeholder="名称"
              aria-label="运行时名称"
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <input
              className={`${fieldFixed} w-full font-mono text-xs`}
              placeholder="命令（绝对路径或命令名）"
              aria-label="命令"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
            />
            <input
              className={`${fieldFixed} w-full font-mono text-xs`}
              placeholder="参数（可选，空格分开）"
              aria-label="参数"
              value={args}
              onChange={(e) => setArgs(e.target.value)}
            />
            <input
              className={`${fieldFixed} w-full font-mono text-xs`}
              placeholder="默认工作目录（可选，只在没有项目目录时用）"
              aria-label="默认工作目录"
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
            />
            <textarea
              className={`${fieldFixed} h-auto w-full py-1.5 font-mono text-xs @min-[36rem]/settings:col-span-2`}
              placeholder={"环境变量（可选，每行 KEY=VALUE）"}
              aria-label="环境变量"
              value={envText}
              onChange={(e) => setEnvText(e.target.value)}
              rows={2}
            />
          </div>
          <div className="mt-2 flex justify-end gap-2">
            <button type="button" className={`${ghostActionClass} shrink-0`} onClick={closeForm}>
              取消
            </button>
            <button
              type="submit"
              className={`${rowActionClass} shrink-0`}
              disabled={busy || !name.trim() || !command.trim()}
            >
              {editingId ? "保存修改" : "添加"}
            </button>
          </div>
        </form>
      )}
    </Card>
  );
}

export default function SettingsPage({
  visible,
  mode = "page",
  onClose,
  onOpenFeedback,
}: {
  visible: boolean;
  /** modal：作为浮在聊天层上的左右分栏设置大窗渲染；page：独立整页（测试与回退兼容） */
  mode?: "page" | "modal";
  onClose?: () => void;
  onOpenFeedback?: () => void;
}) {
  const settings = useAppStore((s) => s.settings);
  const loadSettings = useAppStore((s) => s.loadSettings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const profiles = useAppStore((s) => s.profiles);
  const gateways = useAppStore((s) => s.gateways);
  const gatewayAiChoices = aiGatewayChoices(gateways);
  const profileAiChoices = aiProfileChoices(
    profiles,
    (id) => AGENTS.find((a) => a.id === id)?.label ?? id,
  );
  const aiChoices = [
    ...gatewayAiChoices,
    ...(gatewayAiChoices.length > 0
      ? profileAiChoices.map((c) => ({ ...c, group: "Agent 连接" }))
      : profileAiChoices),
  ];
  const loadAll = useAppStore((s) => s.loadAll);
  const appUpdate = useAppStore((s) => s.appUpdate);
  const appUpdateStatus = useAppStore((s) => s.appUpdateStatus);
  const appUpdateError = useAppStore((s) => s.appUpdateError);
  const appUpdateCheckedAt = useAppStore((s) => s.appUpdateCheckedAt);
  const checkAppUpdate = useAppStore((s) => s.checkAppUpdate);
  // 依赖体检（诊断区 Row）：store 共享，启动时已静默探测一次；一键安装完成后就地刷新
  const depCheck = useAppStore((s) => s.depCheck);
  const depCheckBusy = useAppStore((s) => s.depCheckBusy);
  const depCheckError = useAppStore((s) => s.depCheckError);
  const refreshDepCheck = useAppStore((s) => s.refreshDepCheck);
  const depInstall = useDepInstall((_tool, res) => {
    // xcode 渠道只是触发系统弹窗（versionAfter 恒 null），装没装完都靠「重新检测」收口
    if (res.ok && res.method !== "xcode") void refreshDepCheck();
  });
  // 外部「跳设置页并选中分区」的一次性请求（收件箱 dep: 条目发起）
  const settingsSectionReq = useAppStore((s) => s.settingsSectionReq);
  const setSettingsSectionReq = useAppStore((s) => s.setSettingsSectionReq);
  const [error, setError] = useState<string | null>(null);
  // 下载并安装：与帮助菜单「检查更新」弹窗同一流程（app-update-install.ts）
  const {
    installing,
    phase: installPhase,
    progress: installProgress,
    error: installError,
    install: installUpdate,
  } = useAppUpdateInstall();
  // 开发版「预览更新进度」：模拟数据，不下载不安装
  const updatePreview = useUpdateProgressPreview();
  const autoOpenedUpdate = useRef(false);
  const [notice, setNotice] = useState<
    string | { text: string; openPath: string } | null
  >(null);
  // 成功横幅统一在这里收：原先各处自己 setTimeout(清空)，后一条提示会被前一条的计时器提前抹掉。
  // 停留时长随字数走（引导类长句要读得完），带「打开」的给足 10 秒；错误横幅不自动消失
  useEffect(() => {
    if (!notice) return;
    const text = typeof notice === "string" ? notice : notice.text;
    const ms =
      typeof notice === "string"
        ? Math.min(15000, Math.max(5000, text.length * 150))
        : 10000;
    const timer = window.setTimeout(() => setNotice(null), ms);
    return () => window.clearTimeout(timer);
  }, [notice]);
  // 恢复上次查看的分区（HIG settings.md「Restore the most recently viewed pane」）：
  // 常改的设置往往连着改几次，每次都弹回「外观」要重新点。非法/清空的存量值回落外观。
  const [activeSection, setActiveSection] = useState<SettingSectionId>(() => {
    try {
      return resolveSettingSection(localStorage.getItem("ccode.settings.section")) ?? "appearance";
    } catch {
      return "appearance";
    }
  });
  // 外部深链与「有更新切到更新分区」也会改 activeSection，统一在这里落盘
  useEffect(() => {
    try {
      localStorage.setItem("ccode.settings.section", activeSection);
    } catch {
      /* 私密模式等场景写不进就算了，不影响当次会话 */
    }
  }, [activeSection]);
  /** 设置页搜索：只筛左侧分区，不做逐行高亮（见 settings-search.ts 的说明） */
  const [sectionQuery, setSectionQuery] = useState("");
  /** 命中的分区 id（按相关度）。空查询 = 全部。 */
  const matchedSections = useMemo(
    () => searchSettings(sectionQuery).map((hit) => hit.id),
    [sectionQuery],
  );
  const contentRef = useRef<HTMLDivElement>(null);
  // 数值输入的本地草稿（失焦/回车才提交，避免每击键一次 IPC）
  const [fontSize, setFontSize] = useState("");
  const [fontFamily, setFontFamily] = useState("JetBrains Mono");
  const [customFont, setCustomFont] = useState("");
  const [scrollback, setScrollback] = useState("");
  const [rate, setRate] = useState("");
  const [dailySpendGuard, setDailySpendGuard] = useState("");
  const [outboundProxy, setOutboundProxy] = useState("");
  const [sharedEnvText, setSharedEnvText] = useState("");
  const [customDraft, setCustomDraft] = useState<CustomThemeSeeds | null>(null);
  const customPatchTimer = useRef<number | null>(null);
  const [savingCard, setSavingCard] = useState(false);
  const [cardNameDraft, setCardNameDraft] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [outboundNoProxy, setOutboundNoProxy] = useState("");


  // 机构访问（高校/研究所全文通道）：前缀与登录页草稿 + 会话状态（值在后端 0600 文件，这里只有统计态）
  const [institutionalPrefix, setInstitutionalPrefix] = useState("");
  const [instStatus, setInstStatus] = useState<InstSessionStatus | null>(null);
  const [instBusy, setInstBusy] = useState<"login" | "clear" | null>(null);
  // 出网代理自动检测：候选由后端读系统代理/环境变量/常见端口产出，点选才写入
  const [proxyDetecting, setProxyDetecting] = useState(false);
  const [proxyCandidates, setProxyCandidates] = useState<
    { url: string; source: string; alive: boolean }[] | null
  >(null);
  // 自定义定价的表格草稿（与 pricing.json 互转见 pricing-rows.ts，后端 pricing.rs 同口径校验）
  const [pricingRows, setPricingRows] = useState<PricingRow[]>([]);
  // 文件里已有的 _rate 原样保留（汇率主入口是上方「汇率」设置项，这里只为了不丢数据）
  const [pricingRateExtra, setPricingRateExtra] = useState<number | null>(null);
  const [pricingDirty, setPricingDirty] = useState(false);
  // 未提交草稿标记（ref 镜像供 effect 内读取）：settings 变化（如切主题）时不覆盖正在编辑的输入框
  const draftDirty = useRef(new Set<string>());
  const pricingDirtyRef = useRef(false);
  function markPricingDirty(d: boolean) {
    pricingDirtyRef.current = d;
    setPricingDirty(d);
  }
  const [savingPricing, setSavingPricing] = useState(false);
  // 每行「不填时按什么价 · 管到哪些模型」：前缀改了停 300ms 再问后端（同用量页的定价链口径）
  const [pricingPreview, setPricingPreview] = useState<Record<string, PricingPreviewDto>>({});
  const pricingPrefixKey = [...new Set(pricingRows.map((r) => r.prefix.trim()).filter(Boolean))].join("\n");
  useEffect(() => {
    if (!visible || activeSection !== "stats" || !pricingPrefixKey) return;
    const timer = setTimeout(() => {
      invoke<PricingPreviewDto[]>("usage_pricing_preview", { prefixes: pricingPrefixKey.split("\n") })
        .then((list) => setPricingPreview(Object.fromEntries(list.map((d) => [d.prefix, d]))))
        .catch(() => {}); // 只是辅助说明，读不到就不显示
    }, 300);
    return () => clearTimeout(timer);
  }, [visible, activeSection, pricingPrefixKey]);
  // 查不到价格的模型（用量页分区可见时拉一次，保存定价后重拉）
  const [unpriced, setUnpriced] = useState<UnpricedModelDto[] | null>(null);
  async function loadUnpriced() {
    try {
      setUnpriced(await invoke<UnpricedModelDto[]>("usage_unpriced_models"));
    } catch {
      setUnpriced(null); // 只是辅助清单，读不到就不显示，不打断定价编辑
    }
  }
  // 诊断日志（进程内环形缓冲，分区展开时拉最近 100 条）
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [diagnosticsExporting, setDiagnosticsExporting] = useState(false);
  // 生效配置快照导出进行态（排查九家 Agent 配置漂移用）
  const [configDumpExporting, setConfigDumpExporting] = useState(false);
  // 可安装字体预设的安装状态（id → installed）：进页面查一次缓存，安装成功后刷新
  const [fontStatus, setFontStatus] = useState<Record<string, boolean>>({});
  // 字体安装进行态 / 实时输出 / 最近结果；target 记录本次安装的字体 id（切换选择后隐藏旧输出）
  const [fontInstalling, setFontInstalling] = useState(false);
  const [fontInstallOutput, setFontInstallOutput] = useState("");
  const [fontInstallResult, setFontInstallResult] =
    useState<FontInstallResult | null>(null);
  const [fontInstallTarget, setFontInstallTarget] = useState<string | null>(
    null,
  );
  // 应用版本（「关于」分区）：Tauri 从 tauri.conf.json 取，与打包产物一致
  const [appVersion, setAppVersion] = useState<string | null>(null);
  // 构建信息（「关于」分区）：平台/架构/渠道，辨认自己装的是哪种包（Intel 自构建版等）
  const [buildInfo, setBuildInfo] = useState<{
    os: string;
    arch: string;
    channel: string;
  } | null>(null);
  // 第三方许可清单：首次点「查看开源许可」才拉（几百 KB 文本，不值得常驻）
  const [noticesText, setNoticesText] = useState<string | null>(null);
  const [noticesOpen, setNoticesOpen] = useState(false);
  // 「反馈与提需求」行的表单弹层（与顶栏帮助菜单共用同一个 FeedbackModal 组件）
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  // 精确注意力标记支持清单（九家全列出，支持与否与备注以后端注册表为准）
  const [hookSupport, setHookSupport] = useState<HookSupport[]>([]);
  // Claude 计费说明自动略过（cli-notices.ts，只记在本机 localStorage）
  const [noticeSkip, setNoticeSkip] = useState(classifierNoticeAutoSkip);
  const [hookSupportError, setHookSupportError] = useState<string | null>(null);
  async function loadHookSupport() {
    try {
      setHookSupport(await invoke<HookSupport[]>("hooks_attention_support"));
      setHookSupportError(null);
    } catch (e) {
      setHookSupportError(`注意力标记支持清单加载失败：${String(e)}`);
    }
  }
  useEffect(() => {
    if (!visible) return;
    const el = contentRef.current;
    if (!el) return;
    if (mode === "modal") {
      // 悬浮设置大窗右侧自带独立滚动容器，切换分区时回顶
      el.scrollTop = 0;
      return;
    }
    // 整页模式只在内容顶已滚到吸顶页头底下时才拉回（64px = scroll-mt-16）：窄宽度下分区栏在内容上方，
    // 无条件拉回会一打开就把分区栏滚出视口
    if (el.getBoundingClientRect().top < 64) el.scrollIntoView({ block: "start", inline: "nearest" });
  }, [activeSection, visible, mode]);

  // 应用数据占用：选中「数据与存储」时读一次（递归求目录大小，不适合常驻轮询）
  const [storage, setStorage] = useState<StorageEntryDto[] | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [orphanWorktrees, setOrphanWorktrees] = useState<
    { path: string; label: string; bytes: number; approx: boolean; reason: string }[] | null
  >(null);
  const [pruningOrphans, setPruningOrphans] = useState(false);
  // 真实用户家目录：工作副本可换到别的盘后，不能再从条目路径反推（会把组头错折成 ~/ccode）
  const [homeDir, setHomeDir] = useState("");
  async function loadStorage() {
    try {
      void invoke<string>("home_dir").then(setHomeDir).catch(() => {});
      const [entries, orphans] = await Promise.all([
        invoke<StorageEntryDto[]>("app_storage_usage"),
        invoke<{ path: string; label: string; bytes: number; approx: boolean; reason: string }[]>(
          "scan_orphan_worktrees",
        ).catch(() => []),
      ]);
      setStorage(entries);
      setOrphanWorktrees(orphans);
    } catch {
      setStorage(null);
      setStorageError("存储占用统计失败，请稍后重试。");
    }
  }
  useEffect(() => {
    if (
      visible &&
      activeSection === "storage" &&
      storage === null
    ) {
      setStorageError(null);
      void loadStorage();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, activeSection]);

  /** 工作副本家目录换位置：选目录 → 说清只管新建的 → 后端校验落盘；path 为 null = 恢复默认 */
  const [movingRoot, setMovingRoot] = useState(false);
  async function changeWorkspaceRoot(restoreDefault: boolean) {
    setError(null);
    let target: string | null = null;
    if (!restoreDefault) {
      const picked = await openDirectory({
        directory: true,
        multiple: false,
        title: "选择存放工作副本的文件夹（Mesa 会在里面建 ccode 目录）",
      });
      if (typeof picked !== "string") return;
      target = picked;
    }
    const where = target ? `${target.replace(/[\\/]+$/, "")}${IS_WINDOWS ? "\\" : "/"}ccode` : "~/ccode";
    const ok = await confirmDialog(
      `以后新建的工作副本放进 ${where}？\n\n` +
        "已有的不搬，留在原处照常使用。",
      { confirmText: target ? "使用这个位置" : "恢复默认", focusCancel: false },
    );
    if (!ok) return;
    setMovingRoot(true);
    try {
      const next = await invoke<AppSettings>("set_workspace_root", { path: target });
      useAppStore.setState({ settings: next });
      setNotice(target ? `工作副本位置已改为 ${where}` : "工作副本位置已恢复默认");
      setStorage(null);
      await loadStorage();
    } catch (e) {
      const message = String(e);
      setError(message);
      toast(`设置工作副本位置失败：${message}`, "error");
    } finally {
      setMovingRoot(false);
    }
  }

  /** 清理一项可清理的应用数据（后端白名单把关，整目录移回收站）；先确认、后重统计 */
  const [clearingStorage, setClearingStorage] = useState<string | null>(null);
  async function clearStorage(entry: StorageEntryDto) {
    const ok = await confirmDialog(
      storageClearConfirmText(entry.id, entry.label, formatBytes(entry.bytes)),
      { danger: true, confirmText: "移到回收站", focusCancel: true },
    );
    if (!ok) return;
    setClearingStorage(entry.id);
    setError(null);
    try {
      await invoke("clear_storage_entry", { id: entry.id });
      setNotice(`已把「${entry.label}」移到回收站`);
      await loadStorage();
    } catch (e) {
      const message = String(e);
      setError(message);
      toast(`清理失败：${message}`, "error");
    } finally {
      setClearingStorage(null);
    }
  }

  /** 一键清理零风险缓存项（tmp 截图预览缓存 / checkpoints 回退点 / aside-threads 侧边对话，不含 pin 快照） */
  async function clearSafeCaches(entries: StorageEntryDto[], totalBytes: number) {
    if (entries.length === 0 || clearingStorage !== null) return;
    const names = entries.map((e) => `${e.label}（${formatBytes(e.bytes)}）`).join("、");
    const ok = await confirmDialog(
      `一键清理可安全释放的缓存（共 ${formatBytes(totalBytes)}）？\n\n将移入回收站：${names}。\n\n不会改动你的项目文件、主对话历史、pin 快照或配置备份。`,
      { danger: true, confirmText: "移到回收站", focusCancel: true },
    );
    if (!ok) return;
    setClearingStorage("__bulk__");
    setError(null);
    try {
      for (const e of entries) {
        await invoke("clear_storage_entry", { id: e.id });
      }
      setNotice(`已清理 ${entries.length} 项缓存（约 ${formatBytes(totalBytes)}），可从回收站找回`);
      await loadStorage();
    } catch (e) {
      const message = String(e);
      setError(message);
      toast(`批量清理失败：${message}`, "error");
    } finally {
      setClearingStorage(null);
    }
  }

  async function pruneOrphans(targets: { path: string; label: string; bytes: number }[]) {
    if (targets.length === 0 || pruningOrphans) return;
    const total = targets.reduce((s, x) => s + x.bytes, 0);
    const ok = await confirmDialog(
      `将 ${targets.length} 个已失效的孤儿工作树（约 ${formatBytes(total)}）移到系统回收站？\n\n这些目录指向的原仓库或工作树元数据已不存在，移入回收站后仍可手动找回。`,
      { danger: true, confirmText: "移到回收站", focusCancel: true },
    );
    if (!ok) return;
    setPruningOrphans(true);
    setError(null);
    try {
      const count = await invoke<number>("prune_orphan_worktrees", {
        paths: targets.map((t) => t.path),
      });
      setNotice(`已移走 ${count} 个失效工作树`);
      await loadStorage();
    } catch (e) {
      const message = String(e);
      setError(message);
      toast(`清理失效工作树失败：${message}`, "error");
    } finally {
      setPruningOrphans(false);
    }
  }

  useEffect(() => {
    if (!visible) return;
    loadSettings().catch((e) => setError(String(e)));
    refreshFontStatus();
  }, [visible, loadSettings]);

  useEffect(() => {
    if (!visible || activeSection !== "integration") return;
    if (profiles.length === 0)
      loadAll().catch((e) => setError(`连接配置加载失败：${String(e)}`));
    if (hookSupport.length === 0 && !hookSupportError) void loadHookSupport();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, activeSection]);

  useEffect(() => {
    // 「更新与关于」的当前版本与弹窗左下角版本标都要读本机版本；构建架构信息仅在打开「更新与关于」时拉一次
    if (!visible) return;
    if (appVersion === null && (mode === "modal" || activeSection === "about")) {
      getVersion()
        .then(setAppVersion)
        .catch(() => {
          if (mode !== "modal") toast("应用版本读取失败", "warning");
        });
    }
    if (buildInfo === null && activeSection === "about") {
      invoke<{ os: string; arch: string; channel: string }>("build_info")
        .then(setBuildInfo)
        .catch(() => setBuildInfo(null));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, mode, activeSection]);

  /** 打开「开源许可」浮层：清单文本懒加载一次，失败提示不弹层 */
  async function openNotices() {
    const text = noticesText ?? (await loadThirdPartyNotices());
    if (text === null) return;
    setNoticesText(text);
    setNoticesOpen(true);
  }

  useEffect(() => {
    if (!visible || activeSection !== "stats") return;
    void loadUnpriced();
    if (pricingDirtyRef.current) return;
    invoke<string>("read_pricing_file")
      .then((t) => {
        try {
          const { rows, rate } = parsePricingFile(t);
          setPricingRows(rows);
          setPricingRateExtra(rate);
        } catch (e) {
          setPricingRows([]);
          setPricingRateExtra(null);
          setError(`pricing.json 解析失败（${e}），编辑后保存将覆盖原文件`);
        }
        markPricingDirty(false);
      })
      .catch((e) => setError(String(e)));
  }, [visible, activeSection]);

  // settings 到达后同步草稿（正在编辑、未提交的输入框跳过）
  useEffect(() => {
    if (settings) {
      const dirty = draftDirty.current;
      if (!dirty.has("fontSize"))
        setFontSize(String(settings.terminalFontSize));
      if (!dirty.has("scrollback")) setScrollback(String(settings.scrollback));
      if (!dirty.has("rate")) setRate(String(settings.rateUsdCny));
      if (!dirty.has("dailySpendGuard")) {
        setDailySpendGuard(
          settings.dailySpendGuardUsd && settings.dailySpendGuardUsd > 0
            ? String(settings.dailySpendGuardUsd)
            : "",
        );
      }
      if (!dirty.has("outboundProxy"))
        setOutboundProxy(settings.outboundProxy ?? "");
      if (!dirty.has("sharedEnv"))
        setSharedEnvText(
          Object.entries(settings.sharedEnv ?? {})
            .map(([k, v]) => `${k}=${v}`)
            .join("\n"),
        );
      if (!dirty.has("outboundNoProxy"))
        setOutboundNoProxy(formatNoProxyLines(settings.outboundNoProxy));
      if (!dirty.has("institutionalPrefix"))
        setInstitutionalPrefix(settings.institutionalPrefix ?? "");
      if (!dirty.has("customFont")) {
        const fam = settings.terminalFontFamily ?? "JetBrains Mono";
        if (isKnownTerminalFont(fam)) {
          setFontFamily(fam);
        } else {
          setFontFamily("__custom__");
          setCustomFont(fam);
        }
      }
    }
  }, [settings]);

  // 机构访问：网络分区展开时拉会话状态；登录窗自动保存成功事件到达即刷新
  async function loadInstStatus() {
    try {
      setInstStatus(await invoke<InstSessionStatus>("inst_session_status"));
    } catch (e) {
      setError(`机构访问状态加载失败：${String(e)}`);
    }
  }
  useEffect(() => {
    if (!visible || activeSection !== "network") return;
    void loadInstStatus();
  }, [visible, activeSection]);
  useEffect(() => {
    if (!visible) return;
    const un = listen<{ credible?: boolean; empty?: boolean }>(
      "inst-session-captured",
      (e) => {
        // 入口页一打开的 pre-auth Cookie 也算「保存」，但真取全文只会报会话过期——
        // 如实区分（2026-09-17 审计：旧文案在用户还没登录时就说「可以取全文了」）；
        // 空罐事件是窗里全部登出，文案不得再说「检测到入口会话」
        if (e.payload?.empty) {
          setNotice("登录窗里的会话已全部退出，本地保存的会话已同步清空");
        } else {
          setNotice(
            e.payload?.credible === false
              ? "已检测到入口页会话——完成机构登录后会自动更新"
              : "机构登录会话已保存",
          );
        }
        void loadInstStatus();
      },
    );
    return () => {
      void un.then((f) => f());
    };
  }, [visible]);

  /** 出网代理检测：后端读系统代理/环境变量/常见端口，候选点选才写入 */
  async function detectProxy() {
    setProxyDetecting(true);
    setError(null);
    try {
      setProxyCandidates(
        await invoke<{ url: string; source: string; alive: boolean }[]>(
          "detect_outbound_proxy",
        ),
      );
    } catch (e) {
      setError(`代理检测失败：${String(e)}`);
    } finally {
      setProxyDetecting(false);
    }
  }

  function applyProxyCandidate(url: string) {
    draftDirty.current.delete("outboundProxy");
    setOutboundProxy(url);
    void patch({ outboundProxy: url });
    // 选完即收：候选列表是挑选工具，选中后留在页面上只剩噪音（2026-09-17 用户实测）
    setProxyCandidates(null);
  }

  /** 打开机构登录（通道 B）：默认走系统浏览器——真实浏览器干浏览器的事，
   *  登录一次后浏览器 profile 持续有效；文献下载由收货通道/浏览器桥接走 papers/。
   *  什么都不填也行：默认开 CARSI 高校联盟入口（选学校 → 登录 → 顺手点进一个数据库） */
  /** CARSI：在浏览器里打开，选学校登录（登录状态留在浏览器里，Mesa 看不到也不记） */
  async function openCarsi() {
    setInstBusy("login");
    setError(null);
    try {
      await invoke("inst_browser_open", { url: CARSI_URL });
      setNotice("已在浏览器里打开 CARSI：选你的学校登录，再点进要用的出版商");
    } catch (e) {
      setError(String(e));
    } finally {
      setInstBusy(null);
    }
  }

  /** 校外访问链接：在浏览器里打开它，用学校账号登录一次（登录状态留在浏览器里，Mesa 看不到也不存） */
  async function openInstLogin() {
    const url = institutionalPrefix.trim();
    if (!/^https?:\/\//i.test(url)) {
      setError("校外访问链接要以 http:// 或 https:// 开头");
      return;
    }
    setInstBusy("login");
    setError(null);
    try {
      await invoke("inst_browser_open", { url });
      setNotice("已在浏览器里打开学校的登录页，登录后就能下载");
    } catch (e) {
      setError(String(e));
    } finally {
      setInstBusy(null);
    }
  }


  async function clearInstSession() {
    setInstBusy("clear");
    setError(null);
    try {
      setInstStatus(await invoke<InstSessionStatus>("inst_clear_session"));
      setNotice("机构会话已清除");
    } catch (e) {
      setError(String(e));
    } finally {
      setInstBusy(null);
    }
  }

  // 主题色卡：从 App.css 源文本抽色，不切正在显示的主题
  const themeSwatches = useMemo(() => {
    const colors = parseThemeSwatchesFromCss(appCss);
    return THEMES.map((t) => ({ ...t, ...themeSwatchFor(t.id, colors) }));
  }, []);
  const customCards = normalizeCustomThemeCards(settings?.customThemes);
  const selectedCardId = resolveCustomThemeCardId(
    customCards,
    settings?.customThemeCardId,
  );
  const customSelected = isCustomThemeId(settings?.theme) && !selectedCardId;
  const followSystem = settings?.themeFollowSystem === true;
  const savedCustom = normalizeCustomTheme(settings?.customTheme);
  const customSeeds =
    customDraft ??
    (customSelected ? savedCustom : null) ??
    seedsFromComputed(getComputedStyle(document.documentElement)) ??
    savedCustom ??
    DEFAULT_CUSTOM_THEME;
  const customDerived = useMemo(
    () => deriveThemeTokens(savedCustom ?? customSeeds),
    [
      savedCustom?.rail,
      savedCustom?.canvas,
      savedCustom?.accent,
      customSeeds.rail,
      customSeeds.canvas,
      customSeeds.accent,
    ],
  );
  const pickerDerived = useMemo(
    () => deriveThemeTokens(customSeeds),
    [customSeeds.rail, customSeeds.canvas, customSeeds.accent],
  );

  function persistCustom(next: CustomThemeSeeds) {
    const id = customThemeIdFromSeeds(next);
    applyTheme(id, next);
    void patch({ theme: id, customTheme: next, customThemeCardId: "" });
  }

  function liveCustom(next: CustomThemeSeeds) {
    setCustomDraft(next);
    applyTheme(customThemeIdFromSeeds(next), next);
    if (customPatchTimer.current) window.clearTimeout(customPatchTimer.current);
    customPatchTimer.current = window.setTimeout(() => {
      persistCustom(next);
    }, 180);
  }

  function commitCustom(next: CustomThemeSeeds) {
    if (customPatchTimer.current) {
      window.clearTimeout(customPatchTimer.current);
      customPatchTimer.current = null;
    }
    setCustomDraft(next);
    persistCustom(next);
  }

  // 进入自定义＝把正在显示的主题三色拷进来、外观不跳变；取不到才回落上次的自定义 / 默认
  function activateCustom() {
    const saved = normalizeCustomTheme(settings?.customTheme);
    const computed = seedsFromComputed(getComputedStyle(document.documentElement));
    commitCustom(computed ?? saved ?? DEFAULT_CUSTOM_THEME);
  }

  function applySavedCard(card: CustomThemeCard) {
    if (customPatchTimer.current) {
      window.clearTimeout(customPatchTimer.current);
      customPatchTimer.current = null;
    }
    const seeds = {
      rail: card.rail,
      canvas: card.canvas,
      accent: card.accent,
    };
    setCustomDraft(null);
    applyTheme(customThemeIdFromSeeds(seeds), seeds);
    void patch({
      theme: customThemeIdFromSeeds(seeds),
      customTheme: seeds,
      customThemeCardId: card.id,
    });
  }

  function startSaveCard() {
    if (customCards.length >= CUSTOM_THEME_CARDS_MAX) return;
    setCardNameDraft(nextCardName(customCards));
    setSavingCard(true);
  }

  function confirmSaveCard() {
    const result = addCustomThemeCard(customCards, customSeeds, cardNameDraft);
    if (!result.ok) {
      setError(result.reason);
      return;
    }
    setSavingCard(false);
    const seeds = {
      rail: result.card.rail,
      canvas: result.card.canvas,
      accent: result.card.accent,
    };
    setCustomDraft(null);
    applyTheme(customThemeIdFromSeeds(seeds), seeds);
    void patch({
      theme: customThemeIdFromSeeds(seeds),
      customTheme: seeds,
      customThemes: result.list,
      customThemeCardId: result.card.id,
    });
  }

  async function deleteSavedCard(card: CustomThemeCard) {
    if (
      !(await confirmDialog(`删除色卡「${card.name}」？`, {
        danger: true,
        confirmText: "删除",
      }))
    )
      return;
    const next = removeCustomThemeCard(customCards, card.id);
    const patchBody: Parameters<typeof updateSettings>[0] = {
      customThemes: next,
    };
    if (selectedCardId === card.id) patchBody.customThemeCardId = "";
    void patch(patchBody);
  }

  function commitRename(card: CustomThemeCard) {
    const next = renameCustomThemeCard(customCards, card.id, renameDraft);
    setRenamingId(null);
    void patch({ customThemes: next });
  }

  async function patch(p: Parameters<typeof updateSettings>[0]) {
    setError(null);
    try {
      await updateSettings(p);
    } catch (e) {
      const message = String(e);
      setError(message);
      toast(`设置保存失败：${message}`, "error");
    }
  }

  /** 应用图标：先落设置再换图——设置没存上就不换，免得重启后与界面显示的不一致 */
  async function setAppIcon(style: "system" | "dark" | "light") {
    setError(null);
    try {
      await updateSettings({ appIconStyle: style });
    } catch (e) {
      const message = String(e);
      setError(message);
      toast(`设置保存失败：${message}`, "error");
      return;
    }
    try {
      await invoke("apply_app_icon", { style });
    } catch (e) {
      toast(`应用图标没换上：${String(e)}`, "warning");
    }
  }

  /** 按功能 AI 配置：改一键后整图提交；空值 = 删除该键（跟随默认） */
  function patchAiFnProfile(fnKey: string, value: string) {
    const next = { ...(settings?.aiProfiles ?? {}) };
    const models = { ...(settings?.aiProfileModels ?? {}) };
    if (!value) {
      delete next[fnKey];
      delete models[fnKey];
    } else {
      const choice = parseAiProfileChoice(value);
      next[fnKey] = choice.profileId;
      if (choice.model) models[fnKey] = choice.model;
      else delete models[fnKey];
    }
    void patch({ aiProfiles: next, aiProfileModels: models });
  }

  function patchAiProfile(value: string) {
    const choice = parseAiProfileChoice(value);
    void patch({ aiProfileId: choice.profileId, aiModel: choice.model });
  }

  /** 精确注意力标记开关：走专用命令（写/移除该 Agent 的 hooks 配置 + 记设置），
      不走普通 patch——失败时设置不落库，避免开关显示与实际安装不一致 */
  const [hooksBusy, setHooksBusy] = useState<string | null>(null);
  async function toggleHooks(agent: string, label: string, enabled: boolean) {
    if (hooksBusy) return;
    setError(null);
    setHooksBusy(agent);
    try {
      const s = await invoke<AppSettings>("set_hooks_attention", {
        agent,
        enabled,
      });
      useAppStore.setState({ settings: s });
      const target = hookSupport.find((h) => h.agent === agent)?.configPath;
      setNotice(
        enabled
          ? `已开启：${label} hooks 已写入 ${target ?? "其配置文件"}`
          : `已关闭：${label} hooks 已移除`,
      );
    } catch (e) {
      const message = String(e);
      setError(message);
      toast(`hooks 配置失败：${message}`, "error");
    } finally {
      setHooksBusy(null);
    }
  }

  function commitNumber(
    raw: string,
    min: number,
    max: number,
    apply: (n: number) => void,
    onInvalid?: () => void,
  ) {
    const trimmed = raw.trim();
    const n = Number(trimmed);
    if (!trimmed || !Number.isFinite(n) || (min > 0 && n <= 0)) {
      onInvalid?.();
      return;
    }
    apply(Math.min(max, Math.max(min, Math.round(n * 100) / 100)));
  }

  async function savePricing() {
    setSavingPricing(true);
    setError(null);
    try {
      const problem = pricingRows.map(pricingRowProblem).find(Boolean);
      if (problem) throw new Error(problem);
      const text = serializePricingRows(pricingRows, pricingRateExtra);
      await invoke("write_pricing_file", { text });
      markPricingDirty(false);
      setNotice("已保存，用量页下次查询生效");
      void loadUnpriced();
    } catch (e) {
      const message = String(e);
      setError(message);
      toast(`定价保存失败：${message}`, "error");
    } finally {
      setSavingPricing(false);
    }
  }

  async function loadLogs() {
    try {
      setLogs(await invoke<LogEntry[]>("get_app_log", { limit: 100 }));
    } catch (e) {
      const message = String(e);
      setError(message);
      toast(`日志读取失败：${message}`, "warning");
    }
  }

  async function refreshFontStatus() {
    try {
      const list = await invoke<FontStatus[]>("font_status");
      setFontStatus(Object.fromEntries(list.map((f) => [f.id, f.installed])));
    } catch (e) {
      toast(`字体状态读取失败：${String(e)}`, "warning");
    }
  }

  /** 一键安装字体：先挂事件监听再 invoke；结果以 done 事件为准，invoke 返回值兜底
      （同 ProfilesPage runAgentCmd 模式；brew cask 无需交互，不挂输入行） */
  async function installFont(fontId: string) {
    setFontInstalling(true);
    setFontInstallTarget(fontId);
    setFontInstallOutput("");
    setFontInstallResult(null);
    const unOut = await listen<string>("font-install-output", (e) => {
      setFontInstallOutput((prev) => prev + e.payload);
    });
    let doneArrived = false;
    const unDone = await listen<FontInstallResult>("font-install-done", (e) => {
      doneArrived = true;
      setFontInstallResult(e.payload);
    });
    try {
      const res = await invoke<FontInstallResult>("install_font", { fontId });
      if (!doneArrived) setFontInstallResult(res);
      // emit_done 推送与 invoke 返回的是同一份结果，ok 以 res 为准即可
      if (res.ok) {
        await refreshFontStatus();
        setNotice("字体已安装，重新打开终端后生效");
      }
    } catch (e) {
      const message = String(e);
      setError(message);
      toast(`字体安装失败：${message}`, "error");
      if (!doneArrived)
        setFontInstallResult({ ok: false, output: message });
    } finally {
      unOut();
      unDone();
      setFontInstalling(false);
    }
  }

  // 选中「诊断」（且页面可见）时拉取日志；依赖体检尚无结果时顺带探测一次
  useEffect(() => {
    if (visible && activeSection === "diag") {
      loadLogs();
      if (!useAppStore.getState().depCheck) void refreshDepCheck();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, activeSection]);

  // 收件箱 dep: 条目等外部请求：选中目标分区（消费后清空请求；兼容旧 "update" → "about"）
  useEffect(() => {
    if (!visible || !settingsSectionReq) return;
    const target = resolveSettingSection(settingsSectionReq);
    setSettingsSectionReq(null);
    if (target) setActiveSection(target);
  }, [visible, settingsSectionReq, setSettingsSectionReq]);

  // 有可用更新且用户还停在默认「外观」时切到「更新与关于」分区，避免导航里的更新提示被忽略。
  // 已经点过别的分区或外部指定了分区（收件箱 dep: 等）不抢。
  useEffect(() => {
    if (!visible || !appUpdate || autoOpenedUpdate.current) return;
    autoOpenedUpdate.current = true;
    if (settingsSectionReq) return;
    setActiveSection((cur) => (cur === "appearance" ? "about" : cur));
  }, [visible, appUpdate, settingsSectionReq]);

  async function clearLogs() {
    const ok = await confirmDialog(
      "清空当前应用日志？\n\n仅清除内存中的最近 100 条日志，不影响已导出的诊断包或日志文件。",
      { danger: true, confirmText: "清空日志" },
    );
    if (!ok) return;
    setError(null);
    try {
      await invoke("clear_app_log");
      setLogs([]);
      setNotice("应用日志已清理");
    } catch (e) {
      const message = String(e);
      setError(message);
      toast(`清理日志失败：${message}`, "error");
    }
  }

  async function copyLogs() {
    const text = formatLogText(logs);
    try {
      await navigator.clipboard.writeText(text);
      setNotice("已复制到剪贴板");
    } catch (e) {
      const message = String(e);
      setError(message);
      toast(`复制日志失败：${message}`, "warning");
    }
  }

  async function exportDiagnosticsBundle() {
    if (diagnosticsExporting) return;
    setDiagnosticsExporting(true);
    setError(null);
    try {
      const path = await invoke<string>("export_diagnostics_bundle", {
        frontend: collectFrontendDiagnostics(),
      });
      setNotice({ text: `诊断包已导出：${path}`, openPath: path });
      await loadLogs();
    } catch (e) {
      const message = String(e);
      setError(message);
      toast(`诊断包导出失败：${message}`, "error");
    } finally {
      setDiagnosticsExporting(false);
    }
  }

  // 生效配置快照：一键落盘 ~/Downloads/ccode-exports/（口径同诊断包导出）；
  // 设置页无项目语境，projectRoot 传 null（workspaceSettings 段不产出）
  async function exportEffectiveConfig() {
    if (configDumpExporting) return;
    setConfigDumpExporting(true);
    setError(null);
    try {
      const path = await invoke<string>("export_effective_config", {
        projectRoot: null,
      });
      setNotice({ text: `配置快照已导出：${path}`, openPath: path });
    } catch (e) {
      const message = String(e);
      setError(message);
      toast(`配置快照导出失败：${message}`, "error");
    } finally {
      setConfigDumpExporting(false);
    }
  }

  async function openStorageEntry(path: string) {
    setError(null);
    try {
      // 条目既可能是文件也可能是目录；统一在系统文件管理器中定位，
      // 避免把目录交给默认应用后看起来像按钮无效。
      await revealItemInDir(path);
    } catch (e) {
      const message = `无法打开此位置：${String(e)}`;
      setError(message);
      toast(message, "warning");
    }
  }

  const prefixDraftInvalid =
    Boolean(institutionalPrefix.trim()) &&
    !/^https?:\/\//i.test(institutionalPrefix.trim());
  const instAccess =
    settings?.institutionalAccess ?? (institutionalPrefix.trim() ? "proxy" : "campus");

  // 结果横幅统一口径：well 底 + ✓/✗ 语义色文字，不铺整块 bg-ok/bg-err。
  // 放进内容列并吸顶：原先挂在页头下方，分区一长、点了底部的按钮，结果出在视野外
  const banners = (error || notice) && (
    <div className={`sticky ${mode === "modal" ? "top-0" : "top-14"} z-10 mb-3 flex flex-col gap-2`}>
      {error && (
        <div role="alert" className="flex items-start gap-2 rounded-md ccode-well px-3 py-2.5 text-xs leading-5 text-l2 shadow-sm">
          <span className="shrink-0 text-err-text">✗</span>
          <span className="min-w-0 flex-1">{error}</span>
          <button
            type="button"
            aria-label="关闭错误提示"
            onClick={() => setError(null)}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1"
          >
            <X aria-hidden="true" className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      {notice && (
        <div role="status" className="flex items-start gap-2 rounded-md ccode-well px-3 py-2.5 text-xs leading-5 text-l2 shadow-sm">
          <span className="shrink-0 text-ok-text">✓</span>
          <span className="min-w-0 flex-1">
            {typeof notice === "string" ? notice : notice.text}
          </span>
          {typeof notice !== "string" && (
            <button
              type="button"
              className="h-6 shrink-0 rounded-md border border-field bg-strip px-2 text-micro text-l2 hover:bg-hover hover:text-l1"
              onClick={() => void revealItemInDir(notice.openPath)}
            >
              打开
            </button>
          )}
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => setNotice(null)}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1"
          >
            <X aria-hidden="true" className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );

  const activeNav = SETTING_NAV.find((n) => n.id === activeSection) ?? SETTING_NAV[0];
  const isLight = isLightTheme(settings?.theme ?? "");

  const sectionsBody = (
    <HideSectionHeaderContext.Provider value={mode === "modal"}>
      {banners}

      <Section id="appearance" active={activeSection}>
        {/* 主题卡：内置十四套按深浅两排成对 →「我的配色」同一网格（另存色卡 + 自定义入口）→ 选中时展开调色条 */}
        <div className="mb-4">
          <div className="mb-2 flex items-center justify-between gap-3 px-0.5">
            <h3 className="text-xs font-semibold tracking-wide text-l2">主题与配色</h3>
            <label className="flex shrink-0 cursor-pointer items-center gap-2 text-xs text-l2">
              跟随系统深浅
              <Toggle
                label="主题跟随系统深浅"
                checked={followSystem}
                onChange={(v) => void patch({ themeFollowSystem: v })}
              />
            </label>
          </div>
          <div className="ccode-well rounded-xl border border-hairline p-4">
          <div className="mb-1.5 text-micro font-medium text-l4">深色</div>
          <div className="grid grid-cols-[repeat(7,minmax(4.5rem,1fr))] gap-2 overflow-x-auto">
            {themeSwatches
              .filter((t) => !isLightTheme(t.id))
              .map((t) => (
                <ThemeTile
                  key={t.id}
                  name={t.name}
                  rail={t.rail}
                  canvas={t.canvas}
                  accent={t.accent}
                  ink={t.ink}
                  selected={settings?.theme === t.id}
                  title={`切换到${t.name}`}
                  onClick={() => {
                    setCustomDraft(null);
                    const darkNow = systemIsDark();
                    const id = followSystem ? followedTheme(t.id, darkNow) : t.id;
                    if (followSystem && id !== t.id) {
                      toast(`已启用「跟随系统深浅」，自动切换为对应的${darkNow ? "深色" : "浅色"}配色`, "info");
                    }
                    void patch({ theme: id, customThemeCardId: "" });
                  }}
                />
              ))}
          </div>
          <div className="mb-1.5 mt-3 text-micro font-medium text-l4">浅色</div>
          <div className="grid grid-cols-[repeat(7,minmax(4.5rem,1fr))] gap-2 overflow-x-auto">
            {themeSwatches
              .filter((t) => isLightTheme(t.id))
              .map((t) => (
                <ThemeTile
                  key={t.id}
                  name={t.name}
                  rail={t.rail}
                  canvas={t.canvas}
                  accent={t.accent}
                  ink={t.ink}
                  selected={settings?.theme === t.id}
                  title={`切换到${t.name}`}
                  onClick={() => {
                    setCustomDraft(null);
                    const darkNow = systemIsDark();
                    const id = followSystem ? followedTheme(t.id, darkNow) : t.id;
                    if (followSystem && id !== t.id) {
                      toast(`已启用「跟随系统深浅」，自动切换为对应的${darkNow ? "深色" : "浅色"}配色`, "info");
                    }
                    void patch({ theme: id, customThemeCardId: "" });
                  }}
                />
              ))}
          </div>

          <div className="mb-1.5 mt-4 text-micro font-medium text-l4">我的配色</div>
          <div className="grid grid-cols-[repeat(7,minmax(4.5rem,1fr))] gap-2 overflow-x-auto">
            {customCards.map((card) => {
              const derived = deriveThemeTokens(card);
              return (
                <div key={card.id} className="group relative min-w-0">
                  <ThemeTile
                    name={card.name}
                    rail={derived.tokens.rail}
                    canvas={derived.tokens.canvas}
                    accent={derived.tokens.cta}
                    ink={derived.tokens.l1}
                    selected={selectedCardId === card.id}
                    title={`${card.name}（双击改名）`}
                    onClick={() => {
                      if (renamingId === card.id) return;
                      applySavedCard(card);
                    }}
                    onDoubleClick={() => {
                      setRenamingId(card.id);
                      setRenameDraft(card.name);
                    }}
                    nameSlot={
                      renamingId === card.id ? (
                        <input
                          className="w-full border-0 bg-transparent p-0 text-micro font-medium outline-none"
                          style={{ color: derived.tokens.l1 }}
                          value={renameDraft}
                          autoFocus
                          maxLength={12}
                          aria-label="色卡名称"
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onBlur={() => commitRename(card)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") e.currentTarget.blur();
                            if (e.key === "Escape") {
                              e.preventDefault();
                              e.stopPropagation();
                              setRenamingId(null);
                            }
                          }}
                        />
                      ) : undefined
                    }
                  />
                  <button
                    type="button"
                    title="删除"
                    aria-label={`删除色卡「${card.name}」`}
                    className={`${hoverRevealClass} absolute right-1 top-1 z-10 inline-flex size-5 items-center justify-center rounded-md border border-hairline bg-canvas/90 text-micro text-l2 transition-colors hover:bg-hover hover:text-err-text`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void deleteSavedCard(card);
                    }}
                  >
                    <X size={11} strokeWidth={2} aria-hidden="true" />
                  </button>
                </div>
              );
            })}
            {customSelected ? (
              <ThemeTile
                name="自定义 · 未存"
                rail={customDerived.tokens.rail}
                canvas={customDerived.tokens.canvas}
                accent={customDerived.tokens.cta}
                ink={customDerived.tokens.l1}
                selected
                title="当前的自定义配色（还没另存成色卡）"
                onClick={() => {}}
              />
            ) : (
              <button
                type="button"
                onClick={activateCustom}
                title="从当前主题的三个颜色出发，配一套自己的主题"
                className="flex h-14 min-w-0 items-center justify-center rounded-md border border-dashed border-field text-micro text-l3 hover:border-l4 hover:text-l1"
              >
                ＋ 自定义
              </button>
            )}
          </div>

          {(customSelected || selectedCardId) && (
            <div className="mt-3">
              <p className="mb-1.5 text-micro leading-4 text-l4">
                {selectedCardId
                  ? "调色：改动后变成未存的自定义，满意了再另存为色卡"
                  : "调色：点色块用系统取色器，立即生效"}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <ColorChip
                  label="左栏"
                  value={customSeeds.rail}
                  onLive={(hex) => liveCustom({ ...customSeeds, rail: hex })}
                />
                <ColorChip
                  label="画布"
                  value={customSeeds.canvas}
                  onLive={(hex) => liveCustom({ ...customSeeds, canvas: hex })}
                />
                <ColorChip
                  label="强调"
                  value={customSeeds.accent}
                  onLive={(hex) => liveCustom({ ...customSeeds, accent: hex })}
                />
                {savingCard ? (
                  <span className="flex items-center gap-1.5">
                    <input
                      className={`${fieldFixed} w-28`}
                      value={cardNameDraft}
                      autoFocus
                      maxLength={12}
                      aria-label="新色卡名称"
                      onChange={(e) => setCardNameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") confirmSaveCard();
                        if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          setSavingCard(false);
                        }
                      }}
                    />
                    <button type="button" className={rowActionClass} onClick={confirmSaveCard}>
                      保存
                    </button>
                    <button
                      type="button"
                      className={ghostActionClass}
                      onClick={() => setSavingCard(false)}
                    >
                      取消
                    </button>
                  </span>
                ) : (
                  customSelected && (
                    <button
                      type="button"
                      className={`${rowActionClass} shrink-0 disabled:opacity-40`}
                      disabled={customCards.length >= CUSTOM_THEME_CARDS_MAX}
                      title={
                        customCards.length >= CUSTOM_THEME_CARDS_MAX
                          ? `最多 ${CUSTOM_THEME_CARDS_MAX} 套`
                          : "把当前三个颜色存成一张可点的色卡"
                      }
                      onClick={startSaveCard}
                    >
                      另存为色卡
                    </button>
                  )
                )}
              </div>
              {pickerDerived.warnings.length > 0 && customSelected && (
                <p className="mt-1.5 text-micro text-l4">
                  {pickerDerived.warnings.join("；")}
                </p>
              )}
            </div>
          )}
          </div>
        </div>

        <SubHeading title="窗口与显示" />
        <Row
          label="侧栏 / 顶栏透明度"
          hint="立即生效；壁纸越花越往「原样」调"
          labelTitle="原样（100%）是各主题本来的样子，越小越透出桌面磨砂，全透（0%）完全不铺罩色、文字直接压在壁纸上。侧栏选中行的底色也跟着一起变淡，最透时选中只剩文字和图标变色。侧栏、顶栏和四周缝是同一层，一起变；深浅主题各有自己的底色，同一个百分数看起来的浓淡会不同。Mac 全屏时一律不透明，不受这一档影响"
        >
          <SegTabs
            variant="boxed"
            size="sm"
            wrap
            items={CHROME_OPACITIES.map((pct) => ({
              id: String(pct),
              label: (
                <span title={chromeOpacityLabel(pct)}>
                  {pct === 0 || pct === 100
                    ? chromeOpacityShortLabel(pct)
                    : `${chromeOpacityShortLabel(pct)}%`}
                </span>
              ),
            }))}
            value={String(normalizeChromeOpacity(settings?.chromeOpacity))}
            onChange={(id) => void patch({ chromeOpacity: Number(id) })}
          />
        </Row>

        <Row
          label="界面大小"
          hint={`整个界面一起放大缩小，立即生效；也可以按 ${IS_MAC ? "⌘= / ⌘-" : "Ctrl+= / Ctrl+-"}`}
          labelTitle="文字、按钮、终端、PDF 一起变大变小，放大后照样清楚（按新的像素重画，不是把图片拉大）。窗口能拖到的最小尺寸也跟着变，放大后窗口太小时会被撑开一些。只想调聊天正文用「聊天 → 聊天字号」，只调终端用「终端」里的字号"
        >
          <SegTabs
            variant="boxed"
            size="sm"
            wrap
            items={UI_ZOOM_STEPS.map((z) => ({ id: String(z), label: formatUiZoom(z) }))}
            value={String(normalizeUiZoom(settings?.uiZoom))}
            onChange={(id) => void patch({ uiZoom: Number(id) })}
          />
        </Row>

        <Row
          label="应用图标"
          align="start"
          hint={
            IS_MAC
              ? "只换运行中的程序坞与托盘图标"
              : IS_WINDOWS
                ? "只换运行中的任务栏与托盘图标"
                : "只换运行中的窗口与托盘图标"
          }
          labelTitle="安装包里的图标由系统决定：macOS 26 及以上随系统外观设置切深浅，更早的 macOS 与 Windows / Linux 是深色。这里选深色或浅色，只改 Mesa 运行期间程序坞（Windows 为任务栏）和托盘里的那一份，Finder、启动台、开始菜单不受影响；「跟随系统」= 不干预"
        >
          <AppIconPicker
            value={settings?.appIconStyle ?? "system"}
            onChange={(style) => void setAppIcon(style)}
          />
        </Row>

        <TopbarQuickActionsSettingsCard light={isLightTheme(settings?.theme)} />
      </Section>

      <Section id="chat" active={activeSection}>
        <SubHeading title="阅读排版" hint="只影响聊天正文与对话回放，代码块始终保持等宽" />
        <Row
          label="聊天字号"
          labelTitle="管聊天层和对话回放里的正文（你的提问与 AI 回复）。标题、行内代码跟着按比例变；终端字号在「终端」里单独调"
        >
          <SegTabs
            variant="boxed"
            size="sm"
            wrap
            items={CHAT_FONT_SIZES.map((id) => ({
              id,
              label: CHAT_FONT_SIZE_LABEL[id],
            }))}
            value={normalizeChatFontSize(settings?.chatFontSize)}
            onChange={(id) => void patch({ chatFontSize: id as ChatFontSize })}
          />
        </Row>

        <Row
          label="聊天字体"
          hint={
            IS_WINDOWS
              ? "系统 = 微软雅黑；现代黑体没装时也是它"
              : "系统 = 跟随界面字体"
          }
          labelTitle={
            IS_WINDOWS
              ? "现代黑体：装了 HarmonyOS Sans、MiSans、思源黑体或等线就用（按这个顺序找），字形更接近 Mac 的苹方；都没装时和「系统」一样是微软雅黑。衬线：装了思源宋体就用，没装时汉字用微软雅黑、英文用 Georgia（不用宋体，屏幕上太细）。楷体：优先霞鹜文楷，没装用系统楷体。等宽用 JetBrains Mono。代码块一直是等宽，不受影响"
              : "衬线：中文优先思源宋体，没装用宋体-简，适合长文阅读；楷体：优先霞鹜文楷，没装用系统楷体；等宽用 JetBrains Mono，中文回退系统字体。代码块一直是等宽，不受影响"
          }
        >
          <SegTabs
            variant="boxed"
            size="sm"
            wrap
            items={CHAT_FONT_FAMILIES.filter((id) => id !== "sans" || IS_WINDOWS).map((id) => ({
              id,
              label: CHAT_FONT_FAMILY_LABEL[id],
            }))}
            value={normalizeChatFontFamily(settings?.chatFontFamily)}
            onChange={(id) =>
              void patch({ chatFontFamily: id as ChatFontFamily })
            }
          />
        </Row>

        <Row
          label="行内代码颜色"
          labelTitle="给对话里的行内代码上一个字色，底是一层淡灰，和正文、链接一眼分开；深浅主题各有一套保证看得清。墨色 = 不上色，只用正文最亮的颜色稍加粗。代码块不受影响"
        >
          <SegTabs
            variant="boxed"
            size="sm"
            wrap
            items={CHAT_ACCENTS.map((id) => ({
              id,
              label: CHAT_ACCENT_LABEL[id],
            }))}
            value={normalizeChatAccent(settings?.chatAccent)}
            onChange={(id) => void patch({ chatAccent: id as ChatAccent })}
          />
        </Row>

        <Row
          label="聊天滚动条"
          labelTitle="两种都较宽、好抓，悬停到滚动条上还会再粗一点。选「常显」则一直显示"
        >
          <SegTabs
            variant="boxed"
            size="sm"
            items={CHAT_SCROLLBARS.map((id) => ({
              id,
              label: CHAT_SCROLLBAR_LABEL[id],
            }))}
            value={normalizeChatScrollbar(settings?.chatScrollbar)}
            onChange={(id) =>
              void patch({ chatScrollbar: id as ChatScrollbar })
            }
          />
        </Row>

        <Row label="实时预览" align="start">
          <div className="md-body md-chat max-w-md rounded-lg border border-hairline bg-inset px-3 py-2">
            <p>
              已把结果写进 <code>notes/clips.md</code>，可以用 <code>npm test</code>{" "}
              复查，详见 <a href="#chat-preview" onClick={(e) => e.preventDefault()}>这份说明</a>。
            </p>
            <p>
              Hello, <strong>Mesa</strong> 的对话正文会随字号与字体一起变化。
            </p>
          </div>
        </Row>

        <SubHeading title="对话界面" />
        <Row
          label="默认工作界面"
          hint="聊天模式默认走各家官方原生协议；官方订阅版 Claude、第三方网关版 Antigravity 自动使用兼容模式"
          labelTitle="按你的预设以「聊天」或「终端」作为工作界面。登录、更新、跑脚本这类命令行任务始终在终端打开；单段对话可在右上角 ⋯ 菜单临时改用另一种模式打开"
        >
          <SegTabs
            variant="boxed"
            size="sm"
            items={[
              { id: "chat", label: "聊天" },
              { id: "terminal", label: "终端" },
            ]}
            value={settings?.openSurface === "terminal" ? "terminal" : "chat"}
            onChange={(id) =>
              void patch({ openSurface: id === "terminal" ? "terminal" : "chat" })
            }
          />
        </Row>

        <Row
          label="底部状态栏"
          labelTitle="聊天里只收掉分支、改动和用量，权限与模型仍在输入框下面"
        >
          <Toggle
            label="底部状态栏"
            checked={settings?.statusBar ?? true}
            onChange={(checked) => patch({ statusBar: checked })}
          />
        </Row>

        <Row
          label="输入框特效"
          hint="打字时按文字长度升起光学刻度；悬停用量圆环显示实时额度"
          labelTitle="输入框为空时完全素净；输入文字时在顶沿随文字长度平滑生长精密光学刻度，删字回缩、发出清空即隐退；悬停底部上下文、订阅额度或钱包圆环时展开 64 格光学刻度与实时读数（关掉打字特效仍保留悬停读数），切到完全访问时沿框轻扫 1.8 秒提醒"
        >
          <Toggle
            label="输入框特效"
            checked={settings?.composerEffect ?? true}
            onChange={(checked) => patch({ composerEffect: checked })}
          />
        </Row>

        <Row
          label="新对话地平光晕"
          hint="新对话底部柔和托起一抹微光，深浅主题自动适配"
        >
          <Toggle
            label="新对话地平光晕"
            checked={settings?.newChatHorizon ?? true}
            onChange={(checked) => patch({ newChatHorizon: checked })}
          />
        </Row>

        <Row
          label="新对话科研概览卡"
          hint="新对话页展示活跃度热力图、用量与配额摘要，也可在卡片右上角随时收起"
        >
          <Toggle
            label="新对话科研概览卡"
            checked={settings?.newChatOverview ?? true}
            onChange={(checked) => patch({ newChatOverview: checked })}
          />
        </Row>
      </Section>

      <Section id="pet" active={activeSection}>
        <SubHeading
          title="助手形象"
          hint="同步应用到项目助手、顶栏按钮与桌面悬浮宠物"
        />
        <Row label="选择形象" align="start">
          <div className="flex flex-wrap items-center gap-2 text-xs" role="radiogroup" aria-label="助手形象">
            {(
              [
                { id: "cat" as BuddyStyle, name: "桌角黑猫", note: "极简像素" },
                { id: "bot" as BuddyStyle, name: "像素小桌机", note: "多色像素" },
                { id: "monolith" as BuddyStyle, name: "极简石碑", note: "精工终端" },
              ] as const
            ).map((opt) => {
              const active = normalizeBuddyStyle(settings?.buddyStyle) === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => patch({ buddyStyle: opt.id })}
                  className={`flex items-center gap-2.5 rounded-lg border px-2.5 py-1.5 text-left transition-colors ${
                    active
                      ? "border-cta bg-cta/10 text-l1"
                      : "border-hairline bg-inset/60 text-l2 hover:bg-hover hover:text-l1"
                  }`}
                >
                  <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-canvas/70">
                    <MesaBuddy size={26} pose="idle" motion="still" pokeable={false} buddyStyle={opt.id} />
                  </span>
                  <span className="leading-tight">
                    <span className="block text-xs font-medium text-l1">{opt.name}</span>
                    <span className="block text-micro text-l3">{opt.note}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </Row>

        <SubHeading
          title="桌面悬浮宠物（桌宠）"
          hint="独立悬浮在系统桌面角落，Mesa 切到后台也能随时看到 AI 进度与待确认事项"
        />
        <Row
          label="在桌面上显示桌宠"
          hint="点它看等你的事；拖动换位置；右键勿扰一小时或隐藏"
          labelTitle="能就地回答 AI 的提问、放宽一次授权；评审、采纳、确认命令这类要看清楚的，点「去看看」回到 Mesa 里办。托盘菜单里也能开关"
        >
          <Toggle
            label="在桌面上显示桌宠"
            checked={settings?.deskPetEnabled ?? false}
            onChange={(checked) => patch({ deskPetEnabled: checked })}
          />
        </Row>
        <Row
          label="提醒方式"
          hint={
            (settings?.deskPetSay ?? "important") === "important"
              ? "有事等你、跑完、出错时弹气泡说话"
              : "保持静音，只用动作表情和未读角标提示"
          }
          disabled={!(settings?.deskPetEnabled ?? false)}
        >
          <SegTabs
            variant="boxed"
            size="sm"
            items={[
              { id: "important", label: "有事提醒" },
              { id: "quiet", label: "保持静音" },
            ]}
            value={settings?.deskPetSay ?? "important"}
            onChange={(id) => void patch({ deskPetSay: id as "important" | "quiet" })}
          />
        </Row>
        <Row
          label="动作风格"
          hint={
            (settings?.deskPetMotion ?? "calm") === "calm"
              ? "换状态时动一下就停住；你在 Mesa 窗口里时它不动"
              : "一直保持轻柔循环动画"
          }
          disabled={!(settings?.deskPetEnabled ?? false)}
        >
          <SegTabs
            variant="boxed"
            size="sm"
            items={[
              { id: "calm", label: "安静" },
              { id: "lively", label: "活泼" },
            ]}
            value={settings?.deskPetMotion ?? "calm"}
            onChange={(id) => void patch({ deskPetMotion: id as "calm" | "lively" })}
          />
        </Row>
        <Row label="桌宠大小" disabled={!(settings?.deskPetEnabled ?? false)}>
          <SegTabs
            variant="boxed"
            size="sm"
            items={[
              { id: "small", label: "小" },
              { id: "normal", label: "中" },
              { id: "large", label: "大" },
            ]}
            value={settings?.deskPetSize ?? "normal"}
            onChange={(id) => void patch({ deskPetSize: id as "small" | "normal" | "large" })}
          />
        </Row>

        <SubHeading
          title="聊天输入框栖息宠物"
          hint="只在 Mesa 聊天窗口内陪伴写作，与桌面悬浮宠物互不影响"
        />
        <Row
          label="显示输入框栖息宠物"
          hint="坐在输入框右上沿陪伴写作，支持点戳互动、拖着散步与双击切换黑猫/小桌机"
        >
          <Toggle
            label="输入框栖息宠物"
            checked={settings?.composerPet ?? true}
            onChange={(checked) => patch({ composerPet: checked })}
          />
        </Row>
      </Section>

      <Section id="terminal" active={activeSection}>
        <TerminalPreview
          family={fontFamily === "__custom__" ? customFont : fontFamily}
          fontSize={Number(fontSize) || settings?.terminalFontSize || 13}
          paletteId={resolvePaletteId(
            settings?.terminalPalette,
            isLightTheme(settings?.theme),
            settings?.theme,
          )}
        />
        <SubHeading title="内置终端" />
        <Row
          label="终端渲染"
          hint="重开终端生效；画面显示不对时选兼容"
          labelTitle="自动用显卡加速绘制，出字和滚动更顺、框线连贯，显卡不可用时自动改用兼容；兼容按网页排版逐行绘制"
        >
          {/* 旧设置里存过的 "webgl" 与自动同义（terminal-renderer.ts），显示成自动 */}
          <SegTabs
            variant="boxed"
            size="sm"
            items={[
              { id: "auto", label: "自动" },
              { id: "dom", label: "兼容" },
            ]}
            value={settings?.terminalRenderer === "dom" ? "dom" : "auto"}
            onChange={(id) => void patch({ terminalRenderer: id })}
          />
        </Row>

        <TerminalShellRow
          value={settings?.terminalShell ?? "auto"}
          onChange={(next) => patch({ terminalShell: next })}
        />

        <Row label="终端字号" hint="11–18">
          <input
            type="number"
            aria-label="终端字号"
            min={11}
            max={18}
            className={`${fieldFixed} w-20`}
            value={fontSize}
            onChange={(e) => {
              draftDirty.current.add("fontSize");
              setFontSize(e.target.value);
            }}
            onBlur={() => {
              draftDirty.current.delete("fontSize");
              commitNumber(
                fontSize,
                11,
                18,
                (n) => patch({ terminalFontSize: n }),
                () => setFontSize(String(settings?.terminalFontSize ?? 13)),
              );
            }}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              draftDirty.current.delete("fontSize");
              commitNumber(
                fontSize,
                11,
                18,
                (n) => patch({ terminalFontSize: n }),
                () => setFontSize(String(settings?.terminalFontSize ?? 13)),
              );
            }}
          />
        </Row>

        <Row
          label="终端字体"
          extra={
            fontInstallTarget &&
            fontInstallTarget === INSTALLABLE_FONTS[fontFamily] &&
            (fontInstalling || fontInstallResult) ? (
              <div className="mt-2">
                {fontInstalling && (
                  <pre
                    // callback ref：每次渲染都把滚动条钉在底部，跟随输出自动滚动
                    ref={(el) => {
                      if (el) el.scrollTop = el.scrollHeight;
                    }}
                    className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-sm bg-inset p-2 font-mono text-xs text-l3"
                  >
                    {collapseCarriageReturns(fontInstallOutput) || "安装中，等待输出…"}
                  </pre>
                )}
                {!fontInstalling && fontInstallResult && (
                  <div className="rounded-md border border-hairline bg-inset/50 p-2 text-xs text-l2">
                    <span
                      className={
                        fontInstallResult.ok ? "text-ok-text" : "text-err-text"
                      }
                    >
                      {fontInstallResult.ok ? "✓ 安装完成" : "✗ 安装失败"}
                    </span>
                    {/* 后端只回传尾部 ~30 行，直接展示不折叠 */}
                    {fontInstallResult.output && (
                      <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-l3">
                        {fontInstallResult.output}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            ) : undefined
          }
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <MenuSelect
              aria-label="终端字体"
              className="w-64 max-w-full"
              value={fontFamily}
              onChange={(next) => {
                setFontFamily(next);
                if (next !== "__custom__") {
                  draftDirty.current.delete("customFont");
                  void patch({ terminalFontFamily: next });
                } else {
                  draftDirty.current.add("customFont");
                }
              }}
              options={[
                ...TERMINAL_FONT_CHOICES.map((f) => ({ value: f.value, label: f.label })),
                { value: "__custom__", label: "自定义…" },
              ]}
            />
            {fontFamily === "__custom__" && (
              <input
                className={`${fieldFixed} w-40`}
                placeholder="字体名，如 Fira Code"
                aria-label="自定义终端字体名"
                value={customFont}
                onChange={(e) => {
                  draftDirty.current.add("customFont");
                  setCustomFont(e.target.value);
                }}
                onBlur={() => {
                  if (customFont.trim()) {
                    draftDirty.current.delete("customFont");
                    patch({ terminalFontFamily: customFont.trim() });
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && customFont.trim()) {
                    draftDirty.current.delete("customFont");
                    patch({ terminalFontFamily: customFont.trim() });
                  }
                }}
              />
            )}
            {/* 选中可安装预设且检测未安装时显示一键安装（已装/内置/系统/自定义不显示）。
                字体安装只走 Homebrew，Windows 上点了必然失败，不显示 */}
            {!IS_WINDOWS &&
              INSTALLABLE_FONTS[fontFamily] &&
              fontStatus[INSTALLABLE_FONTS[fontFamily]] === false && (
                <button
                  onClick={() => installFont(INSTALLABLE_FONTS[fontFamily])}
                  disabled={fontInstalling}
                  title="通过 Homebrew 安装该字体"
                  className={`${compactPrimaryActionClass} shrink-0`}
                >
                  {fontInstalling &&
                  fontInstallTarget === INSTALLABLE_FONTS[fontFamily]
                    ? "安装中…"
                    : "安装"}
                </button>
              )}
          </div>
        </Row>

        {/* 只列出与当前主题亮暗匹配的四套：浅色主题配深色向 ANSI 会让 white/brightWhite
            在近白底上隐形，不给用户配出不可读组合的机会。存的值不符时按 twin 现算生效值。
            每套标名字（原先只有色条、名字藏在悬浮里）；「已自动换成配对的那套」并进说明，
            不再在浅色主题下常驻一行提示 */}
        {(() => {
          const themeIsLight = isLightTheme(settings?.theme);
          const stored = settings?.terminalPalette;
          const auto = !stored || stored === AUTO_PALETTE;
          const effective = resolvePaletteId(stored, themeIsLight, settings?.theme);
          const options = [
            { id: AUTO_PALETTE, name: "跟随主题" },
            ...PALETTE_LIST.filter((p) => p.light === themeIsLight),
          ];
          const effectiveName = PALETTE_LIST.find((p) => p.id === effective)?.name ?? effective;
          return (
            <Row
              label="终端调色板"
              align="start"
              hint={
                auto
                  ? `立即生效；跟随主题时用 ${effectiveName}，换主题自动换配套的那套`
                  : stored !== effective
                    ? `立即生效；当前主题是${themeIsLight ? "浅色" : "深色"}，你选的那套已换成配对的${themeIsLight ? "浅色" : "深色"}版`
                    : `立即生效；只列与${themeIsLight ? "浅色" : "深色"}主题相配的四套`
              }
            >
              <div role="radiogroup" aria-label="终端调色板" className="flex flex-wrap gap-2">
                {options.map((pl) => {
                  const selected = pl.id === AUTO_PALETTE ? auto : !auto && effective === pl.id;
                  return (
                    <button
                      key={pl.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => patch({ terminalPalette: pl.id })}
                      className={`flex flex-col items-start gap-1 rounded-md border px-1.5 pb-1 pt-1.5 text-micro ${
                        selected
                          ? "border-cta-bd text-l1"
                          : "border-field text-l3 hover:text-l1"
                      }`}
                    >
                      {/* 8 色无缝色条：分段 flex-1 自适应固定宽度，色数变化也不撑破布局 */}
                      <span className="flex h-3 w-20 overflow-hidden rounded-sm">
                        {paletteDots(
                          pl.id === AUTO_PALETTE ? themeDefaultPalette(settings?.theme, themeIsLight) : pl.id,
                        ).map((d) => (
                          <span key={d} className="flex-1" style={{ background: d }} />
                        ))}
                      </span>
                      {pl.name}
                    </button>
                  );
                })}
              </div>
            </Row>
          );
        })()}

        <Row label="滚动缓冲行数" hint="可回看的历史输出行数（1000–20000），新终端生效">
          <input
            type="number"
            aria-label="滚动缓冲行数"
            min={1000}
            max={20000}
            step={1000}
            className={`${fieldFixed} w-24`}
            value={scrollback}
            onChange={(e) => {
              draftDirty.current.add("scrollback");
              setScrollback(e.target.value);
            }}
            onBlur={() => {
              draftDirty.current.delete("scrollback");
              commitNumber(
                scrollback,
                1000,
                20000,
                (n) => patch({ scrollback: n }),
                () => setScrollback(String(settings?.scrollback ?? 5000)),
              );
            }}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              draftDirty.current.delete("scrollback");
              commitNumber(
                scrollback,
                1000,
                20000,
                (n) => patch({ scrollback: n }),
                () => setScrollback(String(settings?.scrollback ?? 5000)),
              );
            }}
          />
        </Row>

        {/* ConPTY 专属问题，非 Windows 平台 xterm.js 会如实应答 OSC 查询，不给这一行 */}
        {IS_WINDOWS && (
          <Row
            label="向 Agent 告知终端底色"
            hint="浅色主题下告诉 Gemini CLI、Qwen Code 底色；新起的终端生效"
          >
            <Toggle
              label="向 Agent 告知终端底色"
              checked={settings?.terminalColorReport ?? true}
              onChange={(checked) => patch({ terminalColorReport: checked })}
            />
          </Row>
        )}

        <SubHeading title="外部终端与运行时" />
        <Row
          label="外部终端"
          labelTitle={IS_WINDOWS ? "cmd 不经过 PowerShell，通常更快" : undefined}
        >
          <MenuSelect
            aria-label="外部终端"
            className="w-64 max-w-full"
            value={externalTerminalSelectValue(settings?.externalTerminal)}
            onChange={(next) => void patch({ externalTerminal: next })}
            options={EXTERNAL_TERMINALS.map((t) => ({ value: t.id, label: t.label }))}
          />
        </Row>
        <Row
          label="外部终端默认完全访问"
          hint="在外部终端打开、继续对话或复制启动命令时默认带上完全访问参数（CLI 对话内部 Shift+Tab 无法切到这一档）"
        >
          <Toggle
            label="外部终端默认完全访问"
            checked={Boolean(settings?.externalTerminalFullAccess)}
            onChange={(checked) => {
              if (!checked) {
                patch({ externalTerminalFullAccess: false });
                return;
              }
              void confirmDialog(
                "开启「外部终端默认完全访问」？\n\n开启后，从连接页打开外部终端、从对话页或项目栏「在外部终端继续」以及复制终端启动命令时，默认都会带上完全访问启动参数——CLI 删文件、装软件不会先问你。\n\n如果只是偶尔需要，也可以保持关闭，只在单次菜单里点「在外部终端打开/继续（完全访问）」。",
                { danger: true, confirmText: "默认完全访问" },
              ).then((ok) => {
                if (ok) patch({ externalTerminalFullAccess: true });
              });
            }}
          />
        </Row>

        <CustomRuntimeBlock onError={setError} onNotice={setNotice} />
      </Section>

      <Section id="startup" active={activeSection}>
        <SubHeading title="启动与通知" />
        {/* 四种去处（start-page.ts） */}
        <Row
          label="启动时进入"
          hint={START_PAGE_HINT[normalizeStartPage(settings?.startPage)]}
          labelTitle="上次待的地方：回到上次停着的项目群、负责人私聊或对话；还没有项目时进专家团"
        >
          <MenuSelect
            aria-label="启动时进入"
            className="w-48 max-w-full"
            value={normalizeStartPage(settings?.startPage)}
            onChange={(next) => void patch({ startPage: next })}
            options={START_PAGE_OPTIONS.map((o) => ({ value: o.id, label: o.label }))}
          />
        </Row>

        <Row
          label="关闭窗口时"
          hint={
            (settings?.closeToBackground ?? true)
              ? IS_MAC
                ? "窗口藏起来，Mesa 继续跑；点程序坞图标回来，⌘Q 才退出"
                : "收进右下角托盘，Mesa 继续跑；从托盘图标打开或退出"
              : "关掉窗口就退出 Mesa，正在跑的对话和定时任务一起停"
          }
          labelTitle="留在后台时，对话、定时任务、从手机添加都照常进行；有对话在跑时退出会先问一句"
        >
          <SegTabs
            variant="boxed"
            size="sm"
            items={[
              { id: "background", label: "留在后台" },
              { id: "quit", label: "退出 Mesa" },
            ]}
            value={(settings?.closeToBackground ?? true) ? "background" : "quit"}
            onChange={(id) => void patch({ closeToBackground: id === "background" })}
          />
        </Row>

        <Row
          label="系统通知"
          hint="Mesa 在后台、Agent 停下等你确认时弹系统通知"
          labelTitle="同一件事 30 秒内不重复通知；开了桌宠并开启「有事提醒」时，等你确认和新的人工请求由桌宠提醒，不再弹系统通知"
        >
          <Toggle
            label="系统通知"
            checked={settings?.notificationsEnabled ?? true}
            onChange={(checked) => {
              patch({ notificationsEnabled: checked });
              if (checked) {
                void isPermissionGranted()
                  .then(async (granted) => {
                    if (granted) return;
                    const res = await requestPermission().catch(() => "denied");
                    if (res !== "granted") {
                      openSystemPermissionGuide("notifications");
                    }
                  })
                  .catch(() => {});
              }
            }}
          />
        </Row>

        <SubHeading
          title="导航与顶部灵动岛"
          hint={
            (settings?.hotkeyHideChrome ?? "mod+\\")
              ? `平时按 ${comboLabel(settings?.hotkeyHideChrome ?? "mod+\\")} 可随时切换隐藏侧栏`
              : undefined
          }
        />
        <Row
          label="默认导航形态"
          hint="下次启动生效"
        >
          <SegTabs
            variant="boxed"
            size="sm"
            wrap
            items={[
              { id: "expanded", label: "展开侧栏" },
              { id: "collapsed", label: "图标侧栏" },
              { id: "hidden", label: "顶部灵动岛" },
            ]}
            value={resolveStartupNavMode(
              settings?.startupNavMode,
              localStorage.getItem("ccode.navCollapsed") === "1",
            )}
            onChange={(id) =>
              void patch({
                startupNavMode: id as "expanded" | "collapsed" | "hidden",
              })
            }
          />
        </Row>
        <Row
          label="灵动岛自动收起"
          labelTitle="完全隐藏侧栏时，灵动岛始终停在顶部，只留「恢复侧栏」；鼠标移入或键盘聚焦展开完整导航，移开后按此延时收起。选「立即」适合只借岛点一下就走，不留停在半开的岛"
        >
          <MenuSelect
            aria-label="灵动岛自动收起延时"
            className="w-36 max-w-full"
            value={String(normalizeNavCapsuleDelay(settings?.navCapsuleHideDelayMs))}
            onChange={(v) => void patch({ navCapsuleHideDelayMs: Number(v) })}
            options={[
              { value: "0", label: "立即" },
              { value: "500", label: "0.5 秒" },
              { value: "1000", label: "1 秒" },
              { value: "2000", label: "2 秒" },
              { value: "5000", label: "5 秒" },
            ]}
          />
        </Row>
        <Row
          label="跑完播报"
          hint="Agent 跑完或断开时在岛上报一句，4 秒消失"
          labelTitle="只报跑完一个回合和断开这两种刚发生的事，报在岛收起时那一行；等你确认的事在「待处理」里看"
        >
          <Toggle
            label="顶部岛跑完播报"
            checked={settings?.navCapsuleRunAnnounce !== false}
            onChange={(v) => void patch({ navCapsuleRunAnnounce: v })}
          />
        </Row>
        <Row label="展开内容">
          <SegTabs
            variant="boxed"
            size="sm"
            items={[
              { id: "both", label: "图标 + 文字" },
              { id: "icons", label: "仅图标" },
              { id: "labels", label: "仅文字" },
            ]}
            value={normalizeNavCapsuleDisplayMode(settings?.navCapsuleDisplayMode)}
            onChange={(id) =>
              void patch({
                navCapsuleDisplayMode: id as "both" | "icons" | "labels",
              })
            }
          />
        </Row>
        <Card
          title="岛上显示的入口"
          hint="「恢复侧栏」始终保留"
          action={
            <button
              type="button"
              className={`${ghostActionClass} shrink-0 text-xs`}
              onClick={() => void patch({ navCapsuleVisibleItems: [...NAV_CAPSULE_ITEM_IDS] })}
            >
              全部显示
            </button>
          }
        >
          {/* 9 个入口按 3×3 开关行排布：中性图标与文字 + 右侧全站 Toggle，避免整格强调色铺满 */}
          <div className="grid grid-cols-1 gap-x-6 py-1 sm:grid-cols-2 md:grid-cols-3">
            {NAV_CAPSULE_SETTING_ITEMS.map((item) => {
              const selected = normalizeNavCapsuleVisibleItems(
                settings?.navCapsuleVisibleItems,
              ).includes(item.id);
              const Icon = item.Icon;
              const onToggle = (nextChecked: boolean) => {
                const current = normalizeNavCapsuleVisibleItems(
                  settings?.navCapsuleVisibleItems,
                );
                const next = nextChecked
                  ? [...new Set([...current, item.id])]
                  : current.filter((id) => id !== item.id);
                void patch({ navCapsuleVisibleItems: next });
              };
              return (
                <div
                  key={item.id}
                  className="flex min-h-10 items-center justify-between gap-3 rounded-lg px-2 py-1.5 transition-colors hover:bg-hover"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Icon
                      aria-hidden="true"
                      className={`h-4 w-4 shrink-0 transition-colors ${
                        selected ? "text-l2" : "text-l4"
                      }`}
                    />
                    <span
                      className={`truncate text-xs font-medium transition-colors ${
                        selected ? "text-l1" : "text-l3"
                      }`}
                    >
                      {item.label}
                    </span>
                  </div>
                  <Toggle
                    label={`在灵动岛显示${item.label}`}
                    checked={selected}
                    onChange={onToggle}
                  />
                </div>
              );
            })}
          </div>
        </Card>

        <SubHeading title="系统权限" />
        <SystemPermissionsPanel />
      </Section>

      {/* 快捷键：点击绑定钮进入录制态，按下新组合即保存；空串 = 禁用 */}
      <Section
        id="hotkeys"
        active={activeSection}
      >
        {/* 全部在用的绑定（命令面板/侧栏/八页切）在 HotkeysSection 内互判冲突 */}
        <HotkeysSection settings={settings} patch={patch} />
      </Section>

      <Section
        id="stats"
        active={activeSection}
      >
        <SubHeading title="费用折算与预算防护" />
        <Row label="汇率（USD→CNY）" hint="用量页下次查询生效">
          <input
            type="number"
            aria-label="汇率（USD→CNY）"
            step={0.01}
            min={0.01}
            className={`${fieldFixed} w-24`}
            value={rate}
            onChange={(e) => {
              draftDirty.current.add("rate");
              setRate(e.target.value);
            }}
            onBlur={() => {
              draftDirty.current.delete("rate");
              commitNumber(
                rate,
                0.01,
                100,
                (n) => patch({ rateUsdCny: n }),
                () => setRate(String(settings?.rateUsdCny ?? 7.2)),
              );
            }}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              draftDirty.current.delete("rate");
              commitNumber(
                rate,
                0.01,
                100,
                (n) => patch({ rateUsdCny: n }),
                () => setRate(String(settings?.rateUsdCny ?? 7.2)),
              );
            }}
          />
        </Row>

        <Row
          label="每日花费安全上限（美元）"
          hint="今日估算 API 花费达到该值后，启动新对话或定时任务前拦下提醒；留空或填 0 表示不限制"
        >
          <input
            type="number"
            aria-label="每日花费安全上限（美元）"
            step={0.5}
            min={0}
            placeholder="不限"
            className={`${fieldFixed} w-24`}
            value={dailySpendGuard}
            onChange={(e) => {
              draftDirty.current.add("dailySpendGuard");
              setDailySpendGuard(e.target.value);
            }}
            onBlur={() => {
              draftDirty.current.delete("dailySpendGuard");
              const trimmed = dailySpendGuard.trim();
              if (!trimmed || Number(trimmed) <= 0) {
                setDailySpendGuard("");
                void patch({ dailySpendGuardUsd: 0 });
              } else {
                commitNumber(trimmed, 0, 100000, (n) => patch({ dailySpendGuardUsd: n }));
              }
            }}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              draftDirty.current.delete("dailySpendGuard");
              const trimmed = dailySpendGuard.trim();
              if (!trimmed || Number(trimmed) <= 0) {
                setDailySpendGuard("");
                void patch({ dailySpendGuardUsd: 0 });
              } else {
                commitNumber(trimmed, 0, 100000, (n) => patch({ dailySpendGuardUsd: n }));
              }
            }}
          />
        </Row>

        <Row
          label="撞超额扣费前自动拦截"
          hint="开启后：检测到官方订阅窗口已满（≥99.5%）或中转钱包余额见底（≤0）时，启动前拦下提醒"
        >
          <Toggle
            label="撞超额扣费前自动拦截"
            checked={Boolean(settings?.stopBeforePaidOverage)}
            onChange={(checked) => patch({ stopBeforePaidOverage: checked })}
          />
        </Row>

        {/* 自定义定价：表格编辑（每行 = 模型前缀 + 币种 + 输入 / 输出 / 缓存读 / 缓存写），保存时序列化为 pricing.json */}
        <Card
          title="自定义定价"
          hint="按模型名前缀匹配，盖过公共模型库和内置价目；单位：每百万 token"
          action={
            (pricingDirty || savingPricing) && (
              <button
                onClick={savePricing}
                disabled={savingPricing}
                className={rowActionClass}
              >
                {savingPricing ? "保存中…" : "保存"}
              </button>
            )
          }
        >
          {pricingRows.length === 0 && (
            <p className="px-1 py-1 text-xs text-l4">
              还没有自定义价目。用量页算不出价或价格不对时再加
            </p>
          )}
          {pricingRows.length > 0 && (
            <div className="overflow-x-auto pb-1">
              <div className="min-w-[34rem]">
                <div className={`${PRICING_GRID} mb-1 px-1 text-xs text-l4`}>
                  <span>模型前缀</span>
                  <span>币种</span>
                  <span>输入</span>
                  <span>输出</span>
                  <span title="命中缓存的输入；不填按输入价 1 折">缓存读</span>
                  <span title="写入缓存的输入；不填按输入价">缓存写</span>
                  <span />
                </div>
                <div className="space-y-2">
                  {pricingRows.map((row, i) => {
                    const update = (change: Partial<PricingRow>) => {
                      const next = [...pricingRows];
                      next[i] = { ...row, ...change };
                      setPricingRows(next);
                      markPricingDirty(true);
                    };
                    const input = Number(row.input);
                    const hasInput = row.input.trim() !== "" && Number.isFinite(input);
                    const preview = pricingPreview[row.prefix.trim()];
                    const problem = pricingRowProblem(row);
                    return (
                      <div key={i}>
                        <div className={PRICING_GRID}>
                          <input
                            className={`${fieldFixed} w-full`}
                            aria-label="模型前缀"
                            placeholder="如 kimi-k3"
                            value={row.prefix}
                            onChange={(e) => update({ prefix: e.target.value })}
                          />
                          <MenuSelect
                            aria-label="币种"
                            className="w-full"
                            menuMinWidth={120}
                            value={row.currency}
                            onChange={(v) => update({ currency: v as PricingRow["currency"] })}
                            options={[
                              { value: "USD", label: "美元 $" },
                              { value: "CNY", label: "人民币 ¥" },
                            ]}
                          />
                          <input
                            className={`${fieldFixed} w-full`}
                            aria-label="输入价"
                            inputMode="decimal"
                            value={row.input}
                            onChange={(e) => update({ input: e.target.value })}
                          />
                          <input
                            className={`${fieldFixed} w-full`}
                            aria-label="输出价"
                            inputMode="decimal"
                            value={row.output}
                            onChange={(e) => update({ output: e.target.value })}
                          />
                          <input
                            className={`${fieldFixed} w-full`}
                            aria-label="缓存读价"
                            inputMode="decimal"
                            placeholder={hasInput ? priceLabel(input * 0.1) : "输入 1 折"}
                            value={row.cacheRead}
                            onChange={(e) => update({ cacheRead: e.target.value })}
                          />
                          <input
                            className={`${fieldFixed} w-full`}
                            aria-label="缓存写价"
                            inputMode="decimal"
                            placeholder={hasInput ? priceLabel(input) : "同输入"}
                            value={row.cacheWrite}
                            onChange={(e) => update({ cacheWrite: e.target.value })}
                          />
                          <button
                            type="button"
                            aria-label={`删除 ${row.prefix || "该行"}`}
                            className="flex h-7 w-7 items-center justify-center rounded-sm text-xs text-l4 hover:bg-hover hover:text-err-text"
                            onClick={() => {
                              setPricingRows(pricingRows.filter((_, j) => j !== i));
                              markPricingDirty(true);
                            }}
                          >
                            <X size={13} strokeWidth={1.8} aria-hidden="true" />
                          </button>
                        </div>
                        {problem ? (
                          <p className="mt-1 px-1 text-xs text-err-text">{problem}</p>
                        ) : (
                          preview && (
                            <p className="mt-1 flex flex-wrap items-center gap-x-2 px-1 text-xs text-l4">
                              <span>
                                {preview.base
                                  ? `不填时按 $${priceLabel(preview.base.input)} / $${priceLabel(preview.base.output)}（${
                                      preview.base.source === "builtin" ? "内置价目" : "公共模型库"
                                    }）`
                                  : "内置价目和公共模型库里都查不到这个模型"}
                              </span>
                              {preview.base && !row.input.trim() && !row.output.trim() && row.currency === "USD" && (
                                <button
                                  type="button"
                                  className="text-l3 underline-offset-2 hover:text-l1 hover:underline"
                                  onClick={() =>
                                    update({
                                      input: priceLabel(preview.base!.input),
                                      output: priceLabel(preview.base!.output),
                                      cacheRead: priceLabel(preview.base!.cacheRead),
                                      cacheWrite: priceLabel(preview.base!.cacheWrite),
                                    })
                                  }
                                >
                                  照这个价改
                                </button>
                              )}
                              <span>·</span>
                              <span className="min-w-0 truncate" title={preview.matched.map((m) => m.model).join("、")}>
                                {preview.matchedCount === 0
                                  ? "用量里还没有这个前缀的模型"
                                  : `管到用量里 ${preview.matched
                                      .slice(0, 3)
                                      .map((m) => m.model)
                                      .join("、")}${preview.matchedCount > 3 ? ` 等 ${preview.matchedCount} 个模型` : ""}`}
                              </span>
                              {row.currency === "CNY" && hasInput && (
                                <>
                                  <span>·</span>
                                  <span>按汇率 {rate || "7.2"} 折成美元记账</span>
                                </>
                              )}
                            </p>
                          )
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
          <button
            type="button"
            className={`${rowActionClass} mt-2`}
            onClick={() => {
              setPricingRows([...pricingRows, emptyPricingRow()]);
              markPricingDirty(true);
            }}
          >
            ＋ 添加模型
          </button>
          {/* 待补清单：用量里出现过、三层价目都查不到的模型。原先只能对着用量页的「≥ / ~」猜是谁没价 */}
          {(() => {
            const listed = new Set(pricingRows.map((r) => r.prefix.trim().toLowerCase()));
            const pending = (unpriced ?? []).filter(
              (m) => !listed.has(m.model.toLowerCase()),
            );
            if (unpriced === null || pending.length === 0) return null;
            return (
              <div className="mt-3">
                <p className="mb-1 px-1 text-micro font-medium text-l3">
                  用量里查不到价格的模型
                  <span className="ml-1.5 font-normal text-l4">这些模型的花费没算进用量页</span>
                </p>
                <ul>
                  {pending.map((m) => (
                    <li
                      key={m.model}
                      className="flex items-center gap-3 rounded-md px-1 py-1 text-xs hover:bg-hover"
                    >
                      <span className="min-w-0 flex-1 truncate font-mono text-l2">{m.model}</span>
                      <span className="shrink-0 text-l4">
                        {compactTokens(m.tokens)} token · 最近 {m.lastDay}
                      </span>
                      <button
                        type="button"
                        className={`${ghostActionClass} shrink-0`}
                        onClick={() => {
                          setPricingRows([...pricingRows, emptyPricingRow(m.model)]);
                          markPricingDirty(true);
                        }}
                      >
                        填价
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })()}
        </Card>
      </Section>

      <Section id="integration" active={activeSection}>
        {/* 两件事分两节（2026-10-17）：内置 AI 功能用哪份配置 / Mesa 对各家 Agent 加的约束。
            「会话自动命名」挪到配置卡后面，紧挨它用到的「会话摘要 / 起名」槽 */}
        <SubHeading title="内置 AI 模型" />
        <Row
          label="AI 专用配置"
          hint="选直连网关或 API Key 连接时直接请求模型、免启命令行，响应最快；官方订阅和编程套餐仍按规则走原版命令行"
          labelTitle="同一网关或连接的每个模型各占一条"
        >
          <MenuSelect
            aria-label="AI 专用配置"
            className="w-72 max-w-full"
            menuMinWidth={300}
            value={selectedAiProfileChoice(
              settings?.aiProfileId,
              settings?.aiModel,
              profiles,
              gateways,
            )}
            onChange={patchAiProfile}
            options={[
              { value: "", label: "自动（最近使用）" },
              ...aiChoices.map((choice) => ({
                value: choice.value,
                label: choice.label,
                group: choice.group,
              })),
            ]}
          />
        </Row>

        {/* 按功能单独配置：统一单列排布，长模型名完整可读不被弹窗宽度截断 */}
        <Card title="按功能单独配置" hint="留空跟随上方「AI 专用配置」；某项想用更便宜或更强的模型时再单配">
          {AI_FN_GROUPS.map((group) => (
            <div key={group.title} className="mt-3 first:mt-1">
              <p className="mb-1 text-micro font-medium text-l4">{group.title}</p>
              <div>
                {group.rows.map((fn) => {
                  const value = selectedAiProfileChoice(
                    settings?.aiProfiles?.[fn.key],
                    settings?.aiProfileModels?.[fn.key],
                    profiles,
                    gateways,
                  );
                  const chosen = aiChoices.find((c) => c.value === value);
                  return (
                    <CardRow key={fn.key} label={fn.label} hint={fn.hint}>
                      <MenuSelect
                        aria-label={`${fn.label}所用 AI 配置`}
                        title={chosen?.label ?? "跟随默认"}
                        className="w-64 max-w-[52vw] shrink-0"
                        menuMinWidth={280}
                        value={value}
                        onChange={(next) => patchAiFnProfile(fn.key, next)}
                        options={[
                          { value: "", label: "跟随默认" },
                          ...aiChoices.map((choice) => ({
                            value: choice.value,
                            label: choice.label,
                            group: choice.group,
                          })),
                        ]}
                      />
                    </CardRow>
                  );
                })}
              </div>
            </div>
          ))}
        </Card>

        <Row
          label="会话自动命名"
          labelTitle="起名跟上方「AI 专用配置」走，「会话摘要 / 起名」行可单独换。聊完起名、打开对话页补名去重；关掉后已有标题与你手改的标题都不受影响"
        >
          <Toggle
            label="会话自动命名"
            checked={settings?.autoTitleSessions ?? true}
            onChange={(v) => patch({ autoTitleSessions: v })}
          />
        </Row>

        {IS_WINDOWS && (
          <Row
            label="定时任务里 Codex 用 Windows 沙箱"
            hint="不开时定时任务里 Codex 的命令都会被拦下"
            labelTitle="开之前会先讲清楚它会做什么。只对 Mesa 的定时任务生效，不改 Codex 的配置文件；你在 Codex 里自己开过沙箱时直接用你的设置"
          >
            <Toggle
              label="定时任务里 Codex 用 Windows 沙箱"
              checked={settings?.codexWinSandboxConsent ?? false}
              onChange={(v) => {
                if (v) void enableCodexWinSandbox();
                else patch({ codexWinSandboxConsent: false });
              }}
            />
          </Row>
        )}

        {/* 出图模型的编辑处在连接页（2026-10-24 用户「连接这里配置生图模型」）；这里只说现状并跳过去，不留第二个编辑入口 */}
        <SubHeading title="出图" />
        <Row
          label="出图模型"
          hint={
            settings?.imageGenModel
              ? `Agent 画图用 ${settings.imageGenModel}`
              : "还没选：Agent 不能画图"
          }
          labelTitle="插图、示意图、封面这类按描述画的图用它；在连接页左栏「出图模型」里选、试出与对比、给 Agent 打开技能"
        >
          <button
            type="button"
            className={ghostActionClass}
            onClick={() => {
              try {
                localStorage.setItem(PROFILES_PANE_REQ_KEY, "image");
              } catch {
                // 存不下就只跳到连接页
              }
              useAppStore.getState().setPage("profiles");
            }}
          >
            去连接页设置
          </button>
        </Row>

        <SubHeading title="共用环境变量" />
        <Row
          label="环境变量"
          align="start"
          hint="每行一条，名=值；新开的会话生效"
          labelTitle="和连接无关的设置放这里，比如关遥测 DISABLE_TELEMETRY=1。官方账号启动也带。某条连接的「附加环境变量」里有同名的，以连接的为准。密钥、地址、模型、代理不能放这里：密钥和地址在连接里填，代理在「网络 → 出网代理」"
        >
          <div className="flex max-w-[34rem] flex-col gap-1">
            <textarea
              className={`${fieldFixed} h-24 w-full font-mono text-xs`}
              placeholder={"DISABLE_TELEMETRY=1"}
              value={sharedEnvText}
              onChange={(e) => {
                draftDirty.current.add("sharedEnv");
                setSharedEnvText(e.target.value);
              }}
              onBlur={() => {
                const map: Record<string, string> = {};
                for (const line of sharedEnvText.split("\n")) {
                  const t = line.trim();
                  if (!t || t.startsWith("#")) continue;
                  const i = t.indexOf("=");
                  if (i <= 0) continue;
                  map[t.slice(0, i).trim()] = t.slice(i + 1).trim();
                }
                // 被拒（像密钥、是地址等）时留住输入，提示里写清是哪一条、为什么
                void updateSettings({ sharedEnv: map })
                  .then(() => draftDirty.current.delete("sharedEnv"))
                  .catch((e) => toast(String(e), "error"));
              }}
            />
          </div>
        </Row>

        <SubHeading title="对 Agent 的标记" />

        {hookSupportError && (
          <div className="mt-3 flex items-center gap-2 text-xs text-err-text">
            <span>{hookSupportError}</span>
            <button
              type="button"
              className={ghostActionClass}
              onClick={() => void loadHookSupport()}
            >
              重试
            </button>
          </div>
        )}
        {/* 卡头说一次机制，行标签只写 Agent 名，写入路径挂行悬浮（v3.88：机制说明不占版面）。
            不支持的几家不再各占一行灰开关，并成卡底一句。
            2026-10-20 起五家在 Mesa 里启动时自动带上（docs/design-chat-structured-channels.md），不再给开关；
            只剩只认全局配置的三家（Gemini / Kimi / Grok）要开关 */}
        {hookSupport.length > 0 && (() => {
          const auto = hookSupport.filter((h) => h.auto);
          const supported = hookSupport.filter((h) => h.supported && !h.auto);
          const unsupported = hookSupport.filter((h) => !h.supported);
          const labelOf = (agent: string) => AGENTS.find((a) => a.id === agent)?.label ?? agent;
          return (
            <Card
              title="精确注意力标记"
              hint="由 Agent 自己报告进度与等待确认"
              hintTitle="审批卡上还能看到要运行的命令和要改的内容；写入 CLI 配置前会自动备份"
            >
              {auto.length > 0 && (
                <p className="border-b border-hairline py-2.5 text-xs leading-5 text-l3">
                  已自动启用：{auto.map((h) => labelOf(h.agent)).join("、")}（不改本机配置）
                </p>
              )}
              <div>
                {supported.map((h) => {
                  const label = labelOf(h.agent);
                  return (
                    <CardRow
                      key={h.agent}
                      label={label}
                      hint={h.note ?? undefined}
                      title={h.configPath ? `写入 ${h.configPath}` : undefined}
                    >
                      <Toggle
                        label={`精确注意力标记（${label}）`}
                        checked={settings?.hooksAttention?.[h.agent] ?? false}
                        onChange={(checked) => void toggleHooks(h.agent, label, checked)}
                      />
                    </CardRow>
                  );
                })}
              </div>
              {unsupported.length > 0 && (
                <p className="border-t border-hairline py-2 text-micro text-l4">
                  暂不支持：{unsupported.map((h) => labelOf(h.agent)).join("、")}
                </p>
              )}
            </Card>
          );
        })()}
        <Row
          label="Claude 计费说明"
          hint="每天弹一次的英文计费说明，由 Mesa 替你按继续"
          labelTitle="Claude Code 走第三方网关、用「帮我批准」时每天弹一次英文说明，弹着时 AI 停着等你按继续。只替你按这一条，按继续不改任何设置"
        >
          <Toggle
            label="自动略过 Claude 计费说明"
            checked={noticeSkip}
            onChange={(checked) => {
              setClassifierNoticeAutoSkip(checked);
              setNoticeSkip(checked);
            }}
          />
        </Row>
      </Section>

      <Section id="collab" active={activeSection}>
        <MobileWorkbenchCard />
        <FeishuSettingsCard />
      </Section>

      <Section id="profile" active={activeSection}>
        <ResearchProfileSection />
      </Section>

      <Section id="network" active={activeSection}>
        <SubHeading title="代理与下载" />
        <Row
          label="出网代理"
          align="start"
          hint="官方账号启动、登录与更新下载用；留空沿用终端环境或直连"
          labelTitle="用于官方账号启动、登录与安装、更新下载（支持 http(s):// 与 socks5://）；用网关的连接不走它，国内镜像自动直连。能自动找到 Clash、V2Ray 等本机代理"
        >
          <div className="flex max-w-[34rem] flex-col gap-2">
            <div className="flex items-center gap-2">
              <input
                className={`${fieldFixed} min-w-0 flex-1 font-mono text-xs`}
                placeholder="http://127.0.0.1:7890"
                value={outboundProxy}
                onChange={(e) => {
                  draftDirty.current.add("outboundProxy");
                  setOutboundProxy(e.target.value);
                }}
                onBlur={() => {
                  const trimmed = outboundProxy.trim();
                  const dirty = draftDirty.current.delete("outboundProxy");
                  if (!dirty && trimmed === (settings?.outboundProxy ?? "").trim()) return;
                  void patch({ outboundProxy: trimmed });
                }}
                onKeyDown={(e) => {
                  if (e.key !== "Enter") return;
                  draftDirty.current.delete("outboundProxy");
                  void patch({ outboundProxy: outboundProxy.trim() });
                }}
              />
              <button
                type="button"
                onClick={() => void detectProxy()}
                disabled={proxyDetecting}
                className={`${secondaryActionClass} shrink-0`}
              >
                {proxyDetecting ? "检测中…" : "检测本机代理"}
              </button>
            </div>
            {proxyCandidates !== null &&
              (proxyCandidates.length === 0 ? (
                <p className="text-micro text-l4">
                  没检测到本机代理——确认代理软件（Clash / V2Ray 等）在运行，或手动填写
                </p>
              ) : (
                <ul className="space-y-0.5">
                  {proxyCandidates.map((c) => (
                    <li key={c.url}>
                      <button
                        type="button"
                        onClick={() => applyProxyCandidate(c.url)}
                        title="点选填入并保存"
                        className={`flex w-full items-center gap-2 rounded-sm px-1.5 py-1 text-left text-micro hover:bg-hover ${
                          outboundProxy.trim() === c.url ? "text-l1" : "text-l3"
                        }`}
                      >
                        <span className="font-mono">{c.url}</span>
                        <span className="shrink-0 text-l4">{c.source}</span>
                        <span
                          className={`ml-auto shrink-0 ${c.alive ? "text-ok-text" : "text-l4"}`}
                        >
                          {c.alive ? "运行中" : "没在运行"}
                        </span>
                        {outboundProxy.trim() === c.url && (
                          <span className="shrink-0 text-l4">· 当前</span>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              ))}
          </div>
        </Row>
        <Row
          label="线路体检"
          align="start"
          hint="官方账号从哪出去、通不通"
          labelTitle="用官方账号启动时的同一套代理（含不走代理列表），访问这家服务自己的地址（如 claude.ai）。代理按网站分流时，用别的网站查出口不准。不带账号信息。"
          // 列表比左侧说明高得多：放行下方全宽区（同字体安装日志），不挤在右侧控件位、左边空一大片
          extra={
            <RouteCheckCard
              proxyKey={`${settings?.outboundProxy ?? ""}|${settings?.outboundNoProxy ?? ""}`}
            />
          }
        >
          {null}
        </Row>
        <Row
          label="不走代理的地址"
          align="start"
          hint="每行一条，也支持逗号分隔；留空默认仅跳过本机地址"
          labelTitle="填了出网代理但此项留空时，默认跳过本机地址（localhost、127.0.0.1、::1）；保存时自动整理为标准逗号分隔格式"
          extra={
            <textarea
              className={`${fieldFixed} mt-1 h-auto min-h-24 w-full resize-y py-2 font-mono text-xs leading-5`}
              placeholder={"localhost\n127.0.0.1\n::1"}
              aria-label="不走代理的地址"
              rows={4}
              value={outboundNoProxy}
              onChange={(e) => {
                draftDirty.current.add("outboundNoProxy");
                setOutboundNoProxy(e.target.value);
              }}
              onBlur={() => {
                const normalized = normalizeNoProxyInput(outboundNoProxy);
                setOutboundNoProxy(formatNoProxyLines(normalized));
                const dirty = draftDirty.current.delete("outboundNoProxy");
                const current = normalizeNoProxyInput(settings?.outboundNoProxy ?? "");
                if (!dirty && normalized === current) return;
                void patch({ outboundNoProxy: normalized });
              }}
            />
          }
        >
          {null}
        </Row>
        {/* Homebrew 只在 macOS / Linux 上用；Windows 一键安装走 winget，这行对它没有意义 */}
        {!IS_WINDOWS && (
          <Row
            label="brew 镜像"
            hint="用 Homebrew 安装/更新时走国内镜像"
            labelTitle="软件信息走清华镜像；下载安装包时没配代理走南京大学镜像，配了代理（这里的出网代理或终端里的代理设置）就经代理直接下"
          >
            <Toggle
              label="brew 镜像"
              checked={settings?.brewMirror ?? false}
              onChange={(checked) => patch({ brewMirror: checked })}
            />
          </Row>
        )}

        <SubHeading title="学校图书馆与文献全文" />
        {/* 学校图书馆三种访问方式：校园网 / 校外访问链接 / 出版商网站登录（CARSI） */}
        <Row
          label="学校图书馆"
          hint={
            instAccess === "proxy"
              ? "下载经学校的校外访问链接"
              : instAccess === "carsi"
                ? "在 CARSI 或文献官网用学校账号登录"
                : "在校园网或连着学校 VPN 时不用设置"
          }
          labelTitle="校园网或学校 VPN：出版商按学校的网络认人，Mesa 不用设置。学校的校外访问链接：图书馆「校外访问」给的地址，下载经它转一道。出版商网站上用学校账号登录：打开文献官网，选「机构登录 → CARSI → 你的学校」，浏览器会记住一段时间。学校只提供 WebVPN 的，Mesa 没法经它自动下载，请连学校的 VPN 客户端，或在 WebVPN 里打开文献页手动下载。"
        >
          <MenuSelect
            aria-label="怎么访问学校订阅的全文"
            className="w-64 max-w-full"
            value={instAccess}
            onChange={(next) => void patch({ institutionalAccess: next as "campus" | "proxy" | "carsi" })}
            options={[
              { value: "campus", label: "校园网或学校 VPN" },
              { value: "proxy", label: "学校的校外访问链接" },
              { value: "carsi", label: "出版商网站上用学校账号登录" },
            ]}
          />
          {instAccess === "carsi" && (
            <button
              type="button"
              className={rowActionClass}
              disabled={instBusy !== null}
              title="在浏览器里打开 CARSI：选你的学校登录，再从里面点进要用的出版商；也可以在文献官网选「机构登录 → CARSI」"
              onClick={() => void openCarsi()}
            >
              {instBusy === "login" ? "打开中…" : "登录学校账号"}
            </button>
          )}
        </Row>
        {instAccess === "proxy" && (
          <Row
            label="校外访问链接"
            hint="图书馆「校外访问」给的地址"
            extra={
              prefixDraftInvalid || instStatus?.prefixInvalid ? (
                <p className="text-sm text-err-text">要以 http:// 或 https:// 开头</p>
              ) : undefined
            }
          >
            <input
              className={`${fieldFixed} w-80 max-w-full font-mono text-xs`}
              placeholder="https://proxy.学校.edu.cn/login?url="
              aria-label="校外访问链接"
              value={institutionalPrefix}
              onChange={(e) => {
                draftDirty.current.add("institutionalPrefix");
                setInstitutionalPrefix(e.target.value);
              }}
              onBlur={() => {
                draftDirty.current.delete("institutionalPrefix");
                const v = institutionalPrefix.trim();
                if (v && !/^https?:\/\//i.test(v)) return;
                void patch({ institutionalPrefix: v });
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              }}
            />
            <button
              type="button"
              className={rowActionClass}
              disabled={instBusy !== null || !institutionalPrefix.trim() || prefixDraftInvalid}
              title="在浏览器里打开这个链接，用学校账号登录一次"
              onClick={() => void openInstLogin()}
            >
              {instBusy === "login" ? "打开中…" : "在浏览器里登录"}
            </button>
          </Row>
        )}
        {instStatus?.sessionPresent && (
          <Row label="已存的学校登录" hint={instSessionLabel(instStatus)}>
            <button type="button" className={rowActionClass} disabled={instBusy !== null} onClick={() => void clearInstSession()}>
              {instBusy === "clear" ? "清除中…" : "退出"}
            </button>
          </Row>
        )}
      </Section>

      <Section
        id="diag"
        active={activeSection}
      >
        <SubHeading title="排障导出" />
        <Row
          label="诊断包"
          hint={
            IS_WINDOWS
              ? "系统 / WebView2 / 显卡 / 输入法与运行信息，已脱敏"
              : "系统与运行信息，已脱敏"
          }
          labelTitle="排障附件：导出后附到「发送反馈」里；不含环境变量"
        >
          <button
            onClick={exportDiagnosticsBundle}
            disabled={diagnosticsExporting}
            className={rowActionClass}
          >
            {diagnosticsExporting ? "正在采集…" : "导出诊断包"}
          </button>
        </Row>
        <Row
          label="生效配置快照"
          hint="Mesa 当前实际用的设置，已脱敏"
          labelTitle="应用设置、各家 Agent 的配置清单与能力表"
        >
          <button
            onClick={exportEffectiveConfig}
            disabled={configDumpExporting}
            className={rowActionClass}
          >
            {configDumpExporting ? "正在生成…" : "导出生效配置快照"}
          </button>
        </Row>
        <SubHeading title="运行环境" />
        <Row
          label="依赖体检"
          hint="Git / Node.js / Quarto / TeX / PDF 处理库"
          extra={
            depCheck ? (
              <div className="rounded-lg border border-hairline bg-inset/45 px-3 py-2">
                <DepStatusLine
                  label="Git"
                  item={depCheck.git}
                  tool="git"
                  channel={depCheck.channel}
                  entry={depInstall.entries.git}
                  onInstall={(t) => void depInstall.install(t)}
                />
                <DepStatusLine
                  label="Node.js"
                  item={depCheck.node}
                  tool="node"
                  channel={depCheck.channel}
                  entry={depInstall.entries.node}
                  onInstall={(t) => void depInstall.install(t)}
                />
                <DepStatusLine
                  label="Quarto"
                  item={depCheck.quarto}
                  tool="quarto"
                  channel={depCheck.channel}
                  entry={depInstall.entries.quarto}
                  onInstall={(t) => void depInstall.install(t)}
                />
                <DepStatusLine
                  label="TeX"
                  item={depCheck.tex}
                  tool="tex"
                  channel={depCheck.channel}
                  entry={depInstall.entries.tex}
                  onInstall={(t) => void depInstall.install(t)}
                />
                <DepStatusLine
                  label="PyMuPDF"
                  purpose="（综述拼图：从 PDF 里裁图）"
                  busy={depInstall.entries.pymupdf.running || depInstall.entries.pillow.running || depInstall.entries.pptx.running || depInstall.entries.datasci.running}
                  item={depCheck.pymupdf}
                  tool="pymupdf"
                  channel={depCheck.channel}
                  entry={depInstall.entries.pymupdf}
                  onInstall={(t) => void depInstall.install(t)}
                />
                <DepStatusLine
                  label="Pillow"
                  purpose="（综述拼图：把图排成一版）"
                  busy={depInstall.entries.pymupdf.running || depInstall.entries.pillow.running || depInstall.entries.pptx.running || depInstall.entries.datasci.running}
                  item={depCheck.pillow}
                  tool="pillow"
                  channel={depCheck.channel}
                  entry={depInstall.entries.pillow}
                  onInstall={(t) => void depInstall.install(t)}
                />
                <DepStatusLine
                  label="python-pptx"
                  purpose="（示意图：出能在 PPT 里改的文件）"
                  busy={depInstall.entries.pymupdf.running || depInstall.entries.pillow.running || depInstall.entries.pptx.running || depInstall.entries.datasci.running}
                  item={depCheck.pptx}
                  tool="pptx"
                  channel={depCheck.channel}
                  entry={depInstall.entries.pptx}
                  onInstall={(t) => void depInstall.install(t)}
                />
                <DepStatusLine
                  label="数据分析库"
                  purpose="（numpy、pandas、matplotlib：数据分析和统计图）"
                  busy={depInstall.entries.pymupdf.running || depInstall.entries.pillow.running || depInstall.entries.pptx.running || depInstall.entries.datasci.running}
                  item={depCheck.datasci}
                  tool="datasci"
                  channel={depCheck.channel}
                  entry={depInstall.entries.datasci}
                  onInstall={(t) => void depInstall.install(t)}
                />
                <div className="flex items-center gap-2 py-1 text-xs text-l4">
                  <span className="text-l2">安装渠道</span>
                  {depCheck.channel === "brew" && "Homebrew（可一键安装）"}
                  {depCheck.channel === "winget" && "winget（可一键安装）"}
                  {depCheck.channel === "xcode" &&
                    "无 Homebrew：Git 走系统安装窗口，其余用官网安装包（可一键安装）"}
                  {depCheck.channel === "none" &&
                    "无自动安装渠道（按指引手动安装）"}
                  <span className="ml-auto shrink-0">
                    上次检测 {depCheck.checkedAt}
                  </span>
                </div>
                {depCheckError && (
                  <InlineNotice tone="err" className="py-1">上次检测失败：{depCheckError}，可重试</InlineNotice>
                )}
              </div>
            ) : depCheckError ? (
              <p className="text-xs text-err-text">
                检测失败：{depCheckError}
              </p>
            ) : (
              <p className="text-xs text-l4">尚未检测</p>
            )
          }
        >
          <button
            onClick={() => void refreshDepCheck()}
            disabled={depCheckBusy}
            className={rowActionClass}
          >
            {depCheckBusy ? "检测中…" : "重新检测"}
          </button>
        </Row>
        <BackgroundTasksPanel />
        <Card
          title="应用日志"
          hint="最近 100 条"
          action={
            <>
              <button onClick={loadLogs} className={rowActionClass}>
                刷新
              </button>
              <button
                onClick={copyLogs}
                disabled={logs.length === 0}
                className={rowActionClass}
              >
                复制全部
              </button>
              <button
                onClick={async () => {
                  setError(null);
                  try {
                    const path = await invoke<string>("export_app_log");
                    setNotice({ text: `已导出：${path}`, openPath: path });
                  } catch (e) {
                    setError(String(e));
                  }
                }}
                disabled={logs.length === 0}
                title="导出为 txt 到 ~/Downloads/ccode-exports/，反馈问题时发给开发者"
                className={rowActionClass}
              >
                导出
              </button>
              <button
                onClick={clearLogs}
                disabled={logs.length === 0}
                className={rowActionClass}
              >
                清空
              </button>
            </>
          }
        >
          {logs.length === 0 ? (
            <p className="px-1 text-xs text-l4">暂无日志</p>
          ) : (
            <div className="max-h-64 overflow-auto font-mono text-xs leading-5">
              {logs.map((l, i) => (
                <div key={i} className="break-all">
                  <span className="text-l4">
                    {logLocalTime(l.ts)}{" "}
                  </span>
                  <span
                    className={
                      l.level === "error"
                        ? "text-err-text"
                        : l.level === "warn"
                          ? "text-warn-text"
                          : "text-l3"
                    }
                  >
                    [{l.level}]
                  </span>{" "}
                  <span className="text-l3">{l.source}:</span>{" "}
                  <span className="text-l2">{l.message}</span>
                </div>
              ))}
            </div>
          )}
        </Card>
      </Section>

      <Section
        id="storage"
        active={activeSection}
      >
        {/* 用户此前完全不知道 Mesa 在硬盘上占了多少、存在哪（v3.88 补）。
            2026-10-17：分「Mesa 数据 / 工作副本」两组、组头写一次根目录、行里只写相对名；
            卡头给总计；补列 ~/ccode 下的工作副本（往往才是大头）；快照可就地清理（移回收站）。
            旧说明「快照 / 备份 / 缓存可以直接删」不对：备份里有「恢复初始状态」要用的原样，
            模型目录被 Codex 全局配置引用着，逐项核过只剩快照能清 */}
        {(() => {
          const summary = storage ? summarizeStorage(storage, IS_WINDOWS, homeDir) : null;
          const segments = storage ? storageSegments(storage) : [];
          const customRoot = settings?.workspaceRoot?.trim();
          const rootShown = customRoot
            ? `${customRoot.replace(/[\\/]+$/, "")}${IS_WINDOWS ? "\\" : "/"}ccode`
            : "~/ccode";
          return (
            <>
              <SubHeading title="工作副本位置" />
              <RowGroup>
                <Row
                  label="存放位置"
                  hint={customRoot ? rootShown : `${rootShown}（默认）`}
                  labelTitle={`编程工作树、科研工作副本、定时任务的隔离目录都在这里。${IS_WINDOWS ? "默认在 C 盘，空间紧就换到别的盘。" : ""}只管此后新建的，已有的留在原处照常用`}
                >
                  {customRoot && (
                    <button
                      type="button"
                      className={ghostActionClass}
                      disabled={movingRoot}
                      onClick={() => void changeWorkspaceRoot(true)}
                    >
                      恢复默认
                    </button>
                  )}
                  <button
                    type="button"
                    className={ghostActionClass}
                    disabled={movingRoot}
                    onClick={() => void changeWorkspaceRoot(false)}
                  >
                    {movingRoot ? "处理中…" : "更改位置…"}
                  </button>
                </Row>
              </RowGroup>

              <SubHeading title="本机占用" />
              <div className="ccode-well mt-2 rounded-xl border border-hairline px-4 py-3.5">
                {storageError ? (
                  <p className="py-2 text-xs text-err-text">{storageError}</p>
                ) : summary === null ? (
                  <p className="py-2 text-xs text-l4">统计中…</p>
                ) : (
                  <>
                    <div className="flex items-start justify-between gap-4">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-l1">
                          Mesa 已占用 {summary.totalApprox ? "≥ " : ""}
                          {formatBytes(summary.total)}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {(() => {
                          const bulk = storage ? reclaimableCacheEntries(storage) : { entries: [], totalBytes: 0 };
                          if (bulk.entries.length === 0) return null;
                          return (
                            <button
                              type="button"
                              disabled={clearingStorage !== null}
                              onClick={() => void clearSafeCaches(bulk.entries, bulk.totalBytes)}
                              className={`${ghostActionClass} shrink-0`}
                              title="仅清理截图预览缓存、回退检查点与侧边对话缓存，不动项目与 pin 快照"
                            >
                              {clearingStorage === "__bulk__"
                                ? "清理中…"
                                : `一键清缓存（${formatBytes(bulk.totalBytes)}）`}
                            </button>
                          );
                        })()}
                        <button
                          type="button"
                          className={`${ghostActionClass} shrink-0`}
                          onClick={() => {
                            setStorage(null);
                            setOrphanWorktrees(null);
                            setStorageError(null);
                            void loadStorage();
                          }}
                        >
                          重新统计
                        </button>
                      </div>
                    </div>
                    {segments.length > 0 && (
                      <>
                        <div
                          role="img"
                          aria-label={`占用分布：${segments.map((g) => `${g.label} ${formatBytes(g.bytes)}`).join("，")}`}
                          className="mt-3 flex h-2.5 gap-0.5 overflow-hidden rounded-full bg-inset"
                        >
                          {segments.map((g) => (
                            <span
                              key={g.key}
                              style={{ width: `${Math.max(g.pct, 0.6)}%`, background: STORAGE_TONES[g.tone] ?? STORAGE_TONES[STORAGE_TONES.length - 1] }}
                            />
                          ))}
                        </div>
                        <ul className="mt-3 flex flex-wrap gap-x-6 gap-y-2">
                          {segments.map((g) => (
                            <li key={g.key} className="min-w-0">
                              <p className="flex items-center gap-1.5 text-xs text-l2">
                                <span
                                  aria-hidden="true"
                                  className="size-2 shrink-0 rounded-full"
                                  style={{ background: STORAGE_TONES[g.tone] ?? STORAGE_TONES[STORAGE_TONES.length - 1] }}
                                />
                                {g.label}
                              </p>
                              <p className="mt-0.5 pl-3.5 font-mono text-micro text-l3">{formatBytes(g.bytes)}</p>
                            </li>
                          ))}
                        </ul>
                      </>
                    )}
                    {summary.groups.map((group) => (
                      <div key={group.key} className="mt-4">
                        <p className="flex items-baseline gap-2 pb-1 text-micro">
                          <span className="font-medium text-l2">{group.title}</span>
                          <span className="min-w-0 truncate font-mono text-l4" title={group.rootPath}>
                            {group.rootLabel}
                          </span>
                        </p>
                        <ul className="divide-y divide-hairline border-t border-hairline">
                          {group.rows.map((e) => (
                            <li key={e.path} className="group flex items-center gap-2 py-2">
                              <span className="min-w-0 flex-1 truncate text-sm text-l1" title={e.path}>
                                {e.label}
                                <span className="ml-2 font-mono text-micro text-l4">{e.rel}</span>
                              </span>
                              <span className="w-16 shrink-0 text-right font-mono text-xs text-l3">
                                {e.exists ? `${e.approx ? "≥ " : ""}${formatBytes(e.bytes)}` : "—"}
                              </span>
                              {/* 行级低频动作：hover 才现。「清理」每行都占位（不可清理时 invisible）：
                                  只在快照行渲染会把那一行的大小挤到左边，整列对不齐（2026-10-17 截图实证） */}
                              <button
                                type="button"
                                tabIndex={e.clearable ? undefined : -1}
                                aria-hidden={e.clearable ? undefined : true}
                                disabled={!e.clearable || !e.exists || e.bytes === 0 || clearingStorage !== null}
                                onClick={() => void clearStorage(e)}
                                className={`${ghostActionClass} shrink-0 ${e.clearable ? hoverRevealClass : "invisible"}`}
                              >
                                {clearingStorage === e.id ? "清理中…" : "清理"}
                              </button>
                              <button
                                type="button"
                                disabled={!e.exists}
                                onClick={() => void openStorageEntry(e.path)}
                                title="在系统文件管理器中定位"
                                className={`${ghostActionClass} ${hoverRevealClass} shrink-0`}
                              >
                                定位
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </>
                )}
              </div>
              <SubHeading title="空间维护" />
              <div className="ccode-well mt-2 rounded-xl border border-hairline px-4 py-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-l1">遗留失效工作树</p>
                    <p className="mt-0.5 text-xs text-l4">
                      仅识别原仓库已删除或已失效的隔离工作目录，正在使用的工作副本不会被列出。
                    </p>
                  </div>
                  {orphanWorktrees && orphanWorktrees.length > 0 && (
                    <button
                      type="button"
                      disabled={pruningOrphans}
                      onClick={() => void pruneOrphans(orphanWorktrees)}
                      className={`${ghostActionClass} shrink-0`}
                    >
                      {pruningOrphans
                        ? "清理中…"
                        : `全部清理（${formatBytes(orphanWorktrees.reduce((s, x) => s + x.bytes, 0))}）`}
                    </button>
                  )}
                </div>
                {orphanWorktrees === null ? (
                  <p className="mt-2 text-xs text-l4">扫描中…</p>
                ) : orphanWorktrees.length === 0 ? (
                  <p className="mt-2 text-xs text-l3">当前没有发现失效工作树。</p>
                ) : (
                  <ul className="mt-2.5 divide-y divide-hairline border-t border-hairline">
                    {orphanWorktrees.map((item) => (
                      <li key={item.path} className="group flex items-center gap-2 py-2">
                        <div className="min-w-0 flex-1">
                          <p className="truncate font-mono text-xs text-l1" title={item.path}>
                            {item.label}
                          </p>
                          <p className="truncate text-micro text-l4">{item.reason}</p>
                        </div>
                        <span className="w-16 shrink-0 text-right font-mono text-xs text-l3">
                          {item.approx ? "≥ " : ""}
                          {formatBytes(item.bytes)}
                        </span>
                        <button
                          type="button"
                          disabled={pruningOrphans}
                          onClick={() => void pruneOrphans([item])}
                          className={`${ghostActionClass} ${hoverRevealClass} shrink-0`}
                        >
                          清理
                        </button>
                        <button
                          type="button"
                          onClick={() => void openStorageEntry(item.path)}
                          className={`${ghostActionClass} ${hoverRevealClass} shrink-0`}
                        >
                          定位
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          );
        })()}
        <InternalSessionsCard
          autoClean={settings?.internalAutoClean ?? true}
          retentionDays={settings?.internalRetentionDays ?? 30}
          onPatch={(p) => patch(p)}
        />
        <SubHeading title="卸载" />
        <UninstallRow />
      </Section>

      <Section
        id="about"
        active={activeSection}
      >
        {/* 合并「软件更新」与「关于 Mesa」：有新版时顶部直接展示升级卡与更新说明，无新版时一行检查更新，下方紧接身份卡与反馈入口 */}
        <SubHeading title="软件更新" />
        {appUpdate ? (
          <Card
            title={
              <>
                发现新版本 <span className="text-l1">v{appUpdate.version}</span>
                {import.meta.env?.DEV && isDevPreviewUpdate(appUpdate) && (
                  <span className="ml-2 rounded-full bg-cta-pill px-1.5 py-0.5 align-middle text-micro font-normal text-cta-pill-text">
                    开发预览
                  </span>
                )}
              </>
            }
            hint={
              import.meta.env?.DEV && isDevPreviewUpdate(appUpdate)
                ? `当前 v${appUpdate.currentVersion} · 开发版模拟预览，不会真的下载、停终端或重启`
                : `当前 v${appUpdate.currentVersion} · 安装完成后会自动重启，进行中的对话请先保存`
            }
            action={
              <div className="flex shrink-0 items-center gap-2">
                {import.meta.env?.DEV && isDevPreviewUpdate(appUpdate) && (
                  <button
                    type="button"
                    onClick={() => void setDevUpdatePreview(false)}
                    className={`shrink-0 ${rowActionClass}`}
                  >
                    退出预览
                  </button>
                )}
                <button
                  onClick={() => void installUpdate()}
                  disabled={installing}
                  aria-busy={installing}
                  className={`${primaryActionClass} shrink-0 ${installing ? UPDATE_ACTION_BUSY_CLASS : ""}`}
                >
                  <UpdateActionContent phase={installing ? installPhase : null} />
                </button>
              </div>
            }
          >
            {installing && installPhase && (
              <UpdateInstallProgress
                className="mb-2"
                phase={installPhase}
                downloaded={installProgress?.downloaded ?? 0}
                total={installProgress?.total ?? null}
              />
            )}
            {installError && !installing && (
              <InlineNotice tone="err" className="mb-2">{`安装失败：${installError}`}</InlineNotice>
            )}
            {appUpdateError && (
              <InlineNotice tone="err" className="mb-2">{appUpdateError}</InlineNotice>
            )}
            {appUpdate.body?.trim() && <UpdateNotes text={appUpdate.body.trim()} />}
          </Card>
        ) : (
          <Row
            label="检查更新"
            hint={
              appUpdateStatus === "error"
                ? appUpdateError ?? appUpdateStatusHint("error")
                : appUpdateStatus === "none"
                  ? [
                      appVersion ? `v${appVersion}` : "",
                      appUpdateStatusHint("none"),
                      appUpdateCheckedAtLabel(appUpdateCheckedAt),
                    ]
                      .filter(Boolean)
                      .join(" · ")
                  : appUpdateStatusHint(appUpdateStatus)
            }
          >
            {appUpdateStatus !== "dev" && (
              <button
                onClick={() => checkAppUpdate()}
                disabled={appUpdateStatus === "checking" || appUpdateStatus === "idle"}
                className={`shrink-0 ${rowActionClass}`}
              >
                {appUpdateStatus === "checking" || appUpdateStatus === "idle"
                  ? "检查中…"
                  : "重新检查"}
              </button>
            )}
          </Row>
        )}
        {appUpdateStatus === "dev" && (
          <>
            <Row
              label="预览可更新状态"
              hint="只在开发版：模拟发现新版本，在左下角 Mesa 入口、弹出菜单、更新弹窗和本页完整预览更新提示与下载流程，不会真的下载或重启"
            >
              <button
                type="button"
                onClick={() => void setDevUpdatePreview(true)}
                className={`shrink-0 ${rowActionClass}`}
              >
                开启预览
              </button>
            </Row>
            <Row
              label="预览更新进度"
              hint="只在开发版：用模拟数据走一遍下载、安装、重启的样子，不会真的下载或重启"
              extra={
                updatePreview.preview && (
                  <UpdateInstallProgress
                    phase={updatePreview.preview.phase}
                    downloaded={updatePreview.preview.downloaded}
                    total={updatePreview.preview.total}
                  />
                )
              }
            >
              <button
                type="button"
                onClick={updatePreview.start}
                disabled={updatePreview.preview !== null}
                aria-busy={updatePreview.preview !== null}
                className={`${primaryActionClass} shrink-0 ${updatePreview.preview ? UPDATE_ACTION_BUSY_CLASS : ""}`}
              >
                <UpdateActionContent phase={updatePreview.preview?.phase ?? null} />
              </button>
            </Row>
          </>
        )}

        <SubHeading title="关于 Mesa" />
        <div className="ccode-well flex flex-wrap items-center gap-4 rounded-xl border border-hairline p-4">
          <img
            src={settings?.appIconStyle === "light" ? appIconLight : appIconDark}
            alt=""
            aria-hidden="true"
            className="h-14 w-14 shrink-0"
          />
          <div className="min-w-0 flex-1">
            <div
              className="text-base font-semibold text-l1"
              title="数据目录：~/ccode/"
            >
              Mesa
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-l3">
              <span className="font-mono text-l2">{appVersion ? `v${appVersion}` : "…"}</span>
              {buildInfoSuffix(buildInfo) && <span>{buildInfoSuffix(buildInfo)}</span>}
            </div>
            <div className="mt-0.5 text-micro text-l4">
              © 2026 泽塔前沿科技（杭州）有限公司 · Apache-2.0
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1">
            <button
              type="button"
              className={`${ghostActionClass} gap-1.5`}
              title="在浏览器打开 GitHub 仓库：源码与发布记录，顺手点个 Star"
              onClick={() =>
                void openUrl("https://github.com/Zeta-Techs/mesa").catch(
                  () => toast("浏览器没打开，稍后再试", "warning"),
                )
              }
            >
              <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" aria-hidden="true">
                <path
                  fill="currentColor"
                  d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8"
                />
              </svg>
              GitHub
            </button>
            <button
              type="button"
              className={ghostActionClass}
              title="第三方组件与字体的许可、致谢、文献数据来源"
              onClick={() => void openNotices()}
            >
              开源许可与致谢
            </button>
          </div>
        </div>
        <Row
          label="发送反馈"
          labelTitle="别贴密钥或 token。诊断包已脱敏；自己复制的终端输出可能还带着密钥，发送前留意"
        >
          <button
            type="button"
            className={secondaryActionClass}
            onClick={() => (onOpenFeedback ? onOpenFeedback() : setFeedbackOpen(true))}
          >
            打开反馈表单
          </button>
          <button
            type="button"
            className={secondaryActionClass}
            onClick={() =>
              void openUrl(
                "https://github.com/Zeta-Techs/mesa/issues",
              ).catch(() => toast("浏览器没打开，稍后再试", "warning"))
            }
          >
            去 GitHub 提 Issue
          </button>
        </Row>
        <div className="space-y-1 pt-3 text-micro leading-4 text-l4">
          <p title="API 密钥只存本机（仅本人可读的文件）；各家 Agent 的会话目录只读。会联网的只有：检查更新（向 Mesa 的更新源问版本：发布页或官方镜像）、文献同步 / 下载 / 远查（把 DOI 或刊名发给 JabRef、NLM、ShowJCR、Unpaywall、Crossref、OpenAlex；从 ISSN 下载期刊词缩写表）、你主动发送的反馈">
            隐私：密钥只存本机；除检查更新、文献检索和你发出的反馈外，不上传任何数据。
          </p>
          <p>
            Mesa 不是 Claude Code、Codex 等任何 CLI
            的官方产品，各家名称与商标归其所有者。
          </p>
        </div>
      </Section>
    </HideSectionHeaderContext.Provider>
  );

  const overlays = (
    <>
      {noticesOpen && noticesText !== null && (
        <NoticesOverlay
          text={noticesText}
          onClose={() => setNoticesOpen(false)}
        />
      )}
      <FeedbackModal open={feedbackOpen} onClose={() => setFeedbackOpen(false)} />
    </>
  );

  const onSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if ((event.key === "Enter" || event.key === "ArrowDown") && matchedSections.length > 0) {
      event.preventDefault();
      setActiveSection(matchedSections[0]);
    }
  };

  const renderNavButton = (
    compact: boolean,
    { id, label, icon: Icon }: (typeof SETTING_NAV)[number],
    groupHint?: string,
  ) => (
    <li key={id} className="min-w-0">
      <button
        id={`settings-nav-${id}`}
        type="button"
        aria-current={activeSection === id ? "page" : undefined}
        aria-controls="settings-content"
        onClick={() => setActiveSection(id)}
        className={
          compact
            ? `relative flex h-8 min-w-0 items-center gap-2.5 rounded-md px-2.5 text-left text-sm transition-colors sm:w-full ${
                activeSection === id
                  ? "ccode-popover-row-active font-medium text-l1"
                  : "text-l2 hover:bg-hover hover:text-l1"
              }`
            : `relative flex h-8.5 min-w-0 items-center gap-2.5 rounded-lg px-2.5 text-left text-sm transition-colors @min-[48rem]/pane:w-full ${
                activeSection === id
                  ? "bg-rail-sel font-medium text-l1"
                  : "text-l2 hover:bg-hover hover:text-l1"
              }`
        }
      >
        {!compact && activeSection === id && (
          <span
            aria-hidden="true"
            className="absolute inset-y-2 left-0 w-0.5 rounded-full bg-nav-accent"
          />
        )}
        <Icon
          aria-hidden="true"
          strokeWidth={1.6}
          className={`h-4 w-4 shrink-0 ${activeSection === id ? "text-l1" : "text-l3"}`}
        />
        <span className="min-w-0 truncate">{label}</span>
        {groupHint && (
          <span className="ml-auto shrink-0 text-micro text-l4">{groupHint}</span>
        )}
        {!groupHint && id === "about" && appUpdate && (
          <span
            className={`ml-auto inline-flex shrink-0 items-center gap-1 text-micro tabular-nums ${
              installing ? "text-cta-pill-text" : "text-ok-text"
            }`}
          >
            {installing ? (
              <LoaderCircle
                size={11}
                strokeWidth={2}
                aria-hidden="true"
                className="animate-spin motion-reduce:animate-none"
              />
            ) : (
              <span aria-hidden="true" className="size-1.5 rounded-full bg-ok-text" />
            )}
            {installing
              ? appUpdateRailLabel(
                  installPhase,
                  installProgress?.downloaded ?? 0,
                  installProgress?.total ?? null,
                )
              : "可更新"}
          </span>
        )}
      </button>
    </li>
  );

  const renderSectionNavItems = (compact: boolean) => {
    const searching = Boolean(sectionQuery.trim());
    if (searching) {
      const ranked = matchedSections
        .map((id) => SETTING_NAV.find((nav) => nav.id === id))
        .filter((nav): nav is (typeof SETTING_NAV)[number] => Boolean(nav));
      return (
        <>
          {ranked.length > 0 ? (
            <div className="min-w-0">
              <p className="px-2.5 pb-1 pt-2.5 text-micro font-medium text-l4">
                匹配分区（按相关度）
              </p>
              <ul className={compact ? "flex flex-wrap gap-0.5 sm:flex-col" : "flex flex-wrap gap-0.5 @min-[48rem]/pane:flex-col"}>
                {ranked.map((nav) =>
                  renderNavButton(
                    compact,
                    nav,
                    SETTING_NAV_GROUPS.find((g) => g.id === nav.group)?.label,
                  ),
                )}
              </ul>
            </div>
          ) : (
            <span role="status" className="block px-2.5 pt-3 text-xs text-l4">
              没有匹配的设置
            </span>
          )}
        </>
      );
    }
    return (
      <div className={compact ? "flex flex-wrap gap-x-5 sm:flex-col" : "flex flex-wrap gap-x-6 @min-[48rem]/pane:flex-col"}>
        {SETTING_NAV_GROUPS.map((group) => {
          const items = SETTING_NAV.filter((nav) => nav.group === group.id);
          if (items.length === 0) return null;
          return (
            <div key={group.id} className="min-w-0">
              <p
                id={`settings-group-${group.id}`}
                className={
                  compact
                    ? "px-2.5 pb-1 pt-2.5 text-micro font-medium tracking-[0.02em] text-l4"
                    : "px-2.5 pb-1.5 pt-3 text-micro font-medium text-l4 @min-[48rem]/pane:pt-3.5"
                }
              >
                {group.label}
              </p>
              <ul
                aria-labelledby={`settings-group-${group.id}`}
                className={compact ? "flex flex-wrap gap-0.5 sm:flex-col" : "flex flex-wrap gap-0.5 @min-[48rem]/pane:flex-col"}
              >
                {items.map((nav) => renderNavButton(compact, nav))}
              </ul>
            </div>
          );
        })}
      </div>
    );
  };

  // 2026-12-04 聊天层悬浮设置大窗：左搜索+分区+底部反馈与版本，右粘性标题说明+×关闭+独立画布滚动区
  if (mode === "modal") {
    return (
      <div className="flex h-full min-h-0 flex-col overflow-hidden bg-canvas sm:flex-row">
        <aside className="flex w-full shrink-0 flex-col border-b border-hairline bg-rail2/85 sm:w-[220px] sm:border-b-0 sm:border-r">
          <div className="shrink-0 px-3 pb-1.5 pt-3">
            <PaneSearch
              value={sectionQuery}
              onChange={setSectionQuery}
              onKeyDown={onSearchKeyDown}
              placeholder="找设置…"
              label="搜索设置"
            />
          </div>
          <nav
            aria-label="设置分区"
            className="ccode-rail-scroll min-h-0 flex-1 overflow-y-auto px-2 pb-3"
          >
            {renderSectionNavItems(true)}
          </nav>
          <div className="hidden shrink-0 flex-col gap-1 border-t border-hairline/75 px-2.5 py-2.5 sm:flex">
            <button
              type="button"
              onClick={() => (onOpenFeedback ? onOpenFeedback() : setFeedbackOpen(true))}
              className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
            >
              <MessageSquare size={14} strokeWidth={1.6} aria-hidden="true" className="shrink-0 text-l3" />
              <span className="truncate">发送反馈</span>
            </button>
            <div className="flex items-center gap-2 px-2 pt-1 text-micro text-l4">
              <span className="flex size-5 shrink-0 items-center justify-center rounded-sm border border-hairline/80 bg-l1/[0.04]">
                <MesaMark light={isLight} className="h-2.5 w-auto" />
              </span>
              <span className="font-medium text-l3">Mesa</span>
              {appUpdate ? (
                <button
                  type="button"
                  onClick={() => setActiveSection("about")}
                  title={
                    installing
                      ? `正在更新到 v${appUpdate.version}`
                      : `发现新版本 v${appUpdate.version}，点击前往更新`
                  }
                  className={`ml-auto inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 font-mono text-micro tabular-nums transition-opacity hover:opacity-85 ${
                    installing
                      ? "bg-cta-pill text-cta-pill-text"
                      : "bg-ok text-ok-text"
                  }`}
                >
                  {installing ? (
                    <LoaderCircle
                      size={10}
                      strokeWidth={2.2}
                      aria-hidden="true"
                      className="animate-spin motion-reduce:animate-none"
                    />
                  ) : (
                    <span aria-hidden="true" className="size-1.5 rounded-full bg-ok-text" />
                  )}
                  {installing
                    ? appUpdateRailLabel(
                        installPhase,
                        installProgress?.downloaded ?? 0,
                        installProgress?.total ?? null,
                      )
                    : `v${appUpdate.version}`}
                </button>
              ) : (
                appVersion && <span className="ml-auto font-mono tabular-nums text-l4">v{appVersion}</span>
              )}
            </div>
          </div>
        </aside>
        <div data-surface="canvas" className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
          <header className="flex shrink-0 items-start justify-between gap-4 border-b border-hairline/75 px-6 py-4">
            <div className="min-w-0">
              <h2 className="truncate text-lg font-semibold tracking-[-0.01em] text-l1">
                {activeNav?.label ?? "设置"}
              </h2>
              {activeNav?.description && (
                <p className="mt-0.5 text-xs text-l3">{activeNav.description}</p>
              )}
            </div>
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                aria-label="关闭设置"
                title="关闭设置（Esc）"
                className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
              >
                <X size={16} strokeWidth={1.6} aria-hidden="true" />
              </button>
            )}
          </header>
          <div
            ref={contentRef}
            id="settings-content"
            role="region"
            aria-labelledby={`settings-nav-${activeSection}`}
            className="@container/settings ccode-rail-scroll min-h-0 min-w-0 flex-1 overflow-y-auto px-6 py-5"
          >
            {sectionsBody}
          </div>
        </div>
        {overlays}
      </div>
    );
  }

  // 独立整页形态（单测与回退兼容）
  return (
    <PageFrame width="wide">
      <PageHeader title="设置" meta="外观、聊天、宠物、AI 与系统管理" />
      <PaneSplit>
        <PaneNav inline storageKey="ccode.settings.navWidth" label="调整设置分区栏宽度" defaultWidth={200} minWidth={168} maxWidth={320}>
          <nav aria-label="设置分区" className="rounded-xl bg-rail2/65 p-1.5 pb-3">
            <PaneSearch
              value={sectionQuery}
              onChange={setSectionQuery}
              onKeyDown={onSearchKeyDown}
              placeholder="找设置…"
              label="搜索设置"
              className="mb-1 @max-[48rem]/pane:max-w-80"
            />
            {renderSectionNavItems(false)}
          </nav>
        </PaneNav>
        <div className="min-w-0 flex-1">
          <div
            ref={contentRef}
            id="settings-content"
            role="region"
            aria-labelledby={`settings-nav-${activeSection}`}
            className="@container/settings min-w-0 scroll-mt-16"
          >
            {sectionsBody}
          </div>
        </div>
      </PaneSplit>
      {overlays}
    </PageFrame>
  );
}

function TopbarQuickActionsSettingsCard({ light }: { light: boolean }) {
  const enabledIds = useSyncExternalStore(
    subscribeTopbarQuickActions,
    getTopbarQuickActionsSnapshot,
    getTopbarQuickActionsSnapshot,
  );
  const chromeHidden = useAppStore((s) => s.chromeHidden);
  const orderedDefs = [
    ...enabledIds
      .map((id) => TOPBAR_QUICK_ACTIONS.find((a) => a.id === id))
      .filter((a): a is (typeof TOPBAR_QUICK_ACTIONS)[number] => Boolean(a)),
    ...TOPBAR_QUICK_ACTIONS.filter((a) => !enabledIds.includes(a.id)),
  ];

  return (
    <Card
      title="顶栏快捷操作"
      hint="显示在右上角，右键任意图标也能随时勾选或调顺序；全部关闭即保持极简"
      action={
        !isDefaultTopbarQuickActions(enabledIds) ? (
          <button
            type="button"
            className={`${ghostActionClass} shrink-0 text-xs`}
            onClick={() => resetTopbarQuickActions()}
          >
            恢复默认
          </button>
        ) : undefined
      }
    >
      <div className="divide-y divide-hairline/70">
        {orderedDefs.map((item) => {
          const idx = enabledIds.indexOf(item.id);
          const selected = idx >= 0;
          const Icon = topbarQuickActionIcon(item.id, { light, chromeHidden });
          return (
            <div
              key={item.id}
              className="flex min-h-11 items-center justify-between gap-3 py-2"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <Icon
                  size={15}
                  strokeWidth={1.6}
                  aria-hidden="true"
                  className={`shrink-0 transition-colors ${
                    selected ? "text-l2" : "text-l4"
                  }`}
                />
                <div className="min-w-0">
                  <div
                    className={`truncate text-xs font-medium transition-colors ${
                      selected ? "text-l1" : "text-l3"
                    }`}
                  >
                    {item.label}
                  </div>
                  <div className="truncate text-micro text-l4">{item.desc}</div>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {selected && enabledIds.length > 1 && (
                  <div className="flex items-center gap-0.5">
                    <button
                      type="button"
                      aria-label={`把${item.label}往前移`}
                      title="往前移"
                      disabled={idx === 0}
                      onClick={() =>
                        setTopbarQuickActions(
                          moveTopbarQuickAction(enabledIds, item.id, -1),
                        )
                      }
                      className="flex size-6 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-30"
                    >
                      <ArrowUp size={12} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label={`把${item.label}往后移`}
                      title="往后移"
                      disabled={idx === enabledIds.length - 1}
                      onClick={() =>
                        setTopbarQuickActions(
                          moveTopbarQuickAction(enabledIds, item.id, 1),
                        )
                      }
                      className="flex size-6 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-30"
                    >
                      <ArrowDown size={12} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                  </div>
                )}
                <Toggle
                  label={`在顶栏显示${item.label}`}
                  checked={selected}
                  onChange={() =>
                    setTopbarQuickActions(
                      toggleTopbarQuickAction(enabledIds, item.id),
                    )
                  }
                />
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}
