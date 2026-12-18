import { navigateToProjectDestination } from "../project-route";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  Activity,
  BookOpen,
  BookText,
  Check,
  Compass,
  Download,
  ExternalLink,
  FolderOpen,
  FolderClosed,
  Info,
  Megaphone,
  MessageCircleQuestion,
  MessageSquare,
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Scan,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  Smartphone,
  SquarePen,
  SquareTerminal,
} from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useAppStore } from "../store";
import { usePhoneDropStore } from "../phone-drop-store";
import { useScreenCaptureStore } from "../screen-capture";
import { detectSystemPermissionKind } from "../system-permissions";
import { openSystemPermissionGuide } from "./SystemPermissionDialog";
import { openOnboardingGuide } from "./OnboardingGuide";
import {
  computePaletteViewportBudget,
  cycleModalFocusIndex,
  filterCommands,
  matchedKeyword,
  type PaletteCommand,
} from "../command-palette";
import { DEFAULT_THEME_ID, THEMES } from "../themes";
import { followedTheme } from "../theme-follow";
import {
  customThemeIdFromSeeds,
  DEFAULT_CUSTOM_THEME,
  deriveThemeTokens,
  isCustomThemeId,
  normalizeCustomTheme,
  normalizeCustomThemeCards,
  resolveCustomThemeCardId,
  type CustomThemeSeeds,
} from "../custom-theme";
import {
  PRESET_THEME_SWATCHES,
  themeSwatchFor,
  type ThemeSwatch,
} from "../theme-swatch";
import {
  comboLabel,
  DEFAULT_ASSISTANT_HOTKEY,
  DEFAULT_FOCUS_RAIL_HOTKEY,
  DEFAULT_NEW_CHAT_HOTKEY,
  DEFAULT_NEW_PROJECT_HOTKEY,
  DEFAULT_RAIL_SEARCH_HOTKEY,
  DEFAULT_TOGGLE_SURFACE_HOTKEY,
  IS_MAC,
  IS_WINDOWS,
  PAGE_HOTKEY_DEFS,
  resolveEffectiveHotkeys,
} from "../hotkeys";
import { toggleProjectAssistant } from "../assistant-actions";
import { openAddExistingFolder, openNewProject } from "../project-add";
import { NAV_ICONS } from "../navigation-icons";
import {
  formatSettingTargetReq,
  SETTING_CONTROLS_INDEX,
  SETTINGS_SEARCH_INDEX,
} from "../settings-search";
import { WORK_MODE_LABEL, normalizeWorkMode } from "../work-mode";
import { REPO_URL, userGuideUrl } from "../help-links";
import { imeBlocksEnter } from "../ime-guard";
import type { ProjectDto } from "../types";
import { useAnimatedDismiss } from "../exit-animation";
import { toast } from "../toast";
import { paletteOpenChats } from "../sidebar-chats";
import { RUN_CARET_LABEL } from "../run-caret";
import { projectOfCwd } from "../start-page";
import { isScratchCwd } from "../quick-chat";
import { appUpdateRailLabel, isDevPreviewUpdate } from "../app-update";
import { setDevUpdatePreview, useAppUpdateInstall } from "../app-update-install";
import { toggleDevInboxPreview, useDevInboxPreview } from "./InboxPopover";

/** 面板里能打开的帮助类弹窗（宿主在 App：反馈表单与 HelpDialogs） */
export type PaletteHelpTarget = "feedback" | "diag" | "update" | "about";

type Entry = {
  cmd: PaletteCommand;
  run: () => void;
  icon?: ReactNode;
  /** 主题行的色样（左栏 / 画布 / 强调） */
  swatch?: Pick<ThemeSwatch, "rail" | "canvas" | "accent"> | null;
  /** 行尾 ↗：在浏览器打开 */
  external?: boolean;
  /** 当前生效项（主题）：行尾打勾 */
  current?: boolean;
  /** 快捷键提示用等宽字 */
  kbd?: boolean;
  /** 执行后不关面板（进主题子列表） */
  keepOpen?: boolean;
};

/** 主题网格的一格（也生成根列表里「主题：…」的搜索条目） */
type ThemeOption = {
  key: string;
  /** 格子上的名字：浅色去掉「 · 浅」，所在组已经说明了深浅 */
  family: string;
  fullName: string;
  group: "深色" | "浅色" | "自定义";
  light: boolean;
  colors: Pick<ThemeSwatch, "rail" | "canvas" | "accent" | "ink"> | null;
  keywords: string[];
  current: boolean;
  apply: () => void;
};

/** 主题网格每行格数（与设置页主题卡同为 7 列，深浅两行上下对齐） */
const THEME_COLS = 7;

/** 主题格：与设置页主题卡同一副长相——画布底、左栏条、右上强调色点、左下名字用该主题字色；
 *  当前主题在强调点旁打勾，键盘 / 鼠标所在格描一圈 */
