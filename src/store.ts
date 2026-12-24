import { LAST_ASSISTANT_PROJECT_KEY } from "./assistant-dock";
import type { TurnDiffSummary } from "./turn-diff";
import { safeLocalGet, safeLocalSet } from "./settings-storage";
import type { ProjectKind } from "./project-kind";
import { create } from "zustand";
import type { OfficialAliasTable } from "./official-model-names";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { type Effect } from "@tauri-apps/api/window";
import { IS_WINDOWS } from "./hotkeys";
import { pathKey } from "./path-utils";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { DEFAULT_THEME_ID, isCustomThemeId, isLightTheme } from "./themes";
import { followTarget, themeFollowsSystem } from "./theme-follow";
import {
  DEFAULT_CUSTOM_THEME,
  deriveThemeTokens,
  normalizeCustomTheme,
  paintTheme,
  type CustomThemeCard,
  type CustomThemeSeeds,
} from "./custom-theme";
import type { MotionPref } from "./motion-pref";
import type { ChatWidth } from "./chat-style";
import type { ChatProcessLevel } from "./chat-process";
import type { SendKey } from "./send-key";
import type { TurnDoneNotify } from "./notify";
import {
  cycleBrandState,
  enterChromeHidden,
  exitChromeHidden,
  toggleChromeHiddenState,
} from "./nav-capsule";
import { createSessionRefreshCoordinator } from "./session-refresh";
import type { RailStep } from "./sidebar-chats.ts";
import {
  dismissHelp,
  dismissInboxItem,
  inboxSignature,
  filterDismissed,
  INBOX_DISMISSED_KEY,
  loadHelpDismissed,
  loadInboxDismissed,
} from "./inbox";
import {
  APP_UPDATE_CHECK_TIMEOUT_MS,
  isDevPreviewUpdate,
  summarizeUpdateCheckError,
  updaterProxyUrl,
  type AppUpdateStatus,
} from "./app-update";
import type { RunOverviewInput } from "./run-overview";
import type { RelayTarget } from "./chat-relay";
import type { DepCheckDto } from "./dep-check";
import type { AskAiFile } from "./ask-ai";
import type { SpotCheckSession } from "./spot-check";
import { toast } from "./toast";
import { phoneInboxFields } from "./phone-drop";
import { usePhoneDropStore } from "./phone-drop-store";
import {
  ONBOARDING_STORAGE_KEY,
  parseOnboarding,
  serializeOnboarding,
  type OnboardingAckId,
  type OnboardingOfficialProbe,
  type OnboardingState,
} from "./onboarding";
import type { ProjectSurfaceTab } from "./project-surface";
import type { DockFront, ProjectFilePaneReq } from "./project-file-pane";
import { quietStoppedSessions } from "./run-caret";
import type {
  BindingInput,
  DetectResult,
  Gateway,
  GatewayBalanceDto,
  GatewayInput,
  PlanQuotaDto,
  Profile,
  ProfileInput,
  RepoDto,
  RunDto,
  SessionMetaDto,
  SurfaceMode,
  TaskCardDto,
} from "./types";

const RECENT_REPOS_CACHE_KEY = "ccode.recentRepos";
/** 应用更新检查代数：后一次检查作废前一次的结果，避免慢请求盖住新结果 */
export interface CliUpdateCheckItem {
  id: string;
  installed?: string | null;
  latest?: string | null;
  outdated: boolean;
}

let appUpdateCheckGen = 0;
let toolUpdateCheckInFlight = false;
let recentReposInFlight = false;

function cachedRecentRepos(): RepoDto[] {
  try {
    const value = JSON.parse(
      safeLocalGet(RECENT_REPOS_CACHE_KEY) ?? "[]",
    );
    return Array.isArray(value)
      ? value.filter(
          (repo): repo is RepoDto =>
            typeof repo?.path === "string" && typeof repo?.name === "string",
        )
      : [];
  } catch {
    return [];
  }
}

function loadOnboardingState(): OnboardingState {
  return parseOnboarding(safeLocalGet(ONBOARDING_STORAGE_KEY));
}

/** 应用设置（SettingsPage；后端 get_settings/update_settings 契约） */
export interface AppSettings {
  terminalFontSize: number;
  terminalFontFamily?: string;
  /** 终端渲染器：auto（默认，WebGL）| dom（兼容）；旧值 webgl 与 auto 同义；只对新开的终端生效 */
  terminalRenderer?: string;
  /** 内置终端 shell：auto | powershell | pwsh | git-bash | cmd | zsh | bash | fish（设置 → 终端） */
  terminalShell?: string;
  /** Windows 上定时任务里的 Codex 用它自己的 Windows 沙箱（看过说明、确认过才是 true；用户 Codex 配置里有就照那个） */
  codexWinSandboxConsent?: boolean;
  terminalPalette?: string; // "auto"/缺省 = 跟随主题；其余为四套深色 + 四套配对浅色，见 terminal-palettes.ts
  scrollback: number;
  rateUsdCny: number;
  /** 每日 API 估算花费安全上限（美元）；未设或 0 表示关闭 */
  dailySpendGuardUsd?: number | null;
  /** 订阅窗口已满或钱包余额见底前自动拦截启动，防静默触发超额计费 */
  stopBeforePaidOverage?: boolean;
  brewMirror: boolean;
  /** 长任务 OS 通知：注意力跃迁且窗口未聚焦时发系统通知（默认开） */
  notificationsEnabled: boolean;
  /** 一轮做完时要不要发系统通知（notify.ts），缺省 off */
  turnDoneNotify?: TurnDoneNotify;
  /** 有 Agent 在跑时不让电脑空闲睡眠（sleep_guard.rs），缺省 true */
  keepAwake?: boolean;
  /** 用电池时也保持唤醒，缺省 true */
  keepAwakeOnBattery?: boolean;
  /** 会话自动命名（默认开）：聊完起名 + 打开对话页补名去重；关 = 全停，手改标题不受影响 */
  autoTitleSessions?: boolean;
  /** 关主窗口时留在后台（默认开；Mac 藏窗口、Windows 收进托盘）；false = 关窗口即退出。见 window_close.rs */
  closeToBackground?: boolean;
  /** 桌宠（2026-11-09，desk_pet.rs）：在桌面上显示小桌；冒话 important | quiet；大小 small | normal | large */
  deskPetEnabled?: boolean;
  deskPetSay?: "important" | "quiet";
  deskPetSize?: "small" | "normal" | "large";
  /** 小桌怎么动：calm（默认，换状态时动一下就停住，Mesa 在前台时不动）| lively（一直动） */
  deskPetMotion?: "calm" | "lively";
  /** 项目助手与桌宠形象：cat（桌角黑猫）| bot（像素小桌机）| monolith（无底座精工仪） */
  buddyStyle?: "cat" | "bot" | "monolith";
  /** 出图模型（网关 id + 模型 id，同进退；传空串 = 两个一起清空），见 image_gen.rs */
  imageGenGatewayId?: string | null;
  imageGenModel?: string | null;
  /** 内部对话保留期自动清理（默认开）与保留天数（默认 30），见 internal_sessions.rs */
  internalAutoClean?: boolean;
  internalRetentionDays?: number;
  /** 工作副本家目录的自定义基目录（实际根 `<基目录>/ccode`）；缺省 = ~/ccode。只经 set_workspace_root 写 */
  workspaceRoot?: string;
  /** 反馈邮箱直发配置（授权码另存 keys.json 0600，绝不在此对象/不回显） */
  feedbackSmtp?: {
    provider: string;
    host: string;
    port: number;
    tls: string;
    from: string;
  } | null;
  /** 界面大小（整页缩放，1 = 100%；档位见 ui-zoom.ts，后端顺手套到窗口并按它定最小窗口尺寸） */
  uiZoom?: number;
  theme: string;
  /** 自定义主题三色（左栏/画布/强调）；theme 为 custom / custom-light 时生效 */
  customTheme?: CustomThemeSeeds | null;
  /** 另存的可点色卡 */
  customThemes?: CustomThemeCard[];
  /** 当前选中的另存色卡；改取色器后清空（回到正在调的自定义） */
  customThemeCardId?: string | null;
  /** ◈ AI 功能固定使用的 profile id；null/undefined = 自动（最近使用） */
  aiProfileId?: string | null;
  /** 专用配置里选中的模型；空 = 该配置的第一个模型 */
  aiModel?: string | null;
  /** ◈ AI 功能按功能独立配置：键 = 功能 key（commit/summarize/pr/distill/conflict/translate，
      见 ai.rs FN_* 常量），值 = profile id；键缺失 = 跟随默认（aiProfileId） */
  aiProfiles?: Record<string, string>;
  /** 与 aiProfiles 同键：该功能选中的模型；键缺失 = 该配置的第一个模型 */
  aiProfileModels?: Record<string, string>;
  /** 每个 Agent 的默认 profile（agent id → profile id）：启动栏选完 Agent 后预选它。
   *  解析顺序 显式默认 > 上次使用 > 首个配置 */
  defaultProfiles?: Record<string, string>;
  /** 启动时进入哪一页（页面 id）；缺省 = workbench */
  startPage?: string;
  /** 启动时的导航形态；缺省时尊重旧 navCollapsed 偏好 */
  startupNavMode?: "expanded" | "collapsed" | "hidden";
  /** 侧栏 / 顶栏罩色透明度（百分比挡位，见 Rust KNOWN_CHROME_OPACITIES）。
   *  乘在各主题自己的罩色基数上，一个值同时管侧栏与顶栏、深浅两套；
   *  100 = 各主题原有观感，也是缺省值。 */
  chromeOpacity?: number;
  /** 应用图标外观：system（跟随系统，缺省）/ dark / light——只换运行中的程序坞、主窗与托盘图标 */
  appIconStyle?: "system" | "dark" | "light";
  /** 聊天层阅读体验（设置 → 外观，表见 chat-style.ts，Rust 侧 KNOWN_CHAT_* 白名单） */
  chatFontSize?: "small" | "normal" | "large" | "xlarge";
  chatFontFamily?: "system" | "serif" | "kai" | "mono" | "sans";
  chatAccent?: "off" | "warm" | "amber" | "teal" | "violet";
  chatScrollbar?: "auto" | "always";
  /** 新对话极简地平光晕背景（默认开） */
  newChatHorizon?: boolean;
  /** 输入框右上沿边栖息互动宠物（默认开） */
  composerPet?: boolean;
  /** 新对话居中科研概览卡默认展开（默认开） */
  newChatOverview?: boolean;
  /** 主题跟随系统深浅（缺省关）：开着时系统外观变化即把 theme 换成那一边选定的一套写回（theme-follow.ts）；
   *  原生窗口外观交还系统（setTheme(null)），还没存成色卡的自定义配色不跟随 */
  themeFollowSystem?: boolean;
  /** 跟随系统时深、浅各用哪套：内置主题 id 或 `card:<色卡 id>`；没选过 = 同名那套。写空串 = 清掉 */
  themeDark?: string;
  themeLight?: string;
  /** 提高对比度（缺省关）：次级文字与描边往正文色拉，内置主题和自定义配色都生效 */
  highContrast?: boolean;
  /** 减少动态效果（motion-pref.ts）：system 跟随系统（缺省）/ reduce 减少 / full 完整 */
  motion?: MotionPref;
  /** 对话正文宽度（chat-style.ts CHAT_WIDTHS），缺省 auto */
  chatWidth?: ChatWidth;
  /** 发送键（send-key.ts），缺省 enter */
  chatSendKey?: SendKey;
  /** 听写词典原文（dictation-dictionary.ts），每行一个词 */
  dictationTerms?: string;
  /** 过程详细程度（chat-process.ts），缺省 normal = 进行中逐步列出、做完收成一行 */
  chatProcess?: ChatProcessLevel;
  /** 代码字体（code-font.ts）：空 = 各处原样；"terminal" = 和终端一样；其余是字体族名 */
  codeFontFamily?: string;
  /** 代码字号（像素），0 = 自动 */
  codeFontSize?: number;
  /** 「停用」的 profile id（字段名沿用旧称）：软停用 = 不被自动路径挑中，手动指定仍可用 */
  hiddenProfiles?: string[];
  /** 「设为全局」追踪：agent id → 上次由 Mesa 写入该 Agent 全局配置的 profile id
      （只代表「上次写入」，Mesa 之外手改配置文件会失真；恢复备份后由后端清除） */
  activeGlobalProfiles?: Record<string, string>;
  /** cc-switch 提醒已确认过、一键「设为全局」不再提醒的 agent（⋯ 菜单的预览入口仍提醒） */
  globalConflictAck?: string[];
  /** 对话页「⇗ 外部恢复」的终端应用；auto/undefined = 按优先级探测 */
  externalTerminal?: string;
  /** 外部终端打开、继续对话或复制启动命令是否默认附带「完全访问」启动参数 */
  externalTerminalFullAccess?: boolean;
  /** 精确注意力标记（agent hooks 桥接）：agent id → 开关，键缺失 = 关；
      开/关走专用命令 set_hooks_attention（写各家 hooks 配置），勿单独 patch */
  hooksAttention?: Record<string, boolean>;
  /** 快捷键绑定（"mod+shift+k" 格式，mod=⌘/Ctrl；空串 = 禁用） */
  hotkeyPalette?: string;
  hotkeyHideChrome?: string;
  /** 新对话（默认 mod+n）、光标移到侧栏对话（默认 mod+0，之后 ↑↓ 选、回车打开） */
  hotkeyNewChat?: string;
  hotkeyFocusRail?: string;
  /** 运行页聊天 / 终端来回切（默认 mod+shift+t，光标在终端里也接） */
  hotkeyToggleSurface?: string;
  /** 新项目（默认 mod+shift+n）与搜索对话和项目（默认 mod+shift+f），2026-10-27 */
  hotkeyNewProject?: string;
  hotkeyRailSearch?: string;
  hotkeyAssistant?: string;
  /** ⌘1–⌘9 页切整组总开关（关 = 全部页切绑定不生效） */
  hotkeyPageSwitch?: boolean;
  /** 页切逐页绑定：键 = 页面 id（hotkeys.ts PAGE_HOTKEY_DEFS），值 = 组合串；
      键缺失 = 该页用默认绑定（mod+1..mod+9） */
  hotkeyPages?: Record<string, string>;
  /** 底部状态栏统一开关（默认开）：终端层与聊天层同进退；关 = 两层都不显示（旧 statusBarInChat 已迁移） */
  statusBar?: boolean;
  /** 工作界面预设（默认聊天，聊天模式默认走各家原生协议；终端模式走原生 TUI，见 tab-surface.ts） */
  openSurface?: "chat" | "terminal";
  /** 工作界面为终端时，列表里点开旧对话直接接进终端（默认关：先看记录，发第一句才接回） */
  openHistoryInTerminal?: boolean;
  /** 向 Agent 主动告知终端底色（Windows 专用，默认开）：ConPTY 吞掉 OSC 10/11
      底色查询，浅色主题下 Agent 会回落深色；开 = attach 后主动推当前主题前景/底色 */
  terminalColorReport?: boolean;
  /** 出网代理（官方账号启动与登录注入 HTTPS_PROXY 等）；空 = 不注入。网关启动不走 */
  outboundProxy?: string | null;
  /** 所有连接共用的环境变量：Mesa 启动每家 Agent 时都带上，连接的附加环境变量同名时覆盖 */
  sharedEnv?: Record<string, string> | null;
  /** NO_PROXY；出网代理有值且此项空时默认 localhost,127.0.0.1,::1 */
  outboundNoProxy?: string | null;
  /** 机构访问前缀（EZproxy/OpenAthens 式）；空 = 未配置。会话 Cookie 另存后端 0600 文件 */
  institutionalPrefix?: string | null;
  /** 怎么访问学校订阅的全文：campus 校园网或学校 VPN / proxy 校外访问链接 / carsi 出版商网站登录；没选过为空 */
  institutionalAccess?: "campus" | "proxy" | "carsi" | null;
  /** 机构登录窗上次打开的地址（图书馆/CARSI 入口），便于一键重开 */
  institutionalLoginUrl?: string | null;
}

