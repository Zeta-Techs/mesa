import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { REPO_URL } from "./help-links";
import {
  Activity,
  BookOpen,
  BookText,
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleArrowUp,
  CircleHelp,
  Compass,
  ExternalLink,
  Info,
  ListTree,
  LoaderCircle,
  Megaphone,
  PanelLeft,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { safeListen } from "./safe-listen";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";
import { onAction, registerActionTypes } from "@tauri-apps/plugin-notification";
import { sendSystemNotification } from "./system-notification";
import { LIT_WATCH_SLOT } from "./skill-slots.ts";
import ErrorBoundary from "./components/ErrorBoundary";
import { openProjectMain, openQuickChat } from "./quick-chat-launch";
import {
  LAST_PLACE_KEY,
  LAST_PROJECT_KEY,
  parseLastPlace,
  projectOfCwd,
  resolveStartAction,
  serializeLastPlace,
} from "./start-page";
import { useInboxDecisionQueue } from "./use-inbox-queue";
import { useAppInbox } from "./components/useAppInbox";
import { parseRecoverableTerminalState, TERMINAL_TABS_STORAGE_KEY } from "./terminal-tab-persistence";
import { nextUnread, sameKeys } from "./chat-unread";
import {
  canGoBack,
  canGoForward,
  createNavHistory,
  navHistoryShortcutDirection,
  pushNavHistory,
  stepNavHistory,
  type NavLocation,
} from "./nav-history";
import {
  clampRailWidth,
  parseRailWidth,
  RAIL_AUTO_COLLAPSE_WIDTH,
  RAIL_DEFAULT_REM,
  RAIL_WIDTH_KEY,
  resolveEffectiveRailCollapsed,
} from "./rail-width";
import ProjectAssistantHost from "./components/ProjectAssistantHost";
import ProjectFilePaneHost from "./components/ProjectFilePaneHost";
import ConsultHost from "./components/ConsultHost";
import ProjectSettingsHost from "./components/ProjectSettingsHost";
import { toggleProjectAssistant } from "./assistant-actions";
import { navigateToProjectDestination } from "./project-route";
import type { HelpDialogKind } from "./components/HelpDialogs";
import TopNavCapsule from "./components/TopNavCapsule";
import TopbarQuickActions from "./components/TopbarQuickActions";
import RailQuotaStrip, { useRailQuotaItems } from "./components/RailQuotaStrip";
import { ConfirmDialogHost, confirmDialog, confirmDialogOpen } from "./components/ConfirmDialog";
import { formatQuitDialogPlan, type QuitHostJobSummaryDto } from "./host-jobs";
import { SystemPermissionDialogHost, systemPermissionDialogOpen } from "./components/SystemPermissionDialog";
import { DoctorDialogHost } from "./components/DoctorDialog";
import { markCoachTipSeen } from "./coach-tips";
import { HoverTip, useHoverTip } from "./components/HoverTip";
import { LoadingRows, TitlebarPageContext } from "./components/PageFrame";
import InboxPopover, {
  dismissDevInboxPreviewItems,
  isDevInboxPreviewItem,
  toggleDevInboxPreview,
  useDevInboxPreview,
} from "./components/InboxPopover";
import "./App.css";
import { useAppStore, runInboxAction, visibleInboxItems } from "./store";
import { useScreenCaptureStore, type ScreenCaptureDto } from "./screen-capture";
import {
  APP_UPDATE_FOCUS_RECHECK_MS,
  APP_UPDATE_RECHECK_INTERVAL_MS,
  APP_UPDATE_RECHECK_TICK_MS,
  appUpdateRailLabel,
  appUpdateRailTooltip,
  shouldRecheckAppUpdate,
} from "./app-update";
import {
  getAppUpdateInstallError,
  isAppUpdateInstallInFlight,
  startAppUpdateInstall,
  useAppUpdateInstall,
} from "./app-update-install";
import UpdateProgressBar from "./components/UpdateProgressBar";
import { useRouteWatch } from "./route-watch";
import { bulkReadableItems, groupInbox, inboxHighestUrgency } from "./inbox";
import {
  RUN_ANNOUNCE_LINGER_MS,
  announceLabel,
  mergeAnnouncements,
  runFinished,
  type RunAnnouncement,
} from "./run-announce";
import type { RunOverviewInput } from "./run-overview";
import {
  catchupNotify,
  runDoneNotifyBody,
  runDoneNotifyTitle,
  shouldNotifyRunDone,
} from "./schedule-tasks";
import {
  AGENTS,
  type SchedulerRunDonePayload,
  type SchedulerRunStartedPayload,
} from "./types";
import {
  collectOutdatedCliUpdates,
  railToolUpdateSummary,
} from "./agent-update-ui";
import {
  eventMatchesCombo,
  comboLabel,
  DEFAULT_FOCUS_RAIL_HOTKEY,
  DEFAULT_NEW_CHAT_HOTKEY,
  DEFAULT_NEW_PROJECT_HOTKEY,
  DEFAULT_RAIL_SEARCH_HOTKEY,
  DEFAULT_ASSISTANT_HOTKEY,
  globalHotkeyAllowed,
  PAGE_HOTKEY_DEFS,
  IS_MAC,
  IS_WINDOWS,
} from "./hotkeys";
import { NAV_ICONS } from "./navigation-icons";
import { RAIL_TOOL_ITEMS } from "./navigation";
import { Modal } from "./components/Modal";
import { isLightTheme } from "./themes";
import ProjectTree, { TitlebarProjectChip } from "./components/ProjectTree";
import { openNewProject } from "./project-add";
import { RunActivityButton, useSleepGuardSync } from "./components/RunActivity";
import { shellContextPlacement, shellMode } from "./shell-context";
import RunCaret from "./components/RunCaret";
import { RailPeek, useRailPeekTrigger } from "./components/RailPeek";
import { useExitRender } from "./exit-animation";
import { normalizeNavCapsuleDelay, resolveStartupNavMode } from "./nav-capsule";
import { chromeOpacityScale } from "./chrome-opacity";
import {
  chatStyleVars,
  normalizeChatAccent,
  normalizeChatScrollbar,
} from "./chat-style";
import { macOverlayPadClass, useMacFullscreenState } from "./mac-titlebar";
import ToastHost from "./components/ToastHost";
import {
  OnboardingHost,
  OnboardingRing,
  openOnboardingGuide,
  useOnboardingRail,
} from "./components/OnboardingGuide";
import WindowControls from "./components/WindowControls";
import { usePromptStore } from "./prompt-store";
import { usePhoneDropEvents, usePhoneDropStore } from "./phone-drop-store";
import { phonePendingCount } from "./phone-drop";
import { toast } from "./toast";
import { normalizeUiZoom, stepUiZoom, uiZoomKeyDirection, UI_ZOOM_DEFAULT } from "./ui-zoom";
import { isCancellationRejection } from "./diagnostics";
import { browserIdleScheduler, preloadInIdle } from "./idle-preload";
import { FEEDBACK_PREFILL_EVENT, type FeedbackPrefill } from "./feedback";

// 页面懒加载：首屏只拉当前页 chunk，其余页首次访问时才加载
function openProject(path: string) {
  void openProjectMain(path);
}

const ProfilesPage = lazy(() => import("./pages/ProfilesPage"));
const McpPage = lazy(() => import("./pages/McpPage"));
const SessionsPage = lazy(() => import("./pages/SessionsPage"));
const SettingsPage = lazy(() => import("./pages/SettingsPage"));
const SkillsPage = lazy(() => import("./pages/SkillsPage"));
const StatsPage = lazy(() => import("./pages/StatsPage"));
const TerminalPage = lazy(() => import("./pages/TerminalPage"));
const WorkspacesPage = lazy(() => import("./pages/WorkspacesPage"));
const ExpertTeamsPage = lazy(() => import("./pages/ExpertTeamsPage"));
const ConsultPage = lazy(() => import("./pages/ConsultPage"));
// 非首屏必见的二级重型弹窗与抽屉：首次触发时才按需拉取 chunk，触发后保持挂载以完整保留关闭过渡动画
const CommandPalette = lazy(() => import("./components/CommandPalette"));
const WorkbenchApprovalPanel = lazy(() => import("./components/WorkbenchApprovalPanel"));
const PhoneDropDialog = lazy(() => import("./components/PhoneDropDialog"));
const HelpRequestDialog = lazy(() => import("./components/HelpRequestDialog"));
const PromptManager = lazy(() => import("./components/PromptManager"));
const FeedbackModal = lazy(() => import("./components/FeedbackModal"));
const AskAiModal = lazy(() => import("./components/AskAiModal"));
const HelpAboutDialog = lazy(() =>
  import("./components/HelpDialogs").then((m) => ({ default: m.HelpAboutDialog })),
);
const HelpDiagnosticsDialog = lazy(() =>
  import("./components/HelpDialogs").then((m) => ({ default: m.HelpDiagnosticsDialog })),
);
const HelpUpdateDialog = lazy(() =>
  import("./components/HelpDialogs").then((m) => ({ default: m.HelpUpdateDialog })),
);

function useEverTrue(active: boolean): boolean {
  const [ever, setEver] = useState(active);
  useEffect(() => {
    if (active) setEver(true);
  }, [active]);
  return ever || active;
}
/** 聊天层那一格的两页：互切不放切页入场 */
const CHAT_PANE_PAGES: ReadonlySet<string> = new Set(["terminal", "consult"]);
// 启动后空闲时依次先载进来的大块（idle-preload.ts）：运行页、项目页最常去，文件预览编辑器（monaco）与 PDF 阅读第一次打开最慢
const IDLE_PRELOADS = [
  () => import("./pages/TerminalPage"),
  () => import("./pages/WorkspacesPage"),
  () => import("./components/FilePreviewEditor"),
  () => import("./components/PdfContinuousView"),
];

function PageLoading() {
  return (
    <div className="mx-auto w-full max-w-3xl px-8 py-10">
      <LoadingRows />
    </div>
  );
}


/** 侧栏收起态的应用内 tooltip：展开态已有文字，不再重复弹提示。 */
function RailTooltip({
  label,
  collapsed,
  up = false,
  children,
}: {
  label: string;
  collapsed: boolean;
  /** 非收起态下仍希望悬停提示向上弹出时使用（底部贴边控件） */
  up?: boolean;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const on = collapsed || up;
  const { tip, show, hide } = useHoverTip(ref, up && !collapsed, collapsed);
  return (
    <span
      ref={ref}
      className="block"
      onMouseEnter={on ? show : undefined}
      onMouseLeave={on ? hide : undefined}
      onFocus={on ? show : undefined}
      onBlur={on ? hide : undefined}
    >
      {children}
      {on && (
        <HoverTip tip={tip} text={label} side={collapsed} up={up && !collapsed} />
      )}
    </span>
  );
}

/** 路径末段作项目名（通知标题用；与 WorkspacesPage pathBaseName 同口径） */
function baseName(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** 定时雷达运行完成的系统通知（权限申请与提示音在 system-notification.ts）。
 *  遵守「长任务 OS 通知」设置开关（notificationsEnabled），不新增设置项。 */
function fireScheduleNotification(
  title: string,
  body: string,
  extra: Record<string, unknown>,
) {
  return sendSystemNotification({ title, body, actionTypeId: "ccode.schedule", extra });
}

/** 收货反馈横幅（2026-09-17 审计）：收货成功/失败/需注意的应用内通道——OS 通知
 *  权限被拒（macOS 一次拒绝永久静默）时不再全静默；「文件名没对上号的兜底关联」
 *  「下载晚了错过 90 秒窗」在这里给出补救入口 */
type RelayToast = {
  id: number;
  kind: "ok" | "err" | "attention";
  text: string;
  detail?: string;
  /** attention 专属：一键把留在下载夹的文件收进项目（attach_paper_pdf 复制语义） */
  collect?: { projectRoot: string; path: string; title: string };
  /** 开了多篇对不上号：列出候选让人点 */
  choices?: { projectRoot: string; path: string; title: string }[];
};

function RelayToasts(props: {
  toasts: RelayToast[];
  onDismiss: (id: number) => void;
  onCollect: (t: RelayToast) => void;
}) {
  const [raised, setRaised] = useState<number | null>(null);
  if (!props.toasts.length) return null;
  const ordered =
    raised == null
      ? props.toasts
      : [
          ...props.toasts.filter((t) => t.id === raised),
          ...props.toasts.filter((t) => t.id !== raised),
        ];
  return (
    <div className="pointer-events-none fixed bottom-16 right-4 z-50 flex w-80 flex-col gap-1.5">
      {ordered.map((t) => {
        const actionable = Boolean(
          t.collect || (t.choices && t.choices.length > 0),
        );
        const open = actionable || raised === t.id;
        return (
          <div
            key={t.id}
            className={`ccode-float-surface ccode-composer-popover pointer-events-auto px-3.5 py-2.5 text-xs leading-5 ${
              t.kind === "err"
                ? "border-err-text/45 text-err-text"
                : t.kind === "attention"
                  ? "border-cta-bd/60 text-l2"
                  : "text-l2"
            }`}
            onMouseEnter={() => setRaised(t.id)}
            onMouseLeave={() => setRaised((cur) => (cur === t.id ? null : cur))}
          >
            <div className="flex items-start gap-2">
              <span
                className={`min-w-0 flex-1 ${open ? "whitespace-pre-wrap" : "truncate"}`}
              >
                {t.text}
                {open && t.detail ? (
                  <span className="mt-0.5 block text-micro leading-4 text-l4">{t.detail}</span>
                ) : null}
              </span>
              <button
                type="button"
                className="flex size-5 shrink-0 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1"
                aria-label="关闭"
                onClick={() => props.onDismiss(t.id)}
              >
                ×
              </button>
            </div>
            {open && t.choices && t.choices.length > 0 ? (
              <div className="mt-2 flex flex-col gap-1">
                {t.choices.map((c, i) => (
                  <button
                    key={`${c.title}-${i}`}
                    type="button"
                    className="rounded-md border border-cta-bd bg-cta px-2.5 py-1 text-left text-micro font-medium text-cta-text transition-opacity hover:brightness-110"
                    onClick={() => props.onCollect({ ...t, collect: c })}
                  >
                    收进「{c.title.slice(0, 28)}」
                  </button>
                ))}
              </div>
            ) : open && t.collect ? (
              <button
                type="button"
                className="mt-2 rounded-md border border-cta-bd bg-cta px-2.5 py-1 text-micro font-medium text-cta-text transition-opacity hover:brightness-110"
                onClick={() => props.onCollect(t)}
              >
                收进「{t.collect.title.slice(0, 24)}」
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/** 页切顺序/逐页绑定/默认值的单一出处在 hotkeys.ts PAGE_HOTKEY_DEFS（与展开的侧栏顺序一致，不含「运行」） */

/** 仓库对外地址：帮助菜单外链（文档 / 安全报告）都挂在这里，转 org 时同步 */

/** 顶栏帮助菜单清单：外链（文档/安全报告，带 ↗ 标记）与应用内弹窗（反馈表单、诊断、
 *  检查更新、关于）分组混排。
 *  入口选型口径：只放「新用户第一次卡住时会找的东西」——文档、反馈、诊断、更新、关于；
 *  能装进弹窗的就地弹窗，弹窗里留去设置完整页的出口。 */
const HELP_MENU: {
  label: string;
  items: {
    icon: typeof BookOpen;
    text: string;
    url?: string;
    /** 应用内反馈表单（FeedbackModal）——不落外链也不跳设置分区 */
    feedback?: boolean;
    /** 应用内弹窗（HelpDialogs）：诊断与日志 / 检查更新 / 关于 */
    dialog?: HelpDialogKind;
    /** 上手引导全屏向导（OnboardingWizard；收起过的会重新打开） */
    guide?: boolean;
  }[];
}[] = [
  {
    label: "使用",
    items: [
      { icon: Compass, text: "上手引导", guide: true },
      {
        icon: BookOpen,
        text: "使用教程",
        url: `${REPO_URL}/blob/main/docs/guide/tutorial.md`,
      },
      {
        icon: BookText,
        text: "产品说明书",
        url: `${REPO_URL}/blob/main/docs/guide/user-guide.md`,
      },
    ],
  },
  {
    label: "支持",
    items: [
      { icon: Megaphone, text: "发送反馈", feedback: true },
      { icon: ShieldAlert, text: "报告安全问题", url: `${REPO_URL}/security` },
      { icon: Activity, text: "诊断与日志", dialog: "diag" },
    ],
  },
  {
    label: "应用",
    items: [
      { icon: RefreshCw, text: "检查更新", dialog: "update" },
      { icon: Info, text: "关于 Mesa", dialog: "about" },
    ],
  },
];

/** 「搜索对话和项目」（标题栏放大镜 / 快捷键）：弹层挂在项目树里。侧栏收成图标或隐藏、探出层也没开时树不在，
 *  挂一棵看不见的树托住弹层（不把整栏一起探出来，2026-10-30 用户）；请求留在 store 里，树挂上自己领（一次点击就开） */
function openRailSearch(railCollapsed?: boolean) {
  const st = useAppStore.getState();
  const isCollapsed = railCollapsed ?? st.navCollapsed;
  if ((st.chromeHidden || isCollapsed) && !st.railPeekOpen) st.setRailSearchHost(true);
  st.requestRailSearch();
}

/** 菜单项键盘上下循环聚焦（帮助菜单与左下角 Mesa 弹出菜单共用） */
function handleMenuArrowKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
  if (
    e.key !== "ArrowDown" &&
    e.key !== "ArrowUp" &&
    e.key !== "Home" &&
    e.key !== "End"
  ) {
    return;
  }
  e.preventDefault();
  const items = Array.from(
    e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  );
  if (!items.length) return;
  const idx = items.indexOf(document.activeElement as HTMLElement);
  const next =
    e.key === "Home"
      ? items[0]
      : e.key === "End"
        ? items[items.length - 1]
        : e.key === "ArrowDown"
          ? items[(idx + 1 + items.length) % items.length]
          : items[(idx - 1 + items.length) % items.length];
  next.focus();
}

/** 侧栏完全隐藏（灵动岛模式）时顶栏右侧的更新胶囊 + 帮助下拉菜单；独立组件订阅下载进度，避免 100ms 刷屏重绘整棵 App */
function TopbarHelpControl({
  open,
  rootRef,
  onToggle,
  onClose,
  onOpenFeedback,
  onOpenHelpDialog,
  onOpenHelpUrl,
}: {
  open: boolean;
  rootRef: React.RefObject<HTMLDivElement | null>;
  onToggle: () => void;
  onClose: () => void;
  onOpenFeedback: () => void;
  onOpenHelpDialog: (kind: HelpDialogKind) => void;
  onOpenHelpUrl: (url: string) => void;
}) {
  const appUpdateVersion = useAppStore((s) => s.appUpdate?.version ?? null);
  const { installing, phase: installPhase, progress: installProgress } = useAppUpdateInstall();
  const updateShort = appUpdateVersion
    ? appUpdateRailLabel(
        installing ? installPhase : null,
        installProgress?.downloaded ?? 0,
        installProgress?.total ?? null,
      )
    : null;
  const updateTip = appUpdateVersion
    ? appUpdateRailTooltip(
        appUpdateVersion,
        installing ? installPhase : null,
        installProgress?.downloaded ?? 0,
        installProgress?.total ?? null,
      )
    : null;

  return (
    <div className="relative flex items-center gap-1" ref={rootRef}>
      {appUpdateVersion && updateShort && (
        <button
          type="button"
          onClick={() => {
            onClose();
            if (installing) {
              onOpenHelpDialog("update");
              return;
            }
            void startAppUpdateInstall().then(() => {
              if (getAppUpdateInstallError()) onOpenHelpDialog("update");
            });
          }}
          title={
            installing
              ? (updateTip ?? `正在更新 Mesa v${appUpdateVersion}`)
              : `点击立即下载并安装 Mesa v${appUpdateVersion}`
          }
          aria-label={
            installing
              ? (updateTip ?? `正在更新 Mesa v${appUpdateVersion}`)
              : `立即更新到 Mesa v${appUpdateVersion}`
          }
          className={`flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-micro font-medium tabular-nums transition-opacity hover:opacity-90 ${
            installing
              ? "bg-cta-pill text-cta-pill-text"
              : "bg-ok text-ok-text"
          }`}
        >
          {installing ? (
            <LoaderCircle
              size={12}
              strokeWidth={2}
              aria-hidden="true"
              className="animate-spin motion-reduce:animate-none"
            />
          ) : (
            <CircleArrowUp size={12} strokeWidth={1.8} aria-hidden="true" />
          )}
          <span>{installing ? updateShort : `更新 v${appUpdateVersion}`}</span>
        </button>
      )}
      <button
        type="button"
        onClick={onToggle}
        title={updateTip ? `帮助（${updateTip}）` : "帮助"}
        aria-label="帮助"
        aria-expanded={open}
        aria-haspopup="menu"
        className={`relative flex size-7 shrink-0 items-center justify-center rounded-md transition-colors ${
          open ? "bg-hover text-l1" : "text-l2 hover:bg-hover hover:text-l1"
        }`}
      >
        <CircleHelp size={15} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
        {appUpdateVersion && (
          <span
            className={`absolute right-1 top-1 size-1.5 rounded-full ${
              installing ? "bg-cta animate-pulse motion-reduce:animate-none" : "bg-ok-text"
            }`}
            aria-hidden="true"
          />
        )}
      </button>
      {open && (
        <div
          role="menu"
          aria-label="帮助菜单"
          onKeyDown={handleMenuArrowKeyDown}
          className="ccode-float-surface ccode-composer-popover absolute right-0 top-full z-40 mt-1.5 w-64 p-1.5"
        >
          {HELP_MENU.map((group, gIdx) => (
            <div key={group.label}>
              {gIdx > 0 && <div className="mx-1.5 my-1 h-px bg-hairline/75" />}
              <div className="px-2.5 pb-0.5 pt-1 text-micro text-l4">{group.label}</div>
              <div className="space-y-0.5">
                {group.items.map((item) => (
                  <button
                    key={item.text}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      if (item.feedback) {
                        onClose();
                        onOpenFeedback();
                      } else if (item.guide) {
                        onClose();
                        openOnboardingGuide();
                      } else if (item.url) {
                        onOpenHelpUrl(item.url);
                      } else if (item.dialog) {
                        onClose();
                        onOpenHelpDialog(item.dialog);
                      }
                    }}
                    className="flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-xs text-l2 outline-none transition-colors hover:bg-hover hover:text-l1 focus-visible:bg-hover"
                  >
                    <item.icon
                      size={13}
                      strokeWidth={1.6}
                      className="shrink-0 text-l3"
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate">{item.text}</span>
                    {item.url && (
                      <ExternalLink
                        size={11}
                        strokeWidth={1.6}
                        className="shrink-0 text-l4"
                        aria-hidden="true"
                      />
                    )}
                    {item.dialog === "update" && appUpdateVersion && updateShort && (
                      <span
                        className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px font-mono text-micro tabular-nums ${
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
                          <span className="size-1.5 rounded-full bg-ok-text" aria-hidden="true" />
                        )}
                        {installing ? updateShort : `v${appUpdateVersion}`}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** 侧栏左下角单入口 + 向上弹出菜单（图 1 风格）：收拢连接/技能/MCP/用量、悬浮设置大窗、实时更新进度与帮助反馈；
 *  独立组件订阅下载进度，避免更新下载每 100ms 刷新时带动整棵 App 重绘 */
function RailLauncher({
  collapsed,
  compact = false,
  page,
  appVersion,
  open,
  view,
  rootRef,
  onToggle,
  onClose,
  onSetView,
  onNavigate,
  onOpenSettings,
  onOpenFeedback,
  onOpenHelpDialog,
  onOpenHelpUrl,
}: {
  collapsed: boolean;
  /** 侧栏展开且右侧有额度圆环时并排为单行：左侧横排「⚙ 设置」+ 右侧各家用量圆环 */
  compact?: boolean;
  page: string;
  appVersion: string | null;
  open: boolean;
  view: "root" | "help";
  rootRef: React.RefObject<HTMLDivElement | null>;
  onToggle: () => void;
  onClose: () => void;
  onSetView: (view: "root" | "help") => void;
  onNavigate: (id: string) => void;
  onOpenSettings: () => void;
  onOpenFeedback: () => void;
  onOpenHelpDialog: (kind: HelpDialogKind) => void;
  onOpenHelpUrl: (url: string) => void;
}) {
  const settings = useAppStore((s) => s.settings);
  const agents = useAppStore((s) => s.agents);
  const cliUpdateChecks = useAppStore((s) => s.cliUpdateChecks);
  const builtinSkillUpdates = useAppStore((s) => s.builtinSkillUpdates);
  const externalSkillUpdates = useAppStore((s) => s.externalSkillUpdates);
  const appUpdateVersion = useAppStore((s) => s.appUpdate?.version ?? null);
  const { installing, phase: installPhase, progress: installProgress } = useAppUpdateInstall();

  const cliOutdated = collectOutdatedCliUpdates(cliUpdateChecks, agents, AGENTS);
  const toolSummary = railToolUpdateSummary({
    cliUpdates: cliOutdated,
    builtinSkillUpdates,
    externalSkillUpdates,
  });

  const resourceItems = RAIL_TOOL_ITEMS;
  const lastToolLibraryPageRef = useRef<"skills" | "mcp">("skills");
  if (page === "skills" || page === "mcp") {
    lastToolLibraryPageRef.current = page;
  }
  const matchesToolItem = (n: (typeof resourceItems)[number]): boolean =>
    n.matchPages ? n.matchPages.includes(page) : n.id === page;
  const activeToolItem = resourceItems.find(matchesToolItem) ?? null;
  const shortcutFor = (id: string): string => {
    if (settings?.hotkeyPageSwitch === false) return "";
    const def = PAGE_HOTKEY_DEFS.find((p) => p.id === id);
    const combo = settings?.hotkeyPages?.[id] ?? def?.combo ?? "";
    return combo ? comboLabel(combo) : "";
  };
  const settingsCombo = comboLabel("mod+,");
  const updateShort = appUpdateVersion
    ? appUpdateRailLabel(
        installing ? installPhase : null,
        installProgress?.downloaded ?? 0,
        installProgress?.total ?? null,
      )
    : null;
  const updateTip = appUpdateVersion
    ? appUpdateRailTooltip(
        appUpdateVersion,
        installing ? installPhase : null,
        installProgress?.downloaded ?? 0,
        installProgress?.total ?? null,
      )
    : null;
  const launcherTip =
    updateTip ??
    (toolSummary.launcherSummary
      ? `设置与工具 · ${toolSummary.launcherSummary}`
      : activeToolItem
        ? `设置与工具 · ${activeToolItem.label}`
        : "设置与工具");

  return (
    <div
      ref={rootRef}
      data-rail-bar
      className="relative shrink-0"
    >
      {collapsed ? (
        <RailTooltip
          label={launcherTip}
          collapsed
        >
          <button
            type="button"
            data-rail-launcher
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={launcherTip}
            onClick={onToggle}
            className={`relative mx-auto flex size-9 items-center justify-center rounded-lg transition-colors ${
              open || activeToolItem
                ? "ccode-popover-row-active text-l1"
                : "text-l2 hover:bg-hover hover:text-l1"
            }`}
          >
            <NAV_ICONS.settings
              size={16}
              strokeWidth={1.6}
              aria-hidden="true"
              className={open || activeToolItem ? "text-l1" : ""}
            />
            {(appUpdateVersion || toolSummary.hasAny) && (
              <span
                aria-hidden="true"
                className={`absolute right-1.5 top-1.5 size-2 rounded-full border border-rail ${
                  appUpdateVersion
                    ? installing
                      ? "bg-cta animate-pulse motion-reduce:animate-none"
                      : "bg-ok-text"
                    : "bg-cta-pill-text"
                }`}
              />
            )}
          </button>
        </RailTooltip>
      ) : compact ? (
        <button
          type="button"
          data-rail-launcher
          data-rail-launcher-compact="1"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={launcherTip}
          title={launcherTip}
          onClick={onToggle}
          className={`group/gear flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-cta ${
            open || activeToolItem
              ? "ccode-popover-row-active text-l1"
              : "text-l2 hover:bg-hover hover:text-l1"
          }`}
        >
          <span className="relative flex shrink-0 items-center justify-center">
            <NAV_ICONS.settings
              size={15}
              strokeWidth={1.6}
              aria-hidden="true"
              className={open || activeToolItem ? "text-l1" : "text-l2 group-hover/gear:text-l1"}
            />
            {(appUpdateVersion || toolSummary.hasAny) && (
              <span
                aria-hidden="true"
                data-rail-update-dot
                className={`absolute -right-0.5 -top-0.5 size-1.5 rounded-full ${
                  appUpdateVersion
                    ? installing
                      ? "bg-cta animate-pulse motion-reduce:animate-none"
                      : "bg-ok-text"
                    : "bg-cta-pill-text"
                }`}
              />
            )}
          </span>
          <span
            className={`truncate font-medium leading-none ${
              appUpdateVersion
                ? installing
                  ? "text-cta-pill-text"
                  : "text-ok-text"
                : open || activeToolItem
                  ? "text-l1"
                  : "text-l2 group-hover/gear:text-l1"
            }`}
          >
            {appUpdateVersion ? (installing ? "更新中" : "有新版") : "设置"}
          </span>
        </button>
      ) : (
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-rail-launcher
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={launcherTip}
            title={toolSummary.launcherSummary ? launcherTip : undefined}
            onClick={onToggle}
            className={`flex h-9 min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 text-left transition-colors ${
              open || activeToolItem
                ? "ccode-popover-row-active text-l1"
                : "text-l1 hover:bg-hover"
            }`}
          >
            <NAV_ICONS.settings
              size={15}
              strokeWidth={1.6}
              aria-hidden="true"
              className={`shrink-0 ${open || activeToolItem ? "text-l1" : "text-l2"}`}
            />
            <span className="flex min-w-0 flex-1 items-baseline gap-1.5 truncate">
              <span className="text-sm font-medium text-l1">设置与工具</span>
              {!appUpdateVersion && activeToolItem && (
                <span className="truncate text-micro text-l4">
                  {activeToolItem.label}
                </span>
              )}
            </span>
            {!appUpdateVersion && toolSummary.hasAny && (
              <span
                aria-hidden="true"
                data-rail-update-dot
                className="size-1.5 shrink-0 rounded-full bg-cta-pill-text"
              />
            )}
            <ChevronUp
              size={13}
              strokeWidth={1.6}
              aria-hidden="true"
              className={`shrink-0 text-l4 transition-transform duration-150 ${
                open ? "rotate-180 text-l2" : ""
              }`}
            />
          </button>
          {appUpdateVersion && updateShort && (
            <button
              type="button"
              data-rail-update-pill
              onClick={() => {
                onClose();
                if (installing) {
                  onOpenHelpDialog("update");
                  return;
                }
                void startAppUpdateInstall().then(() => {
                  if (getAppUpdateInstallError()) onOpenHelpDialog("update");
                });
              }}
              title={
                installing
                  ? `${updateTip ?? `正在更新 Mesa v${appUpdateVersion}`}（点击查看详情）`
                  : `点击立即下载并安装 Mesa v${appUpdateVersion}`
              }
              aria-label={
                installing
                  ? (updateTip ?? `正在更新 Mesa v${appUpdateVersion}`)
                  : `立即更新到 Mesa v${appUpdateVersion}`
              }
              className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2 text-micro font-medium tabular-nums transition-all hover:brightness-110 ${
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
              {updateShort}
            </button>
          )}
        </div>
      )}

      {open && (
        <div
          role="menu"
          aria-label={view === "help" ? "帮助菜单" : "Mesa 工具与设置"}
          onKeyDown={handleMenuArrowKeyDown}
          className={`ccode-float-surface ccode-composer-popover absolute z-50 p-1.5 text-sm ${
            collapsed
              ? "bottom-0 left-full ml-3 w-60"
              : compact
                ? "bottom-full left-0 mb-2 w-[14.5rem]"
                : "bottom-full left-0 right-0 mb-2 min-w-[14.5rem]"
          }`}
        >
          {view === "root" ? (
            <>
              <div className="flex items-center justify-between gap-2 px-2.5 pb-1.5 pt-1 text-micro text-l4">
                <span className="truncate font-mono tabular-nums">
                  Mesa{appVersion ? ` · v${appVersion}` : ""}
                </span>
              </div>
              {appUpdateVersion && updateShort && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onClose();
                      onOpenHelpDialog("update");
                    }}
                    className={`flex w-full flex-col gap-1.5 rounded-md px-2.5 py-2 text-left outline-none transition-colors ${
                      installing
                        ? "bg-cta-pill/70 text-l1 hover:bg-cta-pill focus-visible:bg-cta-pill"
                        : "bg-ok text-l1 hover:brightness-105 focus-visible:brightness-105"
                    }`}
                  >
                    <span className="flex w-full items-center gap-2 text-xs font-medium">
                      {installing ? (
                        <LoaderCircle
                          size={14}
                          strokeWidth={2}
                          aria-hidden="true"
                          className="shrink-0 animate-spin text-cta motion-reduce:animate-none"
                        />
                      ) : (
                        <CircleArrowUp
                          size={14}
                          strokeWidth={1.8}
                          aria-hidden="true"
                          className="shrink-0 text-ok-text"
                        />
                      )}
                      <span className="min-w-0 flex-1 truncate">
                        {installing
                          ? `正在更新到 v${appUpdateVersion}`
                          : `发现新版本 v${appUpdateVersion}`}
                      </span>
                      <span
                        className={`shrink-0 font-mono text-micro tabular-nums ${
                          installing ? "text-cta-pill-text" : "text-ok-text"
                        }`}
                      >
                        {installing ? updateShort : "去更新"}
                      </span>
                    </span>
                    {installing && installPhase && (
                      <UpdateProgressBar
                        downloaded={installProgress?.downloaded ?? 0}
                        total={installProgress?.total ?? null}
                        done={installPhase !== "downloading"}
                      />
                    )}
                  </button>
                  <div className="mx-1.5 my-1.5 h-px bg-hairline/80" />
                </>
              )}
              <div className="space-y-0.5">
                {resourceItems.map((n) => {
                  const active = matchesToolItem(n);
                  const shortcut = shortcutFor(n.id);
                  const toolBadge =
                    n.id === "profiles"
                      ? toolSummary.profiles
                      : n.id === "skills"
                        ? toolSummary.skills
                        : null;
                  return (
                    <button
                      key={n.id}
                      type="button"
                      role="menuitem"
                      title={toolBadge?.title}
                      onClick={() => {
                        onClose();
                        onNavigate(n.matchPages ? lastToolLibraryPageRef.current : n.id);
                      }}
                      className={`flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-sm outline-none transition-colors ${
                        active
                          ? "ccode-popover-row-active font-medium text-l1"
                          : "text-l2 hover:bg-hover hover:text-l1 focus-visible:bg-hover"
                      }`}
                    >
                      <n.Icon
                        size={15}
                        strokeWidth={1.6}
                        aria-hidden="true"
                        className={`shrink-0 ${active ? "text-l1" : "text-l3"}`}
                      />
                      <span className="min-w-0 flex-1 truncate">{n.label}</span>
                      {toolBadge && (
                        <span className="shrink-0 rounded-full bg-cta-pill/65 px-1.5 py-0.5 text-micro font-medium tabular-nums text-cta-pill-text">
                          {toolBadge.label}
                        </span>
                      )}
                      {active ? (
                        <Check
                          size={14}
                          strokeWidth={2.2}
                          aria-hidden="true"
                          className="shrink-0 text-l2"
                        />
                      ) : (
                        shortcut && (
                          <span className="shrink-0 font-mono text-micro text-l4">
                            {shortcut}
                          </span>
                        )
                      )}
                    </button>
                  );
                })}
              </div>
              <div className="mx-1.5 my-1.5 h-px bg-hairline/80" />
              <div className="space-y-0.5">
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onClose();
                    onOpenSettings();
                  }}
                  className="flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-l2 outline-none transition-colors hover:bg-hover hover:text-l1 focus-visible:bg-hover"
                >
                  <NAV_ICONS.settings
                    size={15}
                    strokeWidth={1.6}
                    aria-hidden="true"
                    className="shrink-0 text-l3"
                  />
                  <span className="min-w-0 flex-1 truncate">设置</span>
                  <span className="shrink-0 font-mono text-micro text-l4">
                    {settingsCombo}
                  </span>
                </button>
              </div>
              <div className="mx-1.5 my-1.5 h-px bg-hairline/80" />
              <div className="space-y-0.5">
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => onSetView("help")}
                  className="flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-l2 outline-none transition-colors hover:bg-hover hover:text-l1 focus-visible:bg-hover"
                >
                  <CircleHelp
                    size={15}
                    strokeWidth={1.6}
                    aria-hidden="true"
                    className="shrink-0 text-l3"
                  />
                  <span className="min-w-0 flex-1 truncate">帮助</span>
                  {appUpdateVersion && (
                    <span
                      aria-hidden="true"
                      className={`size-1.5 shrink-0 rounded-full ${
                        installing ? "bg-cta animate-pulse motion-reduce:animate-none" : "bg-ok-text"
                      }`}
                    />
                  )}
                  <ChevronRight
                    size={13}
                    strokeWidth={1.8}
                    aria-hidden="true"
                    className="shrink-0 text-l4"
                  />
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onClose();
                    onOpenFeedback();
                  }}
                  className="flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-l2 outline-none transition-colors hover:bg-hover hover:text-l1 focus-visible:bg-hover"
                >
                  <Megaphone
                    size={15}
                    strokeWidth={1.6}
                    aria-hidden="true"
                    className="shrink-0 text-l3"
                  />
                  <span className="min-w-0 flex-1 truncate">发送反馈</span>
                </button>
              </div>
            </>
          ) : (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => onSetView("root")}
                className="flex h-7 w-full items-center gap-1 rounded-md px-2 text-left text-xs font-medium text-l3 outline-none transition-colors hover:bg-hover hover:text-l1 focus-visible:bg-hover"
              >
                <ChevronLeft size={13} strokeWidth={1.8} aria-hidden="true" />
                <span>帮助与支持</span>
              </button>
              <div className="mx-1.5 my-1 h-px bg-hairline/80" />
              <div className="space-y-0.5">
                {HELP_MENU.map((group, gIdx) => {
                  const items = group.items.filter((item) => !item.feedback);
                  if (!items.length) return null;
                  return (
                    <div key={group.label}>
                      {gIdx > 0 && <div className="mx-1.5 my-1 h-px bg-hairline/75" />}
                      <div className="px-2.5 pb-0.5 pt-1 text-micro text-l4">{group.label}</div>
                      {items.map((item) => (
                        <button
                          key={item.text}
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            onClose();
                            if (item.guide) {
                              openOnboardingGuide();
                            } else if (item.url) {
                              onOpenHelpUrl(item.url);
                            } else if (item.dialog) {
                              onOpenHelpDialog(item.dialog);
                            }
                          }}
                          className="flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-xs text-l2 outline-none transition-colors hover:bg-hover hover:text-l1 focus-visible:bg-hover"
                        >
                          <item.icon
                            size={13}
                            strokeWidth={1.6}
                            aria-hidden="true"
                            className="shrink-0 text-l3"
                          />
                          <span className="min-w-0 flex-1 truncate">{item.text}</span>
                          {item.dialog === "update" && appUpdateVersion && updateShort && (
                            <span
                              className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px font-mono text-micro tabular-nums ${
                                installing
                                  ? "bg-cta-pill text-cta-pill-text"
                                  : "bg-ok text-ok-text"
                              }`}
                            >
                              {installing && (
                                <LoaderCircle
                                  size={10}
                                  strokeWidth={2.2}
                                  aria-hidden="true"
                                  className="animate-spin motion-reduce:animate-none"
                                />
                              )}
                              {installing ? updateShort : `v${appUpdateVersion}`}
                            </span>
                          )}
                          {item.url && (
                            <ExternalLink
                              size={11}
                              strokeWidth={1.6}
                              aria-hidden="true"
                              className="shrink-0 text-l4"
                            />
                          )}
                        </button>
                      ))}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function App() {
  const page = useAppStore((s) => s.page);
  const setPage = useAppStore((s) => s.setPage);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const userCollapsed = useAppStore((s) => s.navCollapsed);
  const cycleNavState = useAppStore((s) => s.cycleNavState);
  const chromeHidden = useAppStore((s) => s.chromeHidden);
  const exitChromeHidden = useAppStore((s) => s.exitChromeHidden);
  const toggleChromeHidden = useAppStore((s) => s.toggleChromeHidden);
  // 窄窗（如 720×480）临时自动折起左栏且不改写 localStorage 偏好；拉宽后自动复位
  const [winWidth, setWinWidth] = useState(() => window.innerWidth);
  const isNarrowWindow = winWidth > 0 && winWidth <= RAIL_AUTO_COLLAPSE_WIDTH;
  const [narrowCollapsedOverride, setNarrowCollapsedOverride] = useState<boolean | null>(null);
  useEffect(() => {
    const on = () => setWinWidth(window.innerWidth);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  useEffect(() => {
    if (!isNarrowWindow) setNarrowCollapsedOverride(null);
  }, [isNarrowWindow]);
  const collapsed = resolveEffectiveRailCollapsed({
    userCollapsed,
    windowWidth: winWidth,
    narrowOverride: narrowCollapsedOverride,
  });
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  const handleToggleNavRail = () => {
    if (isNarrowWindow && !chromeHidden) {
      setNarrowCollapsedOverride(!collapsed);
      return;
    }
    cycleNavState();
  };
  const [paletteOpen, setPaletteOpen] = useState(false);
  // 侧栏顶部「新项目」的两项菜单（新建 / 已有文件夹，project-add.ts）
  const { fullscreen: macFullscreen, animating: macFullscreenAnimating } =
    useMacFullscreenState(IS_MAC);
  // 收货反馈横幅（成功 8s 自动消失；失败/需注意常驻直到处理）
  const [relayToasts, setRelayToasts] = useState<RelayToast[]>([]);
  const relayToastId = useRef(0);
  const pushRelayToast = (
    t: Omit<RelayToast, "id">,
    autoDismissMs?: number,
  ) => {
    const id = ++relayToastId.current;
    setRelayToasts((cur) => {
      // 满员先挤最旧的自动消失类（ok）；attention/err 是「常驻直到处理」的补救
      // 入口，只在全是非常驻时才挤最旧一条（终检二轮：一刀切 slice 会静默丢掉
      // 带一键收进按钮的横幅）
      let next = [...cur];
      if (next.length >= 4) {
        const disposable = next.findIndex((x) => x.kind === "ok");
        if (disposable >= 0) next.splice(disposable, 1);
        else next = next.slice(-3);
      }
      return [...next, { ...t, id }];
    });
    if (autoDismissMs) {
      window.setTimeout(
        () => setRelayToasts((cur) => cur.filter((x) => x.id !== id)),
        autoDismissMs,
      );
    }
  };
  const dismissRelayToast = (id: number) =>
    setRelayToasts((cur) => cur.filter((x) => x.id !== id));
  const collectRelayToast = (t: RelayToast) => {
    if (!t.collect) return;
    const { projectRoot, path, title } = t.collect;
    void invoke<{ name: string }>("attach_paper_pdf", {
      projectRoot,
      sourcePath: path,
      title,
    })
      .then((res) => {
        pushRelayToast(
          { kind: "ok", text: `已收进 papers/：${res.name}` },
          8000,
        );
      })
      .catch((e) => {
        pushRelayToast({ kind: "err", text: "收进失败", detail: String(e) });
      });
    dismissRelayToast(t.id);
  };
  // 运行状态镜像（任意页面可见）：播报与待确认提醒用；运行计数统一走 useRunActivity（shell-context 口径）
  const terminalRunInputs = useAppStore((s) => s.terminalRunInputs);
  // K2 防睡眠：常驻同步运行中的会话数（不随运行活动芯片的显隐走）
  useSleepGuardSync();

  // 跑完了没看的对话（chat-unread.ts，2026-10-24）：这一轮做完那一刻你没在看它就记一笔，看到就消。
  // 「在看」= 在运行页、是正看着的那段、Mesa 在前台；切回前台的那一下也要再算一次
  const terminalActiveTabId = useAppStore((s) => s.terminalActiveTabId);
  const [appInFront, setAppInFront] = useState(() => document.hasFocus());
  useEffect(() => {
    // 等启动时的数据加载先过去，再趁空闲一块一块载
    let stop: (() => void) | null = null;
    const timer = window.setTimeout(() => {
      stop = preloadInIdle(IDLE_PRELOADS, browserIdleScheduler());
    }, 2000);
    return () => {
      window.clearTimeout(timer);
      stop?.();
    };
  }, []);
  useEffect(() => {
    let cancelled = false;
    const sync = () => setAppInFront(document.hasFocus() && document.visibilityState === "visible");
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    document.addEventListener("visibilitychange", sync);
    void getCurrentWindow()
      .isFocused()
      .then((focused) => {
        if (!cancelled) setAppInFront(focused);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);
  // 「启动时进入 → 上次的项目」= 最后看的那段对话所在的项目（start-page.ts）：运行页正看着的对话目录落在已添加项目里就记下
  const projectPathsForLast = useAppStore((s) => s.projectPaths);
  useEffect(() => {
    if (page !== "terminal") return;
    const cwd = terminalRunInputs.find((r) => r.tabId === terminalActiveTabId)?.cwd;
    const project = cwd ? projectOfCwd(cwd, projectPathsForLast, IS_WINDOWS) : null;
    if (!project) return;
    try {
      localStorage.setItem(LAST_PROJECT_KEY, project);
    } catch {
      /* 存不进只影响下次启动的去处 */
    }
  }, [page, terminalRunInputs, terminalActiveTabId, projectPathsForLast]);
  const unreadBeforeRef = useRef<RunOverviewInput[]>([]);
  useEffect(() => {
    const st = useAppStore.getState();
    const next = nextUnread({
      prev: st.unreadChats,
      before: unreadBeforeRef.current,
      now: terminalRunInputs,
      viewingTabId: page === "terminal" && appInFront ? terminalActiveTabId : null,
    });
    unreadBeforeRef.current = terminalRunInputs;
    if (!sameKeys(next, st.unreadChats)) st.setUnreadChats(next);
  }, [terminalRunInputs, page, terminalActiveTabId, appInFront]);

  const [islandExpanded, setIslandExpanded] = useState(false);
  /* 岛收起 / 切回有侧栏时归位。有侧栏（!chromeHidden）时岛整个不挂载，
     它卸载时的回调会把这里清成 false；这一条兜住另一个方向：切形态这一帧
     chromeHidden 先变、岛后卸载，中间会留一帧淡着的两侧。 */
  useEffect(() => {
    if (!chromeHidden) setIslandExpanded(false);
  }, [chromeHidden]);

  /* 跑完 / 跑挂播报。检测放这里而不是 TerminalPage：那边是懒挂载页，
     让一个「可能没打开过」的页面持有全应用的事件检测，等于把功能的成立条件
     押在别人身上。terminalRunInputs 是标签状态的实时镜像，跟页面可见性无关，
     谁在这读都一样，而在 App 读就与「用户此刻在哪一页」彻底解耦。

     基线 ref 存上一次的 attention/running，与 TerminalPage 里系统通知那条
     （attentionPrevRef）同构：首帧只建基线不播报，否则开机会把历史状态全报一遍。 */
  const announceEnabled = useAppStore(
    (s) => s.settings?.navCapsuleRunAnnounce !== false,
  );
  const [announcements, setAnnouncements] = useState<RunAnnouncement[]>([]);
  const runBaselineRef = useRef(new Map<string, RunOverviewInput>());
  const announceTimersRef = useRef(new Map<string, number>());
  useEffect(() => {
    const seen = runBaselineRef.current;
    const live = new Set<string>();
    const arrived: RunAnnouncement[] = [];
    for (const input of terminalRunInputs) {
      live.add(input.tabId);
      const prev = seen.get(input.tabId);
      seen.set(input.tabId, input);
      const outcome = runFinished(prev, input);
      if (!outcome) continue;
      arrived.push({
        kind: "run",
        outcome,
        label: announceLabel(input.title, input.cwd),
        tabId: input.tabId,
        count: 1,
        at: Date.now(),
      });
    }
    // 关掉的标签清掉基线，防 id 复用时沿用旧状态（同 attentionPrevRef 口径）
    for (const id of [...seen.keys()]) if (!live.has(id)) seen.delete(id);
    if (!arrived.length || !announceEnabled) return;
    setAnnouncements((cur) =>
      arrived.reduce(
        (acc, item) => mergeAnnouncements(acc, item, item.at),
        cur,
      ),
    );
  }, [terminalRunInputs, announceEnabled]);
  // 每条播报到期自清。停留时长用 run-announce 自己的常量，不跟用户的收起延时——
  // 那个档位是导航的节奏，选「立即」时会把刚出来的播报一并瞬杀掉。
  useEffect(() => {
    const timers = announceTimersRef.current;
    for (const item of announcements) {
      const key = `${item.tabId}:${item.at}`;
      if (timers.has(key)) continue;
      timers.set(
        key,
        window.setTimeout(() => {
          timers.delete(key);
          setAnnouncements((cur) =>
            cur.filter((a) => !(a.tabId === item.tabId && a.at === item.at)),
          );
        }, RUN_ANNOUNCE_LINGER_MS),
      );
    }
    for (const [key, timer] of [...timers]) {
      if (!announcements.some((a) => `${a.tabId}:${a.at}` === key)) {
        window.clearTimeout(timer);
        timers.delete(key);
      }
    }
  }, [announcements]);
  useEffect(() => {
    const timers = announceTimersRef.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);
  /* 抑制规则：岛只在收侧栏时存在（chromeHidden 由渲染门控兜住），运行页自己就在
     跑这件事、不会再需要岛报一次；窗口失焦时 OS 通知已经在喊，岛是被挡在后面的。
     只留最新一条——岛上是「刚发生了什么」，不是队列。 */
  const runAnnouncement =
    chromeHidden && page !== "terminal" && announcements.length > 0
      ? announcements[announcements.length - 1]
      : null;
  // 「待你处理」收件箱：业务条目由 WorkspacesPage 写入，手机/线路/项目助手由 visibleInboxItems 现算合并
  const rawInboxItems = useAppStore((s) => s.inboxItems);
  const inboxDismissed = useAppStore((s) => s.inboxDismissed);
  // 从手机添加：后端事件全局接一次；弹层开着时不在收件箱重复提醒
  // 线路体检后台复查：只在有官方账号会话运行时每 5 分钟测一次，拦下 / 换了出口地区进收件箱「线路」
  useRouteWatch();
  usePhoneDropEvents((item) => {
    // 手机直接发来（不在往输入框送）：弹窗已弹出；窗口不在前台时再发一条系统通知，同「长任务 OS 通知」开关
    if (document.hasFocus()) return;
    if (!(useAppStore.getState().settings?.notificationsEnabled ?? true)) return;
    void sendSystemNotification({ title: "手机发来了东西", body: item.name });
  });
  const phonePending = usePhoneDropStore((s) => (s.open ? 0 : phonePendingCount(s.items)));
  const assistantEchoes = useAppStore((s) => s.assistantEchoes);
  const routeAlerts = useAppStore((s) => s.routeAlerts);
  const devInboxPreviewItems = useDevInboxPreview();
  const realInboxItems = visibleInboxItems(
    rawInboxItems,
    inboxDismissed,
    phonePending,
    assistantEchoes,
    Object.values(routeAlerts),
  );
  const inboxItems =
    devInboxPreviewItems.length > 0
      ? [...devInboxPreviewItems, ...realInboxItems]
      : realInboxItems;
  const inboxCount = inboxItems.length;
  const inboxUrgency = inboxHighestUrgency(inboxItems);
  const contextLabel = useAppStore((s) => s.contextLabel);
  const shellPlacement = shellContextPlacement(
    shellMode(collapsed, chromeHidden),
    page,
  );
  // 侧栏宽度（rail-width.ts）：拖右边缘改、双击回默认，记本机；窗口变小时实际宽度跟着收（偏好不改）
  const rootRem = () => parseFloat(window.getComputedStyle(document.documentElement).fontSize) || 14;
  const [railPref, setRailPref] = useState(() => parseRailWidth(localStorage.getItem(RAIL_WIDTH_KEY), rootRem()));
  const railWidth = clampRailWidth(railPref, rootRem(), winWidth);
  // 探出整栏（RailPeek）：只在图标态 / 完全隐藏时有意义，展开侧栏时一律不画
  const railRef = useRef<HTMLElement>(null);
  const railPeekOpen = useAppStore((s) => s.railPeekOpen);
  const setRailPeekOpen = useAppStore((s) => s.setRailPeekOpen);
  const peekVisible = railPeekOpen && (collapsed || chromeHidden);
  const railSearchHost = useAppStore((s) => s.railSearchHost);
  const setRailSearchHost = useAppStore((s) => s.setRailSearchHost);
  // 收起也要有动画：关掉后再挂 180ms 播退场（重开会接着从当前位置滑回来，见 RailPeek / App.css .ccode-rail-peek）
  const peekRender = useExitRender(peekVisible, 180);
  // 图标栏中段 0.12 秒（2026-10-24 用户两次「再快一点」：0.32 → 0.2 → 0.12）；完全隐藏时的左边缘留 0.32 秒——鼠标常往窗口左边甩，太快会误弹
  const peekTrigger = useRailPeekTrigger(120);
  const peekEdgeTrigger = useRailPeekTrigger(320);
  useEffect(() => {
    if (!collapsed && !chromeHidden) {
      setRailPeekOpen(false);
      setRailSearchHost(false);
    }
  }, [collapsed, chromeHidden, setRailPeekOpen, setRailSearchHost]);
  // 探出层开了就由它托弹层，托弹层的那棵树撤掉、不等关窗后又挂回来
  useEffect(() => {
    if (peekVisible) setRailSearchHost(false);
  }, [peekVisible, setRailSearchHost]);
  const [railDragging, setRailDragging] = useState(false);
  function startRailResize(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = railWidth;
    let last = startW;
    setRailDragging(true);
    const move = (ev: PointerEvent) => {
      last = clampRailWidth(startW + ev.clientX - startX, rootRem(), window.innerWidth);
      setRailPref(last);
    };
    const end = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
      setRailDragging(false);
      try {
        localStorage.setItem(RAIL_WIDTH_KEY, String(last));
      } catch {
        /* 存不下只影响下次启动 */
      }
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  }
  function resetRailWidth() {
    const w = RAIL_DEFAULT_REM * rootRem();
    setRailPref(w);
    try {
      localStorage.removeItem(RAIL_WIDTH_KEY);
    } catch {
      /* 同上 */
    }
  }
  // 侧栏入口悬停里带上快捷键（跟设置页的绑定走，禁用 / 页切总开关关掉时不写）
  const keyHint = (id: string): string => {
    const combo =
      id === "new-chat"
        ? (settings?.hotkeyNewChat ?? DEFAULT_NEW_CHAT_HOTKEY)
        : id === "new-project"
          ? (settings?.hotkeyNewProject ?? DEFAULT_NEW_PROJECT_HOTKEY)
          : id === "rail-search"
            ? (settings?.hotkeyRailSearch ?? DEFAULT_RAIL_SEARCH_HOTKEY)
            : settings?.hotkeyPageSwitch === false
          ? ""
          : PAGE_HOTKEY_DEFS.some((p) => p.id === id)
              ? (settings?.hotkeyPages?.[id] ?? PAGE_HOTKEY_DEFS.find((p) => p.id === id)?.combo ?? "")
              : ""; // 「运行」没有页面快捷键（2026-10-24），存过的旧覆盖值也不算
    return combo ? `（${comboLabel(combo)}）` : "";
  };
  // 侧栏「上手引导」行：引导进行中才有（进度 + 下一步，点开全屏向导）
  const onboardingRail = useOnboardingRail();
  const setOnboardingWizardOpen = useAppStore((s) => s.setOnboardingWizardOpen);
  const dismissHelpRequest = useAppStore((s) => s.dismissHelpRequest);
  const dismissInbox = useAppStore((s) => s.dismissInbox);
  const dismissInboxBulk = useAppStore((s) => s.dismissInboxBulk);
  // 类别胶囊：按 key 前缀分组（固定顺序，空类不渲染）
  const inboxGroups = groupInbox(inboxItems);
  const bulkInboxItems = bulkReadableItems(inboxItems);
  // 标题栏收件箱的展开态（Ghostty 式下拉；遮罩/Esc/再点关闭；只在全部条目清空时自动收起）
  const [titleInboxOpen, setTitleInboxOpen] = useState(false);
  // 顶栏「待处理」与工作台收件箱改由轻量全局 Hook 经单次 Rust 快照聚合（不再开机偷挂 17,000+ 行 WorkspacesPage）
  useAppInbox({ page, titleInboxOpen });
  const titleInboxQueue = useInboxDecisionQueue({
    open: titleInboxOpen,
    inboxItems,
    onRunAction: (item) => {
      setTitleInboxOpen(false);
      if (isDevInboxPreviewItem(item)) {
        toast("开发版预览条目，不会真的跳转", "info");
        return;
      }
      runInboxAction(item);
    },
    onDismiss: (item) => {
      if (isDevInboxPreviewItem(item)) {
        dismissDevInboxPreviewItems([item.key]);
        return;
      }
      if (item.key.startsWith("help:")) {
        dismissHelpRequest(item.key.slice("help:".length), item.dismissSignature ?? "");
      } else {
        dismissInbox(item);
      }
    },
  });
  useEffect(() => {
    if (titleInboxOpen && inboxGroups.length === 0 && titleInboxQueue.rows.length === 0) {
      setTitleInboxOpen(false);
    }
  }, [titleInboxOpen, inboxGroups.length, titleInboxQueue.rows.length]);
  useEffect(() => {
    if (!titleInboxOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) setTitleInboxOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [titleInboxOpen]);
  // 顶栏/侧栏帮助菜单：开关态 + Esc 关闭，关闭范式与收件箱下拉一致（遮罩在 JSX 尾部 z-20）
  const [helpOpen, setHelpOpen] = useState(false);
  // 侧栏左下角统一弹出菜单（图 1 风格：收拢连接/技能/MCP/用量、设置大窗与帮助反馈）
  const [railMenuOpen, setRailMenuOpen] = useState(false);
  const [railMenuView, setRailMenuView] = useState<"root" | "help">("root");
  const railMenuRootRef = useRef<HTMLDivElement | null>(null);
  const railDockRef = useRef<HTMLDivElement | null>(null);
  const railQuotas = useRailQuotaItems();
  const [appVersion, setAppVersion] = useState<string | null>(null);
  useEffect(() => {
    getVersion().then(setAppVersion).catch(() => {});
  }, []);
  // 帮助菜单/关于页共用的反馈表单弹层（FeedbackModal，通道见 feedback.ts）
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  // 诊断弹窗「附到反馈」带进反馈表单的诊断包路径（表单关闭即清）
  const [feedbackDiag, setFeedbackDiag] = useState<string | null>(null);
  // 外部入口（如项目助手「报告给开发者」）带进反馈表单的预填内容（表单关闭即清）
  const [feedbackPrefill, setFeedbackPrefill] = useState<FeedbackPrefill | null>(null);
  useEffect(() => {
    const onReport = (e: Event) => {
      setFeedbackPrefill((e as CustomEvent<FeedbackPrefill>).detail);
      setFeedbackOpen(true);
    };
    window.addEventListener(FEEDBACK_PREFILL_EVENT, onReport);
    return () => window.removeEventListener(FEEDBACK_PREFILL_EVENT, onReport);
  }, []);
  // 帮助菜单的三个内容弹窗（HelpDialogs）：诊断与日志 / 检查更新 / 关于
  const [helpDialog, setHelpDialog] = useState<HelpDialogKind | null>(null);
  const mountApprovalPanel = useEverTrue(titleInboxQueue.openApprovalRow?.kind === "inbox");
  const mountPhoneDialog = useEverTrue(usePhoneDropStore((s) => s.open));
  const mountHelpReq = useEverTrue(useAppStore((s) => s.helpViewReq !== null));
  const mountPromptManager = useEverTrue(usePromptStore((s) => s.manageOpen));
  const mountFeedback = useEverTrue(feedbackOpen);
  const mountHelpDialogs = useEverTrue(helpDialog !== null);
  const mountAskAi = useEverTrue(useAppStore((s) => s.askAiReq !== null));
  // 帮助菜单/收件箱下拉的包裹层 ref：「点外面关闭」要放行菜单与触发钮自身的按下
  const helpRootRef = useRef<HTMLDivElement | null>(null);
  const inboxRootRef = useRef<HTMLDivElement | null>(null);
  // 遮罩 z-20 盖不住标题栏自身（.ccode-titlebar z-39，点标题栏空白——含 macOS
  // 拖拽区——永远打不到遮罩，菜单不消失）。补 document 捕获阶段 mousedown：落点
  // 不在对应包裹层内即关；捕获先于拖拽区处理，按下不动它也不会误拖窗口。
  useEffect(() => {
    if (!helpOpen && !titleInboxOpen && !railMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (helpOpen && !helpRootRef.current?.contains(t)) setHelpOpen(false);
      if (titleInboxOpen && !inboxRootRef.current?.contains(t))
        setTitleInboxOpen(false);
      if (railMenuOpen && !railMenuRootRef.current?.contains(t)) {
        setRailMenuOpen(false);
        setRailMenuView("root");
      }
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, [helpOpen, titleInboxOpen, railMenuOpen]);
  // 菜单打开时聚焦首项（方向键立即可用）。放 effect 而不是内联 ref 回调：
  // App 重渲染会重挂 ref 回调、把焦点反复拉回首项，打断方向键导航。
  useEffect(() => {
    if (!helpOpen) return;
    helpRootRef.current
      ?.querySelector<HTMLElement>('[role="menuitem"]')
      ?.focus();
  }, [helpOpen]);
  useEffect(() => {
    if (!railMenuOpen) return;
    railMenuRootRef.current
      ?.querySelector<HTMLElement>('[role="menuitem"]')
      ?.focus();
    // 打开左下角菜单时静默同步一次 CLI / 内置技能更新小提示（后端带缓存，开销极低）
    void useAppStore.getState().refreshToolUpdateBadges();
  }, [railMenuOpen, railMenuView]);
  useEffect(() => {
    if (!helpOpen && !railMenuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (railMenuOpen) {
        e.preventDefault();
        if (railMenuView === "help") setRailMenuView("root");
        else setRailMenuOpen(false);
        return;
      }
      if (helpOpen) setHelpOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [helpOpen, railMenuOpen, railMenuView]);
  const setSettingsSectionReq = useAppStore((s) => s.setSettingsSectionReq);
  /** 帮助菜单 → 外链（文档 / 安全报告）：关菜单再交系统浏览器打开 */
  const openHelpUrl = (url: string) => {
    setHelpOpen(false);
    openUrl(url).catch(() => toast("浏览器没打开，稍后再试", "warning"));
  };
  const loadAll = useAppStore((s) => s.loadAll);
  const loadSessions = useAppStore((s) => s.loadSessions);
  const loadProjects = useAppStore((s) => s.loadProjects);
  const loadRecentRepos = useAppStore((s) => s.loadRecentRepos);
  const loadSettings = useAppStore((s) => s.loadSettings);
  const checkAppUpdate = useAppStore((s) => s.checkAppUpdate);

  // 记录访问过的页面：懒加载的页面首次访问后才挂载，之后保持挂载（切回状态不丢、终端不断线）
  const [visited, setVisited] = useState<ReadonlySet<string>>(
    () => new Set([page]),
  );
  const pendingTerminalBg = useAppStore((s) => Boolean(s.pendingTerminal?.background));
  useEffect(() => {
    setVisited((v) => (v.has(page) ? v : new Set(v).add(page)));
  }, [page]);
  // 负责人私聊原地开工 / 自动接力带 background=true 时，先静默挂起终端页消费请求，不切离当前页面
  useEffect(() => {
    if (!pendingTerminalBg) return;
    setVisited((v) => (v.has("terminal") ? v : new Set(v).add("terminal")));
  }, [pendingTerminalBg]);
  // 对话页与研讨页是聊天层同一格：两者互切不放切页入场（淡入 + 上浮 3px），否则侧栏点对话 / 研讨画面动一下，
  // 对话之间切却不动。随页面切换时一并定下、停在该页期间不变——中途摘掉 animation:none 会补播一次
  const [pageEnter, setPageEnter] = useState({ page, quiet: false });
  if (pageEnter.page !== page) {
    setPageEnter({ page, quiet: CHAT_PANE_PAGES.has(page) && CHAT_PANE_PAGES.has(pageEnter.page) });
  }
  const pageQuiet = pageEnter.quiet ? " ccode-page-quiet" : "";
  // 按需挂载项目页：开机不再强制隐藏挂载 WorkspacesPage（顶栏「待处理」已迁至 useAppInbox + app_inbox_snapshot）；
  // 仅当用户触发新建/添加项目、收件箱跳转项目或首次切入项目页时再按需挂载
  const workspacesDemand = useAppStore((s) =>
    Boolean(
      s.addProjectOpenReq ||
        s.newProjectOpenReq ||
        s.artifactCheckReq ||
        s.selectProjectReq ||
        s.projectFocusReq ||
        s.taskReviewReq,
    ),
  );
  useEffect(() => {
    if (!workspacesDemand) return;
    setVisited((v) => (v.has("workspaces") ? v : new Set(v).add("workspaces")));
  }, [workspacesDemand]);

  useEffect(() => {
    if (page !== "schedules") return;
    const activeProject = useAppStore.getState().contextLabel?.projectPath ?? null;
    if (activeProject) {
      void navigateToProjectDestination({ projectRoot: activeProject, focus: "schedules" });
      return;
    }
    useAppStore.getState().setProjectSurfaceReq("schedules");
    setPage("workspaces");
  }, [page, setPage]);

  // 侧栏收展完全由用户手动控制（标题栏红绿灯右边的侧栏钮，2026-10-27 起；之前是品牌区点击）；曾有的按页面自动收展被用户否决（v3.43）

  // 全局快捷键（设置页可自定义，存 settings.json）：新对话（默认 ⌘N）、光标移到侧栏（默认 ⌘0）、命令面板（默认 ⌘K）、
  // 隐藏/显示侧栏（默认 ⌘\）、页切逐页绑定（默认 ⌘1–⌘8，hotkeyPages 按页覆盖 + 整组总开关，顺序同展开的侧栏，没有「运行」）。
  // 空串 = 禁用；⌘F 已被终端搜索占用故不用。
  const settings = useAppStore((s) => s.settings);
  const lightChrome = isLightTheme(settings?.theme);
  // 原生窗口外观**不在这里下发**：单一写手是 store.ts 的 applyTheme（loadSettings /
  // updateSettings / 设置页切主题都会走它）。曾经这里也写一次，结果两个写手互相覆盖——
  // updateSettings 每次调 applyTheme 都会把外观刷一遍，紧接着本 effect 因 settings
  // 换引用而重跑再刷回来，表现就是调一下「侧栏 / 顶栏透明度」窗口闪一下（只有浅色模式
  // 看得出，深色模式下两个写手写的是同一个值）。
  // 开机态由 Rust setup 侧先定（settings::current_theme_is_light + set_theme），见 lib.rs。
  // 原生红绿灯不随缩放变：标题栏让位按缩放反算（mac-titlebar.ts MAC_TRAFFIC_PAD）
  useEffect(() => {
    document.documentElement.style.setProperty("--ccode-ui-zoom", String(normalizeUiZoom(settings?.uiZoom)));
  }, [settings?.uiZoom]);
  // 连按 ⌘= 时 settings 还没回来：从上一次要的值接着挪，不从旧值重算（否则连按两下只挪一档）
  const uiZoomRef = useRef<number | null>(null);
  useEffect(() => {
    uiZoomRef.current = settings?.uiZoom ?? UI_ZOOM_DEFAULT;
  }, [settings?.uiZoom]);
  const setUiZoomStep = useCallback((dir: 1 | -1) => {
    const cur = uiZoomRef.current ?? UI_ZOOM_DEFAULT;
    const next = stepUiZoom(cur, dir);
    if (next === cur) return;
    uiZoomRef.current = next;
    const st = useAppStore.getState();
    st.updateSettings({ uiZoom: next }).catch((err) => toast(`界面大小没改成：${String(err)}`, "warning"));
  }, []);
  const navCapsuleDelay = normalizeNavCapsuleDelay(
    settings?.navCapsuleHideDelayMs,
  );
  // 顶栏快捷入口的键位提示：跟随设置页自定义绑定；命令面板禁用（空串）时回落默认展示
  const paletteComboLabel = comboLabel(settings?.hotkeyPalette || "mod+k");
  const assistantComboLabel = (settings?.hotkeyAssistant ?? DEFAULT_ASSISTANT_HOTKEY)
    ? comboLabel(settings?.hotkeyAssistant ?? DEFAULT_ASSISTANT_HOTKEY)
    : "";
  const hideChromeComboLabel = (settings?.hotkeyHideChrome ?? "mod+\\")
    ? comboLabel(settings?.hotkeyHideChrome ?? "mod+\\")
    : "";
  // 全局前进 / 后退导航历史（按页面 + 当前对话标签 + 项目路径去重记账；支持 ⌘[ / ⌘] 或 Alt+← / Alt+→ 与鼠标侧键）
  const [navHistory, setNavHistory] = useState(() =>
    createNavHistory({
      page,
      tabId: terminalActiveTabId,
      projectPath: contextLabel?.projectPath ?? null,
    }),
  );
  const replayingNavRef = useRef(false);
  useEffect(() => {
    if (replayingNavRef.current) {
      replayingNavRef.current = false;
      return;
    }
    setNavHistory((prev) =>
      pushNavHistory(prev, {
        page,
        tabId: page === "terminal" ? terminalActiveTabId : null,
        projectPath: page === "workspaces" ? (contextLabel?.projectPath ?? null) : null,
      }),
    );
  }, [page, terminalActiveTabId, contextLabel?.projectPath]);

  const applyNavLocation = useCallback(
    (loc: NavLocation) => {
      replayingNavRef.current = true;
      const st = useAppStore.getState();
      if (loc.page === "terminal" && loc.tabId) {
        st.focusTab(loc.tabId);
      } else if (loc.page === "workspaces" && loc.projectPath) {
        st.setSelectProjectReq(loc.projectPath);
      }
      setPage(loc.page);
    },
    [setPage],
  );

  const stepNav = useCallback(
    (delta: -1 | 1) => {
      setNavHistory((prev) => {
        const res = stepNavHistory(prev, delta);
        if (!res) return prev;
        queueMicrotask(() => applyNavLocation(res.target));
        return res.state;
      });
    },
    [applyNavLocation],
  );
  const stepNavRef = useRef(stepNav);
  stepNavRef.current = stepNav;

  // 鼠标侧键（后退 / 前进）全局支持
  useEffect(() => {
    const onMouseUp = (e: MouseEvent) => {
      if (e.button === 3) {
        e.preventDefault();
        stepNavRef.current(-1);
      } else if (e.button === 4) {
        e.preventDefault();
        stepNavRef.current(1);
      }
    };
    window.addEventListener("mouseup", onMouseUp);
    return () => window.removeEventListener("mouseup", onMouseUp);
  }, []);

  useEffect(() => {
    const paletteCombo = settings?.hotkeyPalette ?? "mod+k";
    const chromeCombo = settings?.hotkeyHideChrome ?? "mod+\\";
    const newChatCombo = settings?.hotkeyNewChat ?? DEFAULT_NEW_CHAT_HOTKEY;
    const focusRailCombo = settings?.hotkeyFocusRail ?? DEFAULT_FOCUS_RAIL_HOTKEY;
    const newProjectCombo = settings?.hotkeyNewProject ?? DEFAULT_NEW_PROJECT_HOTKEY;
    const railSearchCombo = settings?.hotkeyRailSearch ?? DEFAULT_RAIL_SEARCH_HOTKEY;
    const assistantCombo = settings?.hotkeyAssistant ?? DEFAULT_ASSISTANT_HOTKEY;
    const pageSwitchOn = settings?.hotkeyPageSwitch !== false;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      // ⌘,/Ctrl+, 设置：全局开关悬浮设置大窗，输入框内也生效（再按一次关闭回到原处）
      if (eventMatchesCombo(e, "mod+,")) {
        e.preventDefault();
        setRailMenuOpen(false);
        setPaletteOpen(false);
        setSettingsOpen(!useAppStore.getState().settingsOpen);
        return;
      }
      const target = e.target as HTMLElement | null;
      // 新对话（默认 ⌘N）与「光标移到侧栏」（默认 ⌘0）在输入框里也生效——正写着一句时最常想开新的；
      // 只有 Windows / Linux 上焦点在终端里时让给 shell（Ctrl+N 是下一条历史，globalHotkeyAllowed）
      const allowed = globalHotkeyAllowed(Boolean(target?.closest?.(".xterm")), IS_MAC);
      if (allowed && eventMatchesCombo(e, newChatCombo)) {
        e.preventDefault();
        setPaletteOpen(false);
        void openQuickChat();
        return;
      }
      // 新项目（默认 ⇧⌘N）：直接开「新建项目」；添加已有文件夹走按钮菜单。同新对话，输入框里也接
      if (allowed && eventMatchesCombo(e, newProjectCombo)) {
        e.preventDefault();
        setPaletteOpen(false);
        openNewProject();
        return;
      }
      if (allowed && eventMatchesCombo(e, railSearchCombo)) {
        e.preventDefault();
        setPaletteOpen(false);
        openRailSearch(collapsedRef.current);
        return;
      }
      // 项目助手（默认 ⌘J）：开着就收起，没开就问项目页上次看的那个项目
      if (allowed && eventMatchesCombo(e, assistantCombo)) {
        e.preventDefault();
        setPaletteOpen(false);
        toggleProjectAssistant();
        return;
      }
      // 编辑器里 ⌘0 是「字号还原」（FilePreviewEditor 先 preventDefault），这里让给它，同界面缩放
      if (allowed && !e.defaultPrevented && eventMatchesCombo(e, focusRailCombo)) {
        e.preventDefault();
        setPaletteOpen(false);
        // 侧栏收成图标 / 完全隐藏时不改形态，把项目树探出来（2026-10-24 用户定 A+D+E）；
        // 请求留在 store 里，探出层的树挂上自己领（同放大镜）
        const st = useAppStore.getState();
        if (st.chromeHidden || collapsedRef.current) st.setRailPeekOpen(true);
        st.requestFocusRail();
        return;
      }
      // 界面缩放（⌘= / ⌘-）：输入框里也生效（同浏览器）。编辑器 / 图表大图自己接了这组键时
      // 会先 preventDefault（FilePreviewEditor 调字号、Mermaid 大图缩放），这里让给它们
      const zoomDir = allowed && !e.defaultPrevented ? uiZoomKeyDirection(e) : null;
      if (zoomDir) {
        e.preventDefault();
        setUiZoomStep(zoomDir);
        return;
      }
      const isEditable =
        target?.isContentEditable ||
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.tagName === "SELECT";
      // 全局前进 / 后退：macOS ⌘[ / ⌘] 在非终端下全局可用；Windows Alt+← / Alt+→ 避开输入态光标移动
      const navDir =
        allowed && !e.defaultPrevented && (IS_MAC || !isEditable)
          ? navHistoryShortcutDirection(e, IS_MAC)
          : null;
      if (navDir) {
        e.preventDefault();
        stepNavRef.current(navDir);
        return;
      }
      if (isEditable) return;
      if (eventMatchesCombo(e, paletteCombo)) {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if (paletteOpen) return;
      if (eventMatchesCombo(e, chromeCombo)) {
        e.preventDefault();
        toggleChromeHidden();
        return;
      }
      // 页切：逐页绑定（缺省回落默认 mod+1..9），冲突由设置页录制时拒绝兜底
      if (pageSwitchOn) {
        const hit = PAGE_HOTKEY_DEFS.find((p) =>
          eventMatchesCombo(e, settings?.hotkeyPages?.[p.id] ?? p.combo),
        );
        if (hit) {
          e.preventDefault();
          useAppStore.getState().goEntry(hit.id);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [paletteOpen, setPage, toggleChromeHidden, settings, setUiZoomStep]);

  // macOS 菜单栏入口（v3.259）：Rust on_menu_event 经 "menu:action" 转发，
  // 设置/命令面板/反馈与侧栏、⌘K、帮助菜单同一动作出口。Windows/Linux 无菜单栏，不挂监听。
  // listen 是异步注册：StrictMode 双挂载时若清理先于注册完成，必须补注销，
  // 否则孤儿监听 + 第二次挂载 = 每个事件触发两次（palette 这类 toggle 会被抵消）。
  useEffect(() => {
    if (!IS_MAC) return;
    let un: (() => void) | undefined;
    let cancelled = false;
    listen<string>("menu:action", (e) => {
      if (e.payload === "settings") setPage("settings");
      else if (e.payload === "new-chat") void openQuickChat();
      else if (e.payload === "palette") setPaletteOpen((v) => !v);
      else if (e.payload === "feedback") setFeedbackOpen(true);
      else if (e.payload === "close-chat") {
        // ⌘W：只在运行页、有正看着的对话时关它；别的页面什么也不做（不退回关窗口，关窗口是 ⇧⌘W）。
        // 确认框开着时不接：确认框只有一个，再弹会把正在问的那件事当成「取消」顶掉
        const st = useAppStore.getState();
        if (
          st.page === "terminal" &&
          st.terminalActiveTabId &&
          !confirmDialogOpen() &&
          !systemPermissionDialogOpen()
        ) {
          markCoachTipSeen("closeKey");
          st.requestCloseTab(st.terminalActiveTabId);
        }
      }
    }).then((f) => {
      if (cancelled) f();
      else un = f;
    });
    return () => {
      cancelled = true;
      un?.();
    };
  }, [setPage]);

  // 「退出 Mesa」（⌘Q、托盘、设置成关窗即退出时的关窗）：Rust 发 mesa:quit-requested，
  // 这里先回执（不回执 Rust 1.5 秒后自己兜底），有对话的 AI 在跑或后台任务没完才把窗口叫出来问一句（window_close.rs）
  const quitAskingRef = useRef(false);
  useEffect(() => {
    let un: (() => void) | undefined;
    let cancelled = false;
    listen("mesa:quit-requested", () => {
      void invoke("quit_ack").catch(() => {});
      if (quitAskingRef.current) return;
      quitAskingRef.current = true;
      void (async () => {
        try {
          window.dispatchEvent(new CustomEvent("mesa:save-terminal-replays"));
          const agents = useAppStore
            .getState()
            .terminalRunInputs.filter((r) => r.running).length;
          const [background, hostJob] = await Promise.all([
            invoke<number>("quit_background_count").catch(() => 0),
            invoke<QuitHostJobSummaryDto>("host_job_quit_summary").catch(() => null),
          ]);
          const plan = formatQuitDialogPlan(agents, background, hostJob);
          if (plan.shouldPrompt) {
            await invoke("show_main_window").catch(() => {});
            const ok = await confirmDialog(plan.message, { danger: plan.danger, confirmText: plan.confirmText });
            if (!ok) return;
          }
          await invoke("confirm_quit");
        } finally {
          quitAskingRef.current = false;
        }
      })();
    }).then((f) => {
      if (cancelled) f();
      else un = f;
    });
    return () => {
      cancelled = true;
      un?.();
    };
  }, []);

  // 托盘「设为全局」被 cc-switch 挡路（三平台都有托盘）：跳连接页，由连接页弹该连接的二次确认
  useEffect(() => {
    let un: (() => void) | undefined;
    let cancelled = false;
    listen<{ agent: string; profileId: string | null }>("tray:set-global", (e) => {
      setPage("profiles");
      useAppStore
        .getState()
        .setTrayGlobalReq({ agent: e.payload.agent, profileId: e.payload.profileId, token: Date.now() });
    }).then((f) => {
      if (cancelled) f();
      else un = f;
    });
    return () => {
      cancelled = true;
      un?.();
    };
  }, [setPage]);

  // 系统托盘「随手抓一屏进对话」完成事件：写入待认领抓屏并切到对话页让可见输入框接手
  useEffect(() => {
    let un: (() => void) | undefined;
    let cancelled = false;
    listen<ScreenCaptureDto>("mesa:screen-capture", (e) => {
      const dto = e.payload;
      if (!dto || dto.cancelled || !dto.path) return;
      useScreenCaptureStore.getState().deliver(dto);
      const st = useAppStore.getState();
      if (st.page !== "terminal") setPage("terminal");
      if (st.terminalRunInputs.length === 0) void openQuickChat();
    }).then((f) => {
      if (cancelled) f();
      else un = f;
    });
    return () => {
      cancelled = true;
      un?.();
    };
  }, [setPage]);

  // 通知动作：注册「去处理」按钮类型；点击后聚焦对应终端标签（通知只有「待确认」一种），
  // 无 extra（旧通知）→ 回首页收件箱。**桌面端这是死代码**：插件桌面实现没有动作命令、
  // show() 发完即弃——按钮与 onAction 只有移动端生效（2026-09-15 核对插件源码）。
  // 桌面上点通知（无论正文还是横幅）= 仅激活窗口，跳转由下方「待确认提醒条」补位。
  const setFocusTabReq = useAppStore((s) => s.setFocusTabReq);
  useEffect(() => {
    let cancelled = false;
    let unregister: (() => void) | undefined;
    registerActionTypes([
      {
        id: "ccode.attention",
        actions: [{ id: "open", title: "去处理", foreground: true }],
      },
      {
        id: "ccode.schedule",
        actions: [{ id: "open", title: "去查看", foreground: true }],
      },
    ]).catch(() => {});
    onAction((notification) => {
      if (cancelled) return;
      getCurrentWindow()
        .setFocus()
        .catch(() => {});
      const extra = (notification.extra ?? {}) as {
        tabId?: string;
        cwd?: string;
        projectRoot?: string;
        focus?: "lit" | "schedule";
      };
      void (async () => {
        if (extra.tabId) {
          setPage("terminal");
          setFocusTabReq(extra.tabId);
          return;
        }
        if (extra.projectRoot) {
          await navigateToProjectDestination({
            projectRoot: extra.projectRoot,
            focus: extra.focus === "lit" ? "checklist" : "schedules",
          });
          return;
        }
        await navigateToProjectDestination({ projectRoot: null, focus: "manage" });
      })();
    })
      .then((listener) => {
        if (cancelled) {
          void listener.unregister();
          return;
        }
        unregister = () => {
          void listener.unregister();
        };
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unregister?.();
    };
  }, [setPage, setFocusTabReq]);

  // 待确认跳转提醒条（2026-09-15）：插件桌面端的通知是 fire-and-forget——没有动作按钮、
  // 正文点击也没有回调（registerActionTypes/onAction 仅移动端生效，桌面是死代码），
  // 点通知只会激活窗口。改为在窗口获得焦点瞬间检查全局标签注意力：有待确认就在
  // 右下角弹一枚可点的提醒条，点「去处理」直达对应终端标签。按待确认集合去重
  // （全部处理完才重置），避免反复聚焦被同一件事骚扰。
  const [confirmHint, setConfirmHint] = useState<{
    tabId: string;
    count: number;
  } | null>(null);
  const shownConfirmSigRef = useRef("");
  useEffect(() => {
    if (!terminalRunInputs.some((r) => r.attention === "confirm")) {
      shownConfirmSigRef.current = "";
    }
  }, [terminalRunInputs]);
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    let timer: number | undefined;
    void getCurrentWindow()
      .onFocusChanged(({ payload: focused }) => {
        if (cancelled) return;
        setAppInFront(focused);
        if (!focused) return;
        const confirms = useAppStore
          .getState()
          .terminalRunInputs.filter((r) => r.attention === "confirm");
        if (confirms.length === 0) return;
        const sig = confirms
          .map((r) => r.tabId)
          .sort()
          .join("|");
        if (sig === shownConfirmSigRef.current) return;
        shownConfirmSigRef.current = sig;
        setConfirmHint({ tabId: confirms[0].tabId, count: confirms.length });
        window.clearTimeout(timer);
        timer = window.setTimeout(() => setConfirmHint(null), 10_000);
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = () => fn();
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
      window.clearTimeout(timer);
    };
  }, []);

  // 定时雷达运行完成 → OS 通知（scheduler.rs 的 scheduler-run-done；summary 后端已脱敏）。
  // 只负责通知：工作区页 ScheduleSection 自行监听同一事件刷新列表。
  // 跑完但没有新内容不弹（2026-10-23）；被自动暂停一定弹，正文写原因。
  // 补跑开始（scheduler-run-started 且 trigger=catchup）另弹一条，说明原定时刻。
  useEffect(() => {
    const offDone = safeListen<SchedulerRunDonePayload>("scheduler-run-done", (e) => {
      const enabled =
        useAppStore.getState().settings?.notificationsEnabled ?? true;
      if (!enabled || !shouldNotifyRunDone(e.payload)) return;
      void fireScheduleNotification(
        runDoneNotifyTitle(
          baseName(e.payload.projectRoot),
          e.payload.status,
          e.payload.scheduleName ||
            (e.payload.skill === LIT_WATCH_SLOT ? "文献雷达" : "定时任务"),
          Boolean(e.payload.autoPaused),
        ),
        runDoneNotifyBody(e.payload.autoPaused || e.payload.summary),
        {
          projectRoot: e.payload.projectRoot,
          scheduleId: e.payload.scheduleId,
          skill: e.payload.skill,
          focus:
            e.payload.skill === LIT_WATCH_SLOT && !e.payload.autoPaused
              ? "lit"
              : "schedule",
        },
      );
    });
    const offStarted = safeListen<SchedulerRunStartedPayload>("scheduler-run-started", (e) => {
      if (e.payload.trigger !== "catchup") return;
      const enabled =
        useAppStore.getState().settings?.notificationsEnabled ?? true;
      if (!enabled || !e.payload.projectRoot) return;
      const note = catchupNotify(
        e.payload.scheduleName || "定时任务",
        baseName(e.payload.projectRoot),
        e.payload.scheduledFor,
        e.payload.missed ?? 0,
      );
      void fireScheduleNotification(note.title, note.body, {
        projectRoot: e.payload.projectRoot,
        scheduleId: e.payload.scheduleId,
        focus: "schedule",
      });
    });
    return () => {
      offDone();
      offStarted();
    };
  }, []);

  // 机构窗口「⤓ 保存 PDF 到 Mesa」→ 自动入库（inst_access 中继）。带落盘语境的
  // （从清单/雷达「窗口打开」进入）直接写进对应项目 papers/ 并登记资源；无语境的
  // 只暂存，提示回项目手动「关联本地 PDF」。反馈双通道：OS 通知（锦上添花）+
  // 应用内横幅（权限被拒时不静默，2026-09-17 审计）；失败必须可见——原文件已
  // 进回收站，用户得知道去哪儿找回
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    listen<{
      path: string;
      size: number;
      projectRoot: string;
      fileNameHint: string;
    }>("inst-pdf-relayed", (e) => {
      const { path, projectRoot, fileNameHint } = e.payload;
      if (!projectRoot) {
        void fireScheduleNotification(
          "PDF 已在 Mesa 暂存",
          "回到项目页用「关联本地 PDF」选中导入这份文件",
          {},
        );
        pushRelayToast(
          {
            kind: "attention",
            text: "PDF 已在 Mesa 暂存",
            detail: "回到项目页用「关联本地 PDF」选中导入这份文件",
          },
          15000,
        );
        return;
      }
      void invoke<{ name: string }>("inst_save_relayed_pdf", {
        projectRoot,
        path,
        fileNameHint: fileNameHint || "paper",
      })
        .then((res) => {
          fireScheduleNotification(
            `已存进 papers/：${res.name}`,
            "文献全文已落盘并登记进项目资源",
            { projectRoot },
          );
          pushRelayToast(
            { kind: "ok", text: `已存进 papers/：${res.name}` },
            8000,
          );
        })
        .catch((err) => {
          fireScheduleNotification("PDF 入库失败", String(err), {
            projectRoot,
          });
          pushRelayToast({
            kind: "err",
            text: "PDF 入库失败",
            detail: `${String(err)}——原文件在回收站或下载文件夹，可用「关联本地 PDF」重新导入`,
          });
        });
    })
      .then((u) => {
        if (cancelled) {
          u();
          return;
        }
        unlisten = u;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // 收货需人知道的事：文件名没对上号的兜底关联（原件留在下载夹）、下载晚了
  // 错过 90 秒窗——横幅给「一键收进」/指引，不再零反馈（2026-09-17 审计）
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    listen<{
      reason: string;
      path: string;
      projectRoot: string;
      title: string;
      fileName: string;
      candidates?: { title: string; projectRoot: string }[];
    }>("inst-pdf-attention", (e) => {
      const { reason, path, projectRoot, title, fileName, candidates } =
        e.payload;
      if (reason === "fallback") {
        pushRelayToast(
          {
            kind: "attention",
            text: `窗内只开了这一篇，已收进「${title.slice(0, 30)}」`,
            detail: `文件名 ${fileName} 与清单没对上号（原件保留在下载文件夹）；收错了就删掉 papers/ 里这份，再用「关联本地 PDF」按正确篇目导入`,
          },
          30000,
        );
      } else if (reason === "ambiguous") {
        const picks = (candidates ?? []).slice(0, 6);
        pushRelayToast({
          kind: "attention",
          text: `收到 ${fileName}，刚才开了多篇，挂到哪篇？`,
          detail: "文件还在下载文件夹，点一篇才收进；不对就关掉用行上「关联」",
          choices: picks.map((c) => ({
            projectRoot: c.projectRoot,
            path,
            title: c.title,
          })),
        });
      } else {
        pushRelayToast({
          kind: "attention",
          text: `下载晚了，${fileName} 没被自动收进（90 秒窗已过）`,
          detail:
            "文件还在下载文件夹；确认无误可一键收进，或到清单行用「关联本地 PDF」",
          collect: { projectRoot, path, title },
        });
      }
    })
      .then((u) => {
        if (cancelled) {
          u();
          return;
        }
        unlisten = u;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // 目标产出待验收 → OS 通知（runs.rs 的 goal-review-ready；回合结束冻结后提升待验收时发出）。
  // 交互式 CLI 交付后不退出进程，没有这个通知用户无从知道可以验收了。
  useEffect(() => {
    return safeListen<{
      taskId: string;
      runId: string;
      goalName: string;
      projectRoot: string;
    }>("goal-review-ready", (e) => {
      const enabled =
        useAppStore.getState().settings?.notificationsEnabled ?? true;
      if (!enabled) return;
      void fireScheduleNotification(
        `目标「${e.payload.goalName}」的产出待验收`,
        "Agent 已完成一轮，去看看要不要写进项目",
        { projectRoot: e.payload.projectRoot, taskId: e.payload.taskId },
      );
    });
  }, []);

  // 启动底色跟随主题：把「浅色与否」持久化给 index.html 首帧前的同步脚本读
  //（下次启动过渡与主题同色系，不深浅跳变；没存过值时脚本回落系统外观）。
  // settings 未载入时不写——isLightTheme(undefined) 恒 false，会把浅色用户错记成深色
  useEffect(() => {
    if (!settings) return;
    try {
      localStorage.setItem("ccodeBootTheme", lightChrome ? "light" : "dark");
    } catch {
      /* 隐私模式写不进：下次启动回落系统外观 */
    }
  }, [settings, lightChrome]);

  // 导航形态（设置页可选）：设置载入后只应用一次，之后用户手动切换不受影响。启动去处见下面 bootDataReady 之后那段
  const startPageAppliedRef = useRef(false);
  useEffect(() => {
    if (startPageAppliedRef.current || !settings) return;
    startPageAppliedRef.current = true;
    const legacyCollapsed = localStorage.getItem("ccode.navCollapsed") === "1";
    const mode = resolveStartupNavMode(
      settings.startupNavMode,
      legacyCollapsed,
    );
    const store = useAppStore.getState();
    if (mode === "hidden") {
      store.enterChromeHidden();
    } else {
      store.setNavCollapsed(mode === "collapsed");
      if (store.chromeHidden) store.exitChromeHidden();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings]);

  // 启动过渡（2026-10-16 用户拍板）：首屏数据（连接/会话/项目/最近目录/设置）就位前
  // 保持 index.html 同款字标占位，就位后应用树才挂载——工作台的项目和最近会话不再
  // 先出空列表再弹出。2.5s 硬顶：后端卡死也放行（宁可空列表，不困在过渡里）。
  // 更新检查/依赖体检不进闸（网络/外部命令不该拖长过渡）。
  const [bootDataReady, setBootDataReady] = useState(false);
  const [bootCapReached, setBootCapReached] = useState(false);
  useEffect(() => {
    const cap = setTimeout(() => setBootCapReached(true), 2500);
    return () => clearTimeout(cap);
  }, []);

  // 启动时进入（设置 → 通用，start-page.ts）：工作台 / 上次的对话 / 上次的项目 / 新对话。
  // 等首屏数据就位再定——「上次的项目」要项目列表，「新对话」要连接列表挑默认 Agent。只做一次。
  // 数据就位时与 setBootDataReady 同一批定下页面：应用树第一帧就是去处，不先画一帧工作台再跳
  //（放在挂载后的 effect 里定，启动遮罩淡出时会透出那一帧工作台）
  const startActionAppliedRef = useRef(false);
  const applyStartAction = useCallback(() => {
    const store = useAppStore.getState();
    if (startActionAppliedRef.current || !store.settings) return;
    startActionAppliedRef.current = true;
    const read = (key: string) => {
      try {
        return localStorage.getItem(key);
      } catch {
        return null;
      }
    };
    const action = resolveStartAction(store.settings.startPage, {
      hasLastChat: parseRecoverableTerminalState(read(TERMINAL_TABS_STORAGE_KEY)).tabs.length > 0,
      lastProjectPath: read(LAST_PROJECT_KEY),
      projectPaths: store.projectPaths,
      lastPlace: parseLastPlace(read(LAST_PLACE_KEY)),
      isWindows: IS_WINDOWS,
    });
    if (action.kind === "last-chat") store.setPage("terminal");
    else if (action.kind === "project" && action.path) openProject(action.path);
    else if (action.kind === "new-chat") void openQuickChat();
  }, []);
  useEffect(() => {
    if (!startActionAppliedRef.current) return;
    try {
      if (page === "terminal") {
        const st = useAppStore.getState();
        const main = st.terminalRunInputs.find((t) => t.tabId === st.terminalActiveTabId && t.reuseKey?.startsWith("project-main:"));
        localStorage.setItem(LAST_PLACE_KEY, serializeLastPlace(main
          ? { kind: "project", path: main.cwd }
          : { kind: "chat" }));
      } else if (page === "workspaces" && contextLabel?.projectPath) {
        localStorage.setItem(LAST_PLACE_KEY, serializeLastPlace({
          kind: "project", path: contextLabel.projectPath, ownerStepIndex: null,
        }));
      }
    } catch {
      /* 隐私模式写不进只影响下次启动 */
    }
  }, [page, contextLabel?.projectPath, terminalActiveTabId]);

  // 兜底：2.5s 硬顶先放行（数据没就位）或设置晚到时，在这里补定
  useEffect(() => {
    if (settings && (bootDataReady || bootCapReached)) applyStartAction();
  }, [settings, bootDataReady, bootCapReached, applyStartAction]);

  useEffect(() => {
    // 各加载的 catch 已就地弹 toast 并把 promise 救回 resolved，allSettled 只等完成
    void Promise.allSettled([
      loadAll().catch((e) => toast(`连接加载失败：${String(e)}`, "warning")),
      loadSessions().catch((e) =>
        toast(`会话加载失败：${String(e)}`, "warning"),
      ),
      loadProjects().catch(() =>
        toast("项目列表加载失败，可稍后重试", "warning"),
      ),
      loadRecentRepos().catch(() =>
        toast("最近目录加载失败，可稍后重试", "warning"),
      ),
      // 设置（含主题）在启动时加载并应用——主题就位后应用树才亮相，无明暗闪变
      loadSettings()
        .then(() => {
          // 设置失败时不绕过原代理策略出网；修复设置后再由用户检查更新。
          checkAppUpdate().catch(() =>
            toast("应用更新检查失败，可稍后重试", "warning"),
          );
        })
        .catch((e) => toast(`设置加载失败：${String(e)}`, "warning")),
    ]).then(() => {
      applyStartAction();
      setBootDataReady(true);
      // 首屏就绪后静默探测 CLI / 内置技能更新，供左下角「设置与工具」面板显示小提示
      void useAppStore.getState().refreshToolUpdateBadges();
    });
    // 依赖体检（git/node/安装渠道）：缺 git 时收件箱常驻「依赖」条目；失败静默不阻塞首屏
    useAppStore.getState().refreshDepCheck();
  }, [
    loadAll,
    loadSessions,
    loadProjects,
    loadRecentRepos,
    loadSettings,
    checkAppUpdate,
    applyStartAction,
  ]);

  // 前端未捕获异常上报到进程内日志缓冲（设置页「诊断」可见）；同消息 5s 去重防刷屏
  useEffect(() => {
    const last = new Map<string, number>();
    const report = (source: string, message: string) => {
      const now = Date.now();
      if (now - (last.get(message) ?? 0) < 5000) return;
      last.set(message, now);
      // 顺手淘汰 1 分钟前的旧条目，避免 Map 只增不清
      for (const [m, t] of last) {
        if (now - t > 60_000) last.delete(m);
      }
      invoke("log_event", { level: "error", source, message }).catch(() => {});
    };
    const onError = (e: ErrorEvent) => {
      report("onerror", `${e.message} @ ${e.filename}:${e.lineno}`);
    };
    const onRejection = (e: PromiseRejectionEvent) => {
      if (isCancellationRejection(e.reason)) {
        e.preventDefault();
        return;
      }
      const r = e.reason;
      report(
        "unhandledrejection",
        r instanceof Error ? (r.stack ?? r.message) : String(r),
      );
    };
    // 内容安全策略拦下的加载 / 脚本：生产 CSP 比开发版严（没有 unsafe-inline 和本地 ws），
    // 只在安装版出的「什么都没发生」靠这条留痕（没有开发者工具可看）
    const onCsp = (e: SecurityPolicyViolationEvent) => {
      report("csp", `${e.effectiveDirective} 拦下 ${e.blockedURI || "内联内容"} @ ${e.sourceFile}:${e.lineNumber}`);
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    document.addEventListener("securitypolicyviolation", onCsp);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
      document.removeEventListener("securitypolicyviolation", onCsp);
    };
  }, []);

  // 跨实例同步：窗口重新聚焦/可见时重拉配置、设置与会话（2s 节流）。
  // 双开场景（worktree 演示）里另一个实例的改动能即时反映过来。
  // 分级：聚焦只拉轻量（配置/设置/项目/最近目录）；会话列表不在这里拉——
  // 一次聚焦全量重扫九个 Agent 的会话文件（10s 缓存过期时含 zstd 解压）会周期性
  // 打满 CPU、把打字卡死（2026-09-13 排查结论）。会话新鲜度由各消费方各自负责：
  //   对话页 SessionsPage 可见期 8s 轮询 + 归档/改名等操作后 loadSessions(true)；
  //   终端页 TerminalPage 会话落盘/停止时 loadSessions(true)；
  //   工作台/项目页读 store 里最近一份，不追求聚焦即时。
  // 新增会话消费方时请遵守同一约定（自己轮询或操作后强刷），不要把 loadSessions
  // 加回本 effect。
  useEffect(() => {
    let last = 0;
    const sync = () => {
      const now = Date.now();
      if (now - last < 2000) return;
      last = now;
      loadAll().catch(() => toast("配置同步失败，可稍后重试", "warning"));
      loadSettings().catch(() => toast("设置同步失败，可稍后重试", "warning"));
      loadProjects().catch(() => toast("项目同步失败，可稍后重试", "warning"));
      loadRecentRepos().catch(() =>
        toast("最近目录同步失败，可稍后重试", "warning"),
      );
    };
    const onVis = () => {
      if (document.visibilityState === "visible") sync();
    };
    window.addEventListener("focus", sync);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("focus", sync);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [loadAll, loadProjects, loadRecentRepos, loadSettings]);

  // 应用更新：开着期间定时重查、回到前台补查；失败不弹提示（状态照常写进设置 → 更新）
  useEffect(() => {
    // 启动那次与本 effect 同时发出，起点按挂载时刻算，启动失败时不会一回前台就再查
    let lastAttempt = Date.now();
    const maybeCheck = (minGapMs: number) => {
      if (document.hidden) return;
      const s = useAppStore.getState();
      const now = Date.now();
      if (
        !shouldRecheckAppUpdate({
          status: s.appUpdateStatus,
          installing: isAppUpdateInstallInFlight(),
          lastCheckAt: Math.max(lastAttempt, s.appUpdateCheckedAt ?? 0),
          now,
          minGapMs,
        })
      )
        return;
      lastAttempt = now;
      void s.checkAppUpdate().catch(() => {});
    };
    const timer = window.setInterval(
      () => maybeCheck(APP_UPDATE_RECHECK_INTERVAL_MS),
      APP_UPDATE_RECHECK_TICK_MS,
    );
    const onFocus = () => maybeCheck(APP_UPDATE_FOCUS_RECHECK_MS);
    const onVis = () => {
      if (document.visibilityState === "visible") onFocus();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  // 方案 C 单层贯通顶栏：展开侧栏时顶栏按侧栏宽度无缝切分为「左玻璃顶 + 右画布顶」
  const expandedRail = !chromeHidden && !collapsed;

  return (
    <BootGate ready={bootDataReady || bootCapReached}>
      <ErrorBoundary>
        <div
          className="ccode-app-shell relative flex h-full flex-col overflow-hidden text-l2"
          data-nav={collapsed ? "icons" : "expanded"}
          data-chrome={lightChrome ? "light" : "dark"}
          data-chrome-clear={chromeOpacityScale(settings?.chromeOpacity) === 0 ? "1" : undefined}
          data-nav-hidden={chromeHidden ? "true" : undefined}
          data-window-inactive={!appInFront ? "true" : undefined}
          /* macOS 全屏：壳改实心底（App.css 同名规则）。全屏空间里窗口后面只剩桌面壁纸，
             材质透上来的就是整面壁纸色 */
          data-fullscreen={macFullscreen ? "true" : undefined}
          /* 进 / 出全屏的系统动画期间底色淡变，过后撤掉（换主题等不跟着慢） */
          data-fullscreen-anim={macFullscreenAnimating ? "true" : undefined}
          data-chat-accent={normalizeChatAccent(settings?.chatAccent)}
          data-chat-scrollbar={normalizeChatScrollbar(settings?.chatScrollbar)}
          /* 侧栏 / 顶栏罩色的系数。只写这一个变量，各主题的基数留在 App.css 里乘——
           深浅、图标态三套基数不同，JS 不该持有它们（见 chrome-opacity.ts）。
           值经 normalize 过：存量配置里可能是白名单外的数，直接乘会让罩色跑飞。 */
          style={
            {
              "--ccode-chrome-scale": chromeOpacityScale(
                settings?.chromeOpacity,
              ),
              ...chatStyleVars(settings ?? {}, IS_WINDOWS),
            } as React.CSSProperties
          }
        >
          {/* 收货反馈横幅：成功自动消失，失败/需注意常驻可处理（见 RelayToasts 注释） */}
          <RelayToasts
            toasts={relayToasts}
            onDismiss={dismissRelayToast}
            onCollect={collectRelayToast}
          />
          {/* 2026-12-04 方案 C 单层贯通顶栏（42px）：展开侧栏时左侧与侧栏同宽同透色玻璃、右缘 0.5px 竖线齐平，
              右侧直接涂主画布色与主内容区无缝融合，对话标题与右上操作经 portal 直接落入本栏，彻底告别双层顶栏。 */}
          <header
            data-tauri-drag-region={IS_MAC || IS_WINDOWS ? true : undefined}
            data-island={
              chromeHidden
                ? islandExpanded
                  ? "expanded"
                  : "hidden"
                : undefined
            }
            className={`ccode-titlebar flex h-[42px] shrink-0 items-center ${
              !expandedRail &&
              (page === "terminal" ||
                page === "workspaces" ||
                page === "workbench" ||
                page === "sessions" ||
                page === "profiles" ||
                page === "skills" ||
                page === "mcp" ||
                page === "stats")
                ? "border-b border-hairline"
                : ""
            }`}
          >
            <div
              data-tauri-drag-region={IS_MAC || IS_WINDOWS ? true : undefined}
              style={expandedRail ? { width: railWidth } : undefined}
              className={`ccode-titlebar-side relative flex h-full shrink-0 items-center gap-1 ${
                expandedRail
                  ? // 窗口态左边由红绿灯占着，按钮靠侧栏右缘；全屏时系统收起红绿灯，按钮改靠左，免得左上角空一块
                    `${IS_MAC && !macFullscreen ? "justify-end" : "justify-start"} border-r border-hairline pr-2.5 ${railDragging ? "" : "transition-[width] duration-150"}`
                  : "min-w-0 pr-2"
              } ${macOverlayPadClass(IS_MAC, macFullscreen, "pl-3")}`}
            >
              {!chromeHidden && (
                <>
                  <button
                    type="button"
                    onClick={handleToggleNavRail}
                    title={collapsed ? "展开侧栏" : "收起为图标"}
                    aria-label={collapsed ? "展开侧栏" : "收起为图标"}
                    className="flex size-7 shrink-0 items-center justify-center rounded-md text-l2 transition-colors hover:bg-hover hover:text-l1"
                  >
                    <PanelLeft size={15} strokeWidth={1.5} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() => openRailSearch(collapsed)}
                    title={`搜索对话和项目${keyHint("rail-search")}`}
                    aria-label="搜索对话和项目"
                    aria-haspopup="dialog"
                    className="flex size-7 shrink-0 items-center justify-center rounded-md text-l2 transition-colors hover:bg-hover hover:text-l1"
                  >
                    <NAV_ICONS.search size={15} strokeWidth={1.5} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    disabled={!canGoBack(navHistory)}
                    onClick={() => stepNav(-1)}
                    title={`后退（${IS_MAC ? "⌘[" : "Alt+←"}）`}
                    aria-label="后退"
                    className="flex size-7 shrink-0 items-center justify-center rounded-md text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:pointer-events-none disabled:opacity-35"
                  >
                    <ChevronLeft size={15} strokeWidth={1.5} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    disabled={!canGoForward(navHistory)}
                    onClick={() => stepNav(1)}
                    title={`前进（${IS_MAC ? "⌘]" : "Alt+→"}）`}
                    aria-label="前进"
                    className="flex size-7 shrink-0 items-center justify-center rounded-md text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:pointer-events-none disabled:opacity-35"
                  >
                    <ChevronRight size={15} strokeWidth={1.5} aria-hidden="true" />
                  </button>
                </>
              )}
              {shellPlacement.projectChip && (
                <TitlebarProjectChip
                  name={contextLabel?.project ?? null}
                  path={contextLabel?.projectPath ?? null}
                  onSelect={openProject}
                />
              )}
              {shellPlacement.activity === "titlebar" && (
                <RunActivityButton variant="titlebar" />
              )}
            </div>
            <div
              data-tauri-drag-region={IS_MAC || IS_WINDOWS ? true : undefined}
              className={`flex h-full min-w-0 flex-1 items-center ${
                expandedRail
                  ? `${
                      page === "workspaces"
                        ? "bg-rail2"
                        : page === "terminal"
                          ? "bg-chat-canvas"
                          : "bg-canvas"
                    } ${
                      page === "sessions"
                        ? "border-b border-hairline"
                        : page === "terminal" ||
                            page === "workspaces" ||
                            page === "workbench" ||
                            page === "profiles" ||
                            page === "skills" ||
                            page === "mcp" ||
                            page === "stats"
                          ? "border-b border-hairline/40"
                          : ""
                    }`
                  : ""
              }`}
            >
              <div
                data-tauri-drag-region={IS_MAC || IS_WINDOWS ? true : undefined}
                className={`flex h-full min-w-0 flex-1 items-center gap-2 ${
                  expandedRail
                    ? page === "terminal"
                      ? "pl-4"
                      : page === "sessions"
                        ? "pl-3.5"
                        : "pl-6"
                    : "pl-1"
                } ${IS_WINDOWS ? "pr-1" : "pr-3"}`}
              >
              <div
                id="ccode-titlebar-chat-title"
                data-tauri-drag-region={IS_MAC || IS_WINDOWS ? true : undefined}
                className="ccode-titlebar-side flex h-full min-w-0 flex-1 items-center gap-1.5"
              />
              <div className="ccode-titlebar-side relative z-3 ml-auto flex shrink-0 items-center gap-1">
                <div
                  id="ccode-titlebar-page-actions"
                  className="flex shrink-0 items-center gap-1 empty:hidden"
                />
                <span
                  aria-hidden="true"
                  className="ccode-titlebar-page-sep mx-0.5 h-3.5 w-px shrink-0 bg-hairline/80"
                />
                {chromeHidden && (
                  <TopbarHelpControl
                    open={helpOpen}
                    rootRef={helpRootRef}
                    onToggle={() => {
                      setHelpOpen((v) => !v);
                      setTitleInboxOpen(false);
                      setRailMenuOpen(false);
                    }}
                    onClose={() => setHelpOpen(false)}
                    onOpenFeedback={() => setFeedbackOpen(true)}
                    onOpenHelpDialog={(kind) => setHelpDialog(kind)}
                    onOpenHelpUrl={openHelpUrl}
                  />
                )}
                <TopbarQuickActions
                  paletteComboLabel={paletteComboLabel}
                  assistantComboLabel={assistantComboLabel}
                  hideChromeComboLabel={hideChromeComboLabel}
                  onBeforeAction={() => {
                    setHelpOpen(false);
                    setTitleInboxOpen(false);
                    setRailMenuOpen(false);
                  }}
                  onOpenPalette={() => setPaletteOpen(true)}
                  onOpenSettingsAppearance={() => {
                    useAppStore.getState().setSettingsSectionReq("appearance");
                    setSettingsOpen(true);
                  }}
                />
                {inboxGroups.length > 0 && (
                  <div
                    className="relative flex items-center gap-1.5"
                    ref={inboxRootRef}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setHelpOpen(false);
                        setRailMenuOpen(false);
                        setTitleInboxOpen((v) => !v);
                      }}
                      aria-expanded={titleInboxOpen}
                      className={`flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-micro ${
                        inboxUrgency === "blocking"
                          ? "ccode-titlebar-inbox-pill"
                          : inboxUrgency === "decide"
                            ? "ccode-titlebar-inbox-pill-decide"
                            : "ccode-titlebar-pill text-l2 hover:text-l1"
                      }`}
                      title={
                        inboxUrgency === "blocking"
                          ? `待处理（${inboxCount} 条，有需要你拍板的事项）`
                          : inboxUrgency === "decide"
                            ? `待处理（${inboxCount} 条，有结果可查看）`
                            : `待处理（${inboxCount} 条通知）`
                      }
                    >
                      {inboxUrgency === "blocking" ? (
                        <RunCaret state="confirm" decorative />
                      ) : inboxUrgency === "decide" ? (
                        <RunCaret state="unread" decorative />
                      ) : (
                        <span
                          className="size-1.5 shrink-0 rounded-full bg-l3"
                          aria-hidden="true"
                        />
                      )}
                      <span className="hidden sm:inline">待处理</span>
                      <span className="font-medium tabular-nums">{inboxCount}</span>
                    </button>
                    {titleInboxOpen && (
                      <InboxPopover
                        groups={inboxGroups}
                        totalCount={inboxCount}
                        bulkItems={bulkInboxItems}
                        queueRows={titleInboxQueue.rows}
                        queueGroups={titleInboxQueue.projectGroups}
                        align="right"
                        devPreviewActive={devInboxPreviewItems.length > 0}
                        onExitDevPreview={() => toggleDevInboxPreview(false)}
                        onClose={() => setTitleInboxOpen(false)}
                        onOpenQueueRow={(row) => {
                          if (row.kind !== "inbox" || !row.approval) {
                            setTitleInboxOpen(false);
                          }
                          titleInboxQueue.openQueueRow(row);
                        }}
                        onAnswerApproval={(row, decision) =>
                          titleInboxQueue.answerApproval(row, decision)
                        }
                        onDismissQueueRow={(row) => titleInboxQueue.dismissQueueRow(row)}
                        onRunAction={(item) => {
                          setTitleInboxOpen(false);
                          if (isDevInboxPreviewItem(item)) {
                            toast("开发版预览条目，不会真的跳转", "info");
                            return;
                          }
                          runInboxAction(item);
                        }}
                        onDismiss={(item) => {
                          if (isDevInboxPreviewItem(item)) {
                            dismissDevInboxPreviewItems([item.key]);
                            return;
                          }
                          if (item.key.startsWith("help:")) {
                            dismissHelpRequest(
                              item.key.slice("help:".length),
                              item.dismissSignature ?? "",
                            );
                          } else {
                            dismissInbox(item);
                          }
                        }}
                        onDismissBulk={(items) => {
                          const previewKeys = items
                            .filter((it) => isDevInboxPreviewItem(it))
                            .map((it) => it.key);
                          const realItems = items.filter(
                            (it) => !isDevInboxPreviewItem(it),
                          );
                          if (previewKeys.length > 0) {
                            dismissDevInboxPreviewItems(previewKeys);
                          }
                          if (realItems.length > 0) {
                            dismissInboxBulk(realItems);
                          }
                        }}
                      />
                    )}
                  </div>
                )}
                <span
                  aria-hidden="true"
                  className="ccode-titlebar-chat-sep mx-0.5 h-3.5 w-px shrink-0 bg-hairline/80"
                />
                <div
                  id="ccode-titlebar-chat-actions"
                  className="flex shrink-0 items-center gap-0.5 empty:hidden"
                />
              </div>
              </div>
              <div
                id="ccode-titlebar-right-pane"
                data-tauri-drag-region={IS_MAC || IS_WINDOWS ? true : undefined}
                className="ccode-titlebar-side flex h-full shrink-0 items-stretch empty:hidden"
              />
              {IS_WINDOWS && <WindowControls className="ccode-titlebar-win-controls relative z-3 shrink-0" />}
            </div>
            {chromeHidden && (
              <TopNavCapsule
                page={page}
                settingsOpen={settingsOpen}
                onPage={(p) => useAppStore.getState().goEntry(p)}
                onQuickChat={() => void openQuickChat()}
                onRestore={exitChromeHidden}
                hideDelayMs={navCapsuleDelay}
                displayMode={settings?.navCapsuleDisplayMode}
                visibleItems={settings?.navCapsuleVisibleItems}
                announcement={runAnnouncement}
                onAnnouncementClick={() => setPage("terminal")}
                onExpandedChange={setIslandExpanded}
              />
            )}
          </header>
          <div className="relative flex min-h-0 flex-1">
            {chromeHidden && (
              <div {...peekEdgeTrigger} aria-hidden="true" className="absolute bottom-0 left-0 top-0 z-20 w-2" />
            )}
            {railSearchHost && (collapsed || chromeHidden) && !peekRender.render && (
              <div className="hidden" aria-hidden="true">
                <ProjectTree
                  selectedRoot={contextLabel?.projectPath ?? null}
                  active={page === "workspaces"}
                  onSearchClosed={() => setRailSearchHost(false)}
                  onSelect={openProject}
                />
              </div>
            )}
            {peekRender.render && (
              <RailPeek
                closing={peekRender.exiting}
                left={chromeHidden ? 6 : (railRef.current?.offsetWidth ?? 56) + 6}
                width={railWidth}
                onClose={() => setRailPeekOpen(false)}
              >
                <div className="flex min-h-0 flex-1 flex-col">
                  <ProjectTree
                    selectedRoot={contextLabel?.projectPath ?? null}
                    active={page === "workspaces"}
                    liftCurrent
                    onSelect={openProject}
                  />
                </div>
              </RailPeek>
            )}
            {!chromeHidden && (
              <aside
                ref={railRef}
                style={collapsed ? undefined : { width: railWidth }}
                className={`ccode-app-rail relative flex min-h-0 shrink-0 flex-col overflow-visible border-r border-hairline ${
                  railDragging ? "" : "transition-[width] duration-150"
                } ${collapsed ? "w-14" : ""}`}
              >
                {/* 主导航：突出「新对话」主入口，底部轻留白分隔导航与会话树 */}
                <div className={`shrink-0 ${collapsed ? "px-1.5 pt-2" : "border-b border-hairline/45 px-2.5 pb-2 pt-2"}`}>
                  <RailTooltip label="新对话" collapsed={collapsed}>
                    <button
                      type="button"
                      onClick={() => void openQuickChat()}
                      aria-label="新对话"
                      title={`新对话：直接开一段空白对话，默认在随手聊里，可在输入框内换项目${keyHint("new-chat")}`}
                      className={`group/new relative mb-1 flex h-8 w-full items-center rounded-lg text-sm font-medium text-l1 transition-colors ${
                        collapsed
                          ? "justify-center hover:bg-hover"
                          : "border border-hairline/70 bg-l1/[0.04] px-2.5 hover:border-hairline hover:bg-l1/[0.08]"
                      }`}
                    >
                      <NAV_ICONS.quickChat
                        size={15}
                        strokeWidth={1.6}
                        className={`${collapsed ? "" : "mr-2.5 shrink-0"} text-l1`}
                        aria-hidden="true"
                      />
                      {!collapsed && (
                        <>
                          <span className="truncate">新对话</span>
                          <span className="ml-auto font-mono text-micro font-normal text-l4 opacity-0 transition-opacity group-hover/new:opacity-100">
                            {comboLabel(settings?.hotkeyNewChat ?? DEFAULT_NEW_CHAT_HOTKEY)}
                          </span>
                        </>
                      )}
                    </button>
                  </RailTooltip>
                  <RailTooltip label="新项目" collapsed={collapsed}>
                    <button
                      type="button"
                      onClick={() => openNewProject()}
                      aria-label="新项目"
                      title={`新项目：新建一个项目文件夹，或把已有文件夹登记成项目${keyHint("new-project")}`}
                      className={`relative mb-0.5 flex h-8 w-full items-center rounded-lg text-sm text-l1 transition-colors hover:bg-hover ${
                        collapsed ? "justify-center" : "px-2.5"
                      }`}
                    >
                      <NAV_ICONS.newProject
                        size={15}
                        strokeWidth={1.5}
                        className={`${collapsed ? "" : "mr-2.5 shrink-0"} text-l2`}
                        aria-hidden="true"
                      />
                      {!collapsed && <span className="truncate">新项目</span>}
                    </button>
                  </RailTooltip>
                  <RailTooltip label="专家团" collapsed={collapsed}>
                    <button
                      type="button"
                      onClick={() => setPage("workbench")}
                      aria-current={page === "workbench" ? "page" : undefined}
                      aria-label="专家团"
                      title={`专家团${keyHint("workbench")}`}
                      className={`relative mb-0.5 flex h-8 w-full items-center rounded-lg text-sm text-l1 transition-colors ${
                        collapsed ? "justify-center" : "px-2.5"
                      } ${
                        page === "workbench"
                          ? "ccode-rail-active bg-rail-sel font-medium"
                          : "hover:bg-hover"
                      }`}
                    >
                      <NAV_ICONS.workbench
                        size={15}
                        strokeWidth={1.5}
                        className={`${collapsed ? "" : "mr-2.5 shrink-0"} ${page === "workbench" ? "text-l1" : "text-l2"}`}
                        aria-hidden="true"
                      />
                      {!collapsed && <span className="truncate">专家团</span>}
                    </button>
                  </RailTooltip>
                  <RailTooltip label="对话管理" collapsed={collapsed}>
                    <button
                      type="button"
                      onClick={() => useAppStore.getState().goEntry("sessions")}
                      aria-current={page === "sessions" ? "page" : undefined}
                      aria-label="对话管理"
                      title={`对话管理：在所有项目的对话里搜索、筛选，也在那里归档、导出、批量整理${keyHint("sessions")}`}
                      className={`relative mb-0.5 flex h-8 w-full items-center rounded-lg text-sm text-l1 transition-colors ${
                        collapsed ? "justify-center" : "px-2.5"
                      } ${
                        page === "sessions"
                          ? "ccode-rail-active bg-rail-sel font-medium"
                          : "hover:bg-hover"
                      }`}
                    >
                      <NAV_ICONS.sessions
                        size={15}
                        strokeWidth={1.5}
                        className={`${collapsed ? "" : "mr-2.5 shrink-0"} ${page === "sessions" ? "text-l1" : "text-l2"}`}
                        aria-hidden="true"
                      />
                      {!collapsed && <span className="truncate">对话管理</span>}
                    </button>
                  </RailTooltip>
                  {collapsed && (
                    <RailTooltip
                      label={
                        contextLabel?.project
                          ? `项目 · ${contextLabel.project}`
                          : "项目"
                      }
                      collapsed={collapsed}
                    >
                      <button
                        type="button"
                        onClick={() => setPage("workspaces")}
                        aria-current={page === "workspaces" ? "page" : undefined}
                        aria-label="项目"
                        className={`relative mb-0.5 flex h-8 w-full items-center justify-center rounded-lg transition-colors ${
                          page === "workspaces"
                            ? "ccode-rail-active bg-rail-sel text-l1"
                            : "text-l2 hover:bg-hover hover:text-l1"
                        }`}
                      >
                        <NAV_ICONS.workspaces
                          size={15}
                          strokeWidth={1.5}
                          aria-hidden="true"
                          className={page === "workspaces" ? "text-l1" : "text-l3"}
                        />
                      </button>
                    </RailTooltip>
                  )}
                </div>

                {!collapsed && (
                  <div className="flex min-h-0 flex-1 flex-col pt-1">
                    <ProjectTree
                      selectedRoot={contextLabel?.projectPath ?? null}
                      active={page === "workspaces"}
                      onSelect={openProject}
                    />
                  </div>
                )}
                {collapsed && (
                  <div className="flex min-h-0 flex-1 flex-col px-1.5 pt-1.5">
                    <RailTooltip label="项目与对话" collapsed>
                      <button
                        type="button"
                        data-rail-peek-trigger
                        aria-label="项目与对话"
                        aria-expanded={peekVisible}
                        onClick={(e) => {
                          setRailPeekOpen(!peekVisible);
                          if (!peekVisible && e.detail === 0) useAppStore.getState().requestFocusRail();
                        }}
                        className={`flex h-8 w-full items-center justify-center rounded-md ${peekVisible ? "bg-rail-sel text-l1" : "text-l3 hover:bg-hover hover:text-l1"}`}
                      >
                        <ListTree size={15} strokeWidth={1.5} aria-hidden="true" />
                      </button>
                    </RailTooltip>
                    <div {...peekTrigger} className="min-h-0 flex-1" />
                  </div>
                )}

                {onboardingRail && (
                  <div className="shrink-0 px-2 pb-1.5">
                    <RailTooltip
                      label={`上手引导 ${onboardingRail.done}/${onboardingRail.total}${
                        onboardingRail.next ? ` · 下一步：${onboardingRail.next}` : ""
                      }`}
                      collapsed={collapsed}
                    >
                      <button
                        type="button"
                        onClick={() => setOnboardingWizardOpen(true)}
                        aria-label="上手引导"
                        className={`group relative flex w-full items-center rounded-lg text-left transition-colors ${
                          collapsed ? "h-8 justify-center" : "gap-2.5 px-2.5 py-1.5"
                        } ${
                          onboardingRail.open
                            ? "bg-rail-sel text-l1"
                            : "text-l2 hover:bg-hover hover:text-l1"
                        }`}
                      >
                        <OnboardingRing
                          done={onboardingRail.done}
                          total={onboardingRail.total}
                          size={20}
                        />
                        {!collapsed && (
                          <>
                            <span className="min-w-0 flex-1">
                              <span className="flex items-baseline justify-between gap-2 text-sm">
                                <span className="truncate font-medium">上手引导</span>
                                <span className="shrink-0 text-micro tabular-nums text-l3">
                                  {onboardingRail.done}/{onboardingRail.total}
                                </span>
                              </span>
                              {onboardingRail.next && (
                                <span className="block truncate text-micro text-l3">
                                  下一步：{onboardingRail.next}
                                </span>
                              )}
                            </span>
                            <ChevronRight
                              size={13}
                              strokeWidth={1.6}
                              aria-hidden="true"
                              className="shrink-0 text-l4 opacity-0 transition-all duration-150 group-hover:translate-x-0.5 group-hover:opacity-100"
                            />
                          </>
                        )}
                      </button>
                    </RailTooltip>
                  </div>
                )}

                {/* 侧栏统一底部操作坞（方案 A · 形态 1，2026-12-04）：
                    展开态有额度圆环时合并为单行（左下「⚙ 设置」+ 细竖线 + 右侧圆环横排），
                    未配置任何额度时自动退回整行「设置与工具」；图标侧栏保持竖排叠放 */}
                {(() => {
                  const railDockMerged = !collapsed && railQuotas.items.length > 0;
                  const launcherEl = (
                    <RailLauncher
                      collapsed={collapsed}
                      compact={railDockMerged}
                      page={page}
                      appVersion={appVersion}
                      open={railMenuOpen}
                      view={railMenuView}
                      rootRef={railMenuRootRef}
                      onToggle={() => {
                        setRailMenuOpen((v) => !v);
                        setRailMenuView("root");
                        setTitleInboxOpen(false);
                        setHelpOpen(false);
                      }}
                      onClose={() => {
                        setRailMenuOpen(false);
                        setRailMenuView("root");
                      }}
                      onSetView={setRailMenuView}
                      onNavigate={(id) => setPage(id)}
                      onOpenSettings={() => setSettingsOpen(true)}
                      onOpenFeedback={() => setFeedbackOpen(true)}
                      onOpenHelpDialog={(kind) => setHelpDialog(kind)}
                      onOpenHelpUrl={openHelpUrl}
                    />
                  );
                  return (
                    <div
                      ref={railDockRef}
                      data-rail-dock
                      data-rail-dock-merged={railDockMerged ? "1" : undefined}
                      className={`shrink-0 border-t border-hairline/75 ${
                        collapsed
                          ? "px-1.5 py-2"
                          : railDockMerged
                            ? "px-2.5 py-1.5"
                            : "px-2 py-2"
                      }`}
                    >
                      {railDockMerged ? (
                        <div className="flex items-center justify-between gap-2">
                          {launcherEl}
                          <RailQuotaStrip
                            collapsed={false}
                            inline
                            itemsOverride={railQuotas}
                            anchorContainerRef={railDockRef}
                            suppressPopover={railMenuOpen}
                            onOpenPopover={() => {
                              setRailMenuOpen(false);
                              setRailMenuView("root");
                            }}
                          />
                        </div>
                      ) : (
                        <>
                          <RailQuotaStrip
                            collapsed={collapsed}
                            itemsOverride={railQuotas}
                            suppressPopover={railMenuOpen}
                            onOpenPopover={() => {
                              setRailMenuOpen(false);
                              setRailMenuView("root");
                            }}
                          />
                          {launcherEl}
                        </>
                      )}
                    </div>
                  );
                })()}
                {!collapsed && (
                  <div
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="拖动改侧栏宽度，双击回默认"
                    title="拖动改侧栏宽度，双击回默认"
                    onPointerDown={startRailResize}
                    onDoubleClick={resetRailWidth}
                    className="absolute inset-y-0 right-0 z-10 w-1.5 cursor-col-resize transition-colors hover:bg-hairline"
                  />
                )}
              </aside>
            )}
            {titleInboxOpen && (
              <div
                className="fixed inset-0 z-20"
                onClick={() => setTitleInboxOpen(false)}
              />
            )}
            {helpOpen && (
              <div
                className="fixed inset-0 z-20"
                onClick={() => setHelpOpen(false)}
              />
            )}
            <main className="ccode-app-main min-h-0 min-w-0 flex-1">
              {/* 页面保持挂载，切换标签不销毁终端；未访问过的页不挂载（懒加载）。
                  工作台=概览、项目=选中课题详情（选中经 selectProjectReq 一次性请求，
                  由项目页消费选分组，与收件箱/对话页跳转同一条链） */}
              <div
                className={
                  page === "workbench" ? "flex h-full flex-col overflow-hidden" : "hidden"
                }
              >
                {visited.has("workbench") && (
                  <TitlebarPageContext.Provider value={page === "workbench" && !chromeHidden}>
                    <Suspense fallback={<PageLoading />}>
                      <ExpertTeamsPage visible={page === "workbench"} />
                    </Suspense>
                  </TitlebarPageContext.Provider>
                )}
              </div>
              {mountApprovalPanel && (
                <Suspense fallback={null}>
                  <WorkbenchApprovalPanel
                    approval={
                      titleInboxQueue.openApprovalRow?.kind === "inbox"
                        ? titleInboxQueue.openApprovalRow.approval
                        : null
                    }
                    project={titleInboxQueue.openApprovalRow?.project ?? null}
                    onClose={titleInboxQueue.closeApprovalPanel}
                    onAnswer={(decision) => {
                      if (titleInboxQueue.openApprovalRow) {
                        titleInboxQueue.answerApproval(titleInboxQueue.openApprovalRow, decision);
                      }
                    }}
                    onConversation={() => {
                      const row = titleInboxQueue.openApprovalRow;
                      titleInboxQueue.closeApprovalPanel();
                      setTitleInboxOpen(false);
                      if (row?.kind === "inbox") runInboxAction(row.item);
                    }}
                  />
                </Suspense>
              )}
              <div className={page === "workspaces" ? "h-full" : "hidden"}>
                {visited.has("workspaces") && (
                  <TitlebarPageContext.Provider value={page === "workspaces" && expandedRail}>
                    <Suspense fallback={<PageLoading />}>
                      <WorkspacesPage visible={page === "workspaces"} />
                    </Suspense>
                  </TitlebarPageContext.Provider>
                )}
              </div>
              <div
                className={
                  page === "profiles" ? "h-full overflow-auto" : "hidden"
                }
              >
                {visited.has("profiles") && (
                  <TitlebarPageContext.Provider value={page === "profiles" && !chromeHidden}>
                    <Suspense fallback={<PageLoading />}>
                      <ProfilesPage visible={page === "profiles"} />
                    </Suspense>
                  </TitlebarPageContext.Provider>
                )}
              </div>
              <div className={page === "terminal" ? `h-full${pageQuiet}` : "hidden"}>
                {visited.has("terminal") && (
                  <Suspense fallback={<PageLoading />}>
                    <TerminalPage visible={page === "terminal"} />
                  </Suspense>
                )}
              </div>
              <div className={page === "sessions" ? "h-full" : "hidden"}>
                {visited.has("sessions") && (
                  <TitlebarPageContext.Provider value={page === "sessions" && !chromeHidden}>
                    <Suspense fallback={<PageLoading />}>
                      <SessionsPage visible={page === "sessions"} />
                    </Suspense>
                  </TitlebarPageContext.Provider>
                )}
              </div>
              {/* 研讨页：不在导航里，侧栏课题下的研讨行 / 「去看看」/ 工作台经 showConsult 打开（2026-11-11） */}
              <div className={page === "consult" ? `h-full${pageQuiet}` : "hidden"}>
                {visited.has("consult") && (
                  <Suspense fallback={<PageLoading />}>
                    <ConsultPage visible={page === "consult"} />
                  </Suspense>
                )}
              </div>
              <div className={page === "skills" ? "h-full" : "hidden"}>
                {visited.has("skills") && (
                  <TitlebarPageContext.Provider value={page === "skills" && !chromeHidden}>
                    <Suspense fallback={<PageLoading />}>
                      <SkillsPage visible={page === "skills"} />
                    </Suspense>
                  </TitlebarPageContext.Provider>
                )}
              </div>
              <div
                className={page === "mcp" ? "h-full overflow-auto" : "hidden"}
              >
                {visited.has("mcp") && (
                  <TitlebarPageContext.Provider value={page === "mcp" && !chromeHidden}>
                    <Suspense fallback={<PageLoading />}>
                      <McpPage visible={page === "mcp"} />
                    </Suspense>
                  </TitlebarPageContext.Provider>
                )}
              </div>
              <div
                className={page === "stats" ? "h-full overflow-auto" : "hidden"}
              >
                {visited.has("stats") && (
                  <TitlebarPageContext.Provider value={page === "stats" && !chromeHidden}>
                    <Suspense fallback={<PageLoading />}>
                      <StatsPage visible={page === "stats"} />
                    </Suspense>
                  </TitlebarPageContext.Provider>
                )}
              </div>
            </main>
            {/* 右侧停靠位（2026-11-05 项目助手；2026-11-11 项目页文件栏同一位置轮流）：够宽时面板放进这里，主区让出宽度；不够宽仍是浮层抽屉 */}
            <div id="ccode-assistant-dock" className="flex h-full min-h-0 shrink-0" />
          </div>
          {paletteOpen && (
            <Suspense fallback={null}>
              <CommandPalette
                onClose={() => setPaletteOpen(false)}
                onQuickChat={() => void openQuickChat()}
                onHelp={(target) => {
                  if (target === "feedback") setFeedbackOpen(true);
                  else setHelpDialog(target);
                }}
              />
            </Suspense>
          )}
          {mountPhoneDialog && (
            <Suspense fallback={null}>
              <PhoneDropDialog />
            </Suspense>
          )}
          {mountHelpReq && (
            <Suspense fallback={null}>
              <HelpRequestDialog />
            </Suspense>
          )}
          <ProjectAssistantHost />
          <ProjectFilePaneHost />
          <ConsultHost />
          <ProjectSettingsHost />
          {mountPromptManager && (
            <Suspense fallback={null}>
              <PromptManager />
            </Suspense>
          )}
          <Modal
            open={settingsOpen}
            onClose={() => setSettingsOpen(false)}
            title="设置"
            bare
            panelClassName="ccode-settings-modal"
          >
            <Suspense fallback={<PageLoading />}>
              <SettingsPage
                visible={settingsOpen}
                mode="modal"
                onClose={() => setSettingsOpen(false)}
                onOpenFeedback={() => setFeedbackOpen(true)}
              />
            </Suspense>
          </Modal>
          {mountFeedback && (
            <Suspense fallback={null}>
              <FeedbackModal
                open={feedbackOpen}
                attachDiagnostics={feedbackDiag}
                prefill={feedbackPrefill}
                onClose={() => {
                  setFeedbackOpen(false);
                  setFeedbackDiag(null);
                  setFeedbackPrefill(null);
                }}
              />
            </Suspense>
          )}
          {mountHelpDialogs && (
            <Suspense fallback={null}>
              <HelpDiagnosticsDialog
                open={helpDialog === "diag"}
                onClose={() => setHelpDialog(null)}
                onOpenFull={() => {
                  setHelpDialog(null);
                  setSettingsSectionReq("diag");
                  setPage("settings");
                }}
                onAttachToFeedback={(path) => {
                  setHelpDialog(null);
                  setFeedbackDiag(path);
                  setFeedbackOpen(true);
                }}
              />
              <HelpUpdateDialog
                open={helpDialog === "update"}
                onClose={() => setHelpDialog(null)}
              />
              <HelpAboutDialog
                open={helpDialog === "about"}
                onClose={() => setHelpDialog(null)}
                onFeedback={() => {
                  setHelpDialog(null);
                  setFeedbackOpen(true);
                }}
                onCheckUpdate={() => setHelpDialog("update")}
              />
            </Suspense>
          )}
          {mountAskAi && (
            <Suspense fallback={null}>
              <AskAiModal />
            </Suspense>
          )}
          {/* 全局确认框宿主（confirmDialog）：z-70，压过一切覆盖层 */}
          <ConfirmDialogHost />
          {/* 系统隐私/通知权限引导宿主（openSystemPermissionGuide）：z-70 */}
          <SystemPermissionDialogHost />
          {/* 项目体检框（doctorGate）：z-60，在评审覆盖层之上、确认框之下 */}
          <DoctorDialogHost />
          {/* 上手引导：首次判定、全屏向导、每做完一步的提示 */}
          <OnboardingHost ready={bootDataReady} />
          <ToastHost />
          {/* 待确认跳转提醒条：通知正文点击无回调（桌面插件限制）的补位——
            窗口激活时有待确认就出现在右下角，点「去处理」直达终端标签 */}
          {confirmHint && (
            <div className="pointer-events-none fixed bottom-5 right-5 z-100 flex flex-col items-end">
              <div className="ccode-float-surface ccode-composer-popover pointer-events-auto flex items-center gap-2.5 px-3.5 py-2.5">
                {/* 等确认的琥珀光标放在最前（原先是一颗闪的黄点）：夹在句子中间读成破折号 */}
                <RunCaret state="confirm" decorative />
                <button
                  type="button"
                  className="min-w-0 text-left text-sm text-l1 transition-colors hover:underline"
                  onClick={() => {
                    setPage("terminal");
                    setFocusTabReq(confirmHint.tabId);
                    setConfirmHint(null);
                  }}
                >
                  {confirmHint.count > 1
                    ? `${confirmHint.count} 个 Agent 在等确认`
                    : "Agent 在等确认"}
                  <span className="ml-1.5 text-micro text-l4">点此去处理</span>
                </button>
                <button
                  type="button"
                  aria-label="关闭提醒"
                  className="ml-1 flex size-5 shrink-0 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1"
                  onClick={() => setConfirmHint(null)}
                >
                  ×
                </button>
              </div>
            </div>
          )}
        </div>
      </ErrorBoundary>
    </BootGate>
  );
}

/** 启动过渡闸（2026-10-16 用户拍板）：首屏数据未就位时渲染与 index.html 相同的
 *  字标占位——同 class 让 html:has 选择器仍走实心底，与 pre-React 占位无缝衔接；
 *  就位/硬顶后才挂载应用树，工作台的项目与最近会话直接满屏出现，不再先空后弹。
 *  换手时字标留一层 .boot-handoff 盖在应用上淡出，与应用淡入叠在一起（2026-10-23）。 */
function BootGate({
  ready,
  children,
}: {
  ready: boolean;
  children: React.ReactNode;
}) {
  if (ready)
    return (
      <>
        {children}
        <BootHandoff />
      </>
    );
  return <BootMark />;
}

// 与 index.html 的 boot-show（0.2s 延迟）/ boot-blink（1.1s 周期）同步改
const BOOT_SHOW_DELAY_MS = 200;
const BOOT_BLINK_MS = 1100;

/** 字标 Mesa + 琥珀光标。HTML 占位的动画从文档开始算起，React 换上的这一份用负
 *  animation-delay 接着它的进度走：淡入没到点就照样等、到了就停在显示态，光标接同一相位。
 *  挂载时刻只取一次——重渲染再改 delay 不会重启动画，只会让进度跳一截。 */
function BootMark() {
  const [now] = useState(() => performance.now());
  return (
    <div
      className="boot-splash"
      // 顶栏挂载前整块当拖拽区（同 index.html）；换手层不接点击，不影响挂好的应用
      data-tauri-drag-region="deep"
      style={{ animationDelay: `${BOOT_SHOW_DELAY_MS - now}ms` }}
    >
      <span>
        Mesa
        <i
          className="boot-caret"
          style={{ animationDelay: `${-(now % BOOT_BLINK_MS)}ms` }}
        />
      </span>
    </div>
  );
}

/** 换手层：只活一次淡出的时间，不接点击；用计时器卸载而不是 animationend——
 *  后者遇到动画被关掉就永远等不到，字会一直压在应用上。 */
function BootHandoff() {
  const [done, setDone] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setDone(true), 400);
    return () => clearTimeout(t);
  }, []);
  if (done) return null;
  return (
    <div className="boot-handoff" aria-hidden="true">
      <BootMark />
    </div>
  );
}

export default App;