function PaletteThemeTile({
  option,
  idx,
  active,
  onPick,
  onHover,
}: {
  option: ThemeOption;
  idx: number;
  active: boolean;
  onPick: () => void;
  onHover: () => void;
}) {
  const c = option.colors;
  return (
    <button
      type="button"
      data-idx={idx}
      onClick={onPick}
      onMouseMove={onHover}
      title={option.current ? `${option.fullName}（当前）` : option.fullName}
      aria-pressed={option.current}
      className={`h-14 w-full min-w-0 overflow-hidden rounded-md text-left transition-shadow ${
        active ? "ring-2 ring-l1" : "ring-1 ring-hairline"
      }`}
      style={{ background: c?.canvas ?? "var(--color-inset)" }}
    >
      <span className="flex h-full">
        <span className="w-2.5 shrink-0" style={{ background: c?.rail }} aria-hidden="true" />
        <span className="flex min-w-0 flex-1 flex-col justify-between px-1.5 py-1.5">
          <span className="flex items-center justify-end gap-1" aria-hidden="true">
            {option.current && (
              <Check size={11} strokeWidth={2.6} style={{ color: c?.ink }} />
            )}
            <span className="size-1.5 rounded-full" style={{ background: c?.accent }} />
          </span>
          <span
            className="truncate text-micro font-medium"
            style={{ color: c?.ink ?? "var(--color-l2)" }}
          >
            {option.family}
          </span>
        </span>
      </span>
    </button>
  );
}

const icon = (I: typeof Search) => (
  <I size={14} strokeWidth={1.8} aria-hidden="true" />
);

/** 默认列表里最近项目只列这么多，其余搜得到 */
const RECENT_PROJECTS = 5;
/** 「打开的对话」默认列这么多（等确认、干活的排在前面），其余搜得到 */
const OPEN_CHATS = 6;

function systemIsDark(): boolean {
  return typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)").matches
    : true;
}

/**
 * ⌘K 命令面板（浮层，边框按浮层规则保留）。默认列表：快速操作 / 打开的对话 / 最近项目 / 页面 / 外观 / 帮助；
 * 设置分区、单个主题、较早的项目只在搜索时出现。「切换主题…」进主题网格（与设置页主题卡同长相，
 * 方向键四向移动、标当前），⌫（空输入）或 Esc 退回。↑↓ 循环移动、Enter 执行（输入法组词中的 Enter 不算）、Esc 或点遮罩关闭。
 */