/** Windows 整窗 Mica 跟着 Mesa 主题走。配置里的 mica 只跟系统外观，
 *  深色主题配系统浅色时侧栏罩色会对不上。
 *  macOS 侧不走这里——那边的材质外观由 applyTheme 的 setTheme 一并管（同一个 light
 *  值同时决定 NSAppearance 和 mica 挡位，两个平台口径一致）。 */
function syncWindowsMica(light: boolean) {
  if (!IS_WINDOWS) return;
  void getCurrentWebviewWindow()
    .setEffects({
      effects: [(light ? "micaLight" : "micaDark") as Effect],
    })
    // 挂不上（Windows 10 等）：App.css 的 data-material=none 回到实心底，不让桌面透出来。
    // 权限被拒也走到这里：capabilities 里少了 core:window:allow-set-effects 时 Windows 11 也整块变实心（2026-10-31 实证）
    .catch(() => {
      document.documentElement.dataset.material = "none";
    });
}

let lastThemeAppliedKey: string | null = null;
let lastNativeAppearance: "light" | "dark" | null | undefined;
let lastMicaLight: boolean | undefined;
let pendingNativeAppearance: "light" | "dark" | null | undefined;
let pendingMicaLight: boolean | undefined;
let themeSwitchRaf1 = 0;
let themeSwitchRaf2 = 0;

/** 同步系统原生外观与 Windows Mica：仅在极性或跟随状态真实变化时下发，避免同极性切主题反复惊动窗口材质。 */
function syncNativeWindowAppearance(
  targetAppearance: "light" | "dark" | null,
  light: boolean,
) {
  if (targetAppearance !== lastNativeAppearance) {
    lastNativeAppearance = targetAppearance;
    void getCurrentWebviewWindow()
      .setTheme(targetAppearance)
      .catch(() => {});
  }
  if (light !== lastMicaLight) {
    lastMicaLight = light;
    syncWindowsMica(light);
  }
}

/** 运行时切主题：Tailwind v4 @theme 的工具类引用 CSS 变量，覆盖 dataset.theme 即生效；
 *  同时同步原生窗口外观——原生 <select> 下拉/滚动条按 NSWindow appearance 渲染，
 *  只改 CSS 变量时深色主题下弹出的仍是系统浅色列表。
 *
 *  **窗口外观由本函数独占写入**，不要再在别处加 setTheme（App.tsx 一度也写过一次，
 *  两个写手互相覆盖：updateSettings 每次都调本函数，于是调一下「侧栏/顶栏透明度」
 *  就会 深→浅 闪一次）。开机态例外，由 Rust setup 侧先定，见 lib.rs。
 *
 *  **帧同步（2026-12-11）**：原生 `setTheme` 走 AppKit 主线程（~1ms 即切走侧栏后的毛玻璃），
 *  若在 WebKit 重绘新画布前下发且被 React 重渲染或 150ms `transition-colors` 拖住，会出现
 *  「侧栏先变、画布后变」。因此这里：① 同帧内临时挂 `data-theme-switching` 暂停全站颜色过渡；
 *  ② 同步改写 `data-theme` 与 `.ccode-app-shell[data-chrome]`；③ 首次开机立刻同步原生外观，
 *  运行时切换则等 WebKit 绘完新主题首帧后再下发 `setTheme` / Mica（同极性切换则直接跳过）。 */
export function applyTheme(
  id: string,
  customTheme?: CustomThemeSeeds | null,
  followSystem = false,
  highContrast = useAppStore.getState().settings?.highContrast === true,
) {
  const root = document.documentElement;
  const isCustom = isCustomThemeId(id);
  const seeds = isCustom
    ? normalizeCustomTheme(customTheme) ?? DEFAULT_CUSTOM_THEME
    : null;
  const derived = isCustom ? deriveThemeTokens(seeds!) : null;
  const nextTheme = isCustom ? derived!.themeId : id || DEFAULT_THEME_ID;
  const light = isCustom ? derived!.light : isLightTheme(nextTheme);
  // 跟随系统时窗口外观交还系统（null）：强制外观会让 WebView 的 prefers-color-scheme
  // 也跟着被钉死，再也收不到系统切换。跟随态下 theme 由 syncThemeWithSystem 校正成与
  // 系统同深浅，材质与主题仍一致；自定义配色不跟随，始终按画布亮度强制外观。
  const targetAppearance: "light" | "dark" | null = isCustom
    ? light
      ? "light"
      : "dark"
    : followSystem
      ? null
      : light
        ? "light"
        : "dark";
  const appliedKey = isCustom
    ? `custom:${nextTheme}:${seeds!.rail}:${seeds!.canvas}:${seeds!.accent}`
    : `preset:${nextTheme}:${followSystem ? 1 : 0}`;
  const isInitial = lastNativeAppearance === undefined;
  const domChanged =
    appliedKey !== lastThemeAppliedKey || root.dataset.theme !== nextTheme;
  const hasPendingRaf = Boolean(themeSwitchRaf1 || themeSwitchRaf2);
  const scheduledNative = hasPendingRaf ? pendingNativeAppearance : lastNativeAppearance;
  const scheduledMica = hasPendingRaf ? pendingMicaLight : lastMicaLight;

  if (!domChanged && targetAppearance === scheduledNative && light === scheduledMica) {
    return;
  }

  const hasRaf = typeof window !== "undefined" && typeof window.requestAnimationFrame === "function";
  if (hasRaf) {
    if (themeSwitchRaf1) window.cancelAnimationFrame(themeSwitchRaf1);
    if (themeSwitchRaf2) window.cancelAnimationFrame(themeSwitchRaf2);
    themeSwitchRaf1 = 0;
    themeSwitchRaf2 = 0;
  }

  if (domChanged && !isInitial) {
    root.dataset.themeSwitching = "1";
  }

  paintTheme(root, nextTheme, derived?.tokens ?? null, highContrast);
  const shell = document.querySelector<HTMLElement>(".ccode-app-shell");
  if (shell) {
    shell.dataset.chrome = light ? "light" : "dark";
  }
  lastThemeAppliedKey = appliedKey;

  if (isInitial || !hasRaf) {
    pendingNativeAppearance = undefined;
    pendingMicaLight = undefined;
    delete root.dataset.themeSwitching;
    syncNativeWindowAppearance(targetAppearance, light);
    return;
  }

  pendingNativeAppearance = targetAppearance;
  pendingMicaLight = light;
  themeSwitchRaf1 = window.requestAnimationFrame(() => {
    themeSwitchRaf1 = 0;
    themeSwitchRaf2 = window.requestAnimationFrame(() => {
      themeSwitchRaf2 = 0;
      pendingNativeAppearance = undefined;
      pendingMicaLight = undefined;
      syncNativeWindowAppearance(targetAppearance, light);
      delete root.dataset.themeSwitching;
    });
  });
}

/** 系统当前是否深色。只在窗口外观为 null（跟随态）时读得到真实系统值 */
function systemPrefersDark(): boolean | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

/** 跟随系统深浅：theme 与系统深浅不符时写回那一边选定的一套（theme-follow.ts；无变化即停，不会自激）。
 *  调用点：设置读入/每次写入后（盖住命令面板直接切到反向主题），以及系统外观变化事件 */
async function syncThemeWithSystem() {
  const s = useAppStore.getState().settings;
  if (!s?.themeFollowSystem) return;
  const dark = systemPrefersDark();
  if (dark === null) return;
  const next = followTarget(s, dark);
  if (next) await useAppStore.getState().updateSettings(next);
}

let themeFollowListening = false;
function ensureThemeFollowListener() {
  if (themeFollowListening || typeof window === "undefined" || typeof window.matchMedia !== "function") return;
  themeFollowListening = true;
  window
    .matchMedia("(prefers-color-scheme: dark)")
    .addEventListener("change", () => void syncThemeWithSystem().catch(() => {}));
}