export default function CommandPalette({
  onClose,
  onQuickChat,
  onHelp,
}: {
  onClose: () => void;
  /** 「新对话」（原名快速开聊）：直接开一个空白随手聊（quick-chat-launch.ts openQuickChat，与侧栏同一入口） */
  onQuickChat: () => void;
  /** 反馈 / 诊断 / 检查更新 / 关于：与顶栏帮助菜单同一批弹窗 */
  onHelp: (target: PaletteHelpTarget) => void;
}) {
  const setPage = useAppStore((s) => s.setPage);
  const setSettingsSectionReq = useAppStore((s) => s.setSettingsSectionReq);
  const appUpdate = useAppStore((s) => s.appUpdate);
  const { installing: updateInstalling, phase: updatePhase, progress: updateProgress } = useAppUpdateInstall();
  const devInboxPreview = useDevInboxPreview();
  const updateSettings = useAppStore((s) => s.updateSettings);
  const settings = useAppStore((s) => s.settings);
  const chromeHidden = useAppStore((s) => s.chromeHidden);
  const toggleChromeHidden = useAppStore((s) => s.toggleChromeHidden);
  const terminalRunInputs = useAppStore((s) => s.terminalRunInputs);
  const terminalActiveTabId = useAppStore((s) => s.terminalActiveTabId);
  const page = useAppStore((s) => s.page);

  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<"root" | "theme">("root");
  const [index, setIndex] = useState(0);
  const [projects, setProjects] = useState<ProjectDto[]>([]);
  const [viewportH, setViewportH] = useState(() =>
    typeof window !== "undefined" ? window.innerHeight : 768,
  );
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(
    typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null,
  );
  const restoreFocusOnUnmountRef = useRef(true);
  // 输入法：确认候选的 Enter 在 WKWebView 上可能落在 compositionend 之后，组词起锁、结束后留一帧
  const composingRef = useRef(false);
  // 纯 dismiss（Esc/遮罩）播 150ms 退场再交给父级卸载；选中命令走 commit 立即执行
  const { dismiss, exiting } = useAnimatedDismiss(onClose);

  useEffect(() => {
    const onResize = () => setViewportH(window.innerHeight);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    const prev = previousFocusRef.current;
    return () => {
      if (!restoreFocusOnUnmountRef.current || !prev || !prev.isConnected) return;
      try {
        prev.focus({ preventScroll: true });
      } catch {
        prev.focus();
      }
    };
  }, []);

  useEffect(() => {
    let alive = true;
    // list_projects 已按最近打开降序
    invoke<ProjectDto[]>("list_projects")
      .then((list) => alive && setProjects(list))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const followSystem = settings?.themeFollowSystem === true;
  const customCards = normalizeCustomThemeCards(settings?.customThemes);
  const currentThemeKey = isCustomThemeId(settings?.theme)
    ? (() => {
        const card = resolveCustomThemeCardId(customCards, settings?.customThemeCardId);
        return card ? `card:${card}` : "custom";
      })()
    : (settings?.theme ?? DEFAULT_THEME_ID);
  const currentThemeName =
    currentThemeKey === "custom"
      ? "自定义"
      : currentThemeKey.startsWith("card:")
        ? (customCards.find((c) => `card:${c.id}` === currentThemeKey)?.name ?? "自定义")
        : (THEMES.find((t) => t.id === currentThemeKey)?.name ?? currentThemeKey);

  /** 主题选项单一出处：根列表的搜索条目（「主题：琥珀 · 浅」）与主题网格共用 */
  const themeOptions = (): ThemeOption[] => {
    const builtin: ThemeOption[] = THEMES.map((t) => {
      const light = "light" in t && t.light;
      const sw = themeSwatchFor(t.id, PRESET_THEME_SWATCHES);
      return {
        key: `theme:${t.id}`,
        family: t.name.replace(/ · 浅$/, ""),
        fullName: t.name,
        group: light ? "浅色" : "深色",
        light,
        colors: sw
          ? { rail: sw.rail, canvas: sw.canvas, accent: sw.accent, ink: sw.ink }
          : null,
        keywords: [t.id, t.name],
        current: currentThemeKey === t.id,
        apply: () => {
          // 跟随系统时只选配色，深浅交给系统（与设置页主题卡同口径）
          const id = followSystem ? followedTheme(t.id, systemIsDark()) : t.id;
          void updateSettings({ theme: id, customThemeCardId: "" });
        },
      };
    });
    const customTile = (
      key: string,
      name: string,
      seeds: CustomThemeSeeds,
      cardId: string,
      keywords: string[],
    ): ThemeOption => {
      const tokens = deriveThemeTokens(seeds).tokens;
      return {
        key,
        family: name,
        fullName: name,
        group: "自定义",
        light: false,
        colors: { rail: tokens.rail, canvas: tokens.canvas, accent: tokens.cta, ink: tokens.l1 },
        keywords,
        current: currentThemeKey === (cardId ? `card:${cardId}` : "custom"),
        apply: () =>
          void updateSettings({
            theme: customThemeIdFromSeeds(seeds),
            customTheme: seeds,
            customThemeCardId: cardId,
          }),
      };
    };
    const savedCustom = normalizeCustomTheme(settings?.customTheme) ?? DEFAULT_CUSTOM_THEME;
    return [
      ...builtin,
      customTile("theme:custom", "自定义", savedCustom, "", ["custom", "自定义", "diy", "zidingyi"]),
      ...customCards.map((card) =>
        customTile(
          `theme:card:${card.id}`,
          card.name,
          { rail: card.rail, canvas: card.canvas, accent: card.accent },
          card.id,
          ["custom", "自定义", "色卡", card.id],
        ),
      ),
    ];
  };

  const searching = query.trim().length > 0;
  const pageSwitchOn = settings?.hotkeyPageSwitch !== false;
  const effectiveHotkeys = resolveEffectiveHotkeys(
    [
      { id: "newChat", combo: settings?.hotkeyNewChat ?? DEFAULT_NEW_CHAT_HOTKEY },
      { id: "newProject", combo: settings?.hotkeyNewProject ?? DEFAULT_NEW_PROJECT_HOTKEY },
      { id: "railSearch", combo: settings?.hotkeyRailSearch ?? DEFAULT_RAIL_SEARCH_HOTKEY },
      { id: "assistant", combo: settings?.hotkeyAssistant ?? DEFAULT_ASSISTANT_HOTKEY },
      { id: "focusRail", combo: settings?.hotkeyFocusRail ?? DEFAULT_FOCUS_RAIL_HOTKEY },
      { id: "toggleSurface", combo: settings?.hotkeyToggleSurface ?? DEFAULT_TOGGLE_SURFACE_HOTKEY },
      { id: "palette", combo: settings?.hotkeyPalette ?? "mod+k" },
      { id: "chrome", combo: settings?.hotkeyHideChrome ?? "mod+\\" },
      ...PAGE_HOTKEY_DEFS.map((p) => ({
        id: `page:${p.id}`,
        combo: settings?.hotkeyPages?.[p.id] ?? p.combo,
        enabled: pageSwitchOn,
      })),
    ],
    IS_MAC,
  );
  const chromeCombo = effectiveHotkeys.get("chrome") ?? "";
  const newChatCombo = effectiveHotkeys.get("newChat") ?? "";
  const newProjectCombo = effectiveHotkeys.get("newProject") ?? "";
  const assistantCombo = effectiveHotkeys.get("assistant") ?? "";
  const openExternal = (url: string) =>
    openUrl(url).catch(() => toast("浏览器没打开，稍后再试", "warning"));

  const entries: Entry[] =
    mode === "theme"
      ? []
      : [
          {
            cmd: {
              id: "quick-chat",
              title: "新对话",
              group: "快速操作",
              hint: newChatCombo ? comboLabel(newChatCombo) : undefined,
              keywords: ["chat", "聊", "开聊", "随便聊", "quick", "new", "新会话", "新聊天", "快速开聊", "xindh", "xdh", "kuaisu", "kslt"],
            },
            icon: icon(NAV_ICONS.quickChat),
            kbd: true,
            run: onQuickChat,
          },
          {
            cmd: {
              id: "assistant",
              title: "在主对话询问项目进度",
              group: "快速操作",
              hint: assistantCombo ? comboLabel(assistantCombo) : undefined,
              keywords: ["assistant", "助手", "项目助手", "问", "进度", "出错", "派活", "xiangmuzhushou", "xmzs", "zhushou", "zs"],
            },
            icon: icon(MessageCircleQuestion),
            kbd: true,
            run: toggleProjectAssistant,
          },
          {
            cmd: {
              id: "assistant:history",
              title: "查看历史助手记录与只读诊断",
              group: "快速操作",
              keywords: ["assistant", "history", "助手历史", "诊断", "旧问答", "项目助手"],
            },
            icon: icon(Activity),
            run: () => {
              const st = useAppStore.getState();
              const target = st.contextLabel?.projectPath ?? st.projectPaths[0] ?? null;
              if (target) st.openAssistantHistory(target);
              else toggleProjectAssistant();
            },
          },
          {
            cmd: {
              id: "project:new",
              title: "新建项目…",
              group: "快速操作",
              hint: newProjectCombo ? comboLabel(newProjectCombo) : undefined,
              keywords: ["new", "project", "新建", "创建", "项目", "新项目", "xinjian", "xxm"],
            },
            icon: icon(NAV_ICONS.newProject),
            kbd: true,
            run: openNewProject,
          },
          {
            cmd: {
              id: "project:add",
              title: "添加已有文件夹…",
              group: "快速操作",
              keywords: ["add", "folder", "open", "添加", "打开", "文件夹", "导入", "项目"],
            },
            icon: icon(FolderOpen),
            run: openAddExistingFolder,
          },
          {
            cmd: {
              id: "screen-capture",
              title: "随手抓一屏进对话",
              group: "快速操作",
              keywords: ["capture", "screenshot", "screen", "抓屏", "截屏", "截图", "屏幕", "zhuaping", "jieping"],
            },
            icon: icon(Scan),
            run: () => {
              void useScreenCaptureStore
                .getState()
                .triggerCapture({ mode: "interactive", hideSelf: true })
                .then((dto) => {
                  if (!dto || dto.cancelled || !dto.path) return;
                  useScreenCaptureStore.getState().deliver(dto);
                  const st = useAppStore.getState();
                  if (st.page !== "terminal") st.setPage("terminal");
                  if (st.terminalRunInputs.length === 0) onQuickChat();
                })
                .catch((err) => {
                  const msg = String(err);
                  const permKind = detectSystemPermissionKind(msg, "screen_recording");
                  if (permKind) {
                    openSystemPermissionGuide(permKind, { detail: msg });
                  } else {
                    toast(`随手抓屏失败：${msg}`, "warning");
                  }
                });
            },
          },
          {
            cmd: {
              id: "phone-drop",
              title: "从手机添加…",
              group: "快速操作",
              keywords: ["phone", "mobile", "手机", "扫码", "上传", "传文件", "照片", "拍照", "shouji", "sj"],
            },
            icon: icon(Smartphone),
            run: () => usePhoneDropStore.getState().openDialog(null),
          },
          ...(appUpdate
            ? [
                {
                  cmd: {
                    id: "app-update",
                    title: updateInstalling
                      ? `正在更新 Mesa v${appUpdate.version}`
                      : `安装 Mesa v${appUpdate.version}`,
                    group: "快速操作",
                    hint: updateInstalling
                      ? appUpdateRailLabel(
                          updatePhase,
                          updateProgress?.downloaded ?? 0,
                          updateProgress?.total ?? null,
                        )
                      : undefined,
                    keywords: ["update", "更新", "升级", "安装", "gengxin"],
                  },
                  icon: icon(Download),
                  run: () => onHelp("update"),
                },
              ]
            : []),
          ...(import.meta.env.DEV
            ? [
                {
                  cmd: {
                    id: "dev-app-update-preview",
                    title: isDevPreviewUpdate(appUpdate)
                      ? "退出应用更新预览（开发版）"
                      : "预览应用更新（开发版）",
                    group: "快速操作",
                    keywords: ["update", "preview", "dev", "更新", "升级", "预览", "热更新", "gengxin", "yulan"],
                  },
                  icon: icon(Download),
                  run: () => void setDevUpdatePreview(!isDevPreviewUpdate(appUpdate)),
                },
                {
                  cmd: {
                    id: "dev-inbox-preview",
                    title:
                      devInboxPreview.length > 0
                        ? "退出收件箱预览（开发版）"
                        : "预览收件箱（开发版）",
                    group: "快速操作",
                    keywords: ["inbox", "preview", "dev", "收件箱", "待处理", "预览", "shoujianxiang", "yulan"],
                  },
                  icon: icon(Download),
                  run: () => toggleDevInboxPreview(),
                },
              ]
            : []),
          // 打开的对话（2026-10-24 用户：侧栏收成图标 / 完全隐藏时也要能切对话）：运行页开着的全部，
          // 等你确认的排最前；行尾写状态和所在项目。默认列前 OPEN_CHATS 条，其余搜得到
          ...paletteOpenChats(
            terminalRunInputs,
            page === "terminal" ? terminalActiveTabId : null,
            new Set(useAppStore.getState().unreadChats),
          ).map((c, i) => {
            const project = projectOfCwd(c.cwd, projects.map((p) => p.path), IS_WINDOWS);
            const where = project
              ? (projects.find((p) => p.path === project)?.name ?? "")
              : isScratchCwd(c.cwd, IS_WINDOWS)
                ? "随手聊"
                : "";
            const state = c.current
              ? "正看着"
              : c.caret === "confirm" || c.caret === "unread" || c.caret === "working"
                ? RUN_CARET_LABEL[c.caret]
                : "";
            return {
              cmd: {
                id: `tab:${c.tabId}`,
                title: c.label,
                group: "打开的对话",
                hint: [state, where].filter(Boolean).join(" · ") || undefined,
                keywords: [c.fullTitle, c.cwd, where, "对话", "切换", "打开", "duihua"],
                searchOnly: i >= OPEN_CHATS,
              },
              icon: icon(c.kind === "terminal" ? SquareTerminal : c.kind === "new" ? SquarePen : MessageSquare),
              run: () => {
                const s = useAppStore.getState();
                s.setPage("terminal");
                s.focusTab(c.tabId);
              },
            };
          }),
          ...projects.map((p, i) => ({
            cmd: {
              id: `project:${p.path}`,
              title: p.name,
              group: searching ? "项目" : "最近项目",
              hint: WORK_MODE_LABEL[normalizeWorkMode(p.workMode)],
              keywords: [p.path, "项目", "project"],
              searchOnly: i >= RECENT_PROJECTS,
            },
            icon: icon(FolderClosed),
            run: () => {
              void navigateToProjectDestination({ projectRoot: p.path, focus: "main" });
            },
          })),
          // 「运行」不列（2026-10-24 用户：和侧栏统一）：PAGE_HOTKEY_DEFS 里本就没有它，回到对话点侧栏里那一段
          ...PAGE_HOTKEY_DEFS.map((p) => {
            const combo = effectiveHotkeys.get(`page:${p.id}`) || (p.id === "settings" ? "mod+," : "");
            return {
              cmd: {
                id: `page:${p.id}`,
                title: p.label,
                group: "页面",
                hint: combo ? comboLabel(combo) : undefined,
                keywords: [
                  p.id,
                  "页面",
                  "page",
                  ...(p.id === "skills" || p.id === "mcp" ? ["工具库", "tools"] : []),
                ],
              },
              icon: icon(NAV_ICONS[p.id]),
              kbd: true,
              // 同侧栏入口：「对话管理」进对话页时光标落进搜索框
              run: () => useAppStore.getState().goEntry(p.id),
            };
          }),
          {
            cmd: {
              id: "theme:pick",
              title: "切换主题…",
              group: "外观",
              hint: currentThemeName,
              keywords: ["theme", "主题", "配色", "颜色", "深色", "浅色", "dark", "light", "zhuti"],
            },
            icon: icon(Palette),
            keepOpen: true,
            run: () => {
              setMode("theme");
              setQuery("");
            },
          },
          {
            cmd: {
              id: "chrome:toggle",
              title: chromeHidden ? "显示侧栏" : "隐藏侧栏",
              group: "外观",
              hint: chromeCombo ? comboLabel(chromeCombo) : undefined,
              keywords: ["sidebar", "侧栏", "导航", "chrome", "全屏", "专注"],
            },
            icon: icon(chromeHidden ? PanelLeftOpen : PanelLeftClose),
            kbd: true,
            run: toggleChromeHidden,
          },
          {
            cmd: {
              id: "topbar:customize",
              title: "自定义顶栏快捷操作…",
              group: "外观",
              keywords: ["topbar", "顶栏", "快捷", "按钮", "图标", "手机", "助手", "命令面板", "dinglan", "kuaijie"],
            },
            icon: icon(SlidersHorizontal),
            run: () => {
              restoreFocusOnUnmountRef.current = false;
              setSettingsSectionReq(formatSettingTargetReq("appearance", "顶栏快捷操作"));
              setPage("settings");
            },
          },
          ...themeOptions().map((o) => ({
            cmd: {
              id: o.key,
              title: `主题：${o.fullName}`,
              group: "外观",
              hint: o.current ? "当前" : undefined,
              keywords: ["theme", "主题", "zhuti", ...o.keywords],
              searchOnly: true,
            },
            swatch: o.colors,
            current: o.current,
            run: o.apply,
          })),
          {
            cmd: {
              id: "help:onboarding",
              title: "上手引导",
              group: "帮助",
              keywords: ["onboarding", "guide", "上手", "引导", "新手", "入门", "第一次", "shangshou"],
            },
            icon: icon(Compass),
            run: () => openOnboardingGuide(),
          },
          {
            cmd: {
              id: "help:feedback",
              title: "发送反馈",
              group: "帮助",
              keywords: ["feedback", "bug", "反馈", "需求", "建议", "缺陷", "问题", "fankui"],
            },
            icon: icon(Megaphone),
            run: () => onHelp("feedback"),
          },
          {
            cmd: {
              id: "help:diag",
              title: "诊断与日志",
              group: "帮助",
              keywords: ["diagnostics", "log", "诊断", "日志", "报错", "错误", "zhenduan"],
            },
            icon: icon(Activity),
            run: () => onHelp("diag"),
          },
          {
            cmd: {
              id: "help:update",
              title: "检查更新",
              group: "帮助",
              keywords: ["update", "upgrade", "更新", "升级", "版本", "gengxin"],
            },
            icon: icon(RefreshCw),
            run: () => onHelp("update"),
          },
          {
            cmd: {
              id: "help:about",
              title: "关于 Mesa",
              group: "帮助",
              keywords: ["about", "version", "关于", "版本", "许可", "license"],
            },
            icon: icon(Info),
            run: () => onHelp("about"),
          },
          {
            cmd: {
              id: "help:tutorial",
              title: "使用教程",
              group: "帮助",
              keywords: ["tutorial", "教程", "入门", "上手", "jiaocheng"],
              searchOnly: true,
            },
            icon: icon(BookOpen),
            external: true,
            run: () => void openExternal(`${REPO_URL}/blob/main/docs/guide/tutorial.md`),
          },
          {
            cmd: {
              id: "help:guide",
              title: "产品说明书",
              group: "帮助",
              keywords: ["guide", "manual", "docs", "说明书", "文档", "手册", "帮助"],
              searchOnly: true,
            },
            icon: icon(BookText),
            external: true,
            run: () => void openExternal(userGuideUrl()),
          },
          {
            cmd: {
              id: "help:security",
              title: "报告安全问题",
              group: "帮助",
              keywords: ["security", "安全", "漏洞"],
              searchOnly: true,
            },
            icon: icon(ShieldAlert),
            external: true,
            run: () => void openExternal(`${REPO_URL}/security`),
          },
          ...SETTINGS_SEARCH_INDEX.map((s) => ({
            cmd: {
              id: `settings:${s.id}`,
              title: `设置：${s.label}`,
              group: "设置",
              keywords: [s.id, "设置", "settings", ...s.aliases],
              searchOnly: true,
            },
            icon: icon(NAV_ICONS.settings),
            run: () => {
              restoreFocusOnUnmountRef.current = false;
              setSettingsSectionReq(s.id);
              setPage("settings");
            },
          })),
          ...SETTING_CONTROLS_INDEX.filter((c) => {
            const cond = c.condition ?? "all";
            if (cond === "dev") return import.meta.env.DEV;
            if (cond === "windows") return IS_WINDOWS;
            if (cond === "macos") return IS_MAC;
            return true;
          }).map((c) => ({
            cmd: {
              id: `setting-ctrl:${c.id}`,
              title: `设置：${c.title}`,
              hint: c.sectionLabel,
              group: "设置",
              keywords: [c.sectionId, c.sectionLabel, "设置", "settings", ...c.aliases],
              searchOnly: true,
            },
            icon: icon(NAV_ICONS.settings),
            run: () => {
              restoreFocusOnUnmountRef.current = false;
              setSettingsSectionReq(formatSettingTargetReq(c.sectionId, c.title));
              setPage("settings");
            },
          })),
        ];

  // 几十条命令，每次渲染直接重算即可（条目依赖 settings / 项目 / 查询，记忆化反而易漏依赖）
  const byId = new Map(entries.map((e) => [e.cmd.id, e]));
  const filtered = filterCommands(entries.map((e) => e.cmd), query);

  // 主题网格：跟随系统时只列与系统同深浅的一套（选的是配色，深浅交给系统）；自定义不随系统，总列出
  const themeQuery = query.trim().toLowerCase();
  const sysDark = systemIsDark();
  const tiles =
    mode === "theme"
      ? themeOptions().filter(
          (o) =>
            (!followSystem || o.group === "自定义" || o.light === !sysDark) &&
            (!themeQuery ||
              [o.family, o.fullName, ...o.keywords].some((k) => k.toLowerCase().includes(themeQuery))),
        )
      : [];
  const tileGroup = (o: ThemeOption) => (followSystem && o.group !== "自定义" ? "配色" : o.group);
  // 网格行（存格下标）：换组或满 7 格换行——↑↓ 按同列跳行，深色格往下正好落到同名浅色
  const tileRows: number[][] = [];
  tiles.forEach((o, i) => {
    const last = tileRows[tileRows.length - 1];
    if (!last || last.length >= THEME_COLS || tileGroup(tiles[last[0]]) !== tileGroup(o)) {
      tileRows.push([i]);
    } else {
      last.push(i);
    }
  });
  const moveInGrid = (key: string) => {
    const n = tiles.length;
    if (!n) return;
    if (key === "ArrowRight") setIndex((i) => (i + 1) % n);
    else if (key === "ArrowLeft") setIndex((i) => (i - 1 + n) % n);
    else {
      const r = Math.max(0, tileRows.findIndex((row) => row.includes(index)));
      const c = Math.max(0, tileRows[r].indexOf(index));
      const nr =
        key === "ArrowDown" ? (r + 1) % tileRows.length : (r - 1 + tileRows.length) % tileRows.length;
      const row = tileRows[nr];
      setIndex(row[Math.min(c, row.length - 1)]);
    }
  };

  const runAt = (i: number) => {
    if (mode === "theme") {
      const tile = tiles[i];
      if (!tile) return;
      onClose();
      tile.apply();
      return;
    }
    const item = filtered[i];
    const entry = item && byId.get(item.id);
    if (!entry) return;
    if (!entry.keepOpen) onClose();
    entry.run();
  };

  // 打开即聚焦输入框
  useEffect(() => inputRef.current?.focus(), []);
  // 查询或层级变化回到首项；进主题网格时停在当前主题上
  useEffect(() => {
    if (mode === "theme" && !query.trim()) {
      setIndex(Math.max(tiles.findIndex((o) => o.current), 0));
    } else {
      setIndex(0);
    }
    inputRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, mode]);
  // 键盘移到可视区外时跟着滚
  useEffect(() => {
    (mode === "theme" ? gridRef.current : listRef.current)
      ?.querySelector<HTMLElement>(`[data-idx="${index}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [index, mode]);

  const backToRoot = () => {
    setMode("root");
    setQuery("");
  };

  const footerNote =
    mode === "theme"
      ? followSystem
        ? "已开「跟随系统深浅」：只选配色，深浅随系统"
        : "Agent 会话配色按启动时的终端底色定，已开的会话重开后生效"
      : searching
        ? `${filtered.length} 个结果`
        : "";

  const viewportBudget = computePaletteViewportBudget(viewportH, settings?.uiZoom ?? 1);

  return (
    <div
      className={`ccode-modal-backdrop fixed inset-0 z-50 flex justify-center bg-black/40 ccode-fade${exiting ? " ccode-exiting" : ""}`}
      onClick={dismiss}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        style={{
          marginTop: `${viewportBudget.topOffsetPx}px`,
          maxHeight: `${viewportBudget.dialogMaxHeightPx}px`,
        }}
        className={`ccode-modal-panel ccode-command-palette ccode-anchor-top flex h-fit w-[min(520px,calc(100vw-32px))] flex-col overflow-hidden rounded-xl border border-field ccode-float-surface${exiting ? " ccode-exiting" : ""}`}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            if (
              imeBlocksEnter({
                isComposing: e.nativeEvent.isComposing,
                keyCode: e.keyCode,
                composingLock: composingRef.current,
              })
            ) {
              return;
            }
            e.preventDefault();
            e.stopPropagation();
            if (mode === "theme") backToRoot();
            else dismiss();
            return;
          }
          if (e.key === "Tab" && panelRef.current) {
            const focusable = Array.from(
              panelRef.current.querySelectorAll<HTMLElement>(
                'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
              ),
            );
            const activeIdx = focusable.indexOf(document.activeElement as HTMLElement);
            const nextIdx = cycleModalFocusIndex(focusable.length, activeIdx, e.shiftKey);
            if (nextIdx !== null) {
              e.preventDefault();
              focusable[nextIdx]?.focus();
            }
            return;
          }
          if (e.target !== inputRef.current) {
            const n = filtered.length;
            if (mode === "theme" && ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(e.key)) {
              e.preventDefault();
              moveInGrid(e.key);
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              if (n) setIndex((i) => (i + 1) % n);
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              if (n) setIndex((i) => (i - 1 + n) % n);
            }
          }
        }}
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-hairline px-3.5">
          <Search size={15} strokeWidth={1.8} className="shrink-0 text-l4" aria-hidden="true" />
          {mode === "theme" && (
            <button
              type="button"
              onClick={backToRoot}
              title="返回全部命令（⌫）"
              className="shrink-0 rounded-sm bg-inset px-1.5 py-0.5 text-l2 hover:text-l1"
            >
              {/* 全站 button { font: inherit }：字号挂在内层 */}
              <span className="text-xs">主题</span>
            </button>
          )}
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              requestAnimationFrame(() => {
                composingRef.current = false;
              });
            }}
            onKeyDown={(e) => {
              const n = filtered.length;
              if (
                mode === "theme" &&
                ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(e.key)
              ) {
                e.preventDefault();
                moveInGrid(e.key);
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                if (n) setIndex((i) => (i + 1) % n);
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                if (n) setIndex((i) => (i - 1 + n) % n);
              } else if (e.key === "Enter") {
                // 组词中 / 确认候选的那次 Enter 只上屏，不执行命令
                if (
                  imeBlocksEnter({
                    isComposing: e.nativeEvent.isComposing,
                    keyCode: e.keyCode,
                    composingLock: composingRef.current,
                  })
                ) {
                  return;
                }
                e.preventDefault();
                if (!exiting) runAt(index);
              } else if (e.key === "Backspace" && mode === "theme" && !query) {
                e.preventDefault();
                backToRoot();
              }
            }}
            placeholder={mode === "theme" ? "选一个主题…" : "搜索命令、项目、页面或设置…"}
            className="h-11 min-w-0 flex-1 bg-transparent text-sm text-l1 outline-none placeholder:text-l4"
          />
          <kbd className="rounded border border-field px-1.5 py-0.5 font-mono text-micro text-l4">Esc</kbd>
        </div>
        {mode === "theme" ? (
          <div
            ref={gridRef}
            style={{ maxHeight: `${viewportBudget.listMaxHeightPx}px` }}
            className="min-h-0 flex-1 overflow-y-auto px-3 pb-3"
          >
            {tiles.length === 0 && (
              <p className="py-8 text-center text-xs text-l4">没有匹配「{query.trim()}」的主题</p>
            )}
            {[...new Set(tiles.map(tileGroup))].map((label) => (
              <section key={label}>
                <div className="pb-1.5 pt-2.5 text-micro text-l3">{label}</div>
                <div className="grid grid-cols-7 gap-1.5 p-0.5">
                  {tiles.map((o, i) =>
                    tileGroup(o) === label ? (
                      <PaletteThemeTile
                        key={o.key}
                        option={o}
                        idx={i}
                        active={i === index}
                        onPick={() => runAt(i)}
                        onHover={() => {
                          if (i !== index) setIndex(i);
                        }}
                      />
                    ) : null,
                  )}
                </div>
              </section>
            ))}
          </div>
        ) : (
        <ul
          ref={listRef}
          style={{ maxHeight: `${viewportBudget.listMaxHeightPx}px` }}
          className="min-h-0 flex-1 overflow-y-auto p-1"
        >
          {filtered.map((c, i) => {
            const entry = byId.get(c.id);
            const selected = i === index;
            // 设置分区或设置项靠别名搜到时，行尾标出命中的词（其余命令的别名多是拼音/英文，不展示）
            const hint =
              c.id.startsWith("settings:") || c.id.startsWith("setting-ctrl:")
                ? ([c.hint, matchedKeyword(c, query)].filter(Boolean).join(" · ") || undefined)
                : c.hint;
            return (
              <li key={c.id}>
                {(i === 0 || filtered[i - 1]?.group !== c.group) && c.group && (
                  <div className="px-2.5 pb-1 pt-2 text-micro text-l3">{c.group}</div>
                )}
                <button
                  type="button"
                  data-idx={i}
                  onClick={() => runAt(i)}
                  // 用 mousemove 而不是 mouseenter：键盘滚动列表时，停着的鼠标不该把选中抢走
                  onMouseMove={() => {
                    if (!selected) setIndex(i);
                  }}
                  className={`flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-left transition-colors ${
                    selected ? "bg-seg-sel text-l1" : "text-l2"
                  }`}
                >
                  <span
                    className={`flex w-4 shrink-0 items-center justify-center ${selected ? "text-l2" : "text-l3"}`}
                  >
                    {entry?.swatch ? (
                      <span
                        aria-hidden="true"
                        className="flex h-3.5 w-4 overflow-hidden rounded-xs border border-field"
                      >
                        <span className="w-1.5" style={{ background: entry.swatch.rail }} />
                        <span
                          className="flex flex-1 items-center justify-center"
                          style={{ background: entry.swatch.canvas }}
                        >
                          <span
                            className="size-1 rounded-full"
                            style={{ background: entry.swatch.accent }}
                          />
                        </span>
                      </span>
                    ) : (
                      entry?.icon
                    )}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{c.title}</span>
                  {entry?.current ? (
                    <span className="flex shrink-0 items-center gap-1 rounded-sm bg-inset px-1.5 py-0.5 text-micro text-l2">
                      <Check size={12} strokeWidth={2} aria-hidden="true" />
                      当前
                    </span>
                  ) : (
                    hint &&
                    (entry?.kbd ? (
                      <kbd className="inline-flex shrink-0 items-center rounded border border-field bg-inset px-1.5 py-0.5 font-mono text-micro text-l3">
                        {hint}
                      </kbd>
                    ) : (
                      <span className="max-w-[40%] shrink-0 truncate text-xs text-l4">
                        {hint}
                      </span>
                    ))
                  )}
                  {entry?.external && (
                    <ExternalLink size={11} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l4" />
                  )}
                </button>
              </li>
            );
          })}
          {filtered.length === 0 && (
            <li className="px-3.5 py-8 text-center text-xs text-l4">
              没有匹配「{query.trim()}」的命令
            </li>
          )}
        </ul>
        )}
        <div className="flex shrink-0 items-center gap-3 border-t border-hairline bg-strip/60 px-3.5 py-1.5 text-micro text-l4">
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded border border-field bg-inset px-1 py-0.5 font-mono text-micro text-l3">
              {mode === "theme" ? "←→↑↓" : "↑↓"}
            </kbd>
            选择
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded border border-field bg-inset px-1 py-0.5 font-mono text-micro text-l3">↵</kbd>
            {mode === "theme" ? "应用" : "执行"}
          </span>
          {mode === "theme" ? (
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-field bg-inset px-1 py-0.5 font-mono text-micro text-l3">⌫</kbd>
              返回
            </span>
          ) : (
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-field bg-inset px-1 py-0.5 font-mono text-micro text-l3">Esc</kbd>
              关闭
            </span>
          )}
          {footerNote && <span className="ml-auto min-w-0 truncate text-l3">{footerNote}</span>}
        </div>
      </div>
    </div>
  );
}