/** 工作区页 → 终端页的交接：新开一个标签，预填 cwd + 注入 env（如端口段） */
export interface PendingTerminal {
  cwd: string;
  extraEnv: Record<string, string>;
  title?: string;
  /** run 脚本：进入 shell 后立即写入的命令行 */
  prefillCommand?: string;
  /** run 脚本标签：只开 shell，不走 Agent 启动流程 */
  shellOnly?: boolean;
  /** 直接启动 Custom Runtime，不经过 shell */
  customRuntimeId?: string;
  /** run 脚本来源的工作区 id（nonconcurrent 互斥追踪用） */
  wsId?: string;
  /** 会话恢复：以 --resume/--continue 语义重启该会话（SessionLink 确定性锁定） */
  resume?: {
    agentId: string;
    sessionId: string;
    /** 会话的 model_provider（codex rollout 元信息）：恢复时按它挑兼容 profile，
     *  "ccode" = 内联 provider 会话，必须用带 Base URL 的配置（见 resume-profile.ts） */
    provider?: string | null;
  };
  /** 恢复或分叉时沿用原对话记下的「原生模式」开关（未指定时新建对话按全局默认走） */
  nativeMode?: boolean;
  /** 指定启动配置（未给则按 ccode.lastProfile → 该 Agent 首个配置兜底） */
  autoLaunchProfileId?: string;
  /** 预填启动栏（工作区记住上次配置） */
  agentId?: string;
  profileId?: string;
  model?: string;
  /** 恢复会话时从会话文件读出的上一轮模型（经目标连接名单 / 官方别名匹配，未命中才回落连接默认） */
  sessionModel?: string | null;
  /** 恢复会话时的原始模型名（如 agy `gemini-4-neon-xhigh`），用于精确命中官方带后缀名单 */
  sessionRawModel?: string | null;
  /** 外部官方桌面端会话（如 Antigravity Desktop），无自有 profileId 时优先匹配官方账号 */
  preferOfficial?: boolean;
  /** 建好标签就直接启动（不用再点一次「启动」）。会话恢复隐含为 true。
   *  「快速开聊」2026-10-17 起不置 true：落聊天空态，发第一句时才带着它启动（输入框里还能改选择）。
   *  找不到对应 profile 时自动降级为「只预填、不启动」（见 TerminalView 的 autoStart 守卫）。 */
  autoStart?: boolean;
  /** 一键开步预填的首条指令：启动时注入 CLI，启动成功后清除（一次性） */
  initialPrompt?: string;
  /** 放进聊天输入框、**不发送**的一段话（研讨结论「带回商量」，2026-11-11）：人改了再发；连点几次累加在输入框里。
      配 surface: "chat"（输入框在聊天层） */
  composerInsert?: string;
  /** 打开后右栏直接落到指定页签（如卡片区「主仓改动」提醒跳到改动面板） */
  rightTab?: "git";
  /** 「最干净的终端」：落地即收起工作树与右栏（走既有文件树/成果面板开关，不再进专注终端）。
   *  给「快速开聊」用——没有项目上下文时三个面板都没东西可给，摆着只是噪音 */
  clean?: boolean;
  /** 开聊自动带开文件预览（路径 + 预览根）：一次性交接不落盘
      （terminal-tab-persistence 白名单本就不含它） */
  previewPath?: string;
  previewRoot?: string;
  /** 对外权限政策：只讨论 / 可改这棵树。缺省 write_tree。 */
  permission?: "discuss" | "write_tree";
  /** 只讨论是约定、不是这段对话的一档权限（2026-10-26）：目标不验收的「只讨论」、任务卡「聊想法」、MCP 登录。
      这类对话没有验收环，计划模式写完方案时方案卡不给开工、标签也不离开只讨论（要动手回项目页走开工 / 把目标改成可写）。
      仅内存标记，不进重启持久化白名单 */
  discussOnly?: boolean;
  /** 可以改文件时的原生权限档（ask 请求批准 / auto / full）；缺省 = 按这家 CLI 本机设置。
      阅读会话固定「请求批准」（改笔记以外的文件先问） */
  permissionMode?: "ask" | "auto" | "full" | null;
  /** 开工弹层的本次思考档覆盖（2026-09-15）：随标签种子传递，launch 经
      pty_spawn effortOverride 注入；空 = 绑定逐模型策略/端点默认 */
  effort?: string | null;
  /** @deprecated 用 permission；true 等同 discuss */
  readonly?: boolean;
  /** 写死这次落在哪一层，不跟设置「工作界面」走（tab-surface.ts）。只给没有对话可看的纯终端类入口用
      （MCP 登录、自定义运行时、「去终端看看」等）；缺省 = 新开的标签跟设置、切回已开着的标签不动 */
  surface?: "chat" | "terminal";
  /** 复用键：已有同 key 标签时切换到它而不是新开（「跟 AI 商量一下」等
      重复入口防标签堆积）。只有工作区键（ws:）进重启持久化白名单，别的恢复占位不参与复用 */
  reuseKey?: string;
  /** 这一步的对话还在跑（CLI 活着，不能再 resume 一份）：有标签持有它就切过去，不另开会话。
      复用键没命中（老标签没带键）时按会话 id 认，再不行认同一工作树里正在跑 Agent 的标签 */
  focusSession?: { agentId: string; sessionId: string };
  /** 一步分几路（fan-out.ts）：同一工作树里本来就有好几段对话，不按「同目录有 Agent 在跑」认成同一段，照复用键新开 */
  parallelLane?: boolean;
  /** 只复用空白标签（快速开聊）：有复用键以此开头、还没说过话的标签就切过去（不改它输入框里已换的选择），
      没有就用 reuseKey 新开。说过话的不复用——快速开聊是开新对话 */
  reuseBlank?: string;
  /** 与 reuseBlank 配合：切到空白标签时把它的输入框改成这次指定的 Agent / 连接 / 模型。
      默认（不设）不改——快速开聊要保留人在输入框里已换过的选择；连接页「新对话」是点名要这条连接，必须改 */
  reseedBlank?: boolean;
  /** 在右侧分屏打开（侧栏对话 ⋯「在右侧分屏打开」）：正看着的那段留在左边，这段放右边 */
  split?: boolean;
  /** 步骤认领（「跟 AI 商量一下」）：启动 spawn 时以最终 agent/cwd 登记
      claim_next_session_for_step，让会话归到该步骤（项目「对话」页按 stepName 过滤）。
      不在发起时提前登记——启动栏还可改 agent/目录，spawn 时的实时值才作数 */
  stepName?: string;
  /** 从哪一步开的（侧栏用，不登记会话）：会话还没认出来时侧栏就把这个标签挂在那一步下面。仅内存，不进重启持久化 */
  railStep?: RailStep;
  /** 第 1 期 Run 身份；恢复同一 Run 时带上 */
  runId?: string;
  /** 新建 Task 后预创建的 Run 所属 Task。 */
  taskId?: string;
  /** 与 resume 配合（2026-10-23 侧栏挂对话）：只打开这段对话、先把记录摆出来，不起进程；发第一句才接回。
      列表里点对话（侧栏项目树、工作台、对话页「继续」）都走这条 */
  resumeLazy?: boolean;
  /** 后台静默拉起标签（负责人私聊原地开工/自动接力用）：消费时不切离当前页面，留在私聊里原地看运行态 */
  background?: boolean;
}

/** 工作区页 / 改动面板 → 终端全宽审阅视图的一次性交接。 */
export interface WorkspaceReviewRequest {
  worktreePath: string;
  /** 产生改动的 Run；评审页不从 cwd 反推身份。 */
  runId?: string | null;
  /** 工作区列表的更多操作可直接定位到评审中的对应完成动作；
      resolve-conflict 表示「解决冲突」入口，允许评审层自动准备冲突两侧。 */
  action?: "pr" | "archive" | "resolve-conflict";
  /** 同一路径的重复请求也要重新触发评审内的定位动作。 */
  requestId: string;
  /** 从项目页签进来的：返回时回到这个项目的这个页签，而不是停在终端页。 */
  returnTo?: { projectRoot: string; surface: ProjectSurfaceTab } | null;
  /** 发起页，store 自动记（调用方不写）：评审只挂在运行页，从别的页进来的返回时回那一页。 */
  fromPage?: string;
  /** 这次已经采纳：评审只查看，不能再改纳入或排除。 */
  locked?: boolean;
}

export function sessionRuntimeKey(agent: string, sessionId: string): string {
  return `${agent}\n${sessionId}`;
}

/** 「待你处理」收件箱条目（可序列化，闭包不进 store）；
    action 由消费方统一派发（全部走 store 一次性请求 + 页面跳转） */
export interface InboxItem {
  key: string;
  /** 状态点语义色 class（bg-warn-text / bg-ok-text） */
  dot: string;
  text: string;
  actionLabel: string;
  /** 仅 help: 条目携带：请求条目签名（dismiss 时连同 root 写入屏蔽表） */
  dismissSignature?: string;
  action:
    | {
      type: "review";
      worktreePath: string;
      runId?: string | null;
      intent?: "pr" | "archive" | "resolve-conflict";
      }
    | { type: "session"; agent: string; sessionId: string }
    | { type: "skillAdapt"; skillId: string }
    | { type: "artifacts"; workspaceId: string }
    | { type: "project"; projectRoot: string }
    | { type: "litWatch"; projectRoot: string }
    | { type: "schedules"; projectRoot: string }
    | { type: "help"; projectRoot: string }
    | { type: "run"; runId?: string; tabId?: string }
    | { type: "settings"; section: string }
    | { type: "phoneDrop" }
    | { type: "profiles" }
    /** 项目助手派活回音（2026-11-05）：打开那个项目的项目助手 */
    | { type: "assistant"; projectRoot: string };
}

/** 「从手机添加」还没处理的条数 → 收件箱「手机」条目（点开弹层列表，不重新开始接收） */
export function phoneDropInboxEntry(pending: number): InboxItem | null {
  const fields = phoneInboxFields(pending);
  if (!fields) return null;
  return {
    key: fields.key,
    dot: "bg-ok-text",
    text: fields.text,
    actionLabel: "去处理",
    action: { type: "phoneDrop" },
  };
}

/** 标题栏 / 工作台可见收件箱：业务条目 + 现算的手机待处理 / 线路提醒 / 项目助手派活回音（项目页未挂载也能看到） */
export function visibleInboxItems(
  items: InboxItem[],
  dismissed: Record<string, string>,
  phonePending = 0,
  assistant: readonly InboxItem[] = [],
  network: readonly InboxItem[] = [],
): InboxItem[] {
  const phone = phoneDropInboxEntry(phonePending);
  return filterDismissed(
    [
      ...items.filter((it) => !it.key.startsWith("update:")),
      ...network,
      ...(phone ? [phone] : []),
      ...assistant,
    ],
    dismissed,
  );
}

/** 「◈ 适配到流水线」后台成稿。opened 后从收件箱摘掉，稿还在，再点该技能直接打开。 */
export interface SkillAdaptJob {
  skillId: string;
  skillName: string;
  status: "running" | "ready" | "error";
  content: string | null;
  error: string | null;
  /** 技能本来就符合流水线，稿是原文，没有重写。 */
  unchanged: boolean;
  opened: boolean;
}

export interface InboxProjectNavRequest {
  projectRoot?: string | null;
  workspaceId?: string | null;
  focus: "overview" | "schedules" | "signoff";
}

let inboxProjectNavigator: ((req: InboxProjectNavRequest) => void) | null = null;

export type DesktopAssistantRouter = (
  path: string,
  question?: string,
  focus?: { title: string; detail: string; runId?: string | null } | null,
) => void;

let desktopAssistantRouter: DesktopAssistantRouter | null = null;

export function registerDesktopAssistantRouter(fn: DesktopAssistantRouter): void {
  desktopAssistantRouter = fn;
}

export function registerInboxProjectNavigator(fn: (req: InboxProjectNavRequest) => void): void {
  inboxProjectNavigator = fn;
}

/** 收件箱条目动作统一派发（工作区页 strip 与 App 标题栏收件箱共用） */
export function runInboxAction(item: InboxItem) {
  const s = useAppStore.getState();
  if (item.action.type === "review") {
    s.setWorkspaceReviewRequest({
      worktreePath: item.action.worktreePath,
      runId: item.action.runId ?? null,
      action: item.action.intent,
      requestId: crypto.randomUUID(),
    });
    s.setPage("terminal");
  } else if (item.action.type === "run") {
    const runId = item.action.runId;
    const tabId = item.action.tabId;
    const live = runId
      ? s.terminalRunInputs.find((r) => r.runId === runId)
      : tabId
        ? s.terminalRunInputs.find((r) => r.tabId === tabId)
        : undefined;
    if (live) {
      s.setFocusTabReq(live.tabId);
      s.setPage("terminal");
    } else if (tabId) {
      s.setFocusTabReq(tabId);
      s.setPage("terminal");
    } else if (runId) {
      void import("@tauri-apps/api/core").then(({ invoke }) =>
        invoke<RunDto | null>("run_get", { id: runId })
          .then((run) => {
            if (!run) {
              toast("找不到这次运行，可能已被清理", "warning");
              return;
            }
            const custom = run.runtime === "custom" || run.agent === "custom";
            s.setPendingTerminal({
              cwd: run.isolationPath,
              extraEnv: {},
              agentId: custom ? "custom" : run.agent,
              profileId: custom ? undefined : run.profileId ?? undefined,
              customRuntimeId: custom
                ? run.customRuntimeId ??
                  run.reuseKey?.match(/^custom:([^:]+):/)?.[1]
                : undefined,
              reuseKey: run.reuseKey ?? undefined,
              runId,
              // 透传原 Task 身份：缺了它后端会按 reuseKey/路径重新推导 kind/ref，
              // 与已登记 Run（声明目标是 free_research + 目标名）对不上而被拒
              taskId: run.taskId || undefined,
              permission: run.permission === "discuss" ? "discuss" : "write_tree",
              resume: !custom && run.sessionId
                ? { agentId: run.agent, sessionId: run.sessionId }
                : undefined,
              autoStart: !custom && Boolean(run.sessionId),
            });
            s.setPage("terminal");
          })
          .catch((reason) => {
            toast(`打开运行失败：${String(reason)}`, "error");
          }),
      );
    }
  } else if (item.action.type === "session") {
    s.setOpenSessionReq({
      agent: item.action.agent,
      sessionId: item.action.sessionId,
    });
    s.setPage("sessions");
  } else if (item.action.type === "skillAdapt") {
    s.setSkillAdaptOpenId(item.action.skillId);
    s.setPage("skills");
  } else if (item.action.type === "artifacts") {
    if (inboxProjectNavigator) {
      inboxProjectNavigator({ workspaceId: item.action.workspaceId, focus: "signoff" });
    } else {
      s.setArtifactCheckReq(item.action.workspaceId);
      s.setPage("workspaces");
    }
  } else if (item.action.type === "project") {
    if (inboxProjectNavigator) {
      inboxProjectNavigator({ projectRoot: item.action.projectRoot, focus: "overview" });
    } else {
      s.setSelectProjectReq(item.action.projectRoot);
      s.setPage("workspaces");
    }
  } else if (item.action.type === "litWatch") {
    const act = item.action;
    if (inboxProjectNavigator) {
      inboxProjectNavigator({ projectRoot: act.projectRoot, focus: "schedules" });
    } else {
      s.setSelectProjectReq(act.projectRoot);
      s.setProjectFocusReq({
        projectRoot: act.projectRoot,
        focus: "lit",
        token: Date.now(),
      });
      s.setPage("workspaces");
    }
  } else if (item.action.type === "schedules") {
    // 定时任务条目（自动暂停 / 其他巡检待评审之外的去处）：科研进概览定时区，编程/办公进定时页签
    const act = item.action;
    if (inboxProjectNavigator) {
      inboxProjectNavigator({ projectRoot: act.projectRoot, focus: "schedules" });
    } else {
      s.setSelectProjectReq(act.projectRoot);
      s.setProjectFocusReq({
        projectRoot: act.projectRoot,
        focus: "schedule",
        token: Date.now(),
      });
      s.setPage("workspaces");
    }
  } else if (item.action.type === "assistant") {
    s.openAssistant(item.action.projectRoot);
  } else if (item.action.type === "help") {
    // 人工请求「去回答」：全局卡片弹层原地打开（工作台、标题栏收件箱都不跳页，2026-11-02）
    s.setHelpViewReq(item.action.projectRoot);
  } else if (item.action.type === "phoneDrop") {
    usePhoneDropStore.getState().openDialog(null, { start: false });
  } else if (item.action.type === "settings") {
    // 依赖体检条目：跳设置页并选中目标分区（设置页消费 settingsSectionReq 后清空）
    s.setSettingsSectionReq(item.action.section);
    s.setPage("settings");
  } else {
    s.setPage("profiles");
  }
}

/** 项目设置悬浮大窗的分区 ID（档案/规则/任务偏好/定时任务/高级流程/记录管理） */
export type ProjectSettingsTab = "general" | "rules" | "agents" | "schedules" | "flow" | "manage";

/** 单次项目设置弹窗请求：右键菜单、主对话 ⋯、缺失目录重定位统一落到这里 */
export interface ProjectSettingsReq {
  path: string;
  tab?: ProjectSettingsTab;
  nonce: number;
}

/** 当前项目·步骤上下文镜像（WorkspacesPage 唯一写入方） */
export interface ContextLabel {
  project: string;
  projectPath?: string | null;
  step: string | null;
}


/** 「新建项目…」请求：预选请谁来做（专家团页「用这个团开项目」带上是哪一套研究流程） */
export interface NewProjectOpenReq {
  token: number;
  returnTabId?: string;
  workMode?: "research" | "coding" | "office" | "chat";
  skipTemplate?: boolean;
  /** 研究流程团是哪一套（ExpertTeamViewModel.id：builtin:<模板> / pack:<id>） */
  teamId?: string;
  submissionMode?: "initial" | "revision";
  submissionRound?: number;
}

interface AppState {
  profiles: Profile[];
  gateways: Gateway[];
  /** 用量页最近一次查回的订阅余量缓存（供对话满额换号轻提示条与底栏微环复用，不额外轮询） */
  planQuotaRows: PlanQuotaDto[];
  setPlanQuotaRows: (rows: PlanQuotaDto[]) => void;
  /** 用量页最近一次查回的网关钱包余额缓存（供聊天底栏微环复用） */
  walletBalanceRows: GatewayBalanceDto[];
  setWalletBalanceRows: (rows: GatewayBalanceDto[]) => void;
  agents: DetectResult[];
  sessions: SessionMetaDto[];
  /** 已添加项目路径（注册表）；快速开聊随手聊历史现算用，启动时拉一次 */
  projectPaths: string[];
  setProjectPaths: (paths: string[]) => void;
  loadProjects: () => Promise<void>;
  /** 项目列表代数：任何一处的增删改（侧栏树管理动作、注册流程）自增，消费方据此重拉 */
  projectsVersion: number;
  bumpProjectsVersion: () => void;
  /** 侧栏「＋ 添加项目」的一次性请求（token）：项目页消费后打开目录选择器 */
  addProjectOpenReq: number | null;
  setAddProjectOpenReq: (token: number | null) => void;
  /** 「新建项目…」的一次性请求（token）：项目页消费后打开新建弹窗（起名 + 位置 + 工作方式，
   *  建文件夹后走同一套注册），不弹系统选目录窗——那是「添加已有文件夹」 */
  newProjectOpenReq: NewProjectOpenReq | null;
  setNewProjectOpenReq: (req: NewProjectOpenReq | null) => void;
  /** 「新建项目…」从聊天 / 终端标签发起时，建好后回到那个标签并把目录换成新项目（一次性） */
  tabCwdReq: { tabId: string; cwd: string } | null;
  setTabCwdReq: (req: { tabId: string; cwd: string } | null) => void;
  /** 后端按最近会话活跃度排序的仓库；本地缓存用于终端首开即时展示。 */
  recentRepos: RepoDto[];
  recentReposLoading: boolean;
  recentReposLoaded: boolean;
  loadRecentRepos: () => Promise<void>;
  /** 当前页面（nav id），放 store 里让任意页面可跳转 */
  page: string;
  setPage: (p: string) => void;
  /** 全局设置悬浮大窗开关（浮在当前对话/项目上方，Esc 关闭秒回原处，不打断当前页面） */
  settingsOpen: boolean;
  setSettingsOpen: (open: boolean) => void;
  /** 按侧栏入口的意思去一页（快捷键、命令面板、灵动岛共用）：「对话管理」进对话页时光标落进搜索框，其余同 setPage */
  goEntry: (p: string) => void;
  /** 侧栏收缩状态（localStorage 持久化，标题栏侧栏钮切换） */
  navCollapsed: boolean;
  setNavCollapsed: (collapsed: boolean) => void;
  toggleNavCollapsed: () => void;
  /** 执行态全隐藏侧栏 chrome（⌘\ 切换，session 级不持久化） */
  chromeHidden: boolean;
  /** 进入完全隐藏前的普通侧栏状态；退出时恢复该值 */
  chromeHiddenReturnCollapsed: boolean | null;
  cycleNavState: () => void;
  enterChromeHidden: () => void;
  exitChromeHidden: () => void;
  toggleChromeHidden: () => void;
  /** 待消费的终端启动请求；终端页可见时消费并清空 */
  deskPresetReq: { preset: import("./collab-desk").SavedDeskPreset; cwd: string } | null;
  setDeskPresetReq: (req: AppState["deskPresetReq"]) => void;
  pendingTerminal: PendingTerminal | null;
  setPendingTerminal: (p: PendingTerminal | null) => void;
  /** 流程线「配置学术检索 MCP」跳过来：MCP 页打开对应预设表单后清空 */
  pendingMcpPreset: string | null;
  setPendingMcpPreset: (name: string | null) => void;
  /** 项目区「问 AI」选 Agent/配置弹层；确认后写成 pendingTerminal */
  askAiReq: AskAiFile | null;
  setAskAiReq: (r: AskAiFile | null) => void;
  workspaceReviewRequest: WorkspaceReviewRequest | null;
  setWorkspaceReviewRequest: (request: WorkspaceReviewRequest | null) => void;
  /** 终端标签运行状态镜像（TerminalPage 写入；工作区首页「待你处理」跨页只读） */
  terminalRunInputs: RunOverviewInput[];
  setTerminalRunInputs: (inputs: RunOverviewInput[]) => void;
  /** 运行页正看着的标签（分屏时是活跃那一栏；TerminalPage 写入）：侧栏项目树认「正在看的这段对话」、默认展开它的文件夹 */
  terminalActiveTabId: string | null;
  setTerminalActiveTabId: (tabId: string | null) => void;
  /** 跑完了没看的对话（chat-unread.ts：会话键 agent\nsessionId，没认出会话的是 tab:<id>）；App 维护，侧栏读 */
  unreadChats: string[];
  setUnreadChats: (keys: string[]) => void;
  /** 「待你处理」收件箱条目镜像（WorkspacesPage 唯一写入方，签名变更才写）；
      App 标题栏收件箱与工作区页 strip 共同消费；action 为可序列化跳转描述 */
  inboxItems: InboxItem[];
  setInboxItems: (items: InboxItem[]) => void;
  /** help: 条目屏蔽表（{ root: 条目签名 }，localStorage ccode.helpDismissed 持久化；
      签名随文件内容变化，内容一变自动复现）。签名一致时 WorkspacesPage 不生成该条目 */
  helpDismissed: Record<string, string>;
  dismissHelpRequest: (root: string, signature: string) => void;
  /** 通用条目屏蔽表（v3.88）：任意收件箱条目可忽略，状态变化后自动复现 */
  inboxDismissed: Record<string, string>;
  dismissInbox: (item: InboxItem) => void;
  dismissInboxBulk: (items: InboxItem[]) => void;
  /** 依赖体检结果（git/node/安装渠道，dep_check.rs）：启动时静默探测一次，
      设置页诊断区「重新检测」与一键安装完成后就地刷新；null = 尚未探测/探测失败 */
  depCheck: DepCheckDto | null;
  /** 显式点「重新检测」要有看得见的反馈：检测进行中（按钮转「检测中…」并禁用） */
  depCheckBusy: boolean;
  /** 最近一次检测失败原因（诊断行内红字展示）；成功后清空。启动探测失败也落这里，
      只是不弹通知——静默指不打扰，不是不交代 */
  depCheckError: string | null;
  /** 每次调用重新探测（无缓存）；进行中防重入 */
  refreshDepCheck: () => Promise<void>;
  /** 一次性「跳设置页并选中分区」请求（收件箱 dep: 条目发起），设置页消费并清空 */
  settingsSectionReq: string | null;
  setSettingsSectionReq: (section: string | null) => void;
  /** 上手引导状态（onboarding.ts；localStorage ccode.onboarding 持久化）。完成与否由数据现算，这里只存
   *  判定结果、向导弹过没有、小提示是否讲过 */
  onboarding: OnboardingState;
  updateOnboarding: (patch: Partial<OnboardingState>) => void;
  /** 记一条小提示已知晓（已记过不重写）；运行页真切到终端时也调它 */
  ackOnboarding: (id: OnboardingAckId) => void;
  /** 全屏上手向导开关（侧栏「上手引导」行 / 帮助菜单 / 命令面板共用） */
  onboardingWizardOpen: boolean;
  setOnboardingWizardOpen: (open: boolean) => void;
  /** 已装的 Agent 里支持官方账号的探测结果（上手引导，只读 auth 文件）：ready = 已登录可一键接入，login = 还没登录 */
  onboardingOfficial: OnboardingOfficialProbe;
  setOnboardingOfficial: (probe: OnboardingOfficialProbe) => void;
  /** 一次性「打开网关库」请求（连接页消费并清空）；create = 打开即进新建表单 */
  gatewayLibraryReq: { token: number; create: boolean } | null;
  setGatewayLibraryReq: (req: { token: number; create: boolean } | null) => void;
  /** 一次性「打开添加连接弹窗」请求（token；连接页消费并清空） */
  profileModalReq: number | null;
  setProfileModalReq: (token: number | null) => void;
  /** 托盘被挡路后转来的一次性请求：连接页弹出该连接的「设为全局」确认（profileId 为空 = 只跳连接页） */
  trayGlobalReq: { agent: string; profileId: string | null; token: number } | null;
  setTrayGlobalReq: (req: { agent: string; profileId: string | null; token: number } | null) => void;
  /** 一次性「当前标签切聊天 / 终端」请求（上手引导「切到终端」；运行页可见时消费并清空） */
  surfaceSwitchReq: { mode: SurfaceMode; token: number } | null;
  setSurfaceSwitchReq: (req: { mode: SurfaceMode; token: number } | null) => void;
  /** 一次性「跳终端页并激活标签」请求（首页待办点击发起），终端页可见时消费并清空 */
  focusTabReq: string | null;
  setFocusTabReq: (tabId: string | null) => void;
  /** 工作区页资源面板「查看」/ 步骤产物 → 终端页预览的交接（绝对路径，终端页消费并清空）；
      root 可选：文本预览的后端根约束（不给则回落活动标签 cwd） */
  /** line：打开后滚到这一行（聊天过程行里带起始行的读取） */
  previewReq: { path: string; name: string; root?: string; line?: number | null } | null;
  setPreviewReq: (r: { path: string; name: string; root?: string; line?: number | null } | null) => void;
  /** 聊天里点到的项目文件：运行页改动面板展开这一份 diff。 */
  diffFocusReq: { cwd: string; path?: string; turnSummary?: TurnDiffSummary } | null;
  setDiffFocusReq: (r: { cwd: string; path?: string; turnSummary?: TurnDiffSummary } | null) => void;
  /** 沉浸式阅读区的一次性打开请求（终端页消费并清空）：PDF 绝对路径 + 所属项目根；
      notePath 指定后笔记栏直接编辑该 md（不按 PDF slug 另建模板笔记）；
      fromPage 由 store 自动记发起页——阅读区只挂在终端页，跨页进入退出时回到来源页；
      spotCheck = 精读步「抽查 3 篇笔记」的核对档（三篇一起带进来，pdfPath/notePath 由阅读区按篇解析） */
  readerReq: {
    pdfPath: string;
    projectRoot: string;
    notePath?: string;
    fromPage?: string;
    spotCheck?: SpotCheckSession;
  } | null;
  setReaderReq: (
    r: {
      pdfPath: string;
      projectRoot: string;
      notePath?: string;
      fromPage?: string;
      spotCheck?: SpotCheckSession;
    } | null,
  ) => void;
  /** 人工事项状态在流程页之外被改过（阅读区抽查「都没问题」勾上）：useHumanTasks 见变化即重取 */
  humanTasksTick: number;
  bumpHumanTasks: () => void;
  /** 步骤胶囊「📁」→ 终端页文件树切根的一次性交接（终端页消费并清空） */
  enterCwdReq: string | null;
  setEnterCwdReq: (p: string | null) => void;
  /** 运行中的 run 脚本：工作区 id → 终端标签 id（nonconcurrent 互斥） */
  runningScripts: Record<string, string>;
  setRunningScript: (wsId: string, tabId: string | null) => void;
  /** 终端里正在进行的会话：agent+sessionId → 标签 id（防止跨 CLI 同 id 串联） */
  liveSessions: Record<string, string>;
  setLiveSession: (
    agent: string,
    sessionId: string,
    tabId: string | null,
  ) => void;
  /** 标签关闭时兜底清理归属该 tabId 的全部 liveSessions 登记，防止残留死 tabId 导致侧栏无法重开 */
  clearLiveSessionsForTab: (tabId: string) => void;
  /** 对话页 → 终端页的焦点跳转请求（终端页消费并清空） */
  focusTabId: string | null;
  focusTab: (tabId: string | null) => void;
  /** 侧栏 → 运行页「关掉这个标签」（停下 Agent，记录留在侧栏；在跑的照旧先确认）。
      运行页标签条 2026-10-24 撤掉后，开着的东西在侧栏列着，关也从侧栏发 */
  closeTabReq: { tabId: string; token: number } | null;
  requestCloseTab: (tabId: string | null) => void;
  /** 侧栏 / 对话页 ⋯「分叉成新对话」→ 运行页按会话记录分叉（不必先把原对话开成标签；运行页消费并清空） */
  forkSessionReq: { session: SessionMetaDto; token: number } | null;
  requestForkSession: (session: SessionMetaDto | null) => void;
  /** 工作区页 → 对话页的搜索词交接（对话页消费并清空） */
  sessionsQuery: string | null;
  /** 侧栏项目树随手聊「全部 N 条」→ 对话页只列随手聊（消费并清空） */
  sessionsScratchReq: boolean;
  setSessionsScratchReq: (on: boolean) => void;
  /** 侧栏项目树项目「全部 N 条」→ 对话页只列这个目录的（跨 Agent，消费并清空） */
  sessionsProjectPathReq: string | null;
  setSessionsProjectPathReq: (path: string | null) => void;
  /** 发起研讨（各入口）：全局的 ConsultHost 原地打开发起弹层并预填，不跳页（2026-11-11 用户：别跳到对话管理；消费并清空） */
  consultReq: {
    /** 空 = 让人在弹层里选项目（对话管理栏头没限定项目时） */
    projectRoot: string | null;
    question?: string;
    materials?: { path: string; range: string }[];
    /** 成员读文件的地方（评审页：这一步的工作副本）与给人看的说明 */
    readRoot?: string;
    readLabel?: string;
    /** 步骤卡发起：记下是哪一步，研讨页结论才能「带回商量」 */
    step?: string;
    nonce: number;
  } | null;
  openConsult: (req: {
    projectRoot: string | null;
    question?: string;
    materials?: { path: string; range: string }[];
    readRoot?: string;
    readLabel?: string;
    step?: string;
  }) => void;
  /** 研讨结论「带回商量」（2026-11-11）：进那个项目、聚焦那一步，由步骤卡照「继续讨论」原路接回商量，
   *  text 放进聊天输入框、不发送（人改了再发）。StepFlow 认步骤名消费并清空 */
  discussCarryReq: { projectRoot: string; stepName: string; text: string; token: number } | null;
  setDiscussCarryReq: (req: { projectRoot: string; stepName: string; text: string; token: number } | null) => void;
  /** 商量任务书的对话里点「开始」（2026-11-12）：进那个项目、聚焦那一步，步骤卡照「开始」按钮打开开工确认。
   *  StepFlow 认步骤名消费并清空；这一步已经开工了就只聚焦，不另开 */
  stepStartReq: { projectRoot: string; stepName: string; token: number } | null;
  setStepStartReq: (req: { projectRoot: string; stepName: string; token: number } | null) => void;
  clearConsultReq: () => void;
  /** 研讨页正打开的那一场（2026-11-11 用户：研讨放在聊天层那一格，侧栏点了就到，不再进对话管理）。
   *  侧栏研讨行、「去看看」、工作台进行中的研讨都经 showConsult 打开它并切到研讨页 */
  consultOpen: { projectRoot: string; id: string } | null;
  showConsult: (projectRoot: string, id: string) => void;
  closeConsult: () => void;
  /** 侧栏「对话管理」→ 对话页把光标放进搜索框（递增令牌，对话页见新值就聚焦） */
  sessionsSearchFocusReq: number;
  requestSessionsSearchFocus: () => void;
  /** 把光标移到侧栏里正看着的那段对话（快捷键默认 mod+0；ProjectTree 消费，之后 ↑↓ 选、回车打开）。
   *  同 railSearchReq：待办标记，挂着的或刚探出挂上的树 takeFocusRail 领走即清（递增令牌 + 只认挂载后的新值时，
   *  请求比探出层的树先到就丢，2026-10-30） */
  focusRailReq: boolean;
  requestFocusRail: () => void;
  takeFocusRail: () => boolean;
  /** 「搜索对话和项目」待打开（标题栏放大镜 / 快捷键发）：弹层挂在 ProjectTree 里，侧栏收着时树要等探出层挂上才有，
   *  所以留成待办，挂着的或刚挂上的那棵树 takeRailSearch 领走即清（一次性窗口事件在树挂上前发出会丢，2026-10-30 要点两次才开） */
  railSearchReq: boolean;
  requestRailSearch: () => void;
  takeRailSearch: () => boolean;
  /** 侧栏收成图标 / 完全隐藏时点放大镜：只要搜索弹层、不要探出整栏（2026-10-30 用户：「侧栏隐藏的会话和搜索会一起弹出」）。
   *  App 这时挂一棵看不见的树只为托住弹层（弹层要树里的对话与课题），弹层关了就撤 */
  railSearchHost: boolean;
  setRailSearchHost: (on: boolean) => void;
  /** 探出整栏（2026-10-24 用户定 A+D+E）：侧栏收成图标 / 完全隐藏时，项目树临时盖在内容上滑出来，选完收回；
      侧栏本身的形态不变。App 管开合（悬停图标栏空白处 / 贴窗口左边缘 / ⌘0），RailPeek 画 */
  railPeekOpen: boolean;
  setRailPeekOpen: (open: boolean) => void;
  /** 请求对话页打开指定会话（终端页「⤴对话」跳转用） */
  openSessionReq: { agent: string; sessionId: string } | null;
  setOpenSessionReq: (r: { agent: string; sessionId: string } | null) => void;
  /** 对话页「换 Agent」：打开这段对话后把接力目标挂到它的标签上（运行页按会话找到标签后消费） */
  relayPickReq: { agent: string; sessionId: string; target: RelayTarget; token: number } | null;
  setRelayPickReq: (r: { agent: string; sessionId: string; target: RelayTarget } | null) => void;
  setSessionsQuery: (q: string | null) => void;
  /** 「◈ 适配到流水线」后台成稿，按技能 id。打开成稿后 opened=true，收件箱摘掉。 */
  skillAdaptJobs: Record<string, SkillAdaptJob>;
  startSkillAdapt: (skill: { id: string; name: string }, force?: boolean) => void;
  markSkillAdaptOpened: (skillId: string) => void;
  clearSkillAdapt: (skillId: string) => void;
  /** 收件箱「去查看」→ 技能页打开该技能适配稿 */
  skillAdaptOpenId: string | null;
  setSkillAdaptOpenId: (id: string | null) => void;
  /** 收件箱「去核验」→ 工作区页展开对应任务行产物清单的一次性请求 */
  artifactCheckReq: string | null;
  setArtifactCheckReq: (id: string | null) => void;
  /** 对话页卡片 chip → 工作区页选中对应项目的一次性请求（项目根路径，工作区页消费并清空） */
  /** 当前项目·步骤上下文镜像（WorkspacesPage 唯一写入方）：顶栏跨页展示「我在哪」。
   *  只读消费，不新增轮询——数据本就在工作区页手里；projectPath 供工作台按路径归属（同名项目不猜名字） */
  contextLabel: ContextLabel | null;
  setContextLabel: (v: ContextLabel | null) => void;
  /** 目标条 / 概况点一个目标 → 「全部」页展开那个目标的详情（ProjectUserTasksView 消费并清空） */
  goalFocusReq: { projectRoot: string; taskId: string; token: number } | null;
  setGoalFocusReq: (req: { projectRoot: string; taskId: string; token: number } | null) => void;
  /** 别处要编程页「全部」对某条分支做一件事（开工单进展卡上的「合并到基准」「开 PR」、概况「要你」里的合并冲突）：
   *  编程团页收到就切到「全部」，编程页照原来的确认、冲突处理接手（design-team-project-shell.md §4.2） */
  codingLaneReq: { repoPath: string; worktreePath: string | null; action: "merge" | "pr" | "show"; token: number } | null;
  setCodingLaneReq: (req: { repoPath: string; worktreePath: string | null; action: "merge" | "pr" | "show"; token: number } | null) => void;
  selectProjectReq: string | null;
  projectFocusReq: {
    projectRoot: string;
    /** step = 进任务页签并把步进器聚焦到 stepIndex 那一步（项目助手「看第 N 步」，2026-11-04） */
    focus: "lit" | "schedule" | "step";
    stepIndex?: number;
    token: number;
  } | null;
  setProjectFocusReq: (req: AppState["projectFocusReq"]) => void;
  /** 进项目页时切到指定页签（侧栏旧「定时巡检」→ 项目「定时任务」） */
  projectSurfaceReq: ProjectSurfaceTab | null;
  setProjectSurfaceReq: (tab: ProjectSurfaceTab | null) => void;
  /** K2 防睡眠是否在生效（App 常驻的 useSleepGuardSync 写，运行活动芯片读） */
  sleepGuardActive: boolean;
  setSleepGuardActive: (active: boolean) => void;
  /** 各项目归哪一种（对话文件夹 / 研究流程团 / 编程团 / 办公团，project-kind.ts）：键 = pathKey；侧栏读档案卡时现算写入 */
  projectKinds: Record<string, ProjectKind>;
  setProjectKinds: (kinds: Record<string, ProjectKind>) => void;
  /** 「请专家团进来…」：专家团页按这个项目给团卡出「请进「X」」（附录 B） */
  teamTargetProject: { path: string; name: string } | null;
  setTeamTargetProject: (target: { path: string; name: string } | null) => void;
  /** 项目设置悬浮大窗请求（侧栏项目右键、主对话 ⋯、缺失目录重定位统一走这里，不再跳旧项目页） */
  projectSettingsReq: ProjectSettingsReq | null;
  setProjectSettingsReq: (req: ProjectSettingsReq | null) => void;
  /** 项目助手（2026-11-04 改成全局：工作台、项目页、红色报错提示都能叫出来；App 里的 ProjectAssistantHost 唯一消费）。
   *  question 有值 = 打开就问（nonce 变了才再问），focus = 「这次重点」 */
  assistantReq: {
    path: string;
    question?: string;
    focus?: { title: string; detail: string; runId?: string | null } | null;
    readOnlyHistory?: boolean;
    nonce: number;
  } | null;
  openAssistant: (path: string, question?: string, focus?: { title: string; detail: string; runId?: string | null } | null) => void;
  openAssistantHistory: (path: string) => void;
  /** 派活回音（2026-11-05）：还没看过的回音进收件箱「项目助手」；tick 每补一条回音加一，开着的面板据此重读记录 */
  assistantEchoes: InboxItem[];
  setAssistantEchoes: (items: InboxItem[]) => void;
  /** 线路体检后台复查（route-watch.ts）：按 Agent 一条「线路」收件箱条目，恢复或会话都停了就撤 */
  routeAlerts: Record<string, InboxItem>;
  setRouteAlert: (agent: string, item: InboxItem | null) => void;
  assistantEchoTick: number;
  bumpAssistantEchoTick: () => void;
  /** 打开项目「定时任务」页签的新建弹层并预填（新建巡检技能）。派活单 2026-11-08 起改为一键建成（OrderScheduleRow），这条请求留给别的入口 */
  scheduleDraftReq: { projectRoot: string; name: string; intent: string; token: number } | null;
  setScheduleDraftReq: (req: AppState["scheduleDraftReq"]) => void;
  /** 替人按某个标签的「是否信任这个目录」菜单（调度台 / 手机，2026-11-06）：终端页交给那个标签读屏核对再回车 */
  trustAnswerReq: { tabId: string; accept: boolean; token: number } | null;
  setTrustAnswerReq: (req: AppState["trustAnswerReq"]) => void;
  closeAssistant: () => void;
  /** 项目助手此刻是常驻侧栏（不挡页面）：按钮跳转时不关它（2026-11-05） */
  assistantDocked: boolean;
  setAssistantDocked: (docked: boolean) => void;
  /** 待获取清单等：切到文件页并打开这篇 PDF */
  filePreviewReq: { projectRoot: string; path: string; token: number } | null;
  setFilePreviewReq: (req: AppState["filePreviewReq"]) => void;
  /** 项目页文件栏（2026-11-11 用户拍板「项目页的文件统一从侧边打开」）：本步文件、步骤卡与收尾包里的文件都开在
   *  右侧停靠位，与项目助手同一位置轮流（dockFront 说谁在前），App 里的 ProjectFilePaneHost 唯一消费 */
  projectFilePane: ProjectFilePaneReq | null;
  openProjectFile: (req: Omit<ProjectFilePaneReq, "nonce">) => void;
  closeProjectFile: () => void;
  dockFront: DockFront;
  setDockFront: (front: DockFront) => void;
  /** 收件箱人工请求「去回答」的一次性请求（来源根路径）：全局 HelpRequestDialog 原地弹出卡片（2026-11-02 起不跳页） */
  helpViewReq: string | null;
  setHelpViewReq: (path: string | null) => void;
  /** 人工请求答过 / 送过后 +1：收件箱数据源（工作区页）据此重拉 list_help_requests */
  helpRefreshTick: number;
  bumpHelpRefresh: () => void;
  /** 人工请求回答入队后 +1：终端页立刻唤醒一次投递检查，不等 15 秒轮询 */
  helpDeliveryTick: number;
  kickHelpDelivery: () => void;
  /** 每个来源（工作副本 / 项目根）还要人管的人工请求条数（没答或答了没送）：流程线在那一步上给「回答问题」 */
  helpPending: Record<string, number>;
  setHelpPending: (map: Record<string, number>) => void;
  /** 对话页作用域筛选的一次性请求（落成 step / project / task / agent chip） */
  sessionScopeReq: { kind: "project" | "step" | "task" | "agent" | "day"; value: string; label: string } | null;
  setSessionScopeReq: (
    r: { kind: "project" | "step" | "task" | "agent" | "day"; value: string; label: string } | null,
  ) => void;
  setSelectProjectReq: (path: string | null) => void;
  /** 工作台「待验收」→ 项目页打开对应目标的验收层 */
  taskReviewReq: { projectRoot: string; taskId: string } | null;
  setTaskReviewReq: (req: { projectRoot: string; taskId: string } | null) => void;
  /** 任务卡（按项目根缓存；list_task_cards 对非项目目录返回空表不报错） */
  taskCards: Record<string, TaskCardDto[]>;
  /** 拉取并缓存某项目的任务卡；失败抛错由调用方行内报错 */
  loadTaskCards: (projectRoot: string) => Promise<TaskCardDto[]>;
  /** 新建卡片（同项目重名后端拒绝）；成功后刷新缓存并返回新卡片。
   *  kind 缺省由后端推断（step 非空 → draft，否则 idea）；想法区建卡传 "idea" */
  createCard: (
    projectRoot: string,
    name: string,
    step: string | null,
    kind?: "idea" | "draft",
  ) => Promise<TaskCardDto>;
  renameCard: (
    projectRoot: string,
    taskId: string,
    newName: string,
  ) => Promise<void>;
  /** 删除卡片（后端顺手清掉所有会话的 task_id 归置） */
  deleteCard: (projectRoot: string, taskId: string) => Promise<void>;
  /** 会话归入/移出卡片（taskId null/空白 = 移出）；成功后刷新会话列表让 chip 即时更新 */
  assignSessionTask: (
    agent: string,
    sessionId: string,
    taskId: string | null,
  ) => Promise<void>;
  /** profile 三层验证失败镜像（ProfilesPage 写入：失败登记、通过/编辑后清除），收件箱只读 */
  profileIssues: Record<string, { name: string; agent: string; reason: string }>;
  setProfileIssue: (
    id: string,
    issue: { name: string; agent: string; reason: string } | null,
  ) => void;
  /** 应用设置（启动时加载；update 合并写回并即时应用主题） */
  settings: AppSettings | null;
  loadSettings: () => Promise<void>;
  updateSettings: (patch: Partial<AppSettings>) => Promise<void>;
  /** 应用自更新：check() 命中的可用更新（null=已是最新/未检查完/检查失败/开发模式） */
  appUpdate: Update | null;
  appUpdateStatus: AppUpdateStatus;
  appUpdateError: string | null;
  /** 最近一次从更新源拿到结果（有新版或已是最新）的时刻；失败不刷新 */
  appUpdateCheckedAt: number | null;
  /** 启动时检查应用更新；开发模式跳过；失败写入 status 而不伪装成「已是最新」 */
  checkAppUpdate: () => Promise<void>;
  /** 各家 CLI 最新版检查快照（连接页与左下角菜单共享，后端自带缓存） */
  cliUpdateChecks: Record<string, CliUpdateCheckItem>;
  setCliUpdateChecks: (items: readonly CliUpdateCheckItem[]) => void;
  /** 单个 CLI 更新完成后原地更新它在 store 里的版本号与检查快照，免等整轮 detect/check */
  patchAgentAfterUpdate: (agentId: string, versionAfter: string | null) => void;
  /** 本地有新版可升级的内置技能名列表 */
  builtinSkillUpdates: string[];
  setBuiltinSkillUpdates: (names: readonly string[]) => void;
  /** 技能页检查到的 GitHub 外部技能更新名列表 */
  externalSkillUpdates: string[];
  setExternalSkillUpdates: (names: readonly string[]) => void;
  /** 静默刷新左下角工具菜单的 CLI / 内置技能更新小提示（内置技能纯本地对比，CLI 复用后端缓存） */
  refreshToolUpdateBadges: () => Promise<void>;
  loadAll: () => Promise<void>;
  connectionLoadError: string | null;
  /** 拉取全部 Agent 的会话元数据，返回最新列表供轮询比对 */
  loadSessions: (force?: boolean) => Promise<SessionMetaDto[]>;
  /** 用户确认删除后先从列表拿掉，再在后台删（Mac 上进回收站要等 Finder）；删的过程中回来的刷新也不让它冒回来。
   *  返回撤销：删失败时调用，这几行随下一次刷新回来 */
  hideSessionsWhileDeleting: (keys: readonly string[]) => () => void;
  saveProfile: (id: string | null, input: ProfileInput) => Promise<void>;
  removeProfile: (id: string) => Promise<void>;
  duplicateProfile: (id: string) => Promise<void>;
  loadGateways: () => Promise<void>;
  /** 保存网关，返回保存后的网关（含 id），供「保存后立即绑定」链路使用 */
  saveGateway: (id: string | null, input: GatewayInput) => Promise<Gateway>;
  removeGateway: (id: string) => Promise<void>;
  bindGateway: (input: BindingInput) => Promise<Profile>;
}

/**
 * 重拉回来的列表内容没变就沿用旧数组：换成新引用会让所有读它的组件（连接页、终端页、聊天…）整页重渲染。
 * 2026-11-07 开发版实测：打开添加连接 / 网关库后重拉网关与连接，数据没变也卡一帧 150–170ms
 */
function keepIfUnchanged<T>(prev: T[], next: T[]): T[] {
  return prev.length === next.length && JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
}

function sameJsonValue<T>(prev: T, next: T): boolean {
  return Object.is(prev, next) || JSON.stringify(prev) === JSON.stringify(next);
}

export const useAppStore = create<AppState>((set, get) => {
  // 正在删的会话（agent\nsessionId）：删完之前扫描还会看见源文件，刷新回来的列表要把它们滤掉
  const deleting = new Map<string, number>();
  const sessionKey = (s: SessionMetaDto) => `${s.agent}\n${s.sessionId}`;
  const withoutDeleting = (list: SessionMetaDto[]) =>
    deleting.size ? list.filter((s) => !deleting.has(sessionKey(s))) : list;
  // Mesa 里停下的会话（关标签 / Agent 退出 / 换会话）：停下的时刻，列表里的 live 按它熄（run-caret quietStoppedSessions）
  const stopped = new Map<string, number>();
  const sessionRefresh = createSessionRefreshCoordinator(
    () =>
      invoke<SessionMetaDto[]>("list_sessions").then((list) =>
        quietStoppedSessions(withoutDeleting(list), stopped),
      ),
    () => get().sessions,
    (sessions) => set({ sessions }),
  );

  return {
  profiles: [],
  connectionLoadError: null,
  gateways: [],
  planQuotaRows: [],
  setPlanQuotaRows: (rows) => set({ planQuotaRows: rows }),
  walletBalanceRows: [],
  setWalletBalanceRows: (rows) => set({ walletBalanceRows: rows }),
  agents: [],
  sessions: [],
  projectPaths: [],
  setProjectPaths: (paths) => {
    const prev = get().projectPaths;
    const next = keepIfUnchanged(prev, paths);
    if (next !== prev) set({ projectPaths: next });
  },
  loadProjects: async () => {
    const list = await invoke<{ path: string }[]>("list_projects");
    const prev = get().projectPaths;
    const next = keepIfUnchanged(prev, list.map((p) => p.path));
    if (next !== prev) set({ projectPaths: next });
  },
  projectsVersion: 0,
  bumpProjectsVersion: () =>
    set((s) => ({ projectsVersion: s.projectsVersion + 1 })),
  addProjectOpenReq: null,
  setAddProjectOpenReq: (token) => set({ addProjectOpenReq: token }),
  newProjectOpenReq: null,
  setNewProjectOpenReq: (req) => set({ newProjectOpenReq: req }),
  tabCwdReq: null,
  setTabCwdReq: (req) => set({ tabCwdReq: req }),
  recentRepos: cachedRecentRepos(),
  recentReposLoading: false,
  recentReposLoaded: false,
  loadRecentRepos: async () => {
    if (recentReposInFlight) return;
    recentReposInFlight = true;
    // 首次冷加载显示加载态；切窗等静默重拉不翻两次 loading 触发无意义整页重绘
    const needLoading = !get().recentReposLoaded;
    if (needLoading) set({ recentReposLoading: true });
    try {
      const recentRepos = await invoke<RepoDto[]>("list_repos");
      const prev = get().recentRepos;
      const next = keepIfUnchanged(prev, recentRepos);
      if (next !== prev) {
        safeLocalSet(RECENT_REPOS_CACHE_KEY, JSON.stringify(next));
      }
      if (next !== prev || !get().recentReposLoaded || get().recentReposLoading) {
        set({ recentRepos: next, recentReposLoaded: true, recentReposLoading: false });
      }
    } finally {
      recentReposInFlight = false;
      if (get().recentReposLoading) set({ recentReposLoading: false });
    }
  },
  page: "workbench",
  settingsOpen: false,
  setSettingsOpen: (open) => set({ settingsOpen: open }),
  setPage: (p) =>
    p === "settings"
      ? set({ settingsOpen: true })
      : set({ page: p, settingsOpen: false }),
  goEntry: (p) =>
    p === "settings"
      ? set({ settingsOpen: true })
      : set((s) =>
          p === "sessions"
            ? { page: p, settingsOpen: false, sessionsSearchFocusReq: s.sessionsSearchFocusReq + 1 }
            : { page: p, settingsOpen: false },
        ),
  navCollapsed: safeLocalGet("ccode.navCollapsed") === "1",
  setNavCollapsed: (collapsed) => {
    safeLocalSet("ccode.navCollapsed", collapsed ? "1" : "0");
    set({ navCollapsed: collapsed });
  },
  toggleNavCollapsed: () =>
    set((s) => {
      safeLocalSet("ccode.navCollapsed", s.navCollapsed ? "0" : "1");
      return { navCollapsed: !s.navCollapsed };
  }),
  chromeHidden: false,
  chromeHiddenReturnCollapsed: null,
  cycleNavState: () =>
    set((s) => {
      const next = cycleBrandState(s);
      if (next.navCollapsed !== s.navCollapsed) {
        safeLocalSet("ccode.navCollapsed", next.navCollapsed ? "1" : "0");
      }
      return { ...s, ...next };
    }),
  enterChromeHidden: () =>
    set((s) => ({ ...s, ...enterChromeHidden(s) })),
  exitChromeHidden: () =>
    set((s) => {
      const next = exitChromeHidden(s);
      if (next.navCollapsed !== s.navCollapsed) {
        safeLocalSet("ccode.navCollapsed", next.navCollapsed ? "1" : "0");
      }
      return { ...s, ...next };
    }),
  toggleChromeHidden: () =>
    set((s) => {
      const next = toggleChromeHiddenState(s);
      if (next.navCollapsed !== s.navCollapsed) {
        safeLocalSet("ccode.navCollapsed", next.navCollapsed ? "1" : "0");
      }
      return { ...s, ...next };
    }),
  deskPresetReq: null,
  setDeskPresetReq: (req) => set({ deskPresetReq: req }),
  pendingTerminal: null,
  setPendingTerminal: (p) => set({ pendingTerminal: p }),
  pendingMcpPreset: null,
  setPendingMcpPreset: (name) => set({ pendingMcpPreset: name }),
  askAiReq: null,
  setAskAiReq: (r) => set({ askAiReq: r }),
  workspaceReviewRequest: null,
  // 发起页同 readerReq 在 store 层自动记：流程线、任务卡、收件箱、上游提醒等入口都是先发请求再切运行页
  setWorkspaceReviewRequest: (request) =>
    set({
      workspaceReviewRequest: request ? { ...request, fromPage: get().page } : null,
    }),
  terminalRunInputs: [],
  setTerminalRunInputs: (inputs) => set({ terminalRunInputs: inputs }),
  terminalActiveTabId: null,
  setTerminalActiveTabId: (tabId) => set({ terminalActiveTabId: tabId }),
  unreadChats: [],
  setUnreadChats: (keys) => set({ unreadChats: keys }),
  inboxItems: [],
  setInboxItems: (items) => set({ inboxItems: items }),
  inboxDismissed: loadInboxDismissed(),
  dismissInbox: (item) =>
    set((st) => ({ inboxDismissed: dismissInboxItem(item, st.inboxDismissed) })),
  /** 一键已读（信息类批量，2026-10-16）：逐条签名写入忽略表，一次落盘；
   *  白名单判定在调用侧（bulkReadableItems），决策类不进这里 */
  dismissInboxBulk: (items) =>
    set((st) => {
      const next = { ...st.inboxDismissed };
      for (const it of items) next[it.key] = inboxSignature(it);
      safeLocalSet(INBOX_DISMISSED_KEY, JSON.stringify(next));
      return { inboxDismissed: next };
    }),
  depCheck: null,
  depCheckBusy: false,
  depCheckError: null,
  refreshDepCheck: async () => {
    if (get().depCheckBusy) return;
    set({ depCheckBusy: true });
    try {
      set({
        depCheck: await invoke<DepCheckDto>("check_dependencies"),
        depCheckError: null,
      });
    } catch (e) {
      // 静默指不打扰主流程：显式点「重新检测」失败必须看得见，落错误态由诊断行展示
      set({ depCheckError: String(e) });
    } finally {
      set({ depCheckBusy: false });
    }
  },
  settingsSectionReq: null,
  setSettingsSectionReq: (section) => set({ settingsSectionReq: section }),
  onboarding: loadOnboardingState(),
  updateOnboarding: (patch) => {
    const onboarding = { ...get().onboarding, ...patch };
    set({ onboarding });
    safeLocalSet(ONBOARDING_STORAGE_KEY, serializeOnboarding(onboarding));
  },
  ackOnboarding: (id) => {
    const { onboarding, updateOnboarding } = get();
    if (onboarding.acks[id]) return;
    updateOnboarding({ acks: { ...onboarding.acks, [id]: true } });
  },
  onboardingWizardOpen: false,
  setOnboardingWizardOpen: (open) => set({ onboardingWizardOpen: open }),
  onboardingOfficial: {},
  setOnboardingOfficial: (probe) => set({ onboardingOfficial: probe }),
  gatewayLibraryReq: null,
  setGatewayLibraryReq: (req) => set({ gatewayLibraryReq: req }),
  profileModalReq: null,
  setProfileModalReq: (token) => set({ profileModalReq: token }),
  trayGlobalReq: null,
  setTrayGlobalReq: (req) => set({ trayGlobalReq: req }),
  surfaceSwitchReq: null,
  setSurfaceSwitchReq: (req) => set({ surfaceSwitchReq: req }),
  helpDismissed: loadHelpDismissed(),
  dismissHelpRequest: (root, signature) =>
    set({ helpDismissed: dismissHelp(root, signature) }),
  focusTabReq: null,
  setFocusTabReq: (tabId) => set({ focusTabReq: tabId }),
  previewReq: null,
  setPreviewReq: (r) => set({ previewReq: r }),
  diffFocusReq: null,
  setDiffFocusReq: (r) => set({ diffFocusReq: r }),
  readerReq: null,
  // 发起页在 store 层自动记（调用方不写 fromPage）：五个跨页入口（文件页/产物核验/资源面板）
  // 都该在退出阅读区时回来源页；终端页自己的入口不走 readerReq，天然不带回跳
  setReaderReq: (r) =>
    set({ readerReq: r ? { ...r, fromPage: get().page } : null }),
  humanTasksTick: 0,
  bumpHumanTasks: () => set((s) => ({ humanTasksTick: s.humanTasksTick + 1 })),
  enterCwdReq: null,
  setEnterCwdReq: (p) => set({ enterCwdReq: p }),
  runningScripts: {},
  setRunningScript: (wsId, tabId) =>
    set((s) => {
      const next = { ...s.runningScripts };
      if (tabId) next[wsId] = tabId;
      else delete next[wsId];
      return { runningScripts: next };
    }),
  liveSessions: {},
  setLiveSession: (agent, sessionId, tabId) =>
    set((s) => {
      const next = { ...s.liveSessions };
      const key = sessionRuntimeKey(agent, sessionId);
      if (tabId) next[key] = tabId;
      else delete next[key];
      if (tabId) {
        stopped.delete(key);
        return { liveSessions: next };
      }
      stopped.set(key, Date.now());
      return { liveSessions: next, sessions: quietStoppedSessions(s.sessions, stopped) };
    }),
  clearLiveSessionsForTab: (tabId) =>
    set((s) => {
      let changed = false;
      const next = { ...s.liveSessions };
      const now = Date.now();
      for (const [key, holder] of Object.entries(next)) {
        if (holder === tabId) {
          delete next[key];
          stopped.set(key, now);
          changed = true;
        }
      }
      if (!changed) return s;
      return { liveSessions: next, sessions: quietStoppedSessions(s.sessions, stopped) };
    }),
  focusTabId: null,
  focusTab: (tabId) => set({ focusTabId: tabId }),
  closeTabReq: null,
  requestCloseTab: (tabId) => set({ closeTabReq: tabId ? { tabId, token: Date.now() } : null }),
  forkSessionReq: null,
  requestForkSession: (session) => set({ forkSessionReq: session ? { session, token: Date.now() } : null }),
  sessionsQuery: null,
  sessionsScratchReq: false,
  openSessionReq: null,
  relayPickReq: null,
  setSessionsQuery: (q) => set({ sessionsQuery: q }),
  setSessionsScratchReq: (on) => set({ sessionsScratchReq: on }),
  sessionsProjectPathReq: null,
  setSessionsProjectPathReq: (path) => set({ sessionsProjectPathReq: path }),
  consultReq: null,
  openConsult: (req) => set({ consultReq: { ...req, nonce: Date.now() } }),
  clearConsultReq: () => set({ consultReq: null }),
  discussCarryReq: null,
  setDiscussCarryReq: (req) => set({ discussCarryReq: req }),
  stepStartReq: null,
  setStepStartReq: (req) => set({ stepStartReq: req }),
  consultOpen: null,
  showConsult: (projectRoot, id) => set({ consultOpen: { projectRoot, id }, page: "consult" }),
  closeConsult: () => set({ consultOpen: null }),
  sessionsSearchFocusReq: 0,
  requestSessionsSearchFocus: () =>
    set((s) => ({ sessionsSearchFocusReq: s.sessionsSearchFocusReq + 1 })),
  focusRailReq: false,
  requestFocusRail: () => set({ focusRailReq: true }),
  takeFocusRail: () => {
    if (!get().focusRailReq) return false;
    set({ focusRailReq: false });
    return true;
  },
  railSearchReq: false,
  requestRailSearch: () => set({ railSearchReq: true }),
  takeRailSearch: () => {
    if (!get().railSearchReq) return false;
    set({ railSearchReq: false });
    return true;
  },
  railSearchHost: false,
  setRailSearchHost: (on) => set({ railSearchHost: on }),
  railPeekOpen: false,
  setRailPeekOpen: (open) => set({ railPeekOpen: open }),
  setOpenSessionReq: (r) => set({ openSessionReq: r }),
  setRelayPickReq: (r) => set({ relayPickReq: r ? { ...r, token: Date.now() } : null }),
  skillAdaptJobs: {},
  startSkillAdapt: (skill, force) => {
    const cur = get().skillAdaptJobs[skill.id];
    if (cur?.status === "running") return;
    if (cur?.status === "ready" && !force) return;
    set({
      skillAdaptJobs: {
        ...get().skillAdaptJobs,
        [skill.id]: {
          skillId: skill.id,
          skillName: skill.name,
          status: "running",
          content: null,
          error: null,
          unchanged: false,
          opened: false,
        },
      },
    });
    invoke<{ name: string; content: string; unchanged?: boolean }>("adapt_skill_to_pipeline", {
      id: skill.id,
    })
      .then((dto) => {
        const jobs = get().skillAdaptJobs;
        const job = jobs[skill.id];
        if (!job || job.status !== "running") return;
        set({
          skillAdaptJobs: {
            ...jobs,
            [skill.id]: {
            ...job,
            status: "ready",
            content: dto.content,
            error: null,
            unchanged: dto.unchanged === true,
          },
          },
        });
      })
      .catch((reason) => {
        const jobs = get().skillAdaptJobs;
        const job = jobs[skill.id];
        if (!job || job.status !== "running") return;
        set({
          skillAdaptJobs: {
            ...jobs,
            [skill.id]: { ...job, status: "error", error: String(reason), content: null },
          },
        });
      });
  },
  markSkillAdaptOpened: (skillId) => {
    const job = get().skillAdaptJobs[skillId];
    if (!job) return;
    set({
      skillAdaptJobs: {
        ...get().skillAdaptJobs,
        [skillId]: { ...job, opened: true },
      },
    });
  },
  clearSkillAdapt: (skillId) => {
    const next = { ...get().skillAdaptJobs };
    delete next[skillId];
    set({ skillAdaptJobs: next });
  },
  skillAdaptOpenId: null,
  setSkillAdaptOpenId: (id) => set({ skillAdaptOpenId: id }),
  artifactCheckReq: null,
  setArtifactCheckReq: (id) => set({ artifactCheckReq: id }),
  contextLabel: null,
  setContextLabel: (v) => set({ contextLabel: v }),
  goalFocusReq: null,
  setGoalFocusReq: (req) => set({ goalFocusReq: req }),
  codingLaneReq: null,
  setCodingLaneReq: (req) => set({ codingLaneReq: req }),
  selectProjectReq: null,
  projectFocusReq: null,
  setProjectFocusReq: (req) => set({ projectFocusReq: req }),
  projectSurfaceReq: null,
  setProjectSurfaceReq: (tab) => set({ projectSurfaceReq: tab }),
  sleepGuardActive: false,
  setSleepGuardActive: (active) => set({ sleepGuardActive: active }),
  projectKinds: {},
  setProjectKinds: (kinds) => set({ projectKinds: kinds }),
  teamTargetProject: null,
  setTeamTargetProject: (target) => set({ teamTargetProject: target }),
  projectSettingsReq: null,
  setProjectSettingsReq: (req) => set({ projectSettingsReq: req }),
  assistantReq: null,
  openAssistant: (path, question, focus) => {
    if (desktopAssistantRouter) {
      safeLocalSet(LAST_ASSISTANT_PROJECT_KEY, path);
      desktopAssistantRouter(path, question, focus ?? null);
      return;
    }
    if (get().projectKinds[pathKey(path, IS_WINDOWS)] === "chat") {
      toast("这个文件夹只装对话，没有项目助手；在模板库给它选一套模板后就有");
      return;
    }
    safeLocalSet(LAST_ASSISTANT_PROJECT_KEY, path);
    set((st) => ({
      assistantReq: {
        path,
        question,
        focus: focus ?? null,
        readOnlyHistory: true,
        nonce: (st.assistantReq?.nonce ?? 0) + 1,
      },
      dockFront: "assistant",
    }));
  },
  openAssistantHistory: (path) => {
    safeLocalSet(LAST_ASSISTANT_PROJECT_KEY, path);
    set((st) => ({
      assistantReq: {
        path,
        readOnlyHistory: true,
        nonce: (st.assistantReq?.nonce ?? 0) + 1,
      },
      dockFront: "assistant",
    }));
  },
  closeAssistant: () => set({ assistantReq: null }),
  assistantEchoes: [],
  setAssistantEchoes: (items) => set({ assistantEchoes: items }),
  routeAlerts: {},
  setRouteAlert: (agent, item) =>
    set((st) => {
      const cur = st.routeAlerts[agent];
      if (!item && !cur) return st;
      if (item && cur && cur.text === item.text) return st;
      const next = { ...st.routeAlerts };
      if (item) next[agent] = item;
      else delete next[agent];
      return { routeAlerts: next };
    }),
  assistantEchoTick: 0,
  bumpAssistantEchoTick: () => set((st) => ({ assistantEchoTick: st.assistantEchoTick + 1 })),
  scheduleDraftReq: null,
  setScheduleDraftReq: (req) => set({ scheduleDraftReq: req }),
  trustAnswerReq: null,
  setTrustAnswerReq: (req) => set({ trustAnswerReq: req }),
  assistantDocked: false,
  setAssistantDocked: (docked) => set({ assistantDocked: docked }),
  filePreviewReq: null,
  setFilePreviewReq: (req) => set({ filePreviewReq: req }),
  projectFilePane: null,
  openProjectFile: (req) =>
    set((st) => ({ projectFilePane: { ...req, nonce: (st.projectFilePane?.nonce ?? 0) + 1 }, dockFront: "file" })),
  closeProjectFile: () => set({ projectFilePane: null, dockFront: "assistant" }),
  dockFront: "assistant",
  setDockFront: (front) => set({ dockFront: front }),
  helpViewReq: null,
  setHelpViewReq: (path) => set({ helpViewReq: path }),
  helpRefreshTick: 0,
  bumpHelpRefresh: () => set((s) => ({ helpRefreshTick: s.helpRefreshTick + 1 })),
  helpDeliveryTick: 0,
  kickHelpDelivery: () => set((s) => ({ helpDeliveryTick: s.helpDeliveryTick + 1 })),
  helpPending: {},
  setHelpPending: (map) => set({ helpPending: map }),
  setSelectProjectReq: (path) => set({ selectProjectReq: path }),
  taskReviewReq: null,
  setTaskReviewReq: (req) => set({ taskReviewReq: req }),
  sessionScopeReq: null,
  setSessionScopeReq: (r) => set({ sessionScopeReq: r }),
  taskCards: {},
  loadTaskCards: async (projectRoot) => {
    const cards = await invoke<TaskCardDto[]>("list_task_cards", {
      projectRoot,
    });
    set((s) => ({ taskCards: { ...s.taskCards, [projectRoot]: cards } }));
    return cards;
  },
  createCard: async (projectRoot, name, step, kind) => {
    const card = await invoke<TaskCardDto>("create_task_card", {
      projectRoot,
      name,
      step,
      kind: kind ?? null,
    });
    await get().loadTaskCards(projectRoot);
    return card;
  },
  renameCard: async (projectRoot, taskId, newName) => {
    await invoke("rename_task_card", { projectRoot, taskId, newName });
    await get().loadTaskCards(projectRoot);
  },
  deleteCard: async (projectRoot, taskId) => {
    await invoke("delete_task_card", { projectRoot, taskId });
    await get().loadTaskCards(projectRoot);
    // 后端已清掉会话的 task_id：刷新会话列表让对话页 chip/分组即时消失
    await get().loadSessions(true);
  },
  assignSessionTask: async (agent, sessionId, taskId) => {
    await invoke("assign_session_task", { agent, sessionId, taskId });
    await get().loadSessions(true);
  },
  profileIssues: {},
  setProfileIssue: (id, issue) =>
    set((s) => {
      const next = { ...s.profileIssues };
      if (issue) next[id] = issue;
      else delete next[id];
      return { profileIssues: next };
    }),
  settings: null,
  loadSettings: async () => {
    const s = await invoke<AppSettings>("get_settings");
    const prev = get().settings;
    ensureThemeFollowListener();
    if (prev && sameJsonValue(prev, s)) return;
    applyTheme(s.theme, s.customTheme, themeFollowsSystem(s), s.highContrast === true);
    set({ settings: s });
    void syncThemeWithSystem().catch(() => {});
  },
  updateSettings: async (patch) => {
    const prev = get().settings;
    const touchesTheme =
      patch.theme !== undefined ||
      patch.customTheme !== undefined ||
      patch.highContrast !== undefined ||
      patch.themeFollowSystem !== undefined;
    // 主题相关改动先乐观刷 DOM（不占主线程跑 React，让 WebKit 在首个 VSync 里同帧绘出侧栏与画布），
    // 落盘失败再回滚到旧主题。
    if (touchesTheme && prev && (patch.theme !== undefined || patch.customTheme !== undefined)) {
      const next = { ...prev, ...patch };
      applyTheme(next.theme, next.customTheme, themeFollowsSystem(next), next.highContrast === true);
    }
    let s: AppSettings;
    try {
      s = await invoke<AppSettings>("update_settings", { patch });
    } catch (err) {
      if (touchesTheme && prev) {
        applyTheme(prev.theme, prev.customTheme, themeFollowsSystem(prev), prev.highContrast === true);
      }
      throw err;
    }
    applyTheme(s.theme, s.customTheme, themeFollowsSystem(s), s.highContrast === true);
    set({ settings: s });
    void syncThemeWithSystem().catch(() => {});
  },

  appUpdate: null,
  appUpdateStatus: "idle",
  appUpdateError: null,
  appUpdateCheckedAt: null,
  checkAppUpdate: async () => {
    if (import.meta.env?.DEV) {
      if (isDevPreviewUpdate(get().appUpdate)) return;
      const prev = get().appUpdate;
      if (prev) prev.close().catch(() => {});
      set({
        appUpdate: null,
        appUpdateStatus: "dev",
        appUpdateError: null,
      });
      return;
    }
    const gen = ++appUpdateCheckGen;
    set({ appUpdateStatus: "checking", appUpdateError: null });
    try {
      const next = await check({
        timeout: APP_UPDATE_CHECK_TIMEOUT_MS,
        proxy: updaterProxyUrl(get().settings?.outboundProxy),
      });
      if (gen !== appUpdateCheckGen) {
        next?.close().catch(() => {});
        return;
      }
      const prev = get().appUpdate;
      if (prev && prev !== next) prev.close().catch(() => {});
      set({
        appUpdate: next,
        appUpdateStatus: next ? "available" : "none",
        appUpdateError: null,
        appUpdateCheckedAt: Date.now(),
      });
    } catch (e) {
      if (gen !== appUpdateCheckGen) return;
      const message = summarizeUpdateCheckError(String(e));
      if (get().appUpdate) {
        set({ appUpdateStatus: "available", appUpdateError: message });
        return;
      }
      set({ appUpdateStatus: "error", appUpdateError: message });
    }
  },

  cliUpdateChecks: {},
  setCliUpdateChecks: (items) => {
    const next = Object.fromEntries(items.map((item) => [item.id, item]));
    if (sameJsonValue(get().cliUpdateChecks, next)) return;
    set({ cliUpdateChecks: next });
  },
  patchAgentAfterUpdate: (agentId, versionAfter) => {
    const prev = get();
    const nextAgents = versionAfter
      ? prev.agents.map((a) => (a.id === agentId ? { ...a, version: versionAfter } : a))
      : prev.agents;
    const prevCheck = prev.cliUpdateChecks[agentId];
    const nextChecks = prevCheck
      ? {
          ...prev.cliUpdateChecks,
          [agentId]: {
            ...prevCheck,
            installed: versionAfter ?? prevCheck.installed,
            outdated: false,
          },
        }
      : prev.cliUpdateChecks;
    set({ agents: nextAgents, cliUpdateChecks: nextChecks });
  },
  builtinSkillUpdates: [],
  setBuiltinSkillUpdates: (names) => {
    const next = [...names];
    const prev = get().builtinSkillUpdates;
    if (prev.length === next.length && prev.every((v, i) => v === next[i])) return;
    set({ builtinSkillUpdates: next });
  },
  externalSkillUpdates: [],
  setExternalSkillUpdates: (names) => {
    const next = [...names];
    const prev = get().externalSkillUpdates;
    if (prev.length === next.length && prev.every((v, i) => v === next[i])) return;
    set({ externalSkillUpdates: next });
  },
  refreshToolUpdateBadges: async () => {
    if (toolUpdateCheckInFlight) return;
    toolUpdateCheckInFlight = true;
    try {
      const [builtinRes, cliRes] = await Promise.allSettled([
        invoke<string[]>("check_builtin_skill_updates"),
        invoke<CliUpdateCheckItem[]>("check_agent_updates", { force: false }),
      ]);
      if (builtinRes.status === "fulfilled") {
        get().setBuiltinSkillUpdates(builtinRes.value);
      }
      if (cliRes.status === "fulfilled") {
        get().setCliUpdateChecks(cliRes.value);
      }
    } finally {
      toolUpdateCheckInFlight = false;
    }
  },

  loadAll: async () => {
    try {
      const [profiles, agents, gateways] = await Promise.all([
        invoke<Profile[]>("list_profiles"),
        invoke<DetectResult[]>("detect_agents"),
        invoke<Gateway[]>("list_gateways"),
      ]);
      const prev = get();
      const nextProfiles = keepIfUnchanged(prev.profiles, profiles);
      const nextAgents = keepIfUnchanged(prev.agents, agents);
      const nextGateways = keepIfUnchanged(prev.gateways, gateways);
      if (
        nextProfiles === prev.profiles &&
        nextAgents === prev.agents &&
        nextGateways === prev.gateways &&
        prev.connectionLoadError === null
      ) {
        return;
      }
      set({
        profiles: nextProfiles,
        agents: nextAgents,
        gateways: nextGateways,
        connectionLoadError: null,
      });
    } catch (reason) {
      set({ connectionLoadError: String(reason) });
      throw reason;
    }
  },

  loadSessions: (force = false) => sessionRefresh.load(force),

  hideSessionsWhileDeleting: (keys) => {
    for (const k of keys) deleting.set(k, (deleting.get(k) ?? 0) + 1);
    set({ sessions: withoutDeleting(get().sessions) });
    let undone = false;
    return () => {
      if (undone) return;
      undone = true;
      for (const k of keys) {
        const n = (deleting.get(k) ?? 1) - 1;
        if (n > 0) deleting.set(k, n);
        else deleting.delete(k);
      }
    };
  },

  saveProfile: async (id, input) => {
    if (id) {
      await invoke("update_profile", { id, input });
    } else {
      await invoke("create_profile", { input });
    }
    const profiles = await invoke<Profile[]>("list_profiles");
    set({ profiles });
    invoke("rebuild_tray").catch(() => {});
  },

  removeProfile: async (id) => {
    await invoke("delete_profile", { id });
    const profiles = await invoke<Profile[]>("list_profiles");
    set({ profiles });
    invoke("rebuild_tray").catch(() => {});
  },

  duplicateProfile: async (id) => {
    await invoke("duplicate_profile", { id });
    const profiles = await invoke<Profile[]>("list_profiles");
    set({ profiles });
    invoke("rebuild_tray").catch(() => {});
  },

  loadGateways: async () => {
    // 连接行的状态（测试通过 / 失败、缺密钥、目录过期）由后端按网关现算：网关库里测试、刷新目录后
    // 只拉网关会让连接页状态停在旧值，所以连同连接一起重拉
    const [gateways, profiles] = await Promise.all([
      invoke<Gateway[]>("list_gateways"),
      invoke<Profile[]>("list_profiles"),
    ]);
    set({ gateways: keepIfUnchanged(get().gateways, gateways), profiles: keepIfUnchanged(get().profiles, profiles) });
  },
  saveGateway: async (id, input) => {
    const saved = await invoke<Gateway>("save_gateway", { id, input });
    const [gateways, profiles] = await Promise.all([
      invoke<Gateway[]>("list_gateways"),
      invoke<Profile[]>("list_profiles"),
    ]);
    set({ gateways, profiles });
    invoke("rebuild_tray").catch(() => {});
    return saved;
  },
  removeGateway: async (id) => {
    await invoke("delete_gateway", { id });
    const gateways = await invoke<Gateway[]>("list_gateways");
    set({ gateways });
    invoke("rebuild_tray").catch(() => {});
  },
  bindGateway: async (input) => {
    const bound = await invoke<Profile>("bind_gateway", { input });
    const [gateways, profiles] = await Promise.all([
      invoke<Gateway[]>("list_gateways"),
      invoke<Profile[]>("list_profiles"),
    ]);
    set({ gateways, profiles });
    invoke("rebuild_tray").catch(() => {});
    return bound;
  },
  };
});

const NO_HIDDEN_PROFILES: string[] = [];
/** zustand 5 的选择器结果按引用比较：`?? []` 每次给新数组，hiddenProfiles 为 null 时组件
 *  一挂载就无限重渲染（Maximum update depth exceeded，2026-10-19 Windows 实证：项目页起不来）。
 *  缺省必须回落到同一个常量——选择器里一律不写 `?? []` / `?? {}`（tests/store-selector-lint 钉住） */
export const selectHiddenProfiles = (s: AppState): string[] =>
  s.settings?.hiddenProfiles ?? NO_HIDDEN_PROFILES;

const EMPTY_OFFICIAL_ALIASES: OfficialAliasTable = {};
let officialAliasesCache: OfficialAliasTable | null = null;
let officialAliasesInflight: Promise<OfficialAliasTable> | null = null;

/** 读取已缓存的官方模型别名表（冷启动前为空表；放 store 避免纯逻辑与菜单 SVG 图标耦合） */
export function cachedOfficialAliases(): OfficialAliasTable {
  return officialAliasesCache ?? EMPTY_OFFICIAL_ALIASES;
}

/** 拉取并缓存官方模型别名表（本地 JSON 读取，并发去重） */
export function loadOfficialAliases(): Promise<OfficialAliasTable> {
  if (officialAliasesCache) return Promise.resolve(officialAliasesCache);
  if (!officialAliasesInflight) {
    officialAliasesInflight = invoke<OfficialAliasTable>("official_model_aliases")
      .then((t) => {
        officialAliasesCache = t ?? EMPTY_OFFICIAL_ALIASES;
        return officialAliasesCache;
      })
      .catch(() => EMPTY_OFFICIAL_ALIASES)
      .finally(() => {
        officialAliasesInflight = null;
      });
  }
  return officialAliasesInflight;
}
