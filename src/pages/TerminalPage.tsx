import { loginScreenLabel, runBlocker, type RunBlocker } from "../run-blocker";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { safeListen } from "../safe-listen";
import { safeLocalGet, safeLocalRemove, safeLocalSet } from "../settings-storage";
import { openUrl } from "@tauri-apps/plugin-opener";
import { saveClipboardImage } from "../clipboard-image";
import { createImeLock } from "../ime-guard";
import { imageExtFromMime } from "../terminal-input";
import "@xterm/xterm/css/xterm.css";
import {
  sessionRuntimeKey,
  useAppStore,
  type PendingTerminal,
} from "../store";
import type { ProjectSurfaceTab } from "../project-surface";
import {
  DEFAULT_TOGGLE_SURFACE_HOTKEY,
  IS_MAC,
  IS_WINDOWS,
  closeChatCombo,
  comboLabel,
  eventMatchesCombo,
} from "../hotkeys";
import type { TerminalProgress } from "../terminal-notify";
import { forkChatMessages, forkPreviewCovered, sessionModeTier } from "../chat-handoff";
import {
  buildHandoffForkConfirmPrompt,
  checkSingleWriterGuard,
  describePermissionTransition,
  extractHandoffBriefManifest,
  findAsidePromotionOrigin,
  formatAsideSourceLabel,
  formatHandoffSummaryForkDraft,
  normalizePermissionTier,
  planForkExecution,
  recordAsidePromotion,
  toRelativeBriefPath,
  type AsideAskSeedRequest,
  type AsideSourceProvenance,
} from "../aside-fork-relay";
import { fileStamp, stampKey } from "../file-watch";
import { nativeModeAllowed, nativeRuntime, nativeStopViaChannel } from "../chat-fidelity";
import { AGENTS, type OfficialAccountStatusDto } from "../types";
import { channelContextUsage, channelTurnBroken, channelTurnOpen, interruptRoute, nativeRuntimeKind, nativeSwitchWarning, type ChannelReplyDecision } from "../chat-channel";
import { normSep, parentDir, pathKey, pathWithin as pathWithinDialect, previewRoot, revealFolderLabel, samePath } from "../path-utils";
import { cwdIsCodingWorktree } from "../coding-git";
import { loadCodingOverview } from "../components/CodingProjectView";
import { normalizeWorkMode } from "../work-mode";
import { confirmDialog, alertDialog, confirmDialogOpen } from "../components/ConfirmDialog";
import { markCoachTipSeen } from "../coach-tips";
import { noteMouseCloseChat, noteMouseToggleSurface } from "../components/shortcut-nudges";
import ContextMenu from "../components/ContextMenu";
import { draftKeyFor, readComposerDraft } from "../composer-drafts";
import { planScratchToProjectConversion } from "../first-use-discovery";
import { PROJECT_MAIN_KEY_PREFIX, isBlankChatTab, isProjectMainKeyFor, isScratchCwd, isThrowawayTab } from "../quick-chat";
import { planReviewEntry, projectReviewParagraphPath } from "../review-entry-routing";
import { chatProcessMenuItems, normalizeChatProcess } from "../chat-process";
import { openProjectMain } from "../quick-chat-launch";
import FileTree, { type DirEntryDto, type PathMutationEvent } from "../components/FileTree";
import type { SaveAsTargetSeed } from "../components/FileMaterialModal";
import ImagePreview from "../components/ImagePreview";
import GitPanel, { type GitSummary } from "../components/GitPanel";
import {
  ChatStopIcon,
  fieldClass,
  ghostActionClass,
  iconActionClass,
  LoadingRows,
  primaryActionClass,
} from "../components/PageFrame";
import { Modal } from "../components/Modal";
import { useClientOpen } from "../components/ClientOpenDialog";
import {
  ExternalTerminalDialog,
  type ExternalTerminalTarget,
} from "../components/ExternalTerminalDialog";
import { openButtonLabel } from "../client-open";
import { formatTabCloseWarning, tabCloseBlockers } from "../nav-history";
import {
  closeRightPaneModule,
  createInitialRightPaneState,
  extractSessionTouchedFiles,
  extractSessionWorkItems,
  openRightPaneModule,
  RIGHT_PANE_TABS_KEY,
  setTerminalDockMode,
  subscribeRightPaneModuleRequest,
  toggleRightPaneModule,
  toggleRightPaneOpen,
  type RightPaneModule,
  type RightPaneState,
} from "../right-pane";
import RightPaneTabBar, { type RightPaneLiveSummary } from "../components/RightPaneTabBar";
import RightPaneFileBar, {
  PreviewBreadcrumbPill,
  PreviewTrailingControls,
  RightPaneSecondaryFileTabs,
} from "../components/RightPaneFileBar";
import RightPaneOverview from "../components/RightPaneOverview";
import RightPaneLauncher from "../components/RightPaneLauncher";
import RightPaneTerminal from "../components/RightPaneTerminal";
import RightPanePreview from "../components/RightPanePreview";
import RightPaneResearchSignoff from "../components/RightPaneResearchSignoff";
import { SignoffNoProject } from "../components/RightPaneSignoffParts";
import RightPaneSchedules, { useProjectSchedulesSummary } from "../components/RightPaneSchedules";
import { useHasLegacyAssistantHistory } from "../components/ProjectAssistantHost";
import { openAdvancedProjectFlowSettings } from "../components/ResearchAdvancedFlowGate";
import RightPaneOverviewPane, { OverviewInspectorDrawer, OverviewTriggerButton } from "../components/RightPaneOverviewPane";
import ResearchChecklistButton from "../components/ResearchChecklistButton";
import ResearchProgressButton from "../components/ResearchProgressButton";
import { resolveProjectRoot } from "../workspace-flow";
import WorkspaceFlowStrip from "../components/WorkspaceFlowStrip";
import { computeSpaceLayout } from "../space-layout";
import RightPaneTasks, {
  type RightPaneTaskFilter,
  type RightPaneTasksFocus,
} from "../components/RightPaneTasks";
import { useScopedBackgroundTasks } from "../components/useScopedBackgroundTasks";
import { useCollabDesk } from "../components/useCollabDesk";
import { sanitizeDeskPaneIds } from "../collab-desk";
import { findWorktreeForCwd, loadPersistedDeskLayout } from "../collab-desk-layout";
import WorkspaceReviewView from "../components/WorkspaceReviewView";
const ReaderOverlay = lazy(() => import("../components/ReaderOverlay"));
import { buildWorkspaceTerminalRequest } from "../pipeline-start";
import type { SpotCheckSession } from "../spot-check";
import {
  buildReaderContextBrief,
  formatPdfExcerptPrompt,
  loadReaderGlobalLastLaunch,
  loadReaderLastLaunch,
  prependReaderContext,
  readerReuseKey,
  readerSessionFor,
  saveReaderLastLaunch,
} from "../reader";
import {
  projectAgentLaunch,
  READER_BINDING_SLOT,
  taskBindingLaunch,
  withProjectPreset,
} from "../project-agents";
import { defaultCommitMessage } from "../git-commit-message";
import { pickResumeProfile, skipDisconnectedOfficial } from "../resume-profile";
import {
  findResumeHolderTab,
  resolveResumeLaunch,
  resumeProfileChoice,
  shouldRelaunchResumeTab,
} from "../terminal-resume";
import { cachedOfficialAliases } from "../store";
import { toast } from "../toast";
import { makeFileQuote, type ChatQuote } from "../chat-navigation";
import type { ImageStageMode } from "../chat-image";
import { CROSS_REVIEW_KEY_PREFIX, crossReviewDoneText } from "../cross-review";
import type { ChecksDto } from "../research-checks";
import { EXITED_GRACE_MS, exitedCollectPass, idleStopPass, isExitedAgentTab } from "../idle-stop";
import { hasPendingAcpQueue } from "../acp-queue";
import { buildProtectedTabSet, planCloseViewOutcome, salvageUnrecoverableQueueToDraft, sameSessionLinkReport, subscribeSessionLifecycleAction } from "../session-tree-queue";
import { closeAsksFirst } from "../run-caret";
import { runLayout } from "../run-layout";
import { sidebarChatTitle, type RailStep } from "../sidebar-chats";
import { tidySessionTitle } from "../session-title";
import { lastContextSnapshot, lastContextTokens, type MesaCommand } from "../composer-assist";
import type { AsidePaneSummary, AsidePromotePayload } from "../chat-aside";
import { allLanesDone, FANOUT_EXPIRE_MS, FANOUT_STORAGE_PREFIX, lanesToHeal, type FanOutPending } from "../fan-out";
import { openTerminalInTurn } from "../terminal-queue";
import { slashCommandsFor } from "../slash-commands";
import { organizePdfExcerpt as organizePdfExcerptShared } from "../pdf-organize";
import { openFileInWindow, popOutFileToWindow } from "../file-window-open";
import { useNotePaired } from "../note-pdf-pair";
import { inTypingContext, projectFilePreviewKind } from "../project-files";
import {
  buildDocVisualCheckPrompt,
  isMissingDepVisualError,
  isVisualCheckableKind,
  type DocVisualRenderDto,
} from "../doc-visual-check";
import {
  buildDataPeekPrompt,
  isDataPeekPath,
  isMissingDepDataPeekError,
  type DataPeekSummaryDto,
} from "../data-peek";
import { DEFAULT_THEME_ID } from "../themes";
import { runtimeModelSwitch } from "../model-switch";
import {
  Activity,
  AppWindow,
  BookOpen,
  Columns2,
  Columns3,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FolderOpen,
  FolderPlus,
  GitFork,
  History,
  Maximize2,
  MessagesSquare,
  Minimize2,
  PanelRight,
  PanelTopOpen,
  Pencil,
  RefreshCw,
  Search, SlidersHorizontal,
  Sparkles,
  SquareArrowOutUpRight,
  MoreHorizontal,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import {
  debounceAllows,
  normalizeTurnDoneNotify,
  NOTIFY_BODY,
  NOTIFY_DONE_BODY,
  notifyKind,
  notifyTitle,
} from "../notify";
import {
  parseQuitCutOff,
  parseRecoverableTerminalState,
  pickCutOffTabs,
  QUIT_CUT_OFF_STORAGE_KEY,
  serializeQuitCutOff,
  serializeRecoverableTerminalState,
  TERMINAL_TABS_STORAGE_KEY,
} from "../terminal-tab-persistence";
import { forkSurface, historyGoesToTerminal, launchSurface, openSurfaceDefault, shouldSyncBlankTabSurface, topBarModeSpec, type TopBarModeSpec } from "../tab-surface";
import { invalidateResumeLookup } from "../quick-chat-launch";
import { isBrowserMcpName } from "../mcp-presets";
import { tabRunInput, type RunOverviewInput } from "../run-overview";
import type {
  ChatMessageDto,
  CodingOpDto,
  CodingOverviewDto,
  ConversationPageDto,
  GitCommitResultDto,
  HandoffTargetDto,
  McpServerDto,
  ProjectDto,
  RunDto,
  SessionMetaDto,
  WorkspaceDto,
  WorkspaceHealthDto,
  SurfaceMode,
} from "../types";
import type { PdfActionResult } from "../components/PdfPreview";
import { FileVersionsButton } from "../components/FileVersions";
import { FileVersionsPanel } from "../components/FileVersions";
import EvidenceReturnBar from "../components/EvidenceReturnBar";
import { EvidenceJumpContext } from "../citation-evidence";
import { useEvidenceJump } from "../use-evidence-jump";
import { useProjectPeerCoord } from "../components/useProjectPeerCoord";
import CollabMenuButton from "../components/CollabMenuButton";
import { UndeliveredMessagesBanner } from "../components/IndependentReviewPanel";
import {
  TerminalView,
  agentLabel,
  basename,
  buildXtermTheme,
  CHAT_PEEK_RATIO,
  DocxPreview,
  FilePreviewEditor,
  FILES_PREVIEW_MIN_WIDTH,
  FILES_SPLIT_KEY,
  FILES_TREE_DEFAULT_WIDTH,
  FILES_TREE_MIN_WIDTH,
  FILES_TREE_WIDTH_KEY,
  fireAttentionNotification,
  offerAddLitProject,
  pathWithin,
  PdfContinuousView,
  RIGHT_PANEL_DEFAULT_WIDTH,
  RIGHT_PANEL_MIN_WIDTH,
  RIGHT_PANEL_WIDTH_KEY,
  SlidesPreview,
  StableChatSurface,
  StableTerminalStatusBar,
  UnsupportedPreview,
  XlsxPreview,
} from "./TerminalView";
import type {
  FilesView,
  FocusTabActions,
  NativePermissionMode,
  SessionLinkState,
  TabLaunchPatch,
  TabStatus,
} from "./TerminalView";
export type {
  CliPermissionNote,
  ConnIssueState,
  QuotaLimitHint,
  FocusTabActions,
  LaunchPickState,
  NativePermissionMode,
  RelayPickState,
  SessionLinkState,
  TabLaunchPatch,
  TabStatus,
} from "./TerminalView";

interface Tab {
  reviewLifecycle?: string | null;
  id: string;
  /** 兜底空标签：不继承「上次启动」记录（关闭最后标签时使用） */
  skipSeed?: boolean;
  /** 从工作树「在此打开」/ 工作区创建时预填的启动目录 */
  initialCwd?: string;
  /** 工作区交接的附加 env（端口段） */
  initialExtraEnv?: Record<string, string>;
  /** 工作区交接的标签标题（工作区名 / run: 脚本名） */
  initialTitle?: string;
  /** 预填启动栏（会话恢复 / 工作区记住配置） */
  initialAgentId?: string;
  initialProfileId?: string;
  initialModel?: string;
  /** 会话恢复：pty_spawn 的 resumeSessionId */
  resumeSessionId?: string;
  /** 原生分叉的原会话（pty_spawn 的 forkSessionId）：第一次启动把它整段复制成新会话，launch 成功即清掉，不进持久化白名单 */
  forkSessionId?: string;
  /** 会话恢复：rollout 记下的 provider */
  resumeProvider?: string;
  /** 首次可见自动启动（会话恢复） */
  autoStart?: boolean;
  /** 已有 resume 标签但进程不在时，再点「继续」递增以重试启动 */
  resumeKick?: number;
  /** run 脚本：进入 shell 后立即写入的命令行 */
  prefillCommand?: string;
  /** run 脚本标签：自动开 shell 执行 prefillCommand */
  shellOnly?: boolean;
  /** 直接启动 Custom Runtime，不经过 shell */
  customRuntimeId?: string;
  /** 一键开步预填的首条指令（启动时注入，一次性；不进重启持久化白名单） */
  initialPrompt?: string;
  /** 「聊想法」只读模式标签：pty_spawn 注入只读/计划模式参数（不进持久化白名单） */
  readonly?: boolean;
  permission?: "discuss" | "write_tree";
  /** 只讨论是约定、不是这段对话的一档权限（2026-10-26）：目标不验收的「只讨论」、任务卡「聊想法」、MCP 登录。
      这类对话没有验收环，计划模式写完方案时方案卡不给开工、标签也不离开只讨论（要动手回项目页走开工 / 把目标改成可写）。
      仅内存标记，不进重启持久化白名单 */
  discussOnly?: boolean;
  /** 聊天权限徽标选的原生权限档（不进持久化白名单：完全访问不该跨重启自动带上）；null = 按本机设置 */
  permissionMode?: NativePermissionMode | null;
  /** 原生模式状态（默认聊天模式为 true，终端模式或自动回落/显式切终端后为 false；进持久化白名单） */
  nativeMode?: boolean;
  /** 冷启动首帧设置尚未落盘回来时的待定标签标记：设置读到后按工作界面预设（openSurface）填一次即清掉 */
  followSurfaceDefault?: boolean;
  /** 开工弹层的本次思考档覆盖（不进持久化白名单）：launch 经 pty_spawn
      effortOverride 注入；空 = 绑定逐模型策略/端点默认 */
  effort?: string | null;
  /** 分叉来源，仅用于解除只读时提示原会话是否仍在运行。 */
  forkSource?: { agent: string; sessionId: string };
  /** 应用重启后恢复出的元数据占位标签。 */
  restored?: boolean;
  /** 上次退出 Mesa 时这一轮做到一半（QUIT_CUT_OFF_STORAGE_KEY）：输入框上挂一行，接回或人收起后清掉 */
  cutOff?: boolean;
  /** 复用键（pendingTerminal.reuseKey 透传）：同 key 的重复开聊请求切换到本标签。
      仅内存标记，不进重启持久化白名单（恢复出的占位标签不参与复用——会话已断，新开更诚实） */
  reuseKey?: string;
  /** 步骤认领（pendingTerminal.stepName 透传）：launch 时以最终 agent/cwd 登记，
      让该标签产出的会话归到该步骤。仅内存标记，不进重启持久化白名单 */
  stepName?: string;
  /** 从哪一步开的（pendingTerminal.railStep 透传）：侧栏在会话认出来前把它挂在那一步下面。仅内存标记 */
  railStep?: RailStep;
  runId?: string;
  taskId?: string;
  /** 递增则把已挂载标签的启动栏改成 initialAgent/Profile/Model（见 TerminalView） */
  launchSeed?: number;
  /** 列表里点开、只看没接的对话（pendingTerminal.resumeLazy）：发第一句前离开就收掉（isThrowawayTab）。
      仅内存标记，不进重启持久化白名单 */
  preview?: boolean;
  /** 终端工作界面预设下点开历史对话（resumeLazy）先在聊天层浏览记录；发出第一句拉起终端进程后自动切到终端层 */
  resumeToTerminal?: boolean;
}

export default function TerminalPage({ visible }: { visible: boolean }) {
  const setPage = useAppStore((s) => s.setPage);
  const liveSessions = useAppStore((s) => s.liveSessions);
  /** 对话头写标题用（与侧栏同一份会话列表） */
  const headSessions = useAppStore((s) => s.sessions);
  const [initialState] = useState(() => {
    const saved = parseRecoverableTerminalState(
      safeLocalGet(TERMINAL_TABS_STORAGE_KEY),
    );
    // 读一次就删：之后还没处理的，下次退出时按标签上的 cutOff 再记
    const cutOff = parseQuitCutOff(safeLocalGet(QUIT_CUT_OFF_STORAGE_KEY));
    safeLocalRemove(QUIT_CUT_OFF_STORAGE_KEY);
    const openSurfaceSetting = useAppStore.getState().settings?.openSurface;
    if (saved.tabs.length === 0) {
      const tab: Tab = {
        id: crypto.randomUUID(),
        ...(openSurfaceSetting !== undefined
          ? { nativeMode: openSurfaceDefault(openSurfaceSetting) === "chat" }
          : { followSurfaceDefault: true }),
      };
      return { tabs: [tab], activeId: tab.id, extraPaneIds: [] as string[], deskLayout: null };
    }
    const restoredTabs: Tab[] = saved.tabs.map((tab) => ({
      id: tab.id ?? crypto.randomUUID(),
      initialCwd: tab.cwd,
      initialTitle: tab.label,
      initialProfileId: tab.profileId,
      initialModel: tab.model,
      initialAgentId: tab.customRuntimeId ? "custom" : tab.agentId,
      customRuntimeId: tab.customRuntimeId ?? undefined,
      // 原生分叉一句没发就关了 / 重启了：新会话还不存在，重启后再分一次（接它只会退回开一段没上下文的新对话）
      resumeSessionId: tab.customRuntimeId || tab.forkPending ? undefined : tab.sessionId ?? undefined,
      forkSessionId: tab.forkPending && tab.forkOf ? tab.forkOf : undefined,
      forkSource: tab.forkOf ? { agent: tab.agentId, sessionId: tab.forkOf } : undefined,
      runId: tab.runId ?? undefined,
      taskId: tab.taskId ?? undefined,
      reuseKey: tab.reuseKey ?? undefined,
      restored: true,
      ...(typeof tab.nativeMode === "boolean"
        ? { nativeMode: tab.nativeMode }
        : tab.customRuntimeId
          ? {}
          : openSurfaceSetting !== undefined
            ? { nativeMode: openSurfaceDefault(openSurfaceSetting) === "chat" }
            : { followSurfaceDefault: true }),
      cutOff: !!tab.id && cutOff.has(tab.id) && !!tab.sessionId && !tab.customRuntimeId && !tab.forkPending,
    }));
    const validIds = new Set(restoredTabs.map((t) => t.id));
    const deskLayout = loadPersistedDeskLayout(validIds);
    const activeId = deskLayout?.paneIds[0] ?? restoredTabs[saved.activeIndex]?.id ?? restoredTabs[0].id;
    const extraPaneIds = deskLayout ? deskLayout.paneIds.slice(1) : [];
    return {
      tabs: restoredTabs,
      activeId,
      extraPaneIds,
      deskLayout,
    };
  });
  const [tabs, setTabs] = useState<Tab[]>(initialState.tabs);
  const [activeId, setActiveId] = useState(initialState.activeId);
  const openSurfaceSetting = useAppStore((s) => s.settings?.openSurface);
  // 启动时清一次孤儿回放：崩溃/强退残留的 replay-* 只保留本次恢复的标签，
  // 否则目录随历史标签无限堆积（2026-10-10 修；正常运行中关标签即 drop，不靠这里）
  useEffect(() => {
    void invoke("prune_terminal_replays", {
      tabIds: initialState.tabs.map((t) => t.id),
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 终端上报的任务进度（OSC 9;4，kimi/grok/codebuddy 发）→ 标签条小徽章 */
  const [tabProgress, setTabProgress] = useState<
    Record<string, TerminalProgress | null>
  >({});
  // 下面三个传给 TerminalView 的回调必须引用稳定：内联箭头每渲染换引用会击穿
  // memo(TerminalView)，kimi 的 1Hz 进度帧把全部终端标签拖着重渲染
  //（2026-10-11 三轮审查）。值判重：state/progress 都没变不落新对象。
  const handleTabProgress = useCallback((tabId: string, p: TerminalProgress | null) => {
    setTabProgress((prev) => {
      const cur = prev[tabId];
      if (cur?.state === p?.state && cur?.progress === p?.progress) return prev;
      if (p === null && cur === undefined) return prev;
      const next = { ...prev, [tabId]: p };
      if (p === null && cur !== undefined) delete next[tabId];
      return next;
    });
  }, []);
  const forkChatRef = useRef(forkChat);
  forkChatRef.current = forkChat;
  const handleTabForkChat = useCallback((tabId: string) => {
    void forkChatRef.current(tabId);
  }, []);
  const handleNativeFallback = useCallback(
    (tabId: string, fb: { kind: "auth" | "compat"; reason: string; agentId: string }) => {
      if (fb.kind === "compat") {
        setTabs((prev) =>
          prev.map((t) => (t.id === tabId ? { ...t, nativeMode: false, followSurfaceDefault: false } : t)),
        );
        return;
      }
      // 登录态缺失：优先复用 connect-official.ts 的终端登录标签（reuseKey: login:<agent>）；没有登录命令再切当前标签到终端
      void (async () => {
        const label = AGENTS.find((a) => a.id === fb.agentId)?.label ?? fb.agentId;
        try {
          const st = await invoke<OfficialAccountStatusDto>("official_account_status", {
            agentId: fb.agentId,
          });
          if (st.supported && st.loginCommand) {
            const s = useAppStore.getState();
            s.setPendingTerminal({
              cwd: "~",
              extraEnv: { ...(st.loginEnv ?? {}) },
              title: `登录 ${label}`,
              prefillCommand: st.loginCommand,
              shellOnly: true,
              reuseKey: `login:${fb.agentId}`,
            });
            s.setPage("terminal");
            toast(`${label} 还没登录：已为你打开终端登录窗口，登录完成后回到这段对话重试`, "warning");
            return;
          }
        } catch {
          /* 查询失败退回切当前标签到终端 */
        }
        setTabs((prev) =>
          prev.map((t) => (t.id === tabId ? { ...t, nativeMode: false, followSurfaceDefault: false } : t)),
        );
        setSurfaceModeByTab((prev) => ({ ...prev, [tabId]: "terminal" }));
        toast(fb.reason, "warning");
      })();
    },
    [],
  );
  const [statuses, setStatuses] = useState<Record<string, TabStatus>>({});
  /** 没有商量复用键的标签（重启恢复、从侧栏点开的旧对话）：会话记录认出是商量任务书时给出那条记录，
   *  聊天层回复里的「开始」照样可点（discuss-step-start.ts） */
  const discussMetaOf = (t: Tab) => {
    if (t.reuseKey?.startsWith("discuss:")) return undefined;
    const st = statuses[t.id];
    if (!st?.sessionId) return undefined;
    const m = headSessions.find((x) => x.agent === st.agentId && x.sessionId === st.sessionId);
    return m?.stepRole === "discuss" && m.stepName ? m : undefined;
  };
  // 关闭守卫（关标签/关窗）在异步链路里取最新状态，避免闭包过期
  const statusesRef = useRef(statuses);
  statusesRef.current = statuses;
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  // 活跃标签兜底：关标签按渲染时的列表挑邻居，同一拍又加了标签时可能挑到已不在的 id，落到最后一个标签上
  useEffect(() => {
    if (tabs.length > 0 && !tabs.some((t) => t.id === activeId)) setActiveId(tabs[tabs.length - 1].id);
  }, [tabs, activeId]);
  // 多栏协作桌 / 分屏：extraPaneIds 非空即并排展示 2～4 栏完整对话（第 1 栏固定为 activeId，
  // 列宽比例与专注放大状态由 useCollabDesk 统一托管并支持重启自动复桌）。
  const [extraPaneIds, setExtraPaneIds] = useState<string[]>(initialState.extraPaneIds);
  /** 活跃 pane 对应的 tabId：右栏（文件/改动）与文件树跟随它，点击任意栏切换 */
  const [focusedPaneId, setFocusedPaneId] = useState<string | null>(
    initialState.extraPaneIds.length > 0 ? initialState.activeId : null,
  );
  const [deskLauncherOpen, setDeskLauncherOpen] = useState(false);
  const deskPresetReq = useAppStore((s) => s.deskPresetReq);
  // 各标签的当前对话数据（TerminalView 轮询后镜像上来）
  const [sessionByTab, setSessionByTab] = useState<
    Record<string, SessionLinkState>
  >({});
  // 文件树（在右栏文件窗格里）：是否显示隐藏文件、刷新信号
  const [showHidden, setShowHidden] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  /** 最近项目「真进入」：待注入活动标签启动栏的目录 */
  const [enterCwd, setEnterCwd] = useState<string | null>(null);
  // 右侧成果工作台：文件、改动各开各的窗格（对话头两个按钮），聊天留在主工作区。
  // 收缩态启动行可整体隐藏（全局偏好，2026-09-13）：身份信息底部状态栏都有，
  // 隐藏后标签栏出现召回钮；hidden 时恢复提示等一并在召回行里
  const [compactBarHidden, setCompactBarHidden] = useState(
    () => safeLocalGet("ccode.terminal.compactBar") === "1",
  );
  const toggleCompactBar = useCallback(() => {
    setCompactBarHidden((v) => {
      const next = !v;
      safeLocalSet("ccode.terminal.compactBar", next ? "1" : "0");
      return next;
    });
  }, []);
  // 统一右栏（Scheme D · 按需动态标签 + 概览浮层 + 空态启动页）：
  // 冷启动默认收起（2026-10-24），仅恢复上次打开过的标签集合，点 ◫ 或概览即按需展开
  const [rightPane, setRightPane] = useState<RightPaneState>(() => {
    let savedTabs: string[] = [];
    try {
      const raw = safeLocalGet(RIGHT_PANE_TABS_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) savedTabs = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      savedTabs = [];
    }
    return createInitialRightPaneState({ savedTabs, open: false });
  });
  const rightOpen = rightPane.open;
  const rightActive = rightPane.active;
  useEffect(() => {
    // 临时「对照」页签不持久化，重启后不留空标签
    safeLocalSet(RIGHT_PANE_TABS_KEY, JSON.stringify(rightPane.tabs.filter((t) => t !== "compare")));
  }, [rightPane.tabs]);
  const [bottomTerminalOpen, setBottomTerminalOpen] = useState(false);
  const [auxTermRightSlot, setAuxTermRightSlot] = useState<HTMLDivElement | null>(null);
  const [auxTermBottomSlot, setAuxTermBottomSlot] = useState<HTMLDivElement | null>(null);
  // 持久离屏容器：createPortal 始终锚定在此节点，切换右栏/底部停靠时只做 appendChild 搬运 DOM，绝不卸载重建 Shell
  const [auxTermHost] = useState<HTMLDivElement | null>(() => {
    if (typeof document === "undefined") return null;
    const el = document.createElement("div");
    el.className = "flex min-h-0 flex-1 flex-col";
    return el;
  });
  useLayoutEffect(() => {
    if (!auxTermHost) return;
    const target = rightPane.terminalDock === "bottom" ? auxTermBottomSlot : auxTermRightSlot;
    if (target && auxTermHost.parentElement !== target) {
      target.appendChild(auxTermHost);
    }
  }, [auxTermHost, rightPane.terminalDock, auxTermBottomSlot, auxTermRightSlot]);
  const [overviewAnchor, setOverviewAnchor] = useState<{ right: number; bottom: number } | null>(null);
  const [overviewDrawerOpen, setOverviewDrawerOpen] = useState(false);
  useEffect(() => { if (rightOpen) setOverviewDrawerOpen(false); }, [rightOpen]);
  const overviewTriggerRef = useRef<HTMLButtonElement>(null);
  const headMenuButtonRef = useRef<HTMLButtonElement>(null);
  const renameImeRef = useRef(createImeLock());
  useEffect(() => () => renameImeRef.current.dispose(), []);
  const [pendingPreviewUrl, setPendingPreviewUrl] = useState<string | null>(null);
  // 顶栏 ⋯ 菜单「在客户端打开 / 在外部终端继续 / 重命名对话」复用已有组件与后端命令
  const clientOpen = useClientOpen(visible);
  const [externalDialogTarget, setExternalDialogTarget] = useState<ExternalTerminalTarget | null>(null);
  const [renameModal, setRenameModal] = useState<{
    tabId: string;
    agent: string;
    sessionId: string;
    value: string;
    saving: boolean;
  } | null>(null);

  const [rightWidth, setRightWidth] = useState(() => {
    const saved = Number(safeLocalGet(RIGHT_PANEL_WIDTH_KEY));
    const width =
      Number.isFinite(saved) && saved > 0 ? saved : RIGHT_PANEL_DEFAULT_WIDTH;
    // 上限由挂载时的窗口尺寸动态钳制（见下方 resize 副作用），这里只保下限
    return Math.max(RIGHT_PANEL_MIN_WIDTH, width);
  });
  const [rightExpanded, setRightExpanded] = useState(false);
  const chromeHidden = useAppStore((s) => s.chromeHidden);
  const [assistantDocked, setAssistantDocked] = useState(false);
  const terminalRootRef = useRef<HTMLDivElement>(null);
  // 方案 C 单层贯通顶栏：对话标题、右上动作与右栏顶条直接 portal 进 App 42px 顶栏槽位，不再叠第二层栏
  const [titlebarSlots, setTitlebarSlots] = useState<{
    title: HTMLElement | null;
    actions: HTMLElement | null;
    rightPane: HTMLElement | null;
  }>({ title: null, actions: null, rightPane: null });
  useLayoutEffect(() => {
    if (!visible) {
      setTitlebarSlots((cur) =>
        cur.title || cur.actions || cur.rightPane
          ? { title: null, actions: null, rightPane: null }
          : cur,
      );
      return;
    }
    const title = document.getElementById("ccode-titlebar-chat-title");
    const actions = document.getElementById("ccode-titlebar-chat-actions");
    const rightPane = document.getElementById("ccode-titlebar-right-pane");
    setTitlebarSlots((cur) =>
      cur.title === title && cur.actions === actions && cur.rightPane === rightPane
        ? cur
        : { title, actions, rightPane },
    );
    const dockEl = document.getElementById("ccode-assistant-dock");
    if (!dockEl || typeof ResizeObserver === "undefined") {
      setAssistantDocked(Boolean(dockEl && dockEl.clientWidth > 0));
      return;
    }
    const syncDock = () => setAssistantDocked(dockEl.clientWidth > 0);
    const ro = new ResizeObserver(syncDock);
    ro.observe(dockEl);
    syncDock();
    return () => ro.disconnect();
  }, [visible]);
  // 两块宽度（run-layout.ts）：右栏宽度是偏好，实际宽度按运行页总宽现算，地方不够时只压右栏
  const [rootWidth, setRootWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const el = terminalRootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setRootWidth(el.clientWidth));
    ro.observe(el);
    setRootWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const normalRightWidthRef = useRef(rightWidth);
  // 各标签动作表（TerminalView 挂载时注册）：查找图标、聊天发送、改目录等
  const tabActionsRef = useRef(new Map<string, FocusTabActions>());
  const pendingChatInjectRef = useRef<{ tabId: string; prompt: string } | null>(
    null,
  );
  const [injectTick, setInjectTick] = useState(0);
  const registerActions = useCallback((id: string, a: FocusTabActions) => {
    tabActionsRef.current.set(id, a);
    if (pendingChatInjectRef.current?.tabId === id) {
      setInjectTick((n) => n + 1);
    }
  }, []);

  const persistRightOpen = useCallback((next: boolean) => {
    setRightPane((prev) =>
      next ? (prev.open ? prev : toggleRightPaneOpen(prev)) : { ...prev, open: false },
    );
    safeLocalSet("ccode.terminal.rightOpen", next ? "1" : "0");
  }, []);

  const openRightModule = useCallback((id: RightPaneModule) => {
    if (id === "terminal") {
      let dockedBottom = false;
      setRightPane((prev) => {
        if (prev.terminalDock === "bottom") {
          dockedBottom = true;
          return prev;
        }
        return openRightPaneModule(prev, "terminal");
      });
      if (dockedBottom) {
        setBottomTerminalOpen(true);
      } else {
        safeLocalSet("ccode.terminal.rightOpen", "1");
      }
      return;
    }
    setRightPane((prev) => openRightPaneModule(prev, id));
    safeLocalSet("ccode.terminal.rightOpen", "1");
  }, []);
  useEffect(() => subscribeRightPaneModuleRequest(openRightModule), [openRightModule]);

  const closeRightModuleTab = useCallback((id: RightPaneModule) => {
    setRightPane((prev) => closeRightPaneModule(prev, id));
  }, []);

  const toggleRightModuleShortcut = useCallback((id: RightPaneModule) => {
    if (id === "terminal") {
      let dockedBottom = false;
      setRightPane((prev) => {
        if (prev.terminalDock === "bottom") {
          dockedBottom = true;
          return prev;
        }
        return toggleRightPaneModule(prev, "terminal");
      });
      if (dockedBottom) {
        setBottomTerminalOpen((v) => !v);
      }
      return;
    }
    setRightPane((prev) => toggleRightPaneModule(prev, id));
  }, []);

  const toggleTerminalDock = useCallback(() => {
    setRightPane((prev) => {
      const nextDock = prev.terminalDock === "right" ? "bottom" : "right";
      if (nextDock === "bottom") {
        setBottomTerminalOpen(true);
      } else {
        setBottomTerminalOpen(false);
      }
      return setTerminalDockMode(prev, nextDock);
    });
  }, []);

  // 文件窗格停在树还是预览；没有预览时一律显示树（见 filesView 的派生值）
  const [filesViewPref, setFilesViewPref] = useState<FilesView>("tree");
  const fileOpenedFromOverviewRef = useRef(false);
  // 树与预览左右并排（偏好，记住）；并排时树栏宽度可拖
  const [filesSplit, setFilesSplit] = useState(
    () => safeLocalGet(FILES_SPLIT_KEY) === "1",
  );
  const [filesTreeWidth, setFilesTreeWidth] = useState(() => {
    const saved = Number(safeLocalGet(FILES_TREE_WIDTH_KEY));
    return Number.isFinite(saved) && saved > 0
      ? Math.max(FILES_TREE_MIN_WIDTH, saved)
      : FILES_TREE_DEFAULT_WIDTH;
  });
  // 主工作区模式按标签隔离；切换只改变显示层，不改变标签/PTY/会话。
  const [surfaceModeByTab, setSurfaceModeByTab] = useState<Record<string, SurfaceMode>>({});
  // 稳定回调（conversationInsert）里读当前层，不随渲染重建
  const surfaceModeRef = useRef(surfaceModeByTab);
  surfaceModeRef.current = surfaceModeByTab;
  // 没切过的标签显示哪一层：设置「工作界面」（缺省聊天，tab-surface.ts）；人切过的按标签记住
  const defaultSurface = openSurfaceDefault(openSurfaceSetting);
  const defaultSurfaceRef = useRef(defaultSurface);
  defaultSurfaceRef.current = defaultSurface;
  const prevOpenSurfaceRef = useRef<string | undefined>(undefined);
  // 1) 冷启动首帧 settings 还在路上时创建的空白/旧版恢复标签，settings 一到达就按「工作界面」预设落一次；
  // 2) 用户在设置页主动切换「工作界面」时，把尚未启动、没说过话的空白普通对话标签同步到新预设（已启动或已有会话的绝不翻面）
  useEffect(() => {
    if (openSurfaceSetting === undefined) return;
    const nextSurface = openSurfaceDefault(openSurfaceSetting);
    const defaultNative = nextSurface === "chat";
    const changed =
      prevOpenSurfaceRef.current !== undefined &&
      prevOpenSurfaceRef.current !== openSurfaceSetting;
    prevOpenSurfaceRef.current = openSurfaceSetting;
    const blankIds = changed
      ? tabsRef.current
          .filter((t) => shouldSyncBlankTabSurface(t, statusesRef.current[t.id]))
          .map((t) => t.id)
      : [];
    const blankSet = new Set(blankIds);
    setTabs((prev) => {
      let dirty = false;
      const next = prev.map((t) => {
        if (t.followSurfaceDefault) {
          dirty = true;
          return {
            ...t,
            followSurfaceDefault: false,
            nativeMode: t.nativeMode ?? (!t.shellOnly && !t.customRuntimeId ? defaultNative : undefined),
          };
        }
        if (blankSet.has(t.id) && t.nativeMode !== defaultNative) {
          dirty = true;
          return { ...t, nativeMode: defaultNative };
        }
        return t;
      });
      return dirty ? next : prev;
    });
    if (blankIds.length > 0) {
      setSurfaceModeByTab((prev) => {
        let dirty = false;
        const next = { ...prev };
        for (const id of blankIds) {
          if (next[id] !== nextSurface) {
            next[id] = nextSurface;
            dirty = true;
          }
        }
        return dirty ? next : prev;
      });
    }
  }, [openSurfaceSetting]);
  const [peekByTab, setPeekByTab] = useState<Record<string, boolean>>({});
  // 聊天层右侧全高 Side Question 分栏宿主（按标签各自一个插槽并排在中带右侧，顶底与左栏齐平；
  // 切标签 / 切终端靠容器 hidden 秒切，不拆装 portal、不丢滚动位置，也不受 frozen 影响）
  const [chatAsideSlots, setChatAsideSlots] = useState<Record<string, HTMLElement | null>>({});
  const chatAsideSlotRefs = useRef(new Map<string, (el: HTMLElement | null) => void>());
  const chatAsideSlotRefFor = (tabId: string) => {
    let fn = chatAsideSlotRefs.current.get(tabId);
    if (!fn) {
      fn = (el) =>
        setChatAsideSlots((cur) => {
          if ((cur[tabId] ?? null) === el) return cur;
          return { ...cur, [tabId]: el };
        });
      chatAsideSlotRefs.current.set(tabId, fn);
    }
    return fn;
  };
  const [chatCompareSlots, setChatCompareSlots] = useState<Record<string, HTMLElement | null>>({});
  const chatCompareSlotRefs = useRef(new Map<string, (el: HTMLElement | null) => void>());
  const chatCompareSlotRefFor = (tabId: string) => {
    let fn = chatCompareSlotRefs.current.get(tabId);
    if (!fn) {
      fn = (el) =>
        setChatCompareSlots((cur) => ((cur[tabId] ?? null) === el ? cur : { ...cur, [tabId]: el }));
      chatCompareSlotRefs.current.set(tabId, fn);
    }
    return fn;
  };
  const [chatCompareCountByTab, setChatCompareCountByTab] = useState<Record<string, number>>({});
  const reportChatCompareCount = useCallback((tabId: string, count: number) => {
    setChatCompareCountByTab((cur) => ((cur[tabId] ?? 0) === count ? cur : { ...cur, [tabId]: count }));
  }, []);
  const [peekLocked, setPeekLocked] = useState<Record<string, boolean>>({});
  const [writableForks, setWritableForks] = useState<Record<string, boolean>>({});
  const [chatBusy, setChatBusy] = useState(false);
  const [gitTotals, setGitTotals] = useState<GitSummary | null>(null);
  // 中带「可合并」状态 pill（P1b 参考图 2）：当前项目可合并工作区名列表，空 = 不显示
  const [mergeReadyWs, setMergeReadyWs] = useState<string[]>([]);
  // pill 刷新信号：工作区归档事件（合并保留工作区的场景走 reviewPath 关闭触发刷新）
  const [wsPillTick, setWsPillTick] = useState(0);
  const [preview, setPreview] = useState<{
    path: string;
    name: string;
    root: string | null;
  } | null>(null);
  const [openPreviews, setOpenPreviews] = useState<
    Array<{ path: string; name: string; root: string | null }>
  >([]);
  const previewRef = useRef(preview);
  previewRef.current = preview;
  const [previewFiles, setPreviewFiles] = useState<DirEntryDto[]>([]);
  /** 预览编辑器脏状态（预览页签的脏点） */
  const [previewDirty, setPreviewDirty] = useState(false);
  const previewDirtyRef = useRef(false);
  previewDirtyRef.current = previewDirty;
  const [previewVersionsPath, setPreviewVersionsPath] = useState<string | null>(null);
  /** 终端/聊天路径点击的滚行请求。带路径绑定与递增 nonce：同文件重复点同一行号也能再次滚到位 */
  const [previewReveal, setPreviewReveal] = useState<{
    path: string;
    line: number;
    nonce: number;
  } | null>(null);
  const previewRevealNonceRef = useRef(0);
  const rightPaneRef = useRef<HTMLDivElement>(null);
  /** 文件系统变化信号：FileTree 的 fs-changed 事件触发 GitPanel 一并刷新 */
  const [fsChangeTick, setFsChangeTick] = useState(0);
  /** 全宽任务审阅覆盖层；底下所有 TerminalView 继续挂载。 */
  const [reviewPath, setReviewPath] = useState<string | null>(null);
  const [reviewAction, setReviewAction] = useState<
    "pr" | "archive" | "resolve-conflict" | null
  >(null);
  /** 从项目页签进来的评审：返回时回到那个项目的那个页签；没指定页签的回发起页。
   *  关评审的入口不止返回键（开新终端、开阅读、切目录都会盖掉它），
   *  ref 让这些入口清状态时不用逐个改依赖 */
  const reviewReturnRef = useRef<{
    target: { projectRoot: string; surface: ProjectSurfaceTab } | null;
    fromPage: string | null;
  } | null>(null);
  const setReviewReturn = (
    value: {
      target: { projectRoot: string; surface: ProjectSurfaceTab } | null;
      fromPage: string | null;
    } | null,
  ) => {
    reviewReturnRef.current = value;
  };
  const [reviewLocked, setReviewLocked] = useState(false);
  const [reviewRequestId, setReviewRequestId] = useState<string | null>(null);
  // 评审身份由入口显式携带；不能从 cwd 猜测是哪次 Run。
  const [reviewRunId, setReviewRunId] = useState<string | null>(null);
  /** 沉浸式阅读区（批次 B1）：非空即全屏覆盖（z-40 页面模态档），底下终端/右栏保持挂载；
      notePath 指定后笔记栏直接编辑该 md（精读笔记产物入口），不按 PDF slug 另建档 */
  const [reader, setReader] = useState<{
    pdfPath: string;
    projectRoot: string;
    notePath?: string;
    /** 跨页进入时的来源页（readerReq 自动记）：退出阅读区回那里；终端页自身入口无此字段 */
    fromPage?: string;
    /** 精读步「抽查 3 篇笔记」核对档：右栏是问题单、不派阅读会话 */
    spotCheck?: SpotCheckSession;
  } | null>(null);

  // 多栏协作桌 / 分屏：visiblePaneIds 为当前屏幕上并排展示的 1..4 个完整对话标签
  const visiblePaneIds = useMemo(
    () => sanitizeDeskPaneIds(activeId, extraPaneIds, new Set(tabs.map((t) => t.id))),
    [activeId, extraPaneIds, tabs],
  );
  const splitActive = visiblePaneIds.length >= 2;
  const focusedId =
    splitActive && focusedPaneId && visiblePaneIds.includes(focusedPaneId)
      ? focusedPaneId
      : activeId;
  const focusedTab = tabs.find((t) => t.id === focusedId);
  const activeCwd =
    statuses[focusedId]?.cwd ?? focusedTab?.initialCwd ?? "~";
  const focusedSurfaceMode = surfaceModeByTab[focusedId] ?? defaultSurface;
  /** 文件树当前根（钻取/切根后与 activeCwd 分叉）：改动面板跟随它而不是终端标签 cwd，
      未分叉时为 null 回落 activeCwd（v3.82 口径：「我在看哪个目录，改动就显示哪个」） */
  const [treeRoot, setTreeRoot] = useState<string | null>(null);
  const gitPanelCwd = treeRoot ?? activeCwd;
  const [terminalProjects, setTerminalProjects] = useState<ProjectDto[]>([]);
  const [codingOverviews, setCodingOverviews] = useState<CodingOverviewDto[]>(
    [],
  );
  const [gitCwdOverview, setGitCwdOverview] = useState<CodingOverviewDto | null>(null);
  useEffect(() => {
    let cancelled = false;
    invoke<ProjectDto[]>("list_projects")
      .then((list) => {
        if (!cancelled) setTerminalProjects(list);
        return Promise.all(
          list
            .filter((p) => normalizeWorkMode(p.workMode) === "coding")
            .map((p) => loadCodingOverview(p.path).catch(() => null)),
        );
      })
      .then((rows) => {
        if (cancelled) return;
        setCodingOverviews(rows.filter((r): r is CodingOverviewDto => !!r));
      })
      .catch(() => {
        if (!cancelled) setCodingOverviews([]);
      });
    return () => {
      cancelled = true;
    };
  }, [visible, gitPanelCwd]);
  useEffect(() => {
    if (!visible || !rightOpen || rightActive !== "git" || !gitPanelCwd || gitPanelCwd === "~") {
      setGitCwdOverview(null);
      return;
    }
    if (findWorktreeForCwd(gitPanelCwd, codingOverviews, IS_WINDOWS)) {
      setGitCwdOverview(null);
      return;
    }
    let cancelled = false;
    loadCodingOverview(gitPanelCwd)
      .then((ov) => {
        if (!cancelled) setGitCwdOverview(ov?.isRepo ? ov : null);
      })
      .catch(() => {
        if (!cancelled) setGitCwdOverview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [visible, rightOpen, rightActive, gitPanelCwd, codingOverviews]);
  const gitWorktreeMerge = useMemo(
    () =>
      findWorktreeForCwd(
        gitPanelCwd,
        gitCwdOverview ? [gitCwdOverview, ...codingOverviews] : codingOverviews,
        IS_WINDOWS,
      ),
    [gitPanelCwd, gitCwdOverview, codingOverviews],
  );
  const gitPanelOpenPr = cwdIsCodingWorktree(
    gitPanelCwd,
    codingOverviews,
    IS_WINDOWS,
  )
    ? (cwd: string) =>
        invoke<CodingOpDto>("coding_open_pr", { repoPath: cwd, cwd }).then(
          (r) => {
            if (r.method === "compare-url" && r.url) {
              return openUrl(r.url);
            }
            if (!r.ok) return alertDialog(r.message);
          },
        ).catch((e) => alertDialog(String(e)))
    : undefined;
  // 切标签/分屏焦点变化时回到新标签 cwd：树若未挂载（右栏关着）就没人发 onRootNavigated，
  // 必须在这里清掉分叉，否则改动面板会停在旧标签的目录上
  useEffect(() => {
    setTreeRoot(null);
  }, [activeCwd]);
  /** 文件窗格正显示的：没有预览标签时只能是树 */
  const filesView: FilesView = preview ? filesViewPref : "tree";
  /** 并排：树和预览同时显示（没有预览时就是整栏树，并排无从谈起） */
  const filesSideBySide = filesSplit && !!preview;

  /** 标签激活：多栏时点到当前已并排显示的栏位仅移动焦点，不打乱列序 */
  function activateTab(id: string) {
    if (splitActive && visiblePaneIds.includes(id)) {
      setFocusedPaneId(id);
      return;
    }
    setActiveId(id);
    setFocusedPaneId(id);
  }

  /** 结束协作或收起分屏的纯粹出口：仅收回额外栏回到单栏，绝不挑新标签开分屏或弹启动器 */
  const exitCollabSplit = useCallback(() => {
    setExtraPaneIds([]);
    setFocusedPaneId(null);
  }, []);

  /** 研讨结论「带回商量」落到终端模式时，等目标标签 PTY 起来再以 bracketed paste 填入终端输入框 */
  const pendingTerminalPasteRef = useRef<{ tabId: string; text: string } | null>(null);
  const [pasteTick, setPasteTick] = useState(0);

  function topBarModeFor(tabId: string): TopBarModeSpec {
    const tab = tabs.find((t) => t.id === tabId);
    const st = statuses[tabId];
    const ch = sessionByTab[tabId]?.channel ?? null;
    const surface = surfaceModeByTab[tabId] ?? defaultSurface;
    const agent = st?.agentId ?? tab?.initialAgentId ?? null;
    const terminalOnly = Boolean(tab?.shellOnly || tab?.customRuntimeId);
    const actualNativeRuntime = Boolean(st?.nativeRuntime || nativeRuntimeKind(ch?.kind));
    const allowed = Boolean(tab && nativeAllowedFor(tab));
    const plannedNativeRuntime = Boolean(!st?.ptyId && allowed && tab?.nativeMode && nativeRuntime(agent));
    const dualClientNative = Boolean(!actualNativeRuntime && allowed && tab?.nativeMode && !nativeRuntime(agent));
    return topBarModeSpec({
      surface,
      terminalOnly,
      actualNativeRuntime,
      plannedNativeRuntime,
      dualClientNative,
      hasPty: Boolean(st?.ptyId),
    });
  }

  function openTabInTerminalMode(tabId: string) {
    const tab = tabs.find((t) => t.id === tabId);
    const st = statuses[tabId];
    const ch = sessionByTab[tabId]?.channel ?? null;
    const agent = st?.agentId ?? tab?.initialAgentId ?? null;
    const isPureProtocol = Boolean(
      st?.nativeRuntime ||
        nativeRuntimeKind(ch?.kind) ||
        (tab?.nativeMode && nativeRuntime(agent) && tab && nativeAllowedFor(tab)),
    );
    if (isPureProtocol) {
      void setTabNativeMode(tabId, false);
      return;
    }
    if (tab?.resumeToTerminal) {
      setTabs((prev) => prev.map((x) => (x.id === tabId ? { ...x, resumeToTerminal: false } : x)));
    }
    setSurfaceModeByTab((prev) => ({ ...prev, [tabId]: "terminal" }));
    useAppStore.getState().ackOnboarding("terminal");
  }

  function openTabInChatMode(tabId: string) {
    const tab = tabs.find((t) => t.id === tabId);
    const agent = statuses[tabId]?.agentId ?? tab?.initialAgentId ?? null;
    const allowed = Boolean(tab && nativeAllowedFor(tab));
    if (allowed && nativeRuntime(agent) && !tab?.nativeMode) {
      void setTabNativeMode(tabId, true);
      return;
    }
    if ((allowed && !nativeRuntime(agent) && !tab?.nativeMode) || tab?.resumeToTerminal) {
      setTabs((prev) =>
        prev.map((x) =>
          x.id === tabId
            ? {
                ...x,
                ...(allowed && !nativeRuntime(agent) ? { nativeMode: true } : {}),
                followSurfaceDefault: false,
                resumeToTerminal: false,
              }
            : x,
        ),
      );
    }
    setSurfaceModeByTab((prev) => ({ ...prev, [tabId]: "chat" }));
  }

  function switchSurface(mode: SurfaceMode) {
    setSurfaceModeByTab((prev) => ({ ...prev, [focusedId]: mode }));
    // 上手引导「切到终端看看」：真切过一次就算会了
    if (mode === "terminal") useAppStore.getState().ackOnboarding("terminal");
  }

  /** 快捷键与 ⋯ 菜单复用：按当前模式分流（纯协议原生切前有确认框，双客户端/兼容模式同进程切换） */
  function toggleSurface() {
    const spec = topBarModeFor(focusedId);
    if (spec.menuSwitch) {
      if (spec.menuSwitch.targetSurface === "terminal") openTabInTerminalMode(focusedId);
      else openTabInChatMode(focusedId);
    }
  }

  // 聊天层「Mesa」操作（斜杠面板上半组，docs/design-chat-layer.md §6）：由 Mesa 执行，不写进终端
  function mesaCommandsFor(tabId: string): MesaCommand[] {
    const st = statuses[tabId];
    const link = sessionByTab[tabId];
    const agent = st?.agentId ?? tabs.find((x) => x.id === tabId)?.initialAgentId ?? null;
    const list: MesaCommand[] = [
      {
        cmd: "/new",
        label: "新对话",
        hint: "在这个文件夹另开一段，原来的不动",
        run: () => {
          const id = addTab({
            cwd: st?.cwd ?? tabs.find((x) => x.id === tabId)?.initialCwd,
            agentId: st?.agentId,
            profileId: st?.profileId,
            model: st?.launchModel ?? undefined,
          });
          setSurfaceModeByTab((prev) => ({ ...prev, [id]: "chat" }));
        },
      },
    ];
    if (st?.running && agent && slashCommandsFor(agent).some((c) => c.cmd === "/compact")) {
      list.push({
        cmd: "/compact",
        label: "压缩上下文",
        hint: "把前面的对话压成摘要，腾出上下文",
        run: () => void tabActionsRef.current.get(tabId)?.sendMessage("/compact"),
      });
    }
    if (link?.file && link.sessionId) {
      list.push({
        cmd: "/fork",
        label: "分叉成新对话",
        hint: "把这段对话整段复制成新的一段接着聊，原对话不动",
        run: () => void forkChat(tabId),
      });
      list.push({
        cmd: "/export",
        label: "导出 Markdown",
        hint: "存到下载文件夹",
        run: () => {
          if (!link.agentId || !link.sessionId || !link.file) return;
          invoke<string>("export_session_markdown", {
            agent: link.agentId,
            sessionId: link.sessionId,
            filePath: link.file,
            title: link.title ?? null,
          })
            .then((path) => toast(`已导出：${path}`, "success"))
            .catch((e) => toast(`导出失败：${String(e)}`, "error"));
        },
      });
    }
    list.push(
      {
        cmd: "/diff",
        label: "查看改动",
        hint: "在右侧打开这个项目的改动",
        run: () => {
          openRightModule("git");
        },
      },
      {
        cmd: "/terminal",
        ...(() => {
          const spec = topBarModeFor(tabId);
          if (spec.menuSwitch?.targetSurface === "terminal") {
            return {
              label: "改用终端模式打开",
              hint: spec.menuSwitch.switchNative
                ? "空闲时停下协议进程，按这段对话改用终端模式打开"
                : "同一进程切到终端界面，不重启",
              run: () => openTabInTerminalMode(tabId),
            };
          }
          return {
            label: "打开终端",
            hint: "切到这段对话的终端画面",
            run: () => {
              setSurfaceModeByTab((prev) => ({ ...prev, [tabId]: "terminal" }));
              useAppStore.getState().ackOnboarding("terminal");
            },
          };
        })(),
      },
    );
    return list;
  }

  // 终端选中文字交给对话（「Mesa内嵌终端优化」会话的右键菜单 / 选区浮条调 onConversationInsert）：
  // 这个标签在聊天层 → 进聊天输入框（send=true 直接发）；在终端层 → bracketed paste 写进 TUI 输入行，send 时补回车
  const [chatInsertByTab, setChatInsertByTab] = useState<
    Record<string, { text: string; send: boolean; token: number; paths?: readonly string[]; edit?: string; annotate?: string; quote?: ChatQuote }>
  >({});
  const [previewSaveAsReq, setPreviewSaveAsReq] = useState<SaveAsTargetSeed | null>(null);
  const [chatSearchByTab, setChatSearchByTab] = useState<Record<string, number>>({});
  const openChatSearch = useCallback((id: string) => setChatSearchByTab((prev) => ({ ...prev, [id]: (prev[id] ?? 0) + 1 })), []);
  const [chatAsideToggleByTab, setChatAsideToggleByTab] = useState<Record<string, number>>({});
  const [chatAsideStateByTab, setChatAsideStateByTab] = useState<Record<string, AsidePaneSummary>>({});
  const [chatAsideAskByTab, setChatAsideAskByTab] = useState<Record<string, AsideAskSeedRequest>>({});
  const asideAskSeqRef = useRef(1);
  const asideReturnToFilesRef = useRef(false);
  const [auxRunRequest, setAuxRunRequest] = useState<{
    name: string;
    command: string;
    cwd?: string;
    seq: number;
  } | null>(null);
  const auxRunSeqRef = useRef(1);
  const runProjectScript = useCallback(
    (name: string, command: string, targetCwd?: string) => {
      if (rightPane.terminalDock === "bottom") {
        setBottomTerminalOpen(true);
      } else {
        openRightModule("terminal");
      }
      const seq = auxRunSeqRef.current++;
      setAuxRunRequest({ name, command, cwd: targetCwd, seq });
    },
    [rightPane.terminalDock, openRightModule],
  );
  const askSideChat = useCallback(
    (tabId: string, text: string) => {
      if (!tabId) return;
      openRightModule("aside");
      const seq = asideAskSeqRef.current++;
      setChatAsideAskByTab((prev) => ({ ...prev, [tabId]: { text, seq, mode: "ask" } }));
    },
    [openRightModule],
  );
  const seedSideChatFromPdf = useCallback(
    async (tabId: string, text: string, page: number, fileName: string, filePath: string) => {
      if (!tabId) return;
      const stamp = stampKey(await fileStamp(filePath, activeCwd));
      asideReturnToFilesRef.current = true;
      openRightModule("aside");
      const seq = asideAskSeqRef.current++;
      const source: AsideSourceProvenance = { kind: "pdf", label: fileName, filePath, page, excerpt: text, sourceStamp: stamp };
      setChatAsideAskByTab((prev) => ({ ...prev, [tabId]: { text, seq, mode: "seed", source } }));
    },
    [activeCwd, openRightModule],
  );
  const reportChatAsideState = useCallback((id: string, next: AsidePaneSummary) => {
    setChatAsideStateByTab((prev) => {
      const cur = prev[id];
      if (cur && cur.open === next.open && cur.activeThreads === next.activeThreads && cur.busy === next.busy) {
        return prev;
      }
      return { ...prev, [id]: next };
    });
  }, []);
  const conversationInsert = useCallback(
    (tabId: string, text: string, opts: { send: boolean }) => {
      const mode = surfaceModeRef.current[tabId] ?? defaultSurfaceRef.current;
      if (mode === "chat") {
        setChatInsertByTab((prev) => ({
          ...prev,
          [tabId]: { text, send: opts.send, token: Date.now() },
        }));
        return;
      }
      const actions = tabActionsRef.current.get(tabId);
      if (!actions) return;
      if (opts.send) void actions.sendMessage(text);
      else actions.writePty(`\x1b[200~${text}\x1b[201~`);
    },
    [],
  );
  const attachFilesToActiveChat = useCallback((paths: string[]) => {
    if (!focusedId || paths.length === 0) return;
    if ((surfaceModeRef.current[focusedId] ?? defaultSurfaceRef.current) === "chat") {
      setChatInsertByTab((prev) => ({ ...prev, [focusedId]: { text: "", send: false, token: Date.now(), paths } }));
    } else {
      conversationInsert(focusedId, `${paths.map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(" ")} `, { send: false });
    }
  }, [focusedId, conversationInsert]);

  // 后台运行与本地监听端口统一分源轮询（单一数据源供概览浮层、+ 菜单、空态启动页、本地预览、后台任务面板与底条共享）
  const anyTabRunning = useMemo(
    () => tabs.some((t) => statuses[t.id]?.running === true),
    [tabs, statuses],
  );
  const bgPanelOpen = rightOpen && (rightActive === "tasks" || rightActive === "preview");
  const bgCandidateRoots = useMemo(
    () => [
      activeCwd,
      gitPanelCwd,
      ...visiblePaneIds.map((pid) => statuses[pid]?.cwd ?? tabs.find((x) => x.id === pid)?.initialCwd),
    ],
    [activeCwd, gitPanelCwd, visiblePaneIds, statuses, tabs],
  );
  const {
    bgRuns,
    sortedBgPorts,
    bgTasksLoading,
    bgTasksError,
    bgRunsState,
    bgPortsState,
    refreshBackgroundTasks,
  } = useScopedBackgroundTasks({
    visible,
    panelOpen: bgPanelOpen,
    activeCwd,
    gitPanelCwd,
    candidateRoots: bgCandidateRoots,
    splitActive,
    anyTabRunning,
  });
  const focusedSessionLink = focusedId ? sessionByTab[focusedId] : undefined;
  const focusedStatus = focusedId ? statuses[focusedId] : undefined;
  const focusedConv = focusedSessionLink?.conv ?? [];
  const focusedLiveTools = focusedSessionLink?.channel?.liveTools ?? null;
  const focusedChannelTasks = focusedSessionLink?.channel?.extras?.tasks ?? null;
  const focusedAgentBusy = Boolean(
    focusedStatus?.attention === "working" ||
      focusedStatus?.attention === "confirm" ||
      focusedSessionLink?.pendingReply,
  );
  const focusedSessionAlive = Boolean(focusedStatus?.running || focusedStatus?.ptyId);
  const sessionTouchedFiles = useMemo(
    () => extractSessionTouchedFiles(focusedConv, activeCwd, IS_WINDOWS),
    [focusedConv, activeCwd],
  );
  const sessionWork = useMemo(
    () =>
      extractSessionWorkItems(focusedConv, focusedLiveTools, {
        agentBusy: focusedAgentBusy,
        sessionAlive: focusedSessionAlive,
        channelTasks: focusedChannelTasks,
      }),
    [focusedConv, focusedLiveTools, focusedAgentBusy, focusedSessionAlive, focusedChannelTasks],
  );
  const activeSubagentCount = useMemo(
    () => sessionWork.subagents.filter((s) => s.status === "running").length,
    [sessionWork.subagents],
  );
  const activeSessionBgTaskCount = useMemo(
    () => sessionWork.backgroundTasks.filter((t) => t.status === "running").length,
    [sessionWork.backgroundTasks],
  );
  const [tasksFocus, setTasksFocus] = useState<RightPaneTasksFocus | null>(null);
  const [asideSignoffNotes, setAsideSignoffNotes] = useState<string[]>([]);
  const openTasksPanel = useCallback(
    (opts?: { filter?: RightPaneTaskFilter; itemId?: string }) => {
      setTasksFocus((prev) => ({
        filter: opts?.filter,
        itemId: opts?.itemId,
        seq: (prev?.seq ?? 0) + 1,
      }));
      openRightModule("tasks");
    },
    [openRightModule],
  );
  const focusedAsideState = focusedId ? chatAsideStateByTab[focusedId] : undefined;

  const openPreviewUrl = useCallback(
    (url: string) => {
      setPendingPreviewUrl(url);
      openRightModule("preview");
    },
    [openRightModule],
  );

  // 本地预览「AI 验收」按钮探测：是否已启用 Playwright / Chrome DevTools MCP（回到运行页或切入预览时刷新）
  const [hasBrowserMcp, setHasBrowserMcp] = useState(false);
  const previewTabPresent = rightPane.tabs.includes("preview");
  useEffect(() => {
    if (!visible || !previewTabPresent) return;
    let cancelled = false;
    invoke<McpServerDto[]>("list_mcp_servers")
      .then((list) => {
        if (!cancelled) {
          setHasBrowserMcp(list.some((s) => s.enabled && isBrowserMcpName(s.name)));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [visible, previewTabPresent, rightActive]);

  const openBrowserMcpSetup = useCallback(() => {
    const store = useAppStore.getState();
    store.setPendingMcpPreset("playwright");
    store.setPage("mcp");
  }, []);

  /** 顶栏 ⋯ 菜单「重命名对话」保存逻辑：写回 set_session_meta 并同步刷新标签标题 */
  const submitRenameChat = useCallback(async () => {
    if (!renameModal || renameModal.saving) return;
    const nextTitle = renameModal.value.trim();
    setRenameModal((cur) => (cur ? { ...cur, saving: true } : null));
    try {
      const existing = useAppStore
        .getState()
        .sessions.find(
          (s) => s.agent === renameModal.agent && s.sessionId === renameModal.sessionId,
        );
      await invoke("set_session_meta", {
        agent: renameModal.agent,
        sessionId: renameModal.sessionId,
        customTitle: nextTitle || null,
        tags: existing?.tags ?? [],
        archived: existing?.archived ?? false,
      });
      setTabs((prev) =>
        prev.map((t) =>
          t.id === renameModal.tabId ? { ...t, initialTitle: nextTitle || undefined } : t,
        ),
      );
      setSessionByTab((prev) => {
        const cur = prev[renameModal.tabId];
        if (!cur) return prev;
        return { ...prev, [renameModal.tabId]: { ...cur, title: nextTitle || cur.title } };
      });
      void useAppStore.getState().loadSessions(true);
      setRenameModal(null);
    } catch (e) {
      toast(`重命名失败：${String(e)}`, "error");
      setRenameModal((cur) => (cur ? { ...cur, saving: false } : null));
    }
  }, [renameModal]);

  /** 顶栏 ⋯ 菜单「导出 Markdown」 */
  const exportSessionByTab = useCallback((tabId: string) => {
    const link = sessionByTab[tabId];
    if (!link?.agentId || !link.sessionId || !link.file) return;
    invoke<string>("export_session_markdown", {
      agent: link.agentId,
      sessionId: link.sessionId,
      filePath: link.file,
      title: link.title ?? null,
    })
      .then((path) => toast(`已导出：${path}`, "success"))
      .catch((e) => toast(`导出失败：${String(e)}`, "error"));
  }, [sessionByTab]);

  /** 顶栏 ⋯ 菜单「在外部终端继续」 */
  const openExternalTerminalForTab = useCallback(
    (tabId: string) => {
      const link = sessionByTab[tabId];
      const t = tabs.find((x) => x.id === tabId);
      const st = statuses[tabId];
      const agentId = link?.agentId ?? st?.agentId ?? t?.initialAgentId ?? null;
      const sessionId = link?.sessionId ?? st?.sessionId ?? t?.resumeSessionId ?? null;
      if (!agentId || !sessionId) return;
      const allProfiles = useAppStore.getState().profiles;
      const prof =
        allProfiles.find((p) => p.id === (st?.profileId ?? t?.initialProfileId)) ?? null;
      const meta = useAppStore
        .getState()
        .sessions.find((s) => s.agent === agentId && s.sessionId === sessionId);
      setExternalDialogTarget({
        kind: "resume",
        agentId,
        sessionId,
        title: link?.title ?? t?.initialTitle ?? "继续对话",
        initialCwd: st?.cwd ?? t?.initialCwd ?? activeCwd,
        profile: prof,
        initialModel: st?.model ?? t?.initialModel ?? null,
        initialEffort: t?.effort ?? null,
        provider: meta?.provider ?? null,
        baseUrl: prof?.baseUrl ?? null,
        initialFullAccess: Boolean(useAppStore.getState().settings?.externalTerminalFullAccess),
      });
    },
    [sessionByTab, tabs, statuses, activeCwd],
  );

  /** 顶栏 ⋯ 菜单「转为项目…」（随手聊转正：创建独立项目目录并带入当前未发草稿，不占用共用 scratch 根） */
  const convertCwdToProject = useCallback((rawDir: string) => {
    void (async () => {
      const dir = rawDir.trim().replace(/[\\/]+$/, "");
      if (!dir) return;
      const st = useAppStore.getState();
      const home = dir.replace(/[\\/]ccode[\\/]scratch[\\/]*$/i, "");
      const activeTid = st.terminalActiveTabId;
      const activeLink = activeTid ? sessionByTab[activeTid] : undefined;
      const activeSessionId = activeLink?.sessionId ?? null;
      const dKey = draftKeyFor({ sessionId: activeSessionId, tabId: activeTid });
      const draftObj = dKey ? readComposerDraft(dKey) : null;
      const plan = planScratchToProjectConversion({
        cwd: dir,
        homeDir: home && home !== dir ? home : "~",
        sessionTitle: activeLink?.title ?? null,
        draftText: draftObj?.text ?? "",
        existingProjectPaths: st.projectPaths,
        isWindows: IS_WINDOWS,
      });
      if (!plan) return;
      if (
        !(await confirmDialog(plan.confirmTitle, {
          confirmText: plan.confirmButtonText,
        }))
      ) {
        return;
      }
      try {
        let targetDir = plan.targetDir;
        if (plan.kind === "create_dedicated_dir" && plan.parentDir) {
          targetDir = await invoke<string>("fs_create_dir", {
            root: plan.parentDir,
            name: plan.projectName,
          });
        }
        const reg = await invoke<ProjectDto | null>("register_project", {
          path: targetDir,
          name: plan.projectName,
        });
        await useAppStore.getState().loadProjects();
        const opened = await openProjectMain(reg ?? targetDir);
        if (opened && plan.preservedDraftText.trim()) {
          requestAnimationFrame(() => {
            const nextTid = useAppStore.getState().terminalActiveTabId;
            if (nextTid) conversationInsert(nextTid, plan.preservedDraftText, { send: false });
          });
        }
      } catch (e) {
        void alertDialog(`转为项目失败：${String(e)}`);
      }
    })();
  }, [conversationInsert, sessionByTab]);

  /** 顶栏 ⋯ 菜单「在 X 客户端打开」：构造 SessionMetaDto 交由 useClientOpen 预检与拉起 */
  const openTabInGuiClient = useCallback(
    (tabId: string) => {
      const link = sessionByTab[tabId];
      const t = tabs.find((x) => x.id === tabId);
      const st = statuses[tabId];
      const agent = link?.agentId ?? st?.agentId ?? t?.initialAgentId ?? null;
      const sessionId = link?.sessionId ?? st?.sessionId ?? t?.resumeSessionId ?? null;
      if (!agent || !sessionId) return;
      const cached = useAppStore
        .getState()
        .sessions.find((s) => s.agent === agent && s.sessionId === sessionId);
      const fallback: SessionMetaDto = cached ?? {
        agent,
        sessionId,
        projectPath: st?.cwd ?? t?.initialCwd ?? activeCwd,
        cwd: st?.cwd ?? t?.initialCwd ?? activeCwd,
        title: link?.title ?? t?.initialTitle ?? null,
        createdAt: null,
        updatedAt: null,
        filePath: link?.file ?? "",
        tokenUsage: null,
        cliVersion: null,
        pinned: false,
        archived: false,
        customTitle: null,
        tags: [],
        alive: true,
        chainCount: 1,
        workspace: null,
        stepName: null,
        summary: null,
        live: Boolean(st?.running),
        source: "cli",
        internal: false,
        handoffFromAgent: null,
        handoffFromSession: null,
        taskId: null,
        taskName: null,
        provider: null,
        profileId: st?.profileId ?? t?.initialProfileId ?? null,
      };
      clientOpen.openSession(fallback, Boolean(st?.running));
    },
    [sessionByTab, tabs, statuses, activeCwd, clientOpen],
  );

  // 右栏高频快捷键（避开全部已占组合：mod+j 项目助手、mod+shift+f 全局搜索、mod+e 沉浸阅读）
  // 走捕获阶段 + 兼容物理键码（e.code）：聚焦在 xterm 辅助终端或开启 macOS 中文输入法时 ⌃` / ⌘; 仍可切换
  useEffect(() => {
    if (!visible || reader || reviewPath) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || confirmDialogOpen()) return;
      if (document.querySelector('[role="dialog"]')) return;
      // ⌃` / Ctrl+`：切辅助终端（无论右栏还是底抽屉）
      if (
        e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey &&
        (e.key === "`" || e.code === "Backquote")
      ) {
        e.preventDefault();
        e.stopPropagation();
        toggleRightModuleShortcut("terminal");
        return;
      }
      // ⌘; / Ctrl+;：切侧边对话（中文输入法下 e.key 可能是全角 `；`，回退认物理键码 Semicolon）
      const modOnly = (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.altKey && !e.shiftKey;
      if (eventMatchesCombo(e, "mod+;") || (modOnly && e.code === "Semicolon")) {
        e.preventDefault();
        if (focusedSurfaceMode === "chat" && !splitActive) {
          toggleRightModuleShortcut("aside");
        } else if (focusedId) {
          setChatAsideToggleByTab((prev) => ({ ...prev, [focusedId]: (prev[focusedId] ?? 0) + 1 }));
        }
        return;
      }
      if (eventMatchesCombo(e, "mod+shift+g")) {
        // 避让 macOS 查找栏与 Monaco 编辑器里的「查找上一个（⇧⌘G）」
        const target = e.target as HTMLElement | null;
        if (
          target?.closest('[role="search"], [data-terminal-search], .monaco-editor') ||
          document.querySelector('[role="search"] input:focus, [data-terminal-search] input:focus')
        ) {
          return;
        }
        e.preventDefault();
        toggleRightModuleShortcut("git");
        return;
      }
      if (eventMatchesCombo(e, "mod+shift+e")) {
        e.preventDefault();
        toggleRightModuleShortcut("files");
        return;
      }
      if (eventMatchesCombo(e, "mod+shift+b")) {
        e.preventDefault();
        toggleRightModuleShortcut("preview");
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [visible, reader, reviewPath, toggleRightModuleShortcut, focusedSurfaceMode, splitActive, focusedId]);

  // 终端启动栏「思考」「权限」与「这次启动」卡写回标签级选择——与聊天输入框写的是同一份（2026-10-18 终端层同步）
  const patchTabLaunch = useCallback((tabId: string, patch: TabLaunchPatch) => {
    setTabs((prev) => prev.map((x) => (x.id === tabId ? { ...x, ...patch } : x)));
  }, []);
  // 终端 ⋯ 里的「对话操作」：斜杠面板 Mesa 组去掉终端层用不着的（分叉已有「分叉成新对话」、「打开终端」），补「切到聊天」
  const mesaCommandsRef = useRef(mesaCommandsFor);
  mesaCommandsRef.current = mesaCommandsFor;
  const openTabInChatModeRef = useRef(openTabInChatMode);
  openTabInChatModeRef.current = openTabInChatMode;
  const getConversationActions = useCallback(
    (tabId: string): MesaCommand[] => [
      ...mesaCommandsRef.current(tabId).filter((c) => c.cmd !== "/terminal" && c.cmd !== "/fork"),
      {
        cmd: "/chat",
        label: "改用聊天模式打开",
        hint: "把这段对话改用聊天模式打开",
        run: () => openTabInChatModeRef.current(tabId),
      },
    ],
    [],
  );

  function setPeek(tabId: string, open: boolean, userToggle = false) {
    // 纯协议原生运行时没有交互式 TUI，永不自动或手动拉起底部终端窥视栏
    if (open && statusesRef.current[tabId]?.nativeRuntime) return;
    if (open && peekLocked[tabId] && !userToggle) return;
    setPeekByTab((prev) =>
      prev[tabId] === open ? prev : { ...prev, [tabId]: open },
    );
    if (userToggle) {
      setPeekLocked((prev) =>
        open
          ? (() => {
              const next = { ...prev };
              delete next[tabId];
              return next;
            })()
          : { ...prev, [tabId]: true },
      );
    }
  }

  // 终端里换了权限模式（cliModeSwitch）：标签的权限档跟上，聊天徽标与之后接着聊的启动参数都按新档。
  // 按序号只应用一次——用户随后在徽标里自己换档时，旧运行留下的值不能把它改回去。
  // 只讨论档也跟：Claude 计划模式里方案确认点了「按方案开工」，CLI 已换到选的那一档（会话文件记 permission-mode），
  // 徽标还写「只讨论」、接着聊又按计划模式重开就不对了（2026-10-26）。只有用户在 CLI 里亲手离开计划模式才会走到这里
  const appliedModeSwitchRef = useRef<Record<string, number>>({});
  useEffect(() => {
    const updates: Record<string, "ask" | "auto" | "full"> = {};
    for (const [tabId, snap] of Object.entries(sessionByTab)) {
      const sw = snap?.cliModeSwitch;
      if (!sw || appliedModeSwitchRef.current[tabId] === sw.seq) continue;
      appliedModeSwitchRef.current[tabId] = sw.seq;
      const tier = sessionModeTier(sw.agent, sw.mode);
      if (tier) updates[tabId] = tier;
    }
    if (Object.keys(updates).length === 0) return;
    setTabs((prev) =>
      prev.map((x) =>
        updates[x.id] && !(x.permission === "discuss" && x.discussOnly) && (x.permission === "discuss" || x.permissionMode !== updates[x.id])
          ? { ...x, permission: "write_tree", permissionMode: updates[x.id] }
          : x,
      ),
    );
  }, [sessionByTab]);

  useEffect(() => {
    const att = statuses[focusedId]?.attention;
    const sync = sessionByTab[focusedId]?.sync;
    if (att === "confirm" || sync === "waiting") return;
    setPeekLocked((prev) => {
      if (!prev[focusedId]) return prev;
      const next = { ...prev };
      delete next[focusedId];
      return next;
    });
  }, [statuses[focusedId]?.attention, sessionByTab[focusedId]?.sync, focusedId]);

  /** 多栏容器引用（供协作桌每道列缝拖拽换算百分比） */
  const splitAreaRef = useRef<HTMLDivElement>(null);

  function maxRightWidth(): number {
    return runLayout({
      total: terminalRootRef.current?.clientWidth ?? rootWidth,
      rightOpen: true,
      rightWidth,
    }).rightMax;
  }

  const layout = runLayout({
    total: rootWidth,
    rightOpen,
    rightWidth,
  });

  function clampRightWidth(width: number): number {
    return Math.min(maxRightWidth(), Math.max(RIGHT_PANEL_MIN_WIDTH, width));
  }

  function toggleRightExpanded() {
    if (rightExpanded) {
      setRightExpanded(false);
      setRightWidth(clampRightWidth(normalRightWidthRef.current));
      return;
    }
    const maxW = maxRightWidth();
    if (rightWidth >= maxW - 12) {
      // 用户已手动拖到最宽：再点一次直接还原到默认宽度，而不是点击无反应
      const fallback = clampRightWidth(RIGHT_PANEL_DEFAULT_WIDTH);
      if (fallback >= maxW - 12) toast("窗口太窄，右栏已经是最宽了", "info");
      normalRightWidthRef.current = fallback;
      setRightExpanded(false);
      setRightWidth(fallback);
      return;
    }
    normalRightWidthRef.current = rightWidth;
    setRightExpanded(true);
    setRightWidth(maxW);
  }

  /** 自动拉宽右栏（打开 PDF / 开启并排时）：已比目标宽就不把人调好的宽度缩回去 */
  function expandRight(ratio = 0.58) {
    if (rightExpanded) return;
    const total = terminalRootRef.current?.clientWidth ?? window.innerWidth;
    const target = clampRightWidth(Math.round(total * ratio));
    if (target <= rightWidth) return;
    normalRightWidthRef.current = rightWidth;
    setRightExpanded(true);
    setRightWidth(target);
  }

  function closeRightPanel() {
    if (rightExpanded) {
      setRightExpanded(false);
      setRightWidth(clampRightWidth(normalRightWidthRef.current));
    }
    persistRightOpen(false);
  }

  /** 对话头「右栏（文件与改动）」钮：开着就收起，否则按上次停着的页签展开 */
  function toggleRightPane() {
    if (rightOpen) {
      closeRightPanel();
      return;
    }
    persistRightOpen(true);
  }

  /** 关掉单个已打开的文件标签（多文件时切到相邻文件，最后一个关完回到文件树） */
  async function closePreviewItem(targetPath?: string) {
    const cur = previewRef.current;
    const pathToClose = targetPath ?? cur?.path;
    if (!pathToClose) return;
    const closingActive = Boolean(cur && samePath(cur.path, pathToClose, IS_WINDOWS));
    if (
      closingActive &&
      previewDirty &&
      !(await confirmDialog("当前预览文件有未保存改动。关闭预览将放弃这些改动，继续？", {
        danger: true,
      }))
    ) {
      return;
    }
    const idx = openPreviews.findIndex((item) => samePath(item.path, pathToClose, IS_WINDOWS));
    const remaining = openPreviews.filter((item) => !samePath(item.path, pathToClose, IS_WINDOWS));
    setOpenPreviews(remaining);
    if (!closingActive) return;
    if (remaining.length > 0) {
      const next = remaining[Math.min(Math.max(idx, 0), remaining.length - 1)];
      setPreview(next);
      setPreviewDirty(false);
      setPreviewVersionsPath(null);
      setPreviewReveal(null);
      setFilesViewPref("preview");
      return;
    }
    setPreview(null);
    setPreviewFiles([]);
    setPreviewDirty(false);
    setPreviewVersionsPath(null);
    setFilesViewPref("tree");
    if (fileOpenedFromOverviewRef.current) {
      fileOpenedFromOverviewRef.current = false;
      closeRightModuleTab("files");
      openRightModule("overview");
    }
  }

  const [previewMoreMenu, setPreviewMoreMenu] = useState<{ x: number; y: number } | null>(null);
  // 「⋯ 更多菜单」里的沉浸阅读：与文件树 / FilePreviewEditor 同口径，只有 PDF 或配得上 PDF 的 md 才显示
  const previewNotePaired = useNotePaired(
    preview && /\.(md|markdown)$/i.test(preview.path) ? preview.path : null,
    Boolean(preview),
  );

  async function togglePreviewVersions() {
    if (!preview) return;
    if (previewVersionsPath === preview.path) {
      setPreviewVersionsPath(null);
      setFilesViewPref("preview");
      return;
    }
    if (
      previewDirty &&
      !(await confirmDialog("有未保存的编辑，查看历史将放弃这些编辑，继续？", {
        danger: true,
        confirmText: "查看历史",
        focusCancel: true,
      }))
    ) {
      return;
    }
    setPreviewDirty(false);
    setPreviewVersionsPath(preview.path);
    setFilesViewPref("preview");
  }

  async function popOutPreviewToWindow() {
    if (!preview) return;
    const baseRoot = previewRoot(preview.path, preview.root ?? activeCwd, IS_WINDOWS);
    const list =
      previewFiles.length > 1
        ? previewFiles.map((f) => ({
            path: f.path,
            name: f.name,
            root: previewRoot(f.path, baseRoot, IS_WINDOWS),
          }))
        : undefined;
    const line =
      previewReveal && previewReveal.path === preview.path ? previewReveal.line : undefined;
    const wasDirty = previewDirty;
    const versionsView = previewVersionsPath === preview.path;
    await popOutFileToWindow({
      projectRoot: baseRoot,
      root: baseRoot,
      path: preview.path,
      name: preview.name,
      list,
      line,
      versionsView,
      dirty: wasDirty,
      onBeforeOpen: () => {
        const closedPath = preview.path;
        setOpenPreviews((prev) => {
          const remaining = prev.filter((item) => !samePath(item.path, closedPath, IS_WINDOWS));
          if (remaining.length > 0) {
            setPreview(remaining[remaining.length - 1]);
            setFilesViewPref("preview");
          } else {
            setPreview(null);
            setPreviewFiles([]);
            setFilesViewPref("tree");
          }
          return remaining;
        });
        setPreviewDirty(false);
        setPreviewVersionsPath(null);
      },
    }).catch((e) => toast(`无法打开独立窗口：${String(e)}`, "error"));
  }

  /** 文件窗格「右侧文件树」开关：预览在左、文件树在最右边缘，一点展开/收起；右栏还窄时顺手拉宽 */
  function toggleFilesSplit() {
    const next = !filesSplit;
    setFilesSplit(next);
    safeLocalSet(FILES_SPLIT_KEY, next ? "1" : "0");
    if (preview) setFilesViewPref("preview");
    if (next && layout.right < filesTreeWidth + FILES_PREVIEW_MIN_WIDTH + 40) expandRight();
  }

  /** 并排时拖最右侧文件树左缘调宽（向左拖拉宽树栏，预览栏至少留 FILES_PREVIEW_MIN_WIDTH） */
  function startFilesTreeResize(event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = filesTreeWidth;
    const clampW = (w: number) =>
      Math.round(
        Math.max(
          FILES_TREE_MIN_WIDTH,
          Math.min(w, Math.max(FILES_TREE_MIN_WIDTH, layout.right - FILES_PREVIEW_MIN_WIDTH)),
        ),
      );
    const onMove = (e: PointerEvent) => setFilesTreeWidth(clampW(startWidth + startX - e.clientX));
    const onUp = (e: PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      const final = clampW(startWidth + startX - e.clientX);
      setFilesTreeWidth(final);
      safeLocalSet(FILES_TREE_WIDTH_KEY, String(final));
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  function startRightResize(event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = rightWidth;
    const expanded = rightExpanded;
    const onMove = (moveEvent: PointerEvent) => {
      setRightWidth(clampRightWidth(startWidth + startX - moveEvent.clientX));
    };
    const onUp = (upEvent: PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      const finalWidth = clampRightWidth(startWidth + startX - upEvent.clientX);
      setRightWidth(finalWidth);
      if (expanded && finalWidth < maxRightWidth() - 24) {
        // 铺满状态下用户手动拖窄：退出铺满态并记住新宽度，避免图标停在「退出铺满」
        setRightExpanded(false);
        normalRightWidthRef.current = finalWidth;
        safeLocalSet(
          RIGHT_PANEL_WIDTH_KEY,
          String(Math.round(finalWidth)),
        );
      } else if (!expanded) {
        normalRightWidthRef.current = finalWidth;
        safeLocalSet(
          RIGHT_PANEL_WIDTH_KEY,
          String(Math.round(finalWidth)),
        );
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }


  // Esc 退出专注内容：仅在终端页可见、右栏打开且铺满、且无更内层弹层/菜单/全屏阅读拦截时生效，
  // 平时完全不碰 Esc，避免与终端内的 Esc 输入（如 vim）或内层弹层冲突
  useEffect(() => {
    if (!visible || !rightOpen || !rightExpanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (reader || reviewPath || previewMoreMenu || confirmDialogOpen()) return;
      if (document.querySelector('[role="dialog"], [role="menu"]')) return;
      toggleRightExpanded();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, rightOpen, rightExpanded, reader, reviewPath, previewMoreMenu]);

  /** TerminalView 上报状态；内容没变就返回原对象，避免无谓重渲染 */
  const reportStatus = useCallback((id: string, s: TabStatus) => {
    setStatuses((prev) => {
      const cur = prev[id];
      if (cur && JSON.stringify(cur) === JSON.stringify(s)) {
        return prev;
      }
      return { ...prev, [id]: s };
    });
    // 终端工作界面下点开历史对话先看聊天记录；发出第一句真正拉起 CLI 进程时自动切到终端面
    if (s.running && !s.shell && tabsRef.current.some((t) => t.id === id && t.resumeToTerminal)) {
      setTabs((prev) =>
        prev.map((t) => (t.id === id && t.resumeToTerminal ? { ...t, resumeToTerminal: false } : t)),
      );
      setSurfaceModeByTab((prev) => (prev[id] === "terminal" ? prev : { ...prev, [id]: "terminal" }));
    }
  }, []);

  /** TerminalView 镜像当前对话数据；引用没变就不更新 */
  /** 聊天层「等你决定」卡上点了按钮：经这家 CLI 官方的回复通道送回（Qwen / OpenCode / Codex）；
   *  终端里已经答过的，CLI 会丢掉这条，卡片随「已处理」事件消失 */
  /** 这个标签现在这家、这条连接能不能开原生模式（Claude 的官方订阅账号不能，chat-fidelity.ts nativeModeAllowed） */
  function nativeAllowedFor(t: Tab): boolean {
    const agent = statuses[t.id]?.agentId ?? t.initialAgentId;
    const pid = statuses[t.id]?.profileId ?? t.initialProfileId;
    return nativeModeAllowed(agent, profiles.find((p) => p.id === pid)?.accountType ?? null);
  }

  async function replyChannel(
    tabId: string,
    requestId: string,
    decision: ChannelReplyDecision | string,
    answers?: Record<string, string>,
    message?: string,
  ): Promise<boolean> {
    try {
      await invoke("chat_channel_reply", { tabId, requestId, decision, answers: answers ?? null, message: message ?? null });
      return true;
    } catch (e) {
      const hint = statuses[tabId]?.nativeRuntime ? "" : "，可以在终端里回答";
      toast(`没能送到：${String(e)}${hint}`, "error");
      return false;
    }
  }

  const sessionByTabRef = useRef(sessionByTab);
  sessionByTabRef.current = sessionByTab;
  const reportSession = useCallback((id: string, s: SessionLinkState) => {
    setSessionByTab((prev) => (sameSessionLinkReport(prev[id], s) ? prev : { ...prev, [id]: s }));
  }, []);

  /** 成功拉起新 PTY 后，占位标签转为普通运行标签。 */
  const finishRestore = useCallback((id: string) => {
    setTabs((current) =>
      current.map((tab) => (tab.id === id ? { ...tab, restored: false, cutOff: false } : tab)),
    );
  }, []);

  /** 「上次退出时没做完」那一行点了「不用了」 */
  const dismissCutOff = useCallback((id: string) => {
    setTabs((current) => current.map((tab) => (tab.id === id && tab.cutOff ? { ...tab, cutOff: false } : tab)));
  }, []);

  /** launch 已消费 resumeSessionId：从标签清掉，避免之后「启动」又接回旧会话 */
  const clearResumeSession = useCallback((id: string) => {
    setTabs((current) =>
      current.map((tab) =>
        tab.id === id && tab.resumeSessionId
          ? { ...tab, resumeSessionId: undefined }
          : tab,
      ),
    );
  }, []);

  // 只持久化可重新启动所需的白名单元数据；PTY、环境变量与脚本命令都不进入 localStorage。
  useEffect(() => {
    const snapshots = tabs.flatMap((tab) => {
      if (tab.shellOnly || tab.prefillCommand) return [];
      // 隐藏在温热缓存里的只读历史预览标签不写入重启持久化，仅保留当前正看着或分屏展示中的那段
      if (tab.preview && tab.id !== activeId && !extraPaneIds.includes(tab.id)) return [];
      const status = statuses[tab.id];
      const profileId = status?.profileId ?? tab.initialProfileId ?? "";
      const sessionId = status?.sessionId ?? tab.resumeSessionId ?? null;
      const representsTask = tab.restored || status?.alive || !!sessionId;
      const isCustom = Boolean(tab.customRuntimeId);
      if (!representsTask || (!profileId && !sessionId && !isCustom)) return [];
      return [
        {
          tabId: tab.id,
          value: {
            id: tab.id,
            label:
              (status?.title ??
                tab.initialTitle ??
                basename(status?.cwd ?? tab.initialCwd ?? "")) ||
              "终端",
            cwd: status?.cwd ?? tab.initialCwd ?? "~",
            agentId: status?.agentId ?? tab.initialAgentId ?? "claude-code",
            customRuntimeId: tab.customRuntimeId ?? null,
            profileId,
            model: status?.model ?? tab.initialModel ?? "",
            sessionId,
            runId: status?.runId ?? tab.runId ?? null,
            taskId: tab.taskId ?? null,
            reuseKey: tab.reuseKey ?? null,
            forkOf: tab.forkSource?.sessionId ?? null,
            forkPending: Boolean(tab.forkSessionId),
            ...(typeof tab.nativeMode === "boolean" ? { nativeMode: tab.nativeMode } : {}),
          },
        },
      ];
    });
    if (snapshots.length === 0) {
      safeLocalRemove(TERMINAL_TABS_STORAGE_KEY);
      return;
    }
    const activeIndex = Math.max(
      0,
      snapshots.findIndex((item) => item.tabId === activeId),
    );
    safeLocalSet(
      TERMINAL_TABS_STORAGE_KEY,
      serializeRecoverableTerminalState({
        tabs: snapshots.map((item) => item.value),
        activeIndex,
      }),
    );
  }, [activeId, extraPaneIds, statuses, tabs]);

  /** GitPanel 上报改动摘要（页签 +N 徽标与标签条变更芯片共用）；内容没变就不更新（按签名比较，免 8s 轮询空转重渲染） */
  const reportGitTotals = useCallback((t: GitSummary) => {
    const sig = (s: GitSummary) =>
      `${s.add}|${s.del}|${s.isRepo}|${s.branch}|${s.ahead}|${s.behind}|${s.inWorkspace}|${s.files.map((f) => f.status + f.path).join(",")}`;
    setGitTotals((prev) => (prev && sig(prev) === sig(t) ? prev : t));
  }, []);

  /** FileTree 的 fs-changed 事件 → GitPanel 一并刷新（稳定回调） */
  const bumpFsChangeTick = useCallback(() => setFsChangeTick((t) => t + 1), []);

  /** 状态栏「Commit & Push」第一步：AI 生成提交信息（失败回落本地默认规则）。
      style = 分割菜单的风格偏好（空串 = 默认） */
  async function generateCommitMsg(style: string): Promise<string> {
    const s = gitTotals;
    if (!s?.isRepo || s.files.length === 0) throw new Error("没有可提交的改动");
    const paths = s.inWorkspace ? null : s.files.map((f) => f.path);
    return invoke<string>("ai_commit_message", {
      cwd: gitPanelCwd,
      paths,
      style: style || null,
    }).catch(() => defaultCommitMessage(s.files));
  }

  /** 状态栏「Commit & Push」第二步：以确认的信息全量提交并推送，
      返回结果（hash 给「✓ Pushed [a1b2c3d]」用）。与改动面板同一个 git_commit 命令 */
  async function commitPushMsg(message: string): Promise<GitCommitResultDto> {
    const s = gitTotals;
    if (!s?.isRepo) throw new Error("不是 git 仓库");
    const paths = s.inWorkspace ? null : s.files.map((f) => f.path);
    const res = await invoke<GitCommitResultDto>("git_commit", {
      cwd: gitPanelCwd,
      message,
      push: true,
      paths,
    });
    bumpFsChangeTick();
    return res;
  }

  /** 切换当前预览文件前的未保存修改确认；同路径不弹确认 */
  const confirmReplacePreview = useCallback(
    async (nextPath: string, reason = "切换到另一个文件将放弃当前未保存的修改，继续？") => {
      const cur = previewRef.current;
      if (!cur || !previewDirtyRef.current) return true;
      if (samePath(cur.path, nextPath, IS_WINDOWS)) return true;
      return confirmDialog(reason, { danger: true, confirmText: "放弃修改" });
    },
    [],
  );

  /** 工作树单击文件 / 改动面板打开文件 → 右侧「文件」页签（支持多文件子标签 + 未保存编辑守卫） */
  const openPreview = useCallback(
    (path: string, name: string, root?: string, files?: DirEntryDto[], line?: number | null) => {
      void (async () => {
        const cur = previewRef.current;
        const isSame = Boolean(cur && samePath(cur.path, path, IS_WINDOWS));
        if (!isSame && !(await confirmReplacePreview(path))) return;
        openRightModule("files");
        setFilesViewPref("preview");
        setPreviewVersionsPath(null);
        if (path.toLowerCase().endsWith(".pdf")) expandRight(0.45);
        // 文件落在工作目录外（如 Claude 计划文件 ~/.claude/plans/*.md、桌面文件）时按文件所在目录作预览根，
        // 与对话流点文件同口径；后端 read_file_preview 仍守着 ../ 穿越与类型限制
        const safeRoot = root
          ? previewRoot(path, root, IS_WINDOWS)
          : (parentDir(path) ?? null);
        const nextItem = { path, name, root: safeRoot };
        setOpenPreviews((prev) =>
          prev.some((item) => samePath(item.path, path, IS_WINDOWS))
            ? prev.map((item) => (samePath(item.path, path, IS_WINDOWS) ? nextItem : item))
            : [...prev, nextItem],
        );
        if (!isSame) {
          setPreview(nextItem);
          setPreviewDirty(false);
        }
        if (files !== undefined) setPreviewFiles(files);
        else if (!isSame) setPreviewFiles([]);
        if (line && line > 0) {
          previewRevealNonceRef.current += 1;
          setPreviewReveal({ path, line, nonce: previewRevealNonceRef.current });
        } else if (!isSame) {
          setPreviewReveal(null);
        }
      })();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [confirmReplacePreview, openRightModule],
  );

  const evidence = useEvidenceJump(openPreview, previewReveal, preview?.path ?? null);

  /** 终端/聊天路径点击 → 独立窗口优先（已拆出独立窗口且主窗未打开预览时）；否则右侧预览 + 滚行。 */
  const handleTerminalOpenPath = useCallback(
    (path: string, line: number | null) => {
      void (async () => {
        if (!rightOpen || !previewRef.current) {
          const externalOpen = await invoke<boolean>("file_viewer_is_open").catch(() => false);
          if (externalOpen) {
            await openFileInWindow({
              path,
              line: line && line > 0 ? line : undefined,
            }).catch(() => {});
            return;
          }
        }
        const dir = path.replace(/[\\/][^\\/]*$/, "");
        openPreview(path, basename(path), dir || "/", undefined, line);
      })();
    },
    [openPreview, rightOpen],
  );

  /** 文件树重命名 / 移动 / 删除后同步更新或关闭正在预览的文件，避免留下悬空路径 */
  const handleTreePathMutated = useCallback((ev: PathMutationEvent) => {
    const remapPath = (targetPath: string): string | null => {
      const hitSelf = samePath(targetPath, ev.oldPath, IS_WINDOWS);
      const hitInside = ev.isDir && pathWithinDialect(targetPath, ev.oldPath, IS_WINDOWS);
      if (!hitSelf && !hitInside) return targetPath;
      if (ev.kind === "delete") return null;
      if (!ev.newPath) return targetPath;
      if (hitSelf) return ev.newPath;
      const oldNorm = normSep(ev.oldPath).replace(/\/+$/, "");
      const curNorm = normSep(targetPath);
      const suffix = curNorm.slice(oldNorm.length);
      return `${ev.newPath.replace(/[\\/]+$/, "")}${suffix}`;
    };

    setOpenPreviews((prev) =>
      prev.flatMap((item) => {
        const nextPath = remapPath(item.path);
        if (!nextPath) return [];
        if (nextPath === item.path) return [item];
        return [{ ...item, path: nextPath, name: basename(nextPath) }];
      }),
    );

    const cur = previewRef.current;
    if (!cur) return;
    const remapped = remapPath(cur.path);
    if (remapped === cur.path) return;
    if (!remapped) {
      setPreview(null);
      setPreviewFiles([]);
      setPreviewDirty(false);
      setPreviewVersionsPath(null);
      setPreviewReveal(null);
      setFilesViewPref("tree");
      return;
    }
    setPreview({ path: remapped, name: basename(remapped), root: cur.root });
    setPreviewVersionsPath((vp) => (vp && samePath(vp, cur.path, IS_WINDOWS) ? remapped : vp));
    setPreviewReveal((r) => (r && samePath(r.path, cur.path, IS_WINDOWS) ? { ...r, path: remapped } : r));
  }, []);

  const switchPreview = useCallback(
    (offset: number) => {
      const cur = previewRef.current;
      if (!cur || previewFiles.length < 2) return;
      const index = previewFiles.findIndex((file) => samePath(file.path, cur.path, IS_WINDOWS));
      const next = previewFiles[index + offset];
      if (!next) return;
      void (async () => {
        if (!(await confirmReplacePreview(next.path))) return;
        const nextItem = { path: next.path, name: next.name, root: cur.root };
        setOpenPreviews((prev) =>
          prev.some((item) => samePath(item.path, next.path, IS_WINDOWS))
            ? prev
            : [...prev, nextItem],
        );
        setPreview(nextItem);
        setPreviewDirty(false);
        setPreviewVersionsPath(null);
        setPreviewReveal(null);
      })();
    },
    [previewFiles, confirmReplacePreview],
  );

  useEffect(() => {
    if (
      !visible ||
      !rightOpen ||
      rightActive !== "files" ||
      !(filesView === "preview" || filesSideBySide) ||
      !preview ||
      previewFiles.length < 2 ||
      reader ||
      reviewPath ||
      previewVersionsPath === preview.path
    ) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      if (event.metaKey || event.ctrlKey || event.shiftKey) return;
      const target = event.target as HTMLElement | null;
      if (inTypingContext(target)) return;
      if (target?.closest('[role="menu"], [role="dialog"], [role="tree"]')) return;
      // Alt+↑/↓ 随时切换相邻文件；裸 ↑/↓ 仅在焦点位于右栏预览窗格内时生效，绝不劫持聊天区或别的页面
      const inRightPane = Boolean(target && rightPaneRef.current?.contains(target));
      if (!event.altKey && !inRightPane) return;
      event.preventDefault();
      switchPreview(event.key === "ArrowUp" ? -1 : 1);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    visible,
    rightOpen,
    rightActive,
    filesView,
    filesSideBySide,
    preview,
    previewFiles,
    reader,
    reviewPath,
    previewVersionsPath,
    switchPreview,
  ]);

  /** 写入指定终端标签 Agent 输入的核心链路（pty_write；send=true 时末尾补 \r 直接发送，
      缺省不自动回车、用户检查后发送）。右栏选段（活跃标签）与阅读区（阅读会话标签）共用；
      返回 null 表示已写入，返回字符串为要展示给用户的提示。 */
  const injectToTab = useCallback(
    async (tabId: string, data: string, send?: boolean): Promise<string | null> => {
      const mode = surfaceModeRef.current[tabId] ?? defaultSurfaceRef.current;
      // 聊天模式下非立即发送（如右栏划字「讨论/改写此段」或 PDF「问 AI」）：直接落进可见的聊天输入框，
      // 而不是写进背后的隐藏终端里让用户看不见（2026-11-23）
      if (!send && mode === "chat") {
        setChatInsertByTab((prev) => ({
          ...prev,
          [tabId]: { text: data, send: false, token: Date.now() },
        }));
        return null;
      }
      const s = statuses[tabId];
      if (!s?.running || !s.ptyId) {
        return "这段对话的 AI 没在运行，请先发一句或启动再试";
      }
      try {
        // 直接发送走聊天层同一条发送链（pty_write_submit：正文按粘贴写入、提交键单独补写）。
        // 正文与 \r 一次写进去时，Claude Code 把整段连同回车当成粘贴——字留在输入行里没发出去，
        // 聊天层却已记成「正在回复」一直转（2026-10-18 阅读区简报实测）
        if (send) {
          const action = tabActionsRef.current.get(tabId);
          if (!action) return "这段对话还没准备好，稍等再试";
          return (await action.sendMessage(data)).error;
        }
        await invoke("pty_write", {
          ptyId: s.ptyId,
          data,
        });
        tabActionsRef.current.get(tabId)?.noteTyped(data);
        return null;
      } catch (reason) {
        return `终端输入失败：${String(reason)}`;
      }
    },
    [statuses],
  );

  /** 写入当前活跃终端标签 Agent 输入（PDF 问 AI 与 md 讨论/改写共用） */
  const injectToActiveAgent = useCallback(
    (data: string, send?: boolean): Promise<string | null> =>
      injectToTab(focusedId, data, send),
    [injectToTab, focusedId],
  );

  /** PDF 选段「◈ 问 AI」：聊天模式非直发挂到输入框上方引用条，其余走终端格式（reader.ts 单一出处） */
  const askAiFromPdf = useCallback(
    (text: string, page: number, fileName: string, send?: boolean): Promise<string | null> => {
      const mode = surfaceModeRef.current[focusedId] ?? defaultSurfaceRef.current;
      if (!send && mode === "chat" && focusedId) {
        setChatInsertByTab((prev) => ({
          ...prev,
          [focusedId]: { text: "", send: false, token: Date.now(), quote: makeFileQuote(text, fileName, { filePath: preview?.path, page, maxChars: 6000 }) },
        }));
        return Promise.resolve(null);
      }
      return injectToActiveAgent(formatPdfExcerptPrompt(text, page, fileName), send);
    },
    [injectToActiveAgent, focusedId, preview?.path],
  );

  /** md / 代码选段引用：聊天模式非直发挂到输入框上方引用条，终端模式写入 PTY */
  const discussMdExcerpt = useCallback(
    (text: string, fileName: string, send?: boolean, meta?: { line?: number; endLine?: number }): Promise<string | null> => {
      if (!send && (surfaceModeRef.current[focusedId] ?? defaultSurfaceRef.current) === "chat" && focusedId) {
        const quote = makeFileQuote(text, fileName, { filePath: preview?.path, ...meta });
        setChatInsertByTab((prev) => ({ ...prev, [focusedId]: { text: "", send: false, token: Date.now(), quote } }));
        return Promise.resolve(null);
      }
      const body = text.length > 4000 ? `${text.slice(0, 4000)}…` : text;
      const quoted = body.split("\n").map((l) => `> ${l}`).join("\n");
      return injectToActiveAgent(`> 引自《${fileName}》的选段：\n>\n${quoted}\n\n（在这里输入你的意见：讨论、提问或要求改写）`, send);
    },
    [injectToActiveAgent, focusedId, preview?.path],
  );

  /** 右栏图片 / Markdown 内嵌图 / Word 内嵌图进聊天标注台（annotate = 标出来问 AI；edit = 出图改图 / 改示意图） */
  const editPreviewImageInChat = useCallback(
    (absPath: string, leadText = "", mode: ImageStageMode = "edit") => {
      if (!focusedId) return;
      setSurfaceModeByTab((prev) => ({ ...prev, [focusedId]: "chat" }));
      setChatInsertByTab((prev) => ({
        ...prev,
        [focusedId]: { text: leadText, send: false, token: Date.now(), ...(mode === "annotate" ? { annotate: absPath } : { edit: absPath }) },
      }));
    },
    [focusedId],
  );

  /** 右栏 PDF 圈选截图「◈ 发给 Agent」：把框出的图区落盘后直接送进左侧聊天标注台（按发给 Agent 口径） */
  const capturePdfImageToChat = useCallback(
    async (blob: Blob, page: number, fileName: string): Promise<string | null> => {
      if (!focusedId) return "请先打开一段对话";
      try {
        const ext = imageExtFromMime(blob.type || "image/png");
        const savedPath = await saveClipboardImage(await blob.arrayBuffer(), ext);
        editPreviewImageInChat(savedPath, `（截自《${fileName}》第 ${page} 页）\n`, "annotate");
        return null;
      } catch (reason) {
        return `截图落盘失败：${String(reason)}`;
      }
    },
    [focusedId, editPreviewImageInChat],
  );

  const [visualCheckingPath, setVisualCheckingPath] = useState<string | null>(null);
  const [visualCheckErr, setVisualCheckErr] = useState<{ path: string; message: string } | null>(
    null,
  );
  const [dataPeekingPath, setDataPeekingPath] = useState<string | null>(null);
  const [dataPeekErr, setDataPeekErr] = useState<{ path: string; message: string } | null>(null);

  /** 右栏 PDF / Word / PPT「视觉自检」：先预渲染前 8 页高清图到白名单缓存，再把排查指令发入当前对话 */
  const runDocVisualCheck = useCallback(
    async (filePath: string, rootDir: string) => {
      if (!focusedId || visualCheckingPath) return;
      setVisualCheckingPath(filePath);
      setVisualCheckErr(null);
      try {
        const res = await invoke<DocVisualRenderDto>("render_doc_visual_pages", {
          path: filePath,
          cwdHint: rootDir,
          pages: "1-8",
          dpi: 150,
        });
        const err = await injectToActiveAgent(buildDocVisualCheckPrompt(res), true);
        if (err) {
          setVisualCheckErr({ path: filePath, message: err });
        } else {
          toast(`已渲染 ${res.images.length}/${res.totalPages} 页高清图并发送给 AI 视觉自检`, "success");
        }
      } catch (reason) {
        setVisualCheckErr({ path: filePath, message: String(reason) });
      } finally {
        setVisualCheckingPath(null);
      }
    },
    [focusedId, visualCheckingPath, injectToActiveAgent],
  );

  /** 右栏表格 / Parquet / JSONL / SQLite「只读探查」：流式扫全貌后把结构化画像发入当前对话 */
  const runDataPeek = useCallback(
    async (filePath: string, rootDir: string) => {
      if (!focusedId || dataPeekingPath) return;
      setDataPeekingPath(filePath);
      setDataPeekErr(null);
      try {
        const res = await invoke<DataPeekSummaryDto>("peek_data_file", {
          path: filePath,
          cwdHint: rootDir,
        });
        const err = await injectToActiveAgent(buildDataPeekPrompt(res), true);
        if (err) {
          setDataPeekErr({ path: filePath, message: err });
        } else {
          toast(
            `已只读探查 ${res.totalCols} 列（扫 ${res.scannedRows} 行）并发送给 AI 解读`,
            "success",
          );
        }
      } catch (reason) {
        setDataPeekErr({ path: filePath, message: String(reason) });
      } finally {
        setDataPeekingPath(null);
      }
    },
    [focusedId, dataPeekingPath, injectToActiveAgent],
  );

  /** 切换文件树根时关闭旧预览；脏文件先确认（异步内联确认框），且绝不映射新根下的同名文件。 */
  const closePreviewForRootChange = useCallback(async () => {
    if (!preview) return true;
    if (
      previewDirty &&
      !(await confirmDialog(
        "当前预览文件有未保存改动。切换文件树根目录将放弃这些改动，继续？",
        { danger: true },
      ))
    ) {
      return false;
    }
    setPreview(null);
    setOpenPreviews([]);
    setPreviewFiles([]);
    setPreviewDirty(false);
    setPreviewVersionsPath(null);
    return true;
  }, [preview, previewDirty]);

  /** 全部子组件共享的稳定回调（memo 不被行内箭头击穿） */
  const consumeExternalCwd = useCallback(() => setEnterCwd(null), []);

  useEffect(() => {
    const pending = pendingChatInjectRef.current;
    if (!pending) return;
    const action = tabActionsRef.current.get(pending.tabId);
    if (!action) return;
    const st = statuses[pending.tabId];
    // 恢复会话要等进程起来再写意见；没起来就发会走「新开会话 + 首条指令」
    if (!st?.running && !st?.alive) return;
    pendingChatInjectRef.current = null;
    void action.sendMessage(pending.prompt);
  }, [injectTick, statuses]);

  // 研讨结论「带回商量」落到终端模式时：等目标标签终端就绪后写入 bracketed paste（不自动回车，让人核对）
  useEffect(() => {
    const pending = pendingTerminalPasteRef.current;
    if (!pending) return;
    const action = tabActionsRef.current.get(pending.tabId);
    const st = statuses[pending.tabId];
    if (!action || (!st?.running && !st?.alive)) return;
    pendingTerminalPasteRef.current = null;
    const text = pending.text;
    window.setTimeout(() => {
      tabActionsRef.current.get(pending.tabId)?.writePty(`\x1b[200~${text}\x1b[201~`);
      toast("已将研讨结论填入终端输入框", "info");
    }, 800);
  }, [pasteTick, statuses]);

  /** 改用终端模式 / 改用聊天模式打开（Codex / Qwen / OpenCode 双客户端不重启当场切层；纯协议家在空闲时按会话 id 接回） */
  async function setTabNativeMode(tabId: string, on: boolean) {
    const agent = statuses[tabId]?.agentId ?? tabs.find((t) => t.id === tabId)?.initialAgentId;
    if (nativeRuntime(agent) && statuses[tabId]?.running) {
      const label = AGENTS.find((a) => a.id === agent)?.label ?? "这家 Agent";
      const warning = nativeSwitchWarning(sessionByTab[tabId]?.channel ?? null);
      const queuedCount = sessionByTab[tabId]?.acpQueue?.items.length ?? 0;
      const queueWarn =
        !on && queuedCount > 0
          ? `队列里还有 ${queuedCount} 条待发消息：切到终端模式后不会自动发出。`
          : null;
      const extras = [warning, queueWarn].filter(Boolean).join("\n\n");
      const ok = await confirmDialog(
        `${on ? "改用聊天模式打开" : "改用终端模式打开"}？\n\n${label} 会先停下，再接回这段对话，对话内容不丢。${extras ? `\n\n${extras}` : ""}`,
        { confirmText: "切换" },
      );
      if (!ok) return;
    }
    setTabs((prev) =>
      prev.map((t) =>
        t.id === tabId ? { ...t, nativeMode: on, followSurfaceDefault: false, resumeToTerminal: false } : t,
      ),
    );
    setSurfaceModeByTab((prev) => ({ ...prev, [tabId]: on ? "chat" : "terminal" }));
    const curTab = tabs.find((t) => t.id === tabId);
    const linkedAgent = sessionByTab[tabId]?.agentId ?? statuses[tabId]?.agentId ?? curTab?.initialAgentId;
    const linkedSid = sessionByTab[tabId]?.sessionId ?? statuses[tabId]?.sessionId ?? curTab?.resumeSessionId;
    if (linkedAgent && linkedSid) {
      invalidateResumeLookup(linkedAgent, linkedSid);
      void invoke("set_session_profile_command", {
        agent: linkedAgent,
        sessionId: linkedSid,
        profileId: statuses[tabId]?.profileId ?? "",
        nativeMode: on,
      }).catch(() => {});
    }
  }

  /** 向指定标签直接送出一条原始消息（供多栏协作桌跨栏投递调用，不再叠套简报） */
  const sendRawChatToTab = useCallback(async (tabId: string, text: string): Promise<string | null> => {
    const action = tabActionsRef.current.get(tabId);
    if (!action) return "这段对话还没准备好，稍等再试";
    const result = await action.sendMessage(text);
    return result.error;
  }, []);

  const deskWrapRef = useRef<(tabId: string, text: string) => string>((_, t) => t);
  const peerWrapRef = useRef<(tabId: string, text: string) => string>((_, t) => t);
  const prefillToTab = useCallback(
    (tid: string, txt: string) => {
      conversationInsert(tid, txt, { send: false });
    },
    [conversationInsert],
  );
  const setChatSurfaceForTabs = useCallback((ids: string[]) => {
    setSurfaceModeByTab((prev) => {
      const next = { ...prev };
      for (const id of ids) next[id] = "chat";
      return next;
    });
  }, []);

  /** 向指定标签的聊天层发一条消息：沉浸阅读懒启动首句自动拼入 PDF/笔记上下文，协作桌首句附跨栏指挥环境简报 */
  async function sendChatToTab(tabId: string, text: string): Promise<string | null> {
    const action = tabActionsRef.current.get(tabId);
    if (!action) return "这段对话还没准备好，稍等再试";
    let payload = peerWrapRef.current(tabId, deskWrapRef.current(tabId, text));
    const tab = tabs.find((x) => x.id === tabId);
    let markedBriefTab: string | null = null;
    if (tab?.reuseKey?.startsWith("reader:")) {
      const lp = sessionByTab[tabId]?.launchPick;
      const st = statuses[tabId];
      const saveProfileId = lp?.profileId || st?.profileId || tab.initialProfileId || "";
      const saveAgentId = lp?.agentId || st?.agentId || tab.initialAgentId || "";
      const saveModel = lp?.model || st?.model || tab.initialModel || null;
      const saveEffort = (lp?.effort || tab.effort || null) as string | null;
      if (saveProfileId && saveAgentId) {
        const readerRoot = reader?.projectRoot ?? tab.initialCwd ?? "";
        if (readerRoot) {
          saveReaderLastLaunch(
            readerRoot,
            { agentId: saveAgentId, profileId: saveProfileId, model: saveModel, effort: saveEffort },
            IS_WINDOWS,
          );
        }
      }
      if (
        !st?.running &&
        readerResumedKey !== tab.reuseKey &&
        !readerBriefedTabsRef.current.has(tabId)
      ) {
        const brief =
          reader?.pdfPath && readerNotePathRef.current
            ? buildReaderContextBrief(reader.pdfPath, readerNotePathRef.current)
            : null;
        if (brief) {
          payload = prependReaderContext(text, brief);
          readerBriefedTabsRef.current.add(tabId);
          markedBriefTab = tabId;
        }
      }
    }
    setChatBusy(true);
    try {
      const result = await action.sendMessage(payload);
      if (result.error && markedBriefTab) {
        readerBriefedTabsRef.current.delete(markedBriefTab);
      }
      if (result.needsTerminal) switchSurface("terminal");
      return result.error;
    } finally {
      setChatBusy(false);
    }
  }

  /** 聊天层暂停当前生成：OpenCode 走官方停止接口，其余家往 PTY 写 Esc（不是 Ctrl+C 硬中断——不退出会话，
      Codex/Claude 等生成中按 Esc 是停下当前回合、回到可继续输入的提示符。
      Grok Build 走不到这里：非 prompt 态 Esc 会触发整进程退出确认，
      ChatComposer 按 escInterruptSafe 对 grok 不渲染停止钮） */
  const interruptBusyRef = useRef(new Set<string>());
  function chatInterrupt(targetTabId?: string) {
    const tabId = targetTabId ?? focusedId;
    const tab = tabs.find((t) => t.id === tabId);
    const agent = statuses[tabId]?.agentId ?? tab?.initialAgentId;
    const snap = sessionByTab[tabId]?.channel;
    const route = interruptRoute({
      agentId: agent,
      nativeMode: !!tab?.nativeMode,
      actualNativeRuntime: Boolean(statuses[tabId]?.nativeRuntime),
      splitRuntimeAgent: nativeRuntime(agent),
      stopViaChannel: nativeStopViaChannel(agent),
      channel: snap,
    });
    if (route.viaChannel) {
      if (interruptBusyRef.current.has(tabId)) return;
      if (!snap || snap.connection !== "connected" || route.sessionId === null || !snap.turn) {
        toast("实时通道不可用，请切到终端停止这一轮", "error");
        return;
      }
      if (!channelTurnOpen(snap)) return;
      interruptBusyRef.current.add(tabId);
      void invoke("chat_channel_interrupt", { tabId, sessionId: route.sessionId, turnSeq: snap.turn.seq })
        .catch((e) => toast(`没能停止：${String(e)}，可以在终端里处理`, "error"))
        .finally(() => interruptBusyRef.current.delete(tabId));
      return;
    }
    tabActionsRef.current.get(tabId)?.writePty("\x1b");
  }

  /** 聊天层审批卡片按键：批准 y / 拒绝 n / 取消 Esc（单键热键，各 CLI TUI 通用形态；
      kimi 类 CSI-u 终端的 Enter 改写不涉及——审批热键不回车） */
  function chatApprovalKey(key: "y" | "n" | "esc" | "enter", targetTabId?: string) {
    tabActionsRef.current
      .get(targetTabId ?? focusedId)
      ?.writePty(key === "esc" ? "\x1b" : key === "enter" ? "\r" : key);
  }

  async function allowWritableFork(targetTabId?: string) {
    const tid = targetTabId ?? focusedId;
    const tab = tabs.find((t) => t.id === tid);
    if (!tab?.readonly && tab?.permission !== "discuss") return;
    const sourceStillRunning = tab.forkSource
      ? Boolean(
          liveSessions[sessionRuntimeKey(tab.forkSource.agent, tab.forkSource.sessionId)],
        )
      : false;
    const warning = sourceStillRunning
      ? "原会话仍在运行。允许这个分叉修改同一目录，可能造成文件覆盖或 Git 冲突。确认后会重启当前分叉为可写会话。继续？"
      : "当前分叉会话将重启为可写会话。继续？";
    if (!(await confirmDialog(warning, { confirmText: "允许修改", danger: true }))) return;
    const action = tabActionsRef.current.get(tid);
    if (!action) return;
    setChatBusy(true);
    try {
      const result = await action.restartWritable();
      if (!result.error) {
        setWritableForks((prev) => ({ ...prev, [tid]: true }));
      }
      if (result.needsTerminal) switchSurface("terminal");
      if (result.error && !result.needsTerminal) {
        void alertDialog(result.error);
      }
    } finally {
      setChatBusy(false);
    }
  }

  const addTab = useCallback(
    (init?: {
      cwd?: string;
      extraEnv?: Record<string, string>;
      title?: string;
      agentId?: string;
      profileId?: string;
      model?: string;
      resumeSessionId?: string;
      resumeProvider?: string;
      autoStart?: boolean;
      prefillCommand?: string;
      shellOnly?: boolean;
      customRuntimeId?: string;
      initialPrompt?: string;
      /** 「聊想法」只读模式：pty_spawn 透传，支持的 CLI 注入只读/计划模式参数 */
      readonly?: boolean;
      permission?: "discuss" | "write_tree";
      /** 原生权限档（pendingTerminal.permissionMode 透传；阅读会话用「请求批准」） */
      permissionMode?: NativePermissionMode | null;
      /** 只讨论是约定（目标 / 聊想法 / MCP 登录）：方案卡不给开工（pendingTerminal.discussOnly 透传） */
      discussOnly?: boolean;
      effort?: string | null;
      forkSource?: { agent: string; sessionId: string };
      forkSessionId?: string;
      /** 复用键（pendingTerminal.reuseKey 透传）：重复入口切标签而不是新开 */
      reuseKey?: string;
      /** 步骤认领（pendingTerminal.stepName 透传）：launch 时登记会话归步骤 */
      stepName?: string;
      railStep?: RailStep;
      runId?: string;
      taskId?: string;
      preview?: boolean;
      resumeToTerminal?: boolean;
      nativeMode?: boolean;
    }): string => {
      const t: Tab = {
        id: crypto.randomUUID(),
        initialCwd: init?.cwd,
        initialExtraEnv: init?.extraEnv,
        initialTitle: init?.title,
        initialAgentId: init?.agentId,
        initialProfileId: init?.profileId,
        initialModel: init?.model,
        resumeSessionId: init?.resumeSessionId,
        resumeProvider: init?.resumeProvider,
        autoStart: init?.autoStart,
        prefillCommand: init?.prefillCommand,
        shellOnly: init?.shellOnly,
        customRuntimeId: init?.customRuntimeId,
        initialPrompt: init?.initialPrompt,
        readonly: init?.readonly,
        permission: init?.permission,
        permissionMode: init?.permissionMode,
        discussOnly: init?.discussOnly,
        effort: init?.effort,
        forkSource: init?.forkSource,
        forkSessionId: init?.forkSessionId,
        reuseKey: init?.reuseKey,
        stepName: init?.stepName,
        railStep: init?.railStep,
        runId: init?.runId,
        taskId: init?.taskId,
        preview: init?.preview,
        resumeToTerminal: init?.resumeToTerminal,
        ...(init?.shellOnly || init?.customRuntimeId
          ? {}
          : {
              nativeMode:
                typeof init?.nativeMode === "boolean"
                  ? init.nativeMode
                  : openSurfaceDefault(useAppStore.getState().settings?.openSurface) === "chat",
            }),
      };
      setTabs((prev) => [...prev, t]);
      setActiveId(t.id);
      return t.id;
    },
    [],
  );

  const collabDesk = useCollabDesk({
    activeId,
    focusedId,
    visiblePaneIds,
    tabs: tabs.map((tab) => {
      const cwd = statuses[tab.id]?.cwd || tab.initialCwd;
      const runId = statuses[tab.id]?.runId ?? tab.runId;
      const reviewing = reviewPath && (
        (reviewRunId && reviewRunId === runId) || (cwd && pathWithin(cwd, reviewPath))
      );
      return reviewing ? { ...tab, reviewLifecycle: "pending_review" } : tab;
    }),
    statuses,
    sessionByTab,
    activeCwd,
    codingOverviews,
    rightPaneOpen: rightOpen,
    rightPaneWidth: layout.right,
    initialPersistedLayout: initialState.deskLayout,
    launcherOpen: deskLauncherOpen,
    presetRequest: deskPresetReq,
    onOpenLauncher: () => setDeskLauncherOpen(true),
    onCloseLauncher: () => {
      setDeskLauncherOpen(false);
      useAppStore.getState().setDeskPresetReq(null);
    },
    onExitDesk: exitCollabSplit,
    onInspectPaneBranch: (tabId) => {
      setFocusedPaneId(tabId);
      openRightModule("git");
    },
    bgPorts: sortedBgPorts,
    fsChangeTick,
    onOpenPort: (url) => void openUrl(url).catch(() => {}),
    onInterruptPane: (tabId) => chatInterrupt(tabId),
    onRelaunchPaneModel: (tabId, nextModel) => {
      tabActionsRef.current.get(tabId)?.relaunchWith({ model: nextModel });
    },
    getPaneModels: (tabId) => {
      const st = statuses[tabId];
      return (st && profiles.find((p) => p.id === st.profileId)?.models) ?? [];
    },
    addTab,
    setActiveId,
    setExtraPaneIds,
    setFocusedPaneId,
    setChatSurfaceForTabs,
    sendRawToTab: sendRawChatToTab,
    prefillToTab,
    toast,
  });
  deskWrapRef.current = collabDesk.wrapOutgoingPrompt;

  const buildActiveWriterSessions = () =>
    tabs.map((x) => ({
      id: x.id,
      cwd: statuses[x.id]?.cwd ?? x.initialCwd,
      running: Boolean(statuses[x.id]?.running),
      shell: Boolean(statuses[x.id]?.shell),
      readonly: Boolean(statuses[x.id]?.readonly ?? x.readonly ?? x.permission === "discuss"),
      title: statuses[x.id]?.title ?? x.initialTitle,
    }));

  async function forkChat(fromTabId = focusedId, untilText?: string) {
    const source = sessionByTab[fromTabId];
    const status = statuses[fromTabId];
    if (!source?.file || !source.sessionId || !source.agentId || !status) return;
    const fromTab = tabs.find((t) => t.id === fromTabId);
    await forkSession(
      { agentId: source.agentId, sessionId: source.sessionId, file: source.file, title: source.title, cwd: status.cwd, profileId: status.profileId, model: status.model, nativeMode: fromTab?.nativeMode, readonly: status.readonly ?? fromTab?.readonly, permission: fromTab?.permission, permissionMode: status.permissionMode },
      untilText,
    );
  }

  function promoteAsideToMain(fromTabId: string, payload: AsidePromotePayload) {
    const fromTab = tabs.find((t) => t.id === fromTabId);
    const st = statuses[fromTabId];
    const cwd = st?.cwd ?? fromTab?.initialCwd ?? undefined;
    const pickedProf = payload.modelOverride?.profileId ? profiles.find((p) => p.id === payload.modelOverride!.profileId) : undefined;
    const agentId = pickedProf?.agent ?? st?.agentId ?? fromTab?.initialAgentId ?? undefined;
    const profileId = pickedProf?.id ?? st?.profileId ?? fromTab?.initialProfileId ?? undefined;
    const model = pickedProf ? (payload.modelOverride?.model ?? undefined) : (st?.model ?? fromTab?.initialModel ?? undefined);
    const activeWriter = checkSingleWriterGuard({ targetCwd: cwd, sessions: buildActiveWriterSessions(), isWindows: IS_WINDOWS });
    const newId = addTab({
      cwd, title: payload.title || "侧边对话升级", agentId, profileId, model, autoStart: false,
      ...(activeWriter.blocked ? { readonly: true, permission: "discuss" as const } : {}), nativeMode: fromTab?.nativeMode,
    });
    recordAsidePromotion({
      promotionId: `ap-${Date.now()}-${newId}`, newTabId: newId, originThreadId: payload.originThreadId ?? "sq-0",
      originTitle: payload.title || "侧边对话升级", parentAgentId: payload.parentAgentId ?? st?.agentId ?? fromTab?.initialAgentId ?? null,
      parentSessionId: payload.parentSessionId ?? sessionByTab[fromTabId]?.sessionId ?? null, source: payload.source ?? null,
      promotedProfileId: profileId ?? null, promotedModel: model ?? null, createdAt: new Date().toISOString(),
    });
    const traced = findAsidePromotionOrigin({ newTabId: newId });
    const permWarn = activeWriter.blocked ? describePermissionTransition(normalizePermissionTier({ readonly: st?.readonly ?? fromTab?.readonly, permission: fromTab?.permission, permissionMode: st?.permissionMode }), "discuss") : null;
    if (activeWriter.blocked) toast(permWarn || "当前目录已有可写会话运行，新会话已设为只读讨论草稿，避免双写冲突", "info");
    else if (traced?.source) toast(`已从侧聊独立继续（可回溯来源：${formatAsideSourceLabel(traced.source)}）`, "info");
    setSurfaceModeByTab((prev) => ({ ...prev, [newId]: "chat" }));
    setChatInsertByTab((prev) => ({ ...prev, [newId]: { text: payload.seedText, send: false, token: Date.now() } }));
  }

  async function forkSession(
    source: {
      agentId: string; sessionId: string; file: string; title?: string | null; cwd: string;
      profileId?: string | null; model?: string | null; provider?: string | null; nativeMode?: boolean;
      readonly?: boolean; permission?: "discuss" | "write_tree" | null; permissionMode?: string | null;
    },
    untilText?: string,
  ) {
    setChatBusy(true);
    try {
      const hidden = useAppStore.getState().settings?.hiddenProfiles ?? [];
      const own = source.profileId ? profiles.find((p) => p.id === source.profileId && p.agent === source.agentId && !hidden.includes(p.id)) : undefined;
      const profileId = own?.id ?? pickResumeProfile(profiles, source.agentId, source.provider, null, hidden)?.id ?? profiles.find((p) => p.agent === source.agentId)?.id;
      if (!profileId) throw new Error(`找不到 ${agentLabel(source.agentId)} 的连接配置，请先在连接页创建或恢复配置`);
      const savedConfig = typeof source.nativeMode === "boolean" ? null : await invoke<{ nativeMode?: boolean | null }>("session_resume_config", { agent: source.agentId, sessionId: source.sessionId, filePath: source.file }).catch(() => null);
      const inheritedNative = typeof source.nativeMode === "boolean" ? source.nativeMode : typeof savedConfig?.nativeMode === "boolean" ? savedConfig.nativeMode : undefined;
      const chosenAcct = profiles.find((p) => p.id === profileId)?.accountType ?? null;
      const target = await invoke<HandoffTargetDto[]>("handoff_targets").then((targets) => targets.find((t) => t.id === source.agentId)).catch(() => undefined);
      const forkTo = forkSurface({ setting: useAppStore.getState().settings?.openSurface, partial: untilText != null, cliFork: Boolean(target?.nativeFork), protocolFork: Boolean(target?.channelFork) && nativeModeAllowed(source.agentId, chosenAcct) });
      const forkNative = forkTo === "chat" ? inheritedNative : false;
      const forkWillRunNative = Boolean(forkNative ?? true) && nativeModeAllowed(source.agentId, chosenAcct) && nativeRuntime(source.agentId);
      const plan = planForkExecution({
        agentId: source.agentId, agentLabel: agentLabel(source.agentId), untilText, targetNativeFork: target?.nativeFork, targetChannelFork: target?.channelFork, forkWillRunNative,
        cwd: source.cwd, sourcePermission: normalizePermissionTier({ readonly: source.readonly, permission: source.permission, permissionMode: source.permissionMode }),
        activeSessions: buildActiveWriterSessions(), isWindows: IS_WINDOWS,
      });
      if (plan.mode === "native_fork") {
        if (plan.requiresPreflightConfirm) {
          const ok = await confirmDialog(`${plan.modeBadge}确认\n\n${plan.warnings.join("\n")}`, { confirmText: "继续创建草稿会话", cancelText: "取消" });
          if (!ok) return null;
        }
        const forkTabId = addTab({
          cwd: source.cwd, title: source.title || "分叉的对话", agentId: source.agentId, profileId, model: source.model ?? undefined,
          forkSessionId: source.sessionId, forkSource: { agent: source.agentId, sessionId: source.sessionId },
          ...(plan.targetPermission === "discuss" ? { readonly: true, permission: "discuss" as const } : {}), autoStart: plan.autoStart, nativeMode: forkNative,
        });
        setSurfaceModeByTab((prev) => ({ ...prev, [forkTabId]: forkTo }));
        void invoke<ConversationPageDto>("get_session_conversation_page", { agent: source.agentId, filePath: source.file, before: null, around: null })
          .then((page) => setForkPreview((prev) => ({ ...prev, [forkTabId]: page.messages }))).catch(() => {});
        return forkTabId;
      }
      const brief = await invoke<{ filePath: string; summary: string }>("build_handoff_brief", {
        agent: source.agentId, sessionId: source.sessionId, filePath: source.file, cwd: source.cwd, title: source.title ?? null, targetPath: null, untilText: untilText ?? null,
      });
      const briefRelPath = toRelativeBriefPath(brief.filePath, source.cwd, IS_WINDOWS);
      const manifest = extractHandoffBriefManifest(brief.summary);
      if (!(await confirmDialog(buildHandoffForkConfirmPrompt(plan, manifest), { confirmText: "新开摘要会话", cancelText: "取消" }))) return null;
      await invoke("mark_handoff", { targetAgent: source.agentId, targetCwd: source.cwd, fromAgent: source.agentId, fromSessionId: source.sessionId });
      const draft = formatHandoffSummaryForkDraft({ briefRelPath, sourceTitle: source.title, manifest });
      const forkTabId = addTab({
        cwd: source.cwd, title: `依据交接摘要新开 · ${source.title || "当前对话"}`, agentId: source.agentId, profileId, model: source.model ?? undefined,
        readonly: true, permission: "discuss", forkSource: { agent: source.agentId, sessionId: source.sessionId }, autoStart: false, nativeMode: forkNative,
        // 终端里没有聊天输入框：草稿放进启动面板，改好再点启动
        initialPrompt: forkTo === "terminal" ? draft : undefined,
      });
      setSurfaceModeByTab((prev) => ({ ...prev, [forkTabId]: forkTo }));
      if (forkTo === "chat") setChatInsertByTab((prev) => ({ ...prev, [forkTabId]: { text: draft, send: false, token: Date.now() } }));
      return forkTabId;
    } catch (e) {
      void alertDialog(`分叉失败：${String(e)}`);
      return null;
    } finally {
      setChatBusy(false);
    }
  }

  // 分叉标签认出自己的新会话（第一次认出的那个；之后 /clear 换的不算）就登记分叉：
  // CLI 自己写的上游指针会让列表把分叉当成「接着聊」并进原对话，登记了才单列、挂在原对话下面
  const recordedForkTabsRef = useRef(new Set<string>());
  /** 原生分叉标签的「原对话」那一页：新会话记录出来之前聊天层先画它（Codex 的分叉记录不抄历史，一直垫在前面） */
  const [forkPreview, setForkPreview] = useState<Record<string, ChatMessageDto[]>>({});
  // 原生分叉的新会话有了记录文件：分叉这件事算做完了，从标签清掉（之前一直留着：一句没发就重启 Mesa / 重启 Agent 时再分一次，
  // 不去接那个还不存在的新会话——接不到会退回开一段没上下文的新对话）
  useEffect(() => {
    const done = tabs.filter((t) => t.forkSessionId && sessionByTab[t.id]?.file).map((t) => t.id);
    if (done.length === 0) return;
    setTabs((current) =>
      current.map((t) => (done.includes(t.id) ? { ...t, forkSessionId: undefined } : t)),
    );
  }, [tabs, sessionByTab]);

  // 新会话的记录读到原对话的内容了（抄了全部历史的家）：丢掉 preview，之后只画新会话
  useEffect(() => {
    const done = Object.keys(forkPreview).filter((id) => {
      const conv = sessionByTab[id]?.conv ?? [];
      return !tabs.some((t) => t.id === id) || (conv.length > 0 && forkPreviewCovered(conv, forkPreview[id]));
    });
    if (done.length === 0) return;
    setForkPreview((prev) => {
      const next = { ...prev };
      for (const id of done) delete next[id];
      return next;
    });
  }, [forkPreview, sessionByTab, tabs]);
  useEffect(() => {
    for (const t of tabs) {
      const src = t.forkSource;
      if (!src || recordedForkTabsRef.current.has(t.id)) continue;
      const link = sessionByTab[t.id];
      if (!link?.sessionId || link.agentId !== src.agent || link.sessionId === src.sessionId) continue;
      recordedForkTabsRef.current.add(t.id);
      invoke("record_session_fork", { agent: src.agent, childId: link.sessionId, parentId: src.sessionId })
        .then(() => useAppStore.getState().loadSessions(true))
        .catch(() => recordedForkTabsRef.current.delete(t.id));
    }
  }, [tabs, sessionByTab]);

  // 侧栏 / 对话页 ⋯「分叉成新对话」：发请求的那边已切到运行页，这里按会话记录分
  const forkSessionReq = useAppStore((s) => s.forkSessionReq);
  useEffect(() => {
    if (!forkSessionReq) return;
    useAppStore.getState().requestForkSession(null);
    const s = forkSessionReq.session;
    void forkSession({
      agentId: s.agent,
      sessionId: s.sessionId,
      file: s.filePath,
      title: tidySessionTitle(s).title,
      cwd: s.cwd || s.projectPath,
      profileId: s.profileId,
      provider: s.provider,
    }).then((tabId) => {
      if (tabId) useAppStore.getState().focusTab(tabId);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [forkSessionReq]);

  // 对话页「换 Agent」：那边已打开这段对话，这里等持有它的标签挂好，把接力目标挂上（发下一句时才交接）
  const relayPickReq = useAppStore((s) => s.relayPickReq);
  useEffect(() => {
    if (!relayPickReq) return;
    if (Date.now() - relayPickReq.token > 15_000) {
      useAppStore.getState().setRelayPickReq(null);
      return;
    }
    const holder = tabs.find(
      (t) =>
        t.resumeSessionId === relayPickReq.sessionId ||
        (sessionByTab[t.id]?.agentId === relayPickReq.agent &&
          sessionByTab[t.id]?.sessionId === relayPickReq.sessionId),
    );
    const actions = holder ? tabActionsRef.current.get(holder.id) : undefined;
    if (!holder || !actions) return;
    useAppStore.getState().setRelayPickReq(null);
    actions.pickRelay(relayPickReq.target);
  }, [relayPickReq, tabs, sessionByTab]);

  /** 工作树「在此打开新终端」：新建标签并预填 cwd，用户选 agent/profile 后启动 */
  // 「在此打开新终端」：开一个纯终端（shell），侧栏所属文件夹下多一行「终端」；不是一段新对话
  const openTerminalAt = useCallback(
    (path: string) => {
      addTab({ cwd: path, title: basename(path), shellOnly: true });
    },
    [addTab],
  );

  // 从其他页面进入终端页：右栏默认收起，只剩终端——「默认可见」会在每次
  // 切回来时摊开一个此刻没用途的面板。只有明确交接才开：预览请求（资源面板
  // 「查看」）、pendingTerminal 指定右栏页签/预览（「主仓改动」提醒、问 AI 带文件）。
  // 必须声明在下方交接消费 effect 之前：交接与切页是同一批 store 更新，
  // 消费 effect 会立刻把 pendingTerminal/previewReq 置空——本 effect 用 getState 现查，
  // 顺序反了会把刚按交接打开的预览面板又收掉。
  const prevVisibleRef = useRef(visible);
  useEffect(() => {
    const was = prevVisibleRef.current;
    prevVisibleRef.current = visible;
    if (!visible || was) return;
    const st = useAppStore.getState();
    const handoff =
      st.previewReq !== null ||
      st.pendingTerminal?.rightTab != null ||
      st.pendingTerminal?.previewPath != null;
    if (!handoff && !previewDirtyRef.current) {
      const pinned = safeLocalGet("ccode.terminal.rightOpen") === "1";
      if (!pinned) persistRightOpen(false);
    }
  }, [visible, persistRightOpen]);

  // 消费工作区页/会话页交来的终端启动请求（可见时才消费，保证标签能立刻聚焦启动栏）
  const pendingTerminal = useAppStore((s) => s.pendingTerminal);
  const setPendingTerminal = useAppStore((s) => s.setPendingTerminal);
  const workspaceReviewRequest = useAppStore((s) => s.workspaceReviewRequest);
  const setWorkspaceReviewRequest = useAppStore(
    (s) => s.setWorkspaceReviewRequest,
  );
  const setRunningScript = useAppStore((s) => s.setRunningScript);
  // closeTab 里取最新互斥登记表（避免闭包过期）
  const runningScripts = useAppStore((s) => s.runningScripts);
  const runningScriptsRef = useRef(runningScripts);
  runningScriptsRef.current = runningScripts;
  const profiles = useAppStore((s) => s.profiles);
  // 状态栏的模型/思考档槽位来自检测缓存（agents.rs DetectResult 随规格下发）
  const agents = useAppStore((s) => s.agents);
  // 状态栏配色与终端画面同底同色（buildXtermTheme 与 xterm 实例同一出处）
  const appSettings = useAppStore((s) => s.settings);
  const statusBarColors = (() => {
    const t = buildXtermTheme(
      appSettings?.theme ?? DEFAULT_THEME_ID,
      appSettings?.terminalPalette,
      appSettings?.customTheme,
    );
    return {
      background: t.background,
      foreground: t.foreground,
      green: t.green,
      red: t.red,
      yellow: t.yellow,
      blue: t.blue,
    };
  })();
  // StrictMode 首挂载会同步双跑本 effect：第二次闭包里的 pendingTerminal 仍是同一份旧值
  // （setPendingTerminal(null) 的重渲染还没发生），直接跑会开出两个同 reuseKey 的标签——
  // 「开工首跳终端」恰好在终端页首挂载时到达（visited 门控 + setPage 同拍），开发窗口必现。
  // 按对象身份记消费标记：双跑只消费一次，新 pendingTerminal（不同对象）不受影响。
  const consumedPendingRef = useRef<unknown>(null);
  // 用 useLayoutEffect 在浏览器绘制前消费切对话/开聊请求，让侧栏高亮与主聊天区切入落在同一帧
  useLayoutEffect(() => {
    if (
      (!visible && !pendingTerminal?.background) ||
      !pendingTerminal ||
      consumedPendingRef.current === pendingTerminal
    ) {
      return;
    }
    consumedPendingRef.current = pendingTerminal;
    {
      setPendingTerminal(null);
      // 显式打开另一任务的终端时，不让上一次任务审阅继续盖住新标签；后台静默启动不打断当前审阅
      if (!pendingTerminal.background) setReviewPath(null);
      const pt = pendingTerminal;
      // 列表点开的旧对话先看记录、不起进程；设置里打开「旧对话直接进终端」时当场接回
      const recordOnly = Boolean(pt.resumeLazy) && !historyGoesToTerminal(useAppStore.getState().settings);
      const prevActiveId = activeId;
      // 会话恢复：显式带了原配置（runId 恢复）时优先原配置；否则依次
      // autoLaunchProfileId → ccode.lastProfile → 该 Agent 首个配置；
      // Codex 三条渠道分开挑（网关 / ChatGPT 官方 / 客户端磁盘渠道），见 pickResumeProfile。
      const launchAgentId = pt.agentId ?? pt.resume?.agentId;
      let profileId = pt.profileId;
      let model = pt.model;
      let effort = pt.effort ?? null;
      // 只看记录的（recordOnly）只摆记录、不起进程，发第一句才接回
      let autoStart = (!!pt.resume && !recordOnly) || !!pt.autoStart;
      if (pt.resume && launchAgentId) {
        const wishedProfileId =
          safeLocalGet(`ccode.lastProfile.${pt.resume.agentId}`) ||
          appSettings?.defaultProfiles?.[pt.resume.agentId] ||
          null;
        const pick = resolveResumeLaunch(
          profiles,
          {
            agentId: launchAgentId,
            provider: pt.resume.provider,
            profileId: pt.profileId,
            model: pt.model,
            sessionModel: pt.sessionModel,
            sessionRawModel: pt.sessionRawModel,
            preferOfficial: pt.preferOfficial,
            officialAliases: cachedOfficialAliases(),
            autoLaunchProfileId: pt.autoLaunchProfileId,
          },
          appSettings?.hiddenProfiles,
          wishedProfileId,
        );
        profileId = pick.profileId;
        model = pick.model;
        if (pick.effortEmbedded) effort = null;
        if (pick.reselectNeeded) {
          // 原配置已删除/停用：不静默替换成别的——只预填、不自动启动，
          // 由用户在启动栏确认或重选后手动启动
          autoStart = false;
          toast(
            "原配置已失效或已停用，请在启动栏重新选择连接后启动",
            "warning",
          );
        } else if (pick.channelChanged) {
          autoStart = false;
          toast(
            recordOnly
              ? "已换成项目默认的连接。这条对话上次用的渠道不同，发第一句时按这条连接接回。"
              : "已换成项目默认的连接。这条对话上次用的渠道不同，确认后点运行。",
            "info",
          );
        }
      }
      // 复用键：已有同 key 标签就切过去，不再新开（「快速开聊」「跟 AI 商量一下」等
      // 重复入口防标签堆积；恢复出的占位标签只留工作区键 ws:，别的不参与复用——会话已断，新开才诚实）。
      // 复用时不跳过右侧收尾：previewPath/rightTab 等交接对复用标签同样生效（重进即回到该有的布局）
      let tabId: string | null = null;
      const adoptExisting = (existing: (typeof tabs)[number]) => {
        tabId = existing.id;
        setActiveId(existing.id);
        // 认回的标签没有复用键（重开 Mesa / 热更新后恢复出的标签不带 reuseKey）：盖上这次请求的键，
        // 否则按键找标签的入口认不出它——阅读区按篇接回旧对话时认回了恢复出的那个标签，
        // 右栏却一直「阅读会话未在运行」，点重新启动也只是在那个标签里再拉起（2026-11-06 用户截图）
        if (pt.reuseKey && !existing.reuseKey) {
          const key = pt.reuseKey;
          setTabs((prev) => prev.map((t) => (t.id === existing.id && !t.reuseKey ? { ...t, reuseKey: key } : t)));
        }
        const prompt = pt.initialPrompt?.trim();
        if (prompt) {
          pendingChatInjectRef.current = { tabId: existing.id, prompt };
          setInjectTick((n) => n + 1);
        }
        const st = statusesRef.current[existing.id];
        // Agent 还在跑：只聚焦。回落 shell / 已退出：同一标签再 launch，不另开一套抢锁。
        // 只看记录的不重启：切过去看着，发第一句再接
        const kick = pt.resume
          ? !recordOnly && shouldRelaunchResumeTab(st)
          : Boolean(pt.autoStart && st && !st.running);
        // 闲置标签把启动栏改成这次交接的配置（步骤绑定或接回的原会话）。
        // 正在跑的不改，活会话仍是原来那家 Agent。
        const reseed = !st?.running && Boolean(launchAgentId || profileId);
        if (kick || reseed) {
          setTabs((prev) =>
            prev.map((t) => {
              if (t.id !== existing.id) return t;
              return {
                ...t,
                ...(kick ? { resumeKick: (t.resumeKick ?? 0) + 1 } : {}),
                ...(reseed
                  ? {
                      initialAgentId: launchAgentId ?? t.initialAgentId,
                      initialProfileId: profileId || t.initialProfileId,
                      initialModel: model ?? t.initialModel,
                      ...(pt.resume ? { effort } : {}),
                      // 开工弹层选的权限档：同一工作区的标签复用时也换上（2026-11-06）
                      ...(pt.permissionMode ? { permission: "write_tree" as const, permissionMode: pt.permissionMode } : {}),
                      launchSeed: (t.launchSeed ?? 0) + 1,
                      resumeSessionId: pt.resume ? pt.resume.sessionId : undefined,
                      resumeProvider: pt.resume
                        ? (pt.resume.provider ?? undefined)
                        : undefined,
                    }
                  : {}),
              };
            }),
          );
        }
      };
      if (pt.reuseBlank) {
        // 快速开聊：只切到还没说过话的随手聊标签，不改它输入框里已经换过的选择；说过话的不复用（开新对话）
        const blank = tabsRef.current.find(
          (t) =>
            t.reuseKey?.startsWith(pt.reuseBlank!) &&
            isBlankChatTab(t, statusesRef.current[t.id]),
        );
        if (blank) {
          // 点名要某条连接（连接页「新对话」）时把空白标签的输入框改过去；快速开聊不改
          if (pt.reseedBlank) {
            adoptExisting(blank);
          } else {
            tabId = blank.id;
            setActiveId(blank.id);
          }
        }
      } else if (pt.reuseKey) {
        const existing = tabsRef.current.find((t) => t.reuseKey === pt.reuseKey);
        if (existing) adoptExisting(existing);
      }
      // 同一 Run 已经有标签：切过去。新开会 claim 同一把锁，报「此运行已在启动或执行中」。
      if (!tabId && pt.runId) {
        const byRun = tabsRef.current.find(
          (t) =>
            t.runId === pt.runId ||
            statusesRef.current[t.id]?.runId === pt.runId,
        );
        if (byRun) adoptExisting(byRun);
      }
      // resume 兜底：reuseKey/runId 没命中时，若某活标签正持有这条会话，聚焦它。
      // 只按 runId 或 agent+sessionId 认身份；cwd 相同不算数。
      if (!tabId && pt.resume) {
        const holder = findResumeHolderTab(tabsRef.current, statusesRef.current, {
          runId: pt.runId,
          agentId: pt.resume.agentId,
          sessionId: pt.resume.sessionId,
        });
        if (holder) adoptExisting(holder);
      }
      // 热更新/未挂载：标签还在但没报 alive。按会话 id 认回，避免再开一套去抢正在跑的 Codex。
      if (!tabId && pt.resume) {
        const bySession = tabsRef.current.find((t) => {
          const st = statusesRef.current[t.id];
          const agent = st?.agentId || t.initialAgentId;
          const sid = st?.sessionId || t.resumeSessionId;
          return agent === pt.resume?.agentId && sid === pt.resume?.sessionId;
        });
        if (bySession) adoptExisting(bySession);
      }
      // 这一步的对话还在跑：找到持有它的标签只聚焦，不另开一份（另开就是两个 CLI 抢同一会话）
      if (!tabId && pt.focusSession) {
        const holder = findResumeHolderTab(tabsRef.current, statusesRef.current, pt.focusSession);
        if (holder) adoptExisting(holder);
      }
      // 工作区入口的最后一道：会话 id 对不上（Claude 接续后换了新会话文件、老标签没带复用键）时，
      // 这棵工作树里正有 Agent 在跑的标签就是这一步的对话。工作树一步一棵，按目录认不会认错别的对话
      //（2026-10-22 实证：收件箱「去终端回答」在 Agent 还在跑时新开了一个终端）
      if (!tabId && !pt.parallelLane && (pt.focusSession || pt.reuseKey?.startsWith("ws:"))) {
        const running = tabsRef.current.find((t) => {
          const st = statusesRef.current[t.id];
          return st?.running && !st.shell && samePath(st.cwd ?? "", pt.cwd, IS_WINDOWS);
        });
        if (running) adoptExisting(running);
      }
      const reused = tabId !== null;
      const openSurfacePref = useAppStore.getState().settings?.openSurface;
      const plannedSurface =
        pt.shellOnly || pt.prefillCommand
          ? "terminal"
          : (pt.surface ?? openSurfaceDefault(openSurfacePref));
      const plannedNative =
        pt.shellOnly || pt.customRuntimeId
          ? undefined
          : (pt.nativeMode ?? (plannedSurface === "chat"));
      const isLazyHistory = Boolean(pt.resume && recordOnly);
      const resumeToTerminal = Boolean(
        !pt.surface &&
          !pt.shellOnly &&
          !pt.customRuntimeId &&
          isLazyHistory &&
          plannedSurface === "terminal",
      );
      tabId ??= addTab({
        cwd: pt.cwd,
        extraEnv: pt.extraEnv,
        title: pt.title,
        agentId: launchAgentId,
        profileId,
        model,
        resumeSessionId: pt.resume?.sessionId,
        resumeProvider: pt.resume?.provider ?? undefined,
        autoStart,
        prefillCommand: pt.prefillCommand,
        shellOnly: pt.shellOnly,
        customRuntimeId: pt.customRuntimeId,
        // 恢复会话时首条指令改聊天注入，spawn 会丢掉 initialPrompt
        initialPrompt: pt.resume ? undefined : pt.initialPrompt,
        readonly: pt.readonly,
        permission: pt.permission ?? (pt.readonly ? "discuss" : "write_tree"),
        permissionMode: pt.permissionMode ?? null,
        discussOnly: pt.discussOnly,
        effort,
        reuseKey: pt.reuseKey,
        stepName: pt.stepName,
        railStep: pt.railStep,
        runId: pt.runId,
        taskId: pt.taskId,
        preview: isLazyHistory || undefined,
        resumeToTerminal: resumeToTerminal || undefined,
        nativeMode: plannedNative,
      });
      // 从列表点开一段对话：刚才看着的那个标签若只是看了没说 / 还没说过话的空白新对话、输入框没字，切走后收掉
      // （等新标签切到前台再关，见 dropBlankAfterOpenRef）。
      // 「在右侧分屏打开」：正看着的那段留在左边，这段加进多栏（上限 4 栏），谁都不收
      if (pt.split && prevActiveId && tabId && prevActiveId !== tabId) {
        const splitTargetId = tabId;
        setActiveId(prevActiveId);
        collabDesk.joinSplitTabs(prevActiveId, splitTargetId);
      } else if (pt.background && prevActiveId && tabId && prevActiveId !== tabId) {
        setActiveId(prevActiveId);
      } else if (pt.resumeLazy && prevActiveId && prevActiveId !== tabId) {
        dropBlankAfterOpenRef.current = prevActiveId;
      }
      if (tabId && pt.resume && pt.initialPrompt?.trim()) {
        pendingChatInjectRef.current = {
          tabId,
          prompt: pt.initialPrompt.trim(),
        };
        setInjectTick((n) => n + 1);
      }
      // 显示哪一层（tab-surface.ts）：纯 shell / 脚本标签落终端；入口写死的照写；切回已开着的标签不动；
      // 新开的跟设置「工作界面」——新开时就钉住，之后改设置不把正在用的标签翻过去
      // 闭包不保留 let 的收窄：进回调前用 const 固定，否则 [tabId] 推宽回 string | null 报 TS2464
      const launchedTabId = tabId;
      const targetNativeRuntime = Boolean(
        launchedTabId &&
          (statusesRef.current[launchedTabId]?.nativeRuntime ||
            (!reused &&
              Boolean(plannedNative) &&
              nativeModeAllowed(launchAgentId, profiles.find((p) => p.id === profileId)?.accountType ?? null) &&
              nativeRuntime(launchAgentId))),
      );
      const nextSurface = launchSurface({
        surface: pt.surface,
        shellOnly: pt.shellOnly,
        prefillCommand: pt.prefillCommand,
        reused,
        setting: openSurfacePref,
        nativeRuntime: targetNativeRuntime,
        resumeLazy: isLazyHistory,
      });
      if (launchedTabId && nextSurface) {
        setSurfaceModeByTab((prev) => ({ ...prev, [launchedTabId]: nextSurface }));
      }
      // 放进输入框不发送（研讨结论「带回商量」）：聊天模式填进聊天输入框，终端模式等 PTY 就绪后以 bracketed paste 填入终端
      const carry = pt.composerInsert?.trim();
      if (launchedTabId && carry) {
        const effSurface = nextSurface ?? surfaceModeRef.current[launchedTabId] ?? defaultSurfaceRef.current;
        if (effSurface === "chat") {
          setChatInsertByTab((prev) => ({ ...prev, [launchedTabId]: { text: carry, send: false, token: Date.now() } }));
        } else {
          pendingTerminalPasteRef.current = { tabId: launchedTabId, text: carry };
          setPasteTick((n) => n + 1);
        }
      }
      // run 脚本标签：登记 nonconcurrent 互斥追踪
      if (pt.wsId && tabId) setRunningScript(pt.wsId, tabId);
      // 「快速开聊」：落到最干净的终端——收起右栏，只剩标签条 + 终端。
      // 理由：随手聊没有项目上下文——文件是空目录、改动面板是「不是 git 仓库」、
      // 对话面板要等会话关联，三个面板都没东西可给，摆着只是噪音
      if (pt.clean) {
        persistRightOpen(false);
      }
      // 指定右栏页签（如「主仓改动」提醒 → 改动面板）
      if (pt.rightTab === "git") {
        openRightModule("git");
      }
      // 开聊自动带开文件预览（一次性交接，不落盘）：右栏落到预览页签，
      // 评审覆盖层已在上面统一关掉（同 previewReq 消费语义）
      if (pt.previewPath) {
        openPreview(pt.previewPath, basename(pt.previewPath), pt.previewRoot ?? undefined);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, pendingTerminal, setPendingTerminal, setRunningScript]);

  // 工作区页交来的评审请求：只打开覆盖层，不新建/切换/卸载终端标签。
  useEffect(() => {
    if (!visible || !workspaceReviewRequest) return;
    setReviewPath(workspaceReviewRequest.worktreePath);
    setReviewRunId(workspaceReviewRequest.runId ?? null);
    setReviewAction(workspaceReviewRequest.action ?? null);
    setReviewRequestId(workspaceReviewRequest.requestId);
    setReviewReturn({
      target: workspaceReviewRequest.returnTo ?? null,
      fromPage: workspaceReviewRequest.fromPage ?? null,
    });
    setReviewLocked(!!workspaceReviewRequest.locked);
    setWorkspaceReviewRequest(null);
  }, [visible, workspaceReviewRequest, setWorkspaceReviewRequest]);

  // 首页「待你处理」交来的标签激活请求：跳到终端页并激活该标签（已关闭的标签静默忽略）
  const focusTabReq = useAppStore((s) => s.focusTabReq);
  const setFocusTabReq = useAppStore((s) => s.setFocusTabReq);
  useLayoutEffect(() => {
    if (!visible || !focusTabReq) return;
    if (tabs.some((t) => t.id === focusTabReq)) activateTab(focusTabReq);
    setFocusTabReq(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, focusTabReq, tabs, setFocusTabReq]);

  // 上手引导「切到终端」交来的请求：当前标签切聊天 / 终端（与标签栏切换钮同一个动作）
  const surfaceSwitchReq = useAppStore((s) => s.surfaceSwitchReq);
  useEffect(() => {
    if (!visible || !surfaceSwitchReq) return;
    useAppStore.getState().setSurfaceSwitchReq(null);
    switchSurface(surfaceSwitchReq.mode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, surfaceSwitchReq]);

  // 「新建项目…」从某个标签发起：建好后回到这个标签，目录换成新项目（还没启动才换得了）
  const tabCwdReq = useAppStore((s) => s.tabCwdReq);
  const setTabCwdReq = useAppStore((s) => s.setTabCwdReq);
  useEffect(() => {
    if (!visible || !tabCwdReq) return;
    const req = tabCwdReq;
    setTabCwdReq(null);
    if (!tabs.some((t) => t.id === req.tabId)) return;
    activateTab(req.tabId);
    tabActionsRef.current.get(req.tabId)?.setCwd(req.cwd);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, tabCwdReq, tabs, setTabCwdReq]);

  // 资源面板「查看」交来的预览请求：绝对路径（未必在任何文件树根内），
  // root 留空——PDF 走后端白名单校验，不需要预览根
  const diffFocusReq = useAppStore((s) => s.diffFocusReq);
  const setDiffFocusReq = useAppStore((s) => s.setDiffFocusReq);
  useEffect(() => {
    if (!visible || !diffFocusReq) return;
    if (
      !samePath(diffFocusReq.cwd, gitPanelCwd, IS_WINDOWS) &&
      !samePath(diffFocusReq.cwd, activeCwd, IS_WINDOWS)
    ) {
      // 目录对不上（会话浏览页/别的项目）：清掉，避免请求滞留后误触发
      setDiffFocusReq(null);
      return;
    }
    openRightModule("git");
  }, [visible, diffFocusReq, gitPanelCwd, activeCwd, setDiffFocusReq, openRightModule]);

  const previewReq = useAppStore((s) => s.previewReq);
  const setPreviewReq = useAppStore((s) => s.setPreviewReq);
  useEffect(() => {
    if (!visible || !previewReq) return;
    const req = previewReq;
    setPreviewReq(null);
    // 评审覆盖层会挡住预览，先关掉（同 pendingTerminal 消费语义）
    setReviewPath(null);
    setReviewRunId(null);
    setReviewAction(null);
    openPreview(req.path, req.name, req.root ?? undefined, [], req.line ?? null);
  }, [visible, previewReq, setPreviewReq, openPreview]);

  // ===== 沉浸式阅读区（批次 B1）=====
  // store 一次性请求消费（雷达卡「开读」等跨页入口）；终端页内部入口（预览工具条/文件树右键）直接 setReader
  const readerReq = useAppStore((s) => s.readerReq);
  const setReaderReq = useAppStore((s) => s.setReaderReq);
  useEffect(() => {
    if (!visible || !readerReq) return;
    setReaderReq(null);
    // 评审覆盖层会挡住阅读区，先关掉（同 previewReq 消费语义）；
    // 右栏若正在预览同一 PDF 保持原样不动它
    setReviewPath(null);
    setReviewRunId(null);
    setReviewAction(null);
    setReader({
      pdfPath: readerReq.pdfPath,
      projectRoot: readerReq.projectRoot,
      notePath: readerReq.notePath,
      fromPage: readerReq.fromPage,
      spotCheck: readerReq.spotCheck,
    });
  }, [visible, readerReq, setReaderReq]);

  // 抽查核对档不派阅读会话：阅读会话在项目根运行，改的是主仓里的笔记，不是工作区里待评审的那份
  const readerKey =
    reader && !reader.spotCheck ? readerReuseKey(reader.projectRoot, reader.pdfPath) : null;
  /** 阅读会话标签（reuseKey 找回：退出再进接着聊；恢复出的占位标签不带 reuseKey 不参与复用） */
  const readerTabId = readerKey
    ? (tabs.find((t) => t.reuseKey === readerKey)?.id ?? null)
    : null;
  const [readerNeedsProfile, setReaderNeedsProfile] = useState(false);
  /** 接回的是这篇以前那段对话时记下它的复用键：那段对话本来就知道读的哪篇、笔记在哪，阅读区不再发开场简报 */
  const [readerResumedKey, setReaderResumedKey] = useState<string | null>(null);
  /** 自动起会话的一次性标记：用户手动关掉阅读会话标签后不连环重建（栏内给「重新启动」入口） */
  const readerTriedRef = useRef<string | null>(null);
  const readerNotePathRef = useRef<string | null>(null);
  const readerBriefedTabsRef = useRef<Set<string>>(new Set());
  const [readerAgentTick, setReaderAgentTick] = useState(0);
  useEffect(() => {
    if (!reader) {
      readerTriedRef.current = null;
      readerNotePathRef.current = null;
    }
  }, [reader]);

  /** 阅读会话的启动配置：项目 Agents「专属绑定 · 沉浸阅读对话」优先（现读注册表；
      agent 跟随绑定连接所属 CLI，停用项照常尊重——显式绑定；连接被删/读失败按
      未绑定回落自动链）；否则 Agent 跟随启动栏上次选择，profile 按既有解析顺序
      （显式默认 settings.defaultProfiles > 上次使用 > 首个可见 > 首个，与启动栏一致） */
  async function resolveReaderLaunch(projectRoot: string): Promise<{
    agentId: string;
    profileId: string;
    model: string | null;
    effort?: string | null;
    permissionTier?: "discuss" | "ask" | "auto" | "full" | null;
  }> {
    const st = useAppStore.getState();
    const projects = await invoke<ProjectDto[]>("list_projects").catch(
      () => [] as ProjectDto[],
    );
    const project = projects.find((p) => samePath(p.path, projectRoot, IS_WINDOWS));
    let research = true;
    try {
      const read = await invoke<{ config: { workMode?: string | null } }>(
        "read_project_config",
        { path: projectRoot },
      );
      research = normalizeWorkMode(read.config.workMode) === "research";
    } catch {
      /* 读不到工作方式时仍尝试槽位，避免科研项目开不了阅读区 */
    }
    const hidden = st.settings?.hiddenProfiles ?? [];
    // 1. 本项目上次在阅读聊天框里手选过的模型优先（懒启动换模型后下次开新 PDF 自动沿用）
    const rememberedProject = loadReaderLastLaunch(projectRoot, st.profiles, hidden, IS_WINDOWS);
    if (rememberedProject) {
      return withProjectPreset(
        {
          agentId: rememberedProject.agentId,
          profileId: rememberedProject.profileId,
          model: rememberedProject.model ?? "",
          ...(rememberedProject.effort ? { effort: rememberedProject.effort } : {}),
        },
        project?.defaultPresets,
      )!;
    }
    if (research) {
      try {
        const binding = await invoke<
          { profile: string; model?: string | null; effort?: string | null; permissionTier?: string | null } | null
        >("get_project_agent_binding", { projectRoot, slot: READER_BINDING_SLOT });
        const bound = withProjectPreset(taskBindingLaunch(st.profiles, binding), project?.defaultPresets);
        if (bound) return bound;
      } catch {
        /* 读不到按未绑定回落自动链，不让阅读区因注册表读取失败开不了会话 */
      }
    }
    // 2. 跟随项目默认 Agent / 连接 / 模型 / 思考强度与权限预设
    const projectDefault = projectAgentLaunch(
      st.profiles,
      project?.defaultAgent,
      project?.defaultProfiles,
      project?.defaultModels,
      project?.defaultPresets,
    );
    if (projectDefault) return projectDefault;
    // 3. 项目没设默认时，沿用全局上次在沉浸阅读选过的模型
    const rememberedGlobal = loadReaderGlobalLastLaunch(st.profiles, hidden);
    if (rememberedGlobal) {
      return {
        agentId: rememberedGlobal.agentId,
        profileId: rememberedGlobal.profileId,
        model: rememberedGlobal.model ?? null,
        effort: rememberedGlobal.effort ?? null,
      };
    }
    let agentId = "claude-code";
    try {
      const saved = JSON.parse(
        safeLocalGet("ccode.lastLaunch") ?? "{}",
      ) as Partial<{ agentId: string }>;
      if (saved.agentId && AGENTS.some((a) => a.id === saved.agentId))
        agentId = saved.agentId;
    } catch {
      /* 损坏按默认 */
    }
    const pick =
      st.settings?.defaultProfiles?.[agentId] ||
      safeLocalGet(`ccode.lastProfile.${agentId}`) ||
      "";
    const remembered = st.profiles.find(
      (p) => p.id === pick && p.agent === agentId,
    );
    const ok =
      remembered && remembered.accountType !== "official"
        ? remembered.id
        : undefined;
    // 兜底挑首个时跳过停用项（同启动栏口径）；全被停用时仍从停用项里取，好过留空
    const visibleProfiles = st.profiles.filter(
      (p) => p.agent === agentId && !hidden.includes(p.id),
    );
    const auto = skipDisconnectedOfficial(visibleProfiles, false);
    return {
      agentId,
      profileId:
        ok ??
        auto[0]?.id ??
        visibleProfiles[0]?.id ??
        st.profiles.find((p) => p.agent === agentId)?.id ??
        "",
      model: null,
    };
  }

  /** 派一个阅读会话标签（项目根 + 专属绑定/默认配置 + autoStart + reuseKey，快速开聊
      同款机制）；返回 false = 无可用配置（Agent 栏显示引导卡）。绑定要现读注册表，
      异步——由 effect 侧接住 */
  async function dispatchReaderSession(r: {
    pdfPath: string;
    projectRoot: string;
  }): Promise<boolean> {
    const launch = await resolveReaderLaunch(r.projectRoot);
    const title = `阅读 · ${basename(r.pdfPath).replace(/\.pdf$/i, "")}`;
    const reuseKey = readerReuseKey(r.projectRoot, r.pdfPath);
    const readerPermFor = (
      agentId: string,
      presetTier?: "discuss" | "ask" | "auto" | "full" | null,
    ) => {
      const det = useAppStore.getState().agents.find((a) => a.id === agentId);
      if (presetTier === "discuss" && det?.readonlySupported) {
        return { permission: "discuss" as const, permissionMode: null };
      }
      if (
        presetTier &&
        presetTier !== "discuss" &&
        det?.permissionModes.includes(presetTier)
      ) {
        return { permission: "write_tree" as const, permissionMode: presetTier };
      }
      return det?.permissionModes.includes("ask")
        ? { permissionMode: "ask" as const }
        : {};
    };
    const presetTier = launch.permissionTier ?? null;
    const presetEffort = launch.effort ?? null;
    // 这篇以前读过、那段对话还在：接回它，不另开（2026-11-06 用户：之前精读过的文献直接打开之前的会话）。
    // 连接默认用那段对话自己的；同一家时人在项目 Agents 里给精读绑的连接作候补（与侧栏接着聊同一套 resumeProfileChoice）
    let sessions = useAppStore.getState().sessions;
    try {
      sessions = await useAppStore.getState().loadSessions(true);
    } catch {
      /* 拉不到就按手上的列表认，认不出照常新开 */
    }
    const prev = readerSessionFor(sessions, r.projectRoot, r.pdfPath, IS_WINDOWS);
    if (prev) {
      const run = await invoke<RunDto | null>("run_find", {
        agent: prev.agent,
        sessionId: prev.sessionId,
      }).catch(() => null);
      const st = useAppStore.getState();
      const choice = resumeProfileChoice({
        agentId: prev.agent,
        own: prev.profileId ?? run?.profileId,
        preferred: launch.agentId === prev.agent ? launch.profileId : null,
        profiles: st.profiles,
        hidden: st.settings?.hiddenProfiles,
      });
      if (choice.profileId || choice.autoLaunchProfileId) {
        setReaderResumedKey(reuseKey);
        setPendingTerminal({
          cwd: prev.cwd ?? r.projectRoot,
          extraEnv: {},
          title,
          resume: { agentId: prev.agent, sessionId: prev.sessionId, provider: prev.provider },
          agentId: prev.agent,
          ...choice,
          ...(launch.agentId === prev.agent && presetEffort ? { effort: presetEffort } : {}),
          ...readerPermFor(prev.agent, launch.agentId === prev.agent ? presetTier : null),
          runId: run?.id,
          autoStart: true,
          reuseKey,
        });
        return true;
      }
    }
    if (!launch.profileId) return false;
    setReaderResumedKey(null);
    // 新 PDF 阅读会话采用懒启动（autoStart: false）：进阅读区不空跑后台进程，
    // 方便发第一句前直接在右下角换模型和思考档位；发第一句或点「让 AI 起草 / 问 AI」时立即启动并附带阅读上下文
    setPendingTerminal({
      cwd: r.projectRoot,
      extraEnv: {},
      title,
      agentId: launch.agentId,
      profileId: launch.profileId,
      ...(launch.model ? { model: launch.model } : {}),
      ...(presetEffort ? { effort: presetEffort } : {}),
      ...readerPermFor(launch.agentId, presetTier),
      autoStart: false,
      reuseKey,
    });
    return true;
  }

  // 进入阅读区：还没有绑定本项目的阅读会话标签就自动起一个
  useEffect(() => {
    if (!visible || !reader || !readerKey) return;
    if (readerTabId) {
      setReaderNeedsProfile(false);
      return;
    }
    if (readerTriedRef.current === readerKey) return;
    let cancelled = false;
    void (async () => {
      const ok = await dispatchReaderSession(reader);
      if (cancelled) return;
      // 无配置不记一次性标记：配置页加好配置后 profiles 变化会自然重试
      readerTriedRef.current = ok ? readerKey : null;
      setReaderNeedsProfile(!ok);
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, reader, readerKey, readerTabId, profiles, readerAgentTick]);

  // 阅读区开着换了一篇（复用键按篇）：上一篇的阅读会话标签照「退出即关」收掉，不留在标签里堆积
  useEffect(() => {
    if (!readerKey) return;
    for (const t of tabs) {
      if (t.reuseKey?.startsWith("reader:") && t.reuseKey !== readerKey) doCloseTab(t.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readerKey, tabs]);

  /** 阅读区注入（选段「↵ 直接发送」/「让 AI 起草」/ 放进输入框）：聊天层未启动时直接走懒启动发送 */
  const injectToReader = useCallback(
    (data: string, send?: boolean): Promise<string | null> => {
      if (!readerTabId) return Promise.resolve("阅读会话还没建好，稍等片刻再试");
      const isChat = (surfaceModeRef.current[readerTabId] ?? defaultSurfaceRef.current) === "chat";
      if (!send && isChat) {
        setChatInsertByTab((prev) => ({
          ...prev,
          [readerTabId]: { text: data, send: false, token: Date.now() },
        }));
        return Promise.resolve(null);
      }
      if (send && isChat && !statuses[readerTabId]?.running) {
        return sendChatToTab(readerTabId, data);
      }
      return injectToTab(readerTabId, data, send);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [injectToTab, readerTabId, statuses, tabs, sessionByTab, reader, readerResumedKey],
  );

  /** 阅读区右栏切聊天层 / 终端画面：只动阅读会话标签（不走 switchSurface——它按焦点标签改、
      切聊天还会退出分屏）。只管这一次的会话，下次进入照设置「打开对话时先显示」（2026-10-22） */
  const readerSurface: SurfaceMode = readerTabId
    ? (surfaceModeByTab[readerTabId] ?? defaultSurface)
    : defaultSurface;
  const setReaderSurface = useCallback(
    (mode: SurfaceMode) => {
      if (!readerTabId) return;
      setSurfaceModeByTab((prev) => ({ ...prev, [readerTabId]: mode }));
    },
    [readerTabId],
  );

  /** 阅读会话标签被手动关掉后的「重新启动」：清一次性标记再派一次 */
  const restartReaderAgent = useCallback(() => {
    readerTriedRef.current = null;
    setReaderAgentTick((t) => t + 1);
  }, []);

  // 跨页进入（文件页/产物核验/资源面板）退出时回到来源页，别把人留在运行页；
  // 终端页自己的入口（预览工具条/文件树右键）没有 fromPage，退出原地不动。
  // 阅读会话标签随阅读区一起直接关（2026-09-20 用户拍板）：它是为阅读区派的临时
  // 会话，退出留着只会在标签条上积累「阅读 · xxx」；不弹任何确认——正在生成的
  // 回应一并中断，退出就是退干净。也不走 requestCloseTab：它按「PTY 进程活着」拦，
  // 交互式 CLI 坐在输入提示符上也活着，每次退出都会弹确认
  const closeReader = useCallback(() => {
    const back = reader?.fromPage;
    const tabId = readerTabId;
    setReader(null);
    if (tabId) doCloseTab(tabId);
    if (back && back !== "terminal" && back !== useAppStore.getState().page) {
      setPage(back);
    }
  }, [reader, readerTabId, setPage]);

  /** 抽查问题单交回这一步的 AI：走步骤「继续」同一条链（接回原对话；还在跑就认回持有它的标签，
      消息注入那个标签），关掉阅读区留在运行页看 AI 改。返回 null 成功，否则为提示 */
  const sendSpotCheck = useCallback(
    async (prompt: string): Promise<string | null> => {
      const ws = reader?.spotCheck?.ws;
      if (!ws) return "这一步没有可以接着改的对话";
      try {
        const req = await buildWorkspaceTerminalRequest(ws, prompt, {
          autoStart: true,
          resumeSession: true,
        });
        setReader(null);
        setPendingTerminal(req);
        return null;
      } catch (e) {
        return `没交回去：${String(e)}`;
      }
    },
    [reader],
  );

  /** 抽查都没问题：勾上这一项、通知流程页重取，回来源页 */
  const clearSpotCheck = useCallback(async (): Promise<string | null> => {
    const spot = reader?.spotCheck;
    if (!spot) return null;
    try {
      await invoke("set_human_task_check", {
        projectRoot: spot.projectRoot,
        step: spot.stepName,
        title: spot.taskTitle,
        checked: true,
      });
    } catch (e) {
      return `没勾上：${String(e)}`;
    }
    useAppStore.getState().bumpHumanTasks();
    closeReader();
    return null;
  }, [reader, closeReader]);

  // 阅读区打开时把阅读会话标签提到活跃（右栏 xterm 就是那个标签的画面；
  // 退出阅读区时该标签随 closeReader 一起关掉，不再「正好落在它上面」）
  // 按 focusedId 判：分屏时焦点在右 pane 也要拉回来——聊天层发送/打断/审批都发给焦点标签
  useEffect(() => {
    if (!reader || !readerTabId || focusedId === readerTabId) return;
    activateTab(readerTabId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reader, readerTabId, focusedId]);

  // 阅读区打开期间：阅读会话标签的 xterm 宿主节点移进覆盖层右栏槽位，关闭时移回原标签槽位
  // （Monaco 宿主移动同款先例：DOM 搬移不重建，PTY/xterm/scrollback 全程不丢；
  // 容器上的 ResizeObserver 在尺寸变化时自动 fit，无需额外触发）。
  // 槽位用回调 ref + state。右栏收起/展开不再卸载槽位（栏体滑出隐藏、宽度不变，
  // 宿主不搬不 fit），effect 只在覆盖层开/关、标签更替时复位/再搬。
  const [readerTermSlot, setReaderTermSlot] = useState<HTMLDivElement | null>(
    null,
  );
  const bindReaderTermSlot = useCallback(
    (el: HTMLDivElement | null) => setReaderTermSlot(el),
    [],
  );
  const [readerStatusSlot, setReaderStatusSlot] =
    useState<HTMLDivElement | null>(null);
  const bindReaderStatusSlot = useCallback(
    (el: HTMLDivElement | null) => setReaderStatusSlot(el),
    [],
  );
  useLayoutEffect(() => {
    if (!reader || !readerTabId) return;
    const root = terminalRootRef.current;
    // host 与状态栏独立判定、分别搬运：两个槽位的挂载时机可能不同步
    // （右栏收起/展开会重建槽位），早退会漏搬后到的那一个
    const host = root?.querySelector<HTMLElement>(
      `[data-terminal-host="${readerTabId}"]`,
    );
    let hostHome: HTMLElement | null = null;
    if (host && readerTermSlot) {
      const home = host.parentElement;
      if (home && home !== readerTermSlot) {
        readerTermSlot.appendChild(host);
        hostHome = home;
      }
    }
    // 聊天层宿主跟着搬进同一个槽位（叠在 xterm 之上，显隐与摆位由标签的 surface/peek 决定，
    // 见 pane 里 data-chat-host 的类名）：右栏可以在聊天层与终端画面之间切换
    const chat = root?.querySelector<HTMLElement>(
      `[data-chat-host="${readerTabId}"]`,
    );
    let chatHome: HTMLElement | null = null;
    if (chat && readerTermSlot) {
      const home = chat.parentElement;
      if (home && home !== readerTermSlot) {
        readerTermSlot.appendChild(chat);
        chatHome = home;
      }
    }
    // 状态栏随宿主一起搬（同 DOM 搬移口径）：右栏底部槽位存在才搬，槽位缺席（引导卡等）留在原 pane
    const bar = root?.querySelector<HTMLElement>(
      `[data-statusbar-host="${readerTabId}"]`,
    );
    let barHome: HTMLElement | null = null;
    if (bar && readerStatusSlot) {
      const home = bar.parentElement;
      if (home && home !== readerStatusSlot) {
        readerStatusSlot.appendChild(bar);
        barHome = home;
      }
    }
    return () => {
      // 移回原槽位：host 原是容器第一个孩子；状态栏原是 pane-body 最后一个孩子。
      // 标签被关时 TerminalView 卸载、home 已不在文档里（React 只卸其自身子树，
      // 搬走的节点不在其中），isConnected 跳过硬挂
      if (host && hostHome?.isConnected)
        hostHome.insertBefore(host, hostHome.firstChild);
      // 聊天层宿主原是包装层唯一的孩子
      if (chat && chatHome?.isConnected) chatHome.appendChild(chat);
      if (bar && barHome?.isConnected) barHome.appendChild(bar);
    };
  }, [reader, readerTabId, readerTermSlot, readerStatusSlot]);

  /** 「⛶ 沉浸阅读」入口（PDF 预览工具条 / 文件树右键共用）：反查归属项目后开覆盖层 */
  async function openReaderForPdf(pdfPath: string) {
    try {
      let owner = await invoke<ProjectDto | null>("pdf_owner_project", {
        pdfPath,
      });
      if (!owner) {
        const cwdHint = statuses[focusedId]?.cwd ?? preview?.root ?? null;
        const root = await offerAddLitProject(pdfPath, cwdHint);
        if (!root) return;
        setReviewPath(null);
        setReviewAction(null);
        setReader({ pdfPath, projectRoot: root });
        return;
      }
      setReviewPath(null);
      setReviewAction(null);
      setReader({ pdfPath, projectRoot: owner.path });
    } catch (e) {
      void alertDialog(String(e));
    }
  }

  /** md 笔记「⛶ 沉浸阅读」入口（文件树右键 / 预览工具条）：reader_for_note 一次给齐
      归属项目根 + 配对 PDF + 实际笔记路径（工作区笔记映射回主仓副本；失败原因直接弹给用户） */
  async function openReaderForNote(notePath: string) {
    try {
      const r = await invoke<{
        projectRoot: string;
        pdfPath: string;
        notePath: string;
      }>("reader_for_note", { notePath });
      setReviewPath(null);
      setReviewAction(null);
      setReader({
        pdfPath: r.pdfPath,
        projectRoot: r.projectRoot,
        notePath: r.notePath,
      });
    } catch (e) {
      void alertDialog(String(e));
    }
  }

  // 别处交来的「进这个目录」（工作台继续、未添加目录等）：正看着的是还没说话的空白对话，就把它挪过去
  // （复用 enterCwd/externalCwd「真进入」机制）；正看着的已经在聊 / 开着终端，另开一段落在那个目录，
  // 不去动正在用的那段（2026-10-24 起：一段对话只属于一个目录，文件树跟着对话的目录走）
  const enterCwdReq = useAppStore((s) => s.enterCwdReq);
  const setEnterCwdReq = useAppStore((s) => s.setEnterCwdReq);
  useEffect(() => {
    if (!visible || !enterCwdReq) return;
    setEnterCwdReq(null);
    // 评审覆盖层会挡住文件树，先退出（同 previewReq 消费语义）
    setReviewPath(null);
    setReviewRunId(null);
    setReviewAction(null);
    const focused = tabsRef.current.find((t) => t.id === focusedId);
    if (focused && isBlankChatTab(focused, statusesRef.current[focusedId])) {
      setEnterCwd(enterCwdReq);
    } else {
      addTab({ cwd: enterCwdReq, title: basename(enterCwdReq) });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, enterCwdReq, setEnterCwdReq]);

  /** PDF 选段「整理为笔记」（§11.4 P2b）：精读步骤的工作区正在跑就写进它的 notes/excerpts.md
      并预填终端；没在跑（或没有研究流程）就写项目根 notes/excerpts.md，开工时随接驳带进工作区。
      2026-10-17 审查修复：不再替人提前建精读工作区（绕开开工弹层、基线可能还没合并检索结果，
      之后正式开工撞「工作区已存在」），也不再写 notes/inbox.md（那是文献雷达的收件箱）。 */
  const organizePdfExcerpt = useCallback(
    async (
      text: string,
      page: number,
      fileName: string,
    ): Promise<PdfActionResult> => {
      const pdfPath = preview?.path;
      if (!pdfPath) return { ok: false, msg: "预览已关闭，请重新打开 PDF" };
      // 整理为笔记的落点与开工逻辑与项目文件页共用（pdf-organize.ts）
      return organizePdfExcerptShared({
        pdfPath,
        text,
        page,
        fileName,
        offerAddProject: () => offerAddLitProject(pdfPath, statuses[focusedId]?.cwd ?? preview?.root),
      });
    },
    [preview, focusedId, statuses],
  );

  // 会话页「进行中」/ 侧栏切已开对话：绘制前同步切换标签，侧栏高亮与会话画布同帧切过去
  const focusTabId = useAppStore((s) => s.focusTabId);
  const focusTab = useAppStore((s) => s.focusTab);
  useLayoutEffect(() => {
    if (visible && focusTabId) {
      if (tabs.some((t) => t.id === focusTabId)) {
        // 从侧栏点一段已经开着的对话：刚才只看没说的那个标签同样交由下方清理/温热缓存池处理
        if (activeId !== focusTabId) dropBlankAfterOpenRef.current = activeId;
        activateTab(focusTabId);
      }
      focusTab(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, focusTabId, tabs, focusTab]);

  // 长任务 OS 通知（P3）：等你确认且窗口未聚焦时发；「一轮做完」按设置发（notify.ts notifyKind，默认不发）。
  // 只 watch 终端标签 statuses；对话页/工作区页的状态变化 v1 不通知。
  const notificationsEnabled = useAppStore(
    (s) => s.settings?.notificationsEnabled ?? true,
  );
  const turnDoneNotify = useAppStore((s) => normalizeTurnDoneNotify(s.settings?.turnDoneNotify));
  // 每标签上一次 attention（undefined = 基线未建立）与上次通知时间（去抖）
  const attentionPrevRef = useRef(new Map<string, TabStatus["attention"]>());
  const notifySentAtRef = useRef(new Map<string, number>());
  // macOS 切到别的应用时 document.hidden 不变，必须另跟 window focus/blur
  const windowFocusedRef = useRef(document.hasFocus());
  useEffect(() => {
    const onFocus = () => {
      windowFocusedRef.current = true;
    };
    const onBlur = () => {
      windowFocusedRef.current = false;
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  }, []);
  useEffect(() => {
    // 标签关闭后清掉基线/去抖记录，防 id 复用时沿用旧状态
    for (const id of [...attentionPrevRef.current.keys()]) {
      if (!(id in statuses)) {
        attentionPrevRef.current.delete(id);
        notifySentAtRef.current.delete(id);
        notifySentAtRef.current.delete(`${id}:done`);
      }
    }
    for (const [tabId, s] of Object.entries(statuses)) {
      const prev = attentionPrevRef.current.get(tabId);
      attentionPrevRef.current.set(tabId, s.attention);
      const focused = !document.hidden && windowFocusedRef.current;
      const kind = notifyKind(prev, s.attention, turnDoneNotify, focused);
      // 设置开关关闭时完全不请求权限、不发通知
      if (!kind || !notificationsEnabled) continue;
      const now = Date.now();
      // 两种通知各算各的间隔：刚报过做完，不能压掉紧接着的「等你确认」
      const sentKey = kind === "done" ? `${tabId}:done` : tabId;
      if (!debounceAllows(notifySentAtRef.current.get(sentKey), now)) continue;
      notifySentAtRef.current.set(sentKey, now);
      void fireAttentionNotification(
        notifyTitle(s.title, agentLabel(s.agentId)),
        kind === "done" ? NOTIFY_DONE_BODY : NOTIFY_BODY,
        { tabId, cwd: s.cwd, kind },
      );
    }
  }, [statuses, notificationsEnabled, turnDoneNotify]);

  // 目标 Run 回合结束（→ 已回复）即冻结当前成果并提升待验收（审计 §4.4 实机验证：
  // 交互式 CLI 交付后停在提示符不退出，验收不能等进程死亡）。只发 invoke，
  // 是否可审/要不要提升由后端按 task 判定；旧 Run 无基线时后端直接跳过。
  const turnPrevRef = useRef(new Map<string, TabStatus["attention"]>());
  useEffect(() => {
    for (const id of [...turnPrevRef.current.keys()]) {
      if (!(id in statuses)) turnPrevRef.current.delete(id);
    }
    for (const [tabId, s] of Object.entries(statuses)) {
      const prev = turnPrevRef.current.get(tabId);
      turnPrevRef.current.set(tabId, s.attention);
      if (prev === undefined || prev === "done" || s.attention !== "done") continue;
      if (!s.runId) continue;
      invoke("task_freeze_turn", { runId: s.runId }).catch(() => {});
    }
  }, [statuses]);

  // 交叉复核说完（2026-11-11 用户：用 Codex 复核完只看到对话结束，不知道结果在哪）：复核标签这一轮说完时读一遍
  // 这一步的核验清单，右下角报它记了几条，点「去评审看」打开这一步的评审
  const crossPrevRef = useRef(new Map<string, TabStatus["attention"]>());
  useEffect(() => {
    for (const id of [...crossPrevRef.current.keys()]) {
      if (!(id in statuses)) crossPrevRef.current.delete(id);
    }
    for (const [tabId, s] of Object.entries(statuses)) {
      const key = tabsRef.current.find((t) => t.id === tabId)?.reuseKey;
      if (!key?.startsWith(CROSS_REVIEW_KEY_PREFIX)) continue;
      const prev = crossPrevRef.current.get(tabId);
      crossPrevRef.current.set(tabId, s.attention);
      if (prev === undefined || prev === "done" || s.attention !== "done") continue;
      const worktreePath = key.slice(CROSS_REVIEW_KEY_PREFIX.length);
      void invoke<ChecksDto>("research_checks_read", { path: worktreePath })
        .catch(() => ({ items: [], files: [], skipped: 0 }) as ChecksDto)
        .then((dto) => {
          toast(crossReviewDoneText(dto.items), "info", {
            actions: [
              {
                label: "去评审看",
                primary: true,
                onClick: () =>
                  useAppStore.getState().setWorkspaceReviewRequest({ worktreePath, requestId: crypto.randomUUID() }),
              },
            ],
          });
        });
    }
  }, [statuses]);

  // 可见性门控（优化 2）：只有可见 pane 的 PTY 推流，其余（含整页隐藏时全部）进后台缓冲。
  // 分屏时左右两个 pane 都可见，都推流。PTY 被替换（agent→shell 回落换新 id）时
  // statuses 变化会触发重新标记。
  useEffect(() => {
    for (const [tabId, s] of Object.entries(statuses)) {
      if (s.ptyId) {
        invoke("pty_set_visible", {
          ptyId: s.ptyId,
          visible: visible && visiblePaneIds.includes(tabId),
        }).catch(() => {});
      }
    }
  }, [visiblePaneIds, statuses, visible]);

  /** 关闭标签守卫：覆盖原生协议回合中、待审批、ACP 排队、运行中子 Agent / 后台命令、思考中侧边对话与 PTY 进程。 */
  async function requestCloseTab(id: string) {
    const s = statusesRef.current[id];
    const link = sessionByTab[id];
    const work = link
      ? extractSessionWorkItems(link.conv ?? [], link.channel?.liveTools ?? null, {
          agentBusy: Boolean(s?.attention === "working" || s?.attention === "confirm" || link.pendingReply),
          sessionAlive: Boolean(s?.running || s?.ptyId),
          channelTasks: link.channel?.extras?.tasks,
        })
      : { subagents: [], backgroundTasks: [] };
    let ptyAlive = false;
    if (s?.running && s.ptyId && closeAsksFirst(s.attention)) {
      try {
        ptyAlive = await invoke<boolean>("pty_has_running_process", {
          ptyId: s.ptyId,
        });
      } catch {
        /* 后端命令未就绪：静默跳过 PTY 探测 */
      }
    }
    const reasons = tabCloseBlockers({
      attention: s?.attention ?? null,
      pendingReply: Boolean(link?.pendingReply),
      channelTurnStatus: link?.channel?.turn?.status ?? null,
      queuedCount: link?.acpQueue?.items.length ?? 0,
      runningSubagents: work.subagents.filter((item) => item.status === "running").length,
      runningBgTasks: work.backgroundTasks.filter((item) => item.status === "running").length,
      asideBusy: Boolean(chatAsideStateByTab[id]?.busy),
      ptyAlive,
    });
    if (reasons.length > 0) {
      const ok = await confirmDialog(formatTabCloseWarning(reasons), { danger: true });
      if (!ok) return;
    }
    const tab = tabsRef.current.find((t) => t.id === id);
    const effectiveSessionId = link?.sessionId ?? s?.sessionId ?? tab?.resumeSessionId ?? null;
    const queuedItems = link?.acpQueue?.items ?? [];
    if (queuedItems.length > 0 && !effectiveSessionId) {
      const saveAsDraft = await confirmDialog(
        `这段新对话尚未生成可恢复的会话记录，关闭后原队列无法按会话找回。\n\n要把这 ${queuedItems.length} 条待发消息保存为输入草稿吗？`,
        { confirmText: "保存为草稿", cancelText: "放弃并关闭" },
      );
      if (saveAsDraft) {
        const remaining = tabsRef.current.filter((t) => t.id !== id);
        const fallback = remaining[remaining.length - 1];
        const merged = salvageUnrecoverableQueueToDraft({
          targetTabId: fallback?.id ?? null,
          targetSessionId: fallback ? (sessionByTabRef.current[fallback.id]?.sessionId ?? statusesRef.current[fallback.id]?.sessionId ?? fallback.resumeSessionId ?? null) : null,
          targetProject: { path: fallback?.initialCwd, reuseKey: fallback?.reuseKey, isWindows: IS_WINDOWS },
          projectRoot: s?.cwd ?? tab?.initialCwd ?? resolvedProjectRoot,
          items: queuedItems,
        });
        if (fallback && merged) prefillToTab(fallback.id, merged);
      }
    }
    void invoke("drop_terminal_replay", { tabId: id }).catch(() => {});
    doCloseTab(id);
  }

  /** 从列表点开一段对话（或从别处跳到某个标签）时，刚才看着的那个标签若只是看了没说、或是还没说过话的空白新对话，
   *  输入框里也没字，切走后顺手收掉，免得一路点下来留一排标签（isThrowawayTab）。
   *  等新标签切到前台再关（doCloseTab 读当次渲染的 tabs，同拍关会把刚加的标签一起丢掉）；分屏右栏里那个不收 */
  const dropBlankAfterOpenRef = useRef<string | null>(null);
  /** 各标签输入框里有没有没发的字 / 图（ChatSurface 报上来）：有就不收 */
  const draftByTabRef = useRef<Record<string, boolean>>({});
  const reportDraft = useCallback((tabId: string, has: boolean) => {
    draftByTabRef.current[tabId] = has;
  }, []);
  const pageVisibleRef = useRef(visible);
  pageVisibleRef.current = visible;
  const peerCoord = useProjectPeerCoord({
    visible,
    splitActive,
    activeId,
    focusedId,
    tabs,
    statuses,
    statusesRef,
    draftByTabRef,
    tabActionsRef,
    surfaceModeRef,
    defaultSurfaceRef,
    fsChangeTick,
    setActiveId,
    prefillToTab,
    toast,
  });
  peerWrapRef.current = peerCoord.wrapOutgoingPrompt;
  // 一步分几路（2026-11-03 协作四期，fan-out.ts）：各路都写了做完标记，用这一步本来的复用键开收尾一路
  //（开工时拼好、存在 localStorage）；开了就删记录，三天还没到齐的不再等
  useEffect(() => {
    const tick = async () => {
      const keys: string[] = [];
      try {
        for (let i = 0; i < localStorage.length; i += 1) {
          const key = localStorage.key(i);
          if (key?.startsWith(FANOUT_STORAGE_PREFIX)) keys.push(key);
        }
      } catch {
        return;
      }
      for (const key of keys) {
        let pending: FanOutPending;
        try {
          pending = JSON.parse(safeLocalGet(key) ?? "") as FanOutPending;
        } catch {
          safeLocalRemove(key);
          continue;
        }
        if (pending.mergeStarted || (pending.createdAt && Date.now() - pending.createdAt > FANOUT_EXPIRE_MS)) {
          safeLocalRemove(key);
          continue;
        }
        const done = await invoke<number[]>("fan_out_done", { dir: pending.worktreePath }).catch(() => null);
        if (!done) continue;
        // 开工时没起来的路补开一次：没做完、没标签、也从没起过运行（2026-11-10 HER：第 1 路的标签被同一拍收标签抹掉，收尾永远等不齐）
        if (!allLanesDone(done, pending.lanes) && pageVisibleRef.current && pending.laneRequests?.length) {
          const reqs = pending.laneRequests as PendingTerminal[];
          const runs = await invoke<RunDto[]>("run_list", { projectRoot: null }).catch(() => null);
          if (runs) {
            const heal = lanesToHeal({
              lanes: pending.lanes,
              done,
              laneKeys: reqs.map((r) => r.reuseKey),
              openKeys: new Set(tabsRef.current.map((t) => t.reuseKey).filter((k): k is string => !!k)),
              ranKeys: new Set(runs.map((r) => r.reuseKey).filter((k): k is string => !!k)),
              healed: pending.healed ?? [],
            });
            for (const k of heal) {
              if (await openTerminalInTurn(reqs[k - 1]!)) {
                pending.healed = [...(pending.healed ?? []), k];
                safeLocalSet(key, JSON.stringify(pending));
                toast(`「${pending.stepName}」第 ${k} 路刚才没开起来，已补开。`, "info");
              }
            }
          }
        }
        if (!allLanesDone(done, pending.lanes)) continue;
        // 终端页不在前台时收不下开工请求：等人回到对话页再开，记录留着（2026-11-03 自查：原先先删记录再交请求，没收下就丢了收尾）
        if (!pageVisibleRef.current) continue;
        if (!(await openTerminalInTurn(pending.merge as PendingTerminal))) continue;
        safeLocalRemove(key);
        toast(`「${pending.stepName}」${pending.lanes} 路都做完了，开了收尾一路写共享文件和验收摘要。`, "info");
      }
    };
    const timer = window.setInterval(() => void tick(), 20_000);
    return () => window.clearInterval(timer);
  }, []);
  // 只看没接的标签发出第一句、Agent 起来了：它就是一段正在用的对话，不再算「只看」——
  // 不然 Agent 之后退出、切走时会被当成看了没说的顺手收掉
  useEffect(() => {
    if (!tabs.some((t) => t.preview && statuses[t.id]?.running)) return;
    setTabs((prev) =>
      prev.map((t) => (t.preview && statuses[t.id]?.running ? { ...t, preview: undefined } : t)),
    );
  }, [tabs, statuses]);
  // 温热历史预览池（2026-12-11）：最近看过的最多 4 段只读历史对话保留冻结挂载（零 CLI 进程、不重画），
  // 侧栏来回切这几段对话实现零 IPC / 零重建秒切并原位保留滚动位置；超出 4 段按 LRU 静默回收，空白新对话仍立即收掉。
  const previewLruRef = useRef<string[]>([]);
  useEffect(() => {
    const cur = tabs.find((t) => t.id === activeId);
    if (cur?.preview) {
      previewLruRef.current = [cur.id, ...previewLruRef.current.filter((x) => x !== cur.id)];
    }
    const id = dropBlankAfterOpenRef.current;
    if (!id || activeId === id) return;
    dropBlankAfterOpenRef.current = null;
    const tab = tabs.find((t) => t.id === id);
    if (
      tab &&
      !extraPaneIds.includes(id) &&
      !collabDesk.memberPaneIds.includes(id) &&
      !tab.reuseKey?.startsWith("project-main:") &&
      isThrowawayTab(
        tab,
        statusesRef.current[id],
        Boolean(draftByTabRef.current[id]),
        hasPendingAcpQueue(sessionByTabRef.current[id]?.acpQueue),
      )
    ) {
      if (tab.preview && tab.resumeSessionId) {
        previewLruRef.current = [id, ...previewLruRef.current.filter((x) => x !== id)];
        const liveIds = new Set(tabs.map((t) => t.id));
        previewLruRef.current = previewLruRef.current.filter((x) => liveIds.has(x));
        const evictable = previewLruRef.current.filter(
          (x) =>
            x !== activeId &&
            !extraPaneIds.includes(x) &&
            !collabDesk.memberPaneIds.includes(x) &&
            isThrowawayTab(
              tabs.find((t) => t.id === x) ?? {},
              statusesRef.current[x],
              Boolean(draftByTabRef.current[x]),
              hasPendingAcpQueue(sessionByTabRef.current[x]?.acpQueue),
            ),
        );
        const PREVIEW_WARM_CAP = 4;
        if (evictable.length > PREVIEW_WARM_CAP) {
          for (const oldId of evictable.slice(PREVIEW_WARM_CAP)) {
            previewLruRef.current = previewLruRef.current.filter((x) => x !== oldId);
            delete draftByTabRef.current[oldId];
            doCloseTab(oldId);
          }
        }
      } else {
        delete draftByTabRef.current[id];
        doCloseTab(id);
      }
    } else if (
      tab &&
      !extraPaneIds.includes(id) &&
      !collabDesk.memberPaneIds.includes(id) &&
      !draftByTabRef.current[id] &&
      !hasPendingAcpQueue(sessionByTabRef.current[id]?.acpQueue) &&
      isExitedAgentTab(tab, statusesRef.current[id]) &&
      Date.now() - (exitedSinceRef.current[id] ?? Date.now()) >= EXITED_GRACE_MS
    ) {
      // Agent 已经退出、退回 shell 的那段，切走也收（shell 里有命令在跑的不收，collectExitedTab 先问后端）
      void collectExitedTab(id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, tabs]);

  /** Agent 退出、退回 shell 的标签（2026-10-26 用户定）：侧栏那一行没有光标也不给 ×，Mesa 自己收——切走时（上面）、
   *  没人看着时每分钟（idleTick）。退回满 EXITED_GRACE_MS 才收：换模型 / 换权限中间那一下也是退回 shell。
   *  shell 里有命令在跑（pty_shell_busy）不收，等跑完、下一分钟再看 */
  const exitedSinceRef = useRef<Record<string, number>>({});
  useEffect(() => {
    exitedSinceRef.current = exitedCollectPass({
      tabs,
      statuses,
      kept: new Set(),
      since: exitedSinceRef.current,
      now: Date.now(),
    }).since;
  }, [tabs, statuses]);
  const doCloseTabRef = useRef(doCloseTab);
  doCloseTabRef.current = doCloseTab;
  const extraPaneIdsRef = useRef(extraPaneIds);
  extraPaneIdsRef.current = extraPaneIds;
  const deskMembersRef = useRef<readonly string[]>([]);
  deskMembersRef.current = collabDesk.memberPaneIds;
  const collectingExitedRef = useRef(new Set<string>());
  async function collectExitedTab(id: string) {
    const ptyId = statusesRef.current[id]?.ptyId;
    if (!ptyId || collectingExitedRef.current.has(id)) return;
    collectingExitedRef.current.add(id);
    try {
      const busy = await invoke<boolean>("pty_shell_busy", { ptyId }).catch(() => true);
      if (busy) return;
      // 问后端这一会儿可能又切回来了、写了字、或者接回了：按最新状态再判一次
      const tab = tabsRef.current.find((t) => t.id === id);
      if (
        !tab ||
        id === activeIdRef.current ||
        extraPaneIdsRef.current.includes(id) ||
        deskMembersRef.current.includes(id) ||
        draftByTabRef.current[id] ||
        hasPendingAcpQueue(sessionByTabRef.current[id]?.acpQueue) ||
        !isExitedAgentTab(tab, statusesRef.current[id])
      )
        return;
      delete exitedSinceRef.current[id];
      void invoke("drop_terminal_replay", { tabId: id }).catch(() => {});
      doCloseTabRef.current(id);
    } finally {
      collectingExitedRef.current.delete(id);
    }
  }

  // —— 标签条撤掉之后（2026-10-24 侧栏挂对话第二期）：开着的东西列在侧栏，关、切、收都不靠标签条 ——
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  /** 对话头 ⋯ 菜单的位置 */
  const [headMenu, setHeadMenu] = useState<{ x: number; y: number } | null>(null);

  // 侧栏发来的「关掉这个标签」（在跑的照旧先确认）
  const closeTabReq = useAppStore((s) => s.closeTabReq);
  useEffect(() => {
    if (!closeTabReq) return;
    useAppStore.getState().requestCloseTab(null);
    if (tabs.some((t) => t.id === closeTabReq.tabId)) void requestCloseTab(closeTabReq.tabId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closeTabReq]);

  useEffect(() => subscribeSessionLifecycleAction((req) => {
    if (!tabsRef.current.some((t) => t.id === req.tabId)) return;
    if (req.kind === "stop_execution") { tabActionsRef.current.get(req.tabId)?.stop(); return; }
    const st = statusesRef.current[req.tabId];
    const decision = planCloseViewOutcome({
      inSplitView: extraPaneIdsRef.current.includes(req.tabId),
      isRunning: Boolean(st?.running && !st?.shell),
      hasPendingQueue: hasPendingAcpQueue(sessionByTabRef.current[req.tabId]?.acpQueue),
      hasDraft: Boolean(draftByTabRef.current[req.tabId]),
    });
    if (decision.action === "detach_split_pane") {
      setExtraPaneIds((prev) => prev.filter((x) => x !== req.tabId));
      if (focusedIdRef.current === req.tabId) setFocusedPaneId(activeIdRef.current);
    } else if (decision.action === "leave_active_view_keep_background") {
      const other = tabsRef.current.find((t) => t.id !== req.tabId);
      if (other) activateTabRef.current(other.id);
      else {
        const blank: Tab = { id: crypto.randomUUID(), skipSeed: true, nativeMode: openSurfaceDefault(useAppStore.getState().settings?.openSurface) === "chat" };
        setTabs((prev) => [...prev, blank]); setActiveId(blank.id);
      }
    } else doCloseTabRef.current(req.tabId);
  }), []);

  // 空闲对话的后台进程自动收（idle-stop.ts）：回完话、你也没在看的普通对话，空闲满 30 分钟停掉进程、收掉标签，
  // 记录还在侧栏，再点开发一句就接回。每分钟看一次，一次收一个（doCloseTab 读当次渲染的 tabs，连收会互相覆盖）
  const idleSinceRef = useRef<Record<string, number>>({});
  const idleTickRef = useRef<() => void>(() => {});
  idleTickRef.current = () => {
    const queueByTab: Record<string, SessionLinkState["acpQueue"] | undefined> = {};
    for (const [id, snap] of Object.entries(sessionByTabRef.current)) queueByTab[id] = snap?.acpQueue;
    const kept = buildProtectedTabSet({ activeId, extraPaneIds, collabMemberIds: collabDesk.memberPaneIds, draftByTab: draftByTabRef.current, queueByTab });
    const { since, stop } = idleStopPass({
      tabs,
      statuses,
      kept,
      since: idleSinceRef.current,
      now: Date.now(),
    });
    idleSinceRef.current = since;
    const id = stop[0];
    if (!id) {
      // 这一分钟没有要停的在跑对话，再看有没有 Agent 已退出、没人看着的（一次收一个，同上）
      const exited = exitedCollectPass({
        tabs,
        statuses,
        kept,
        since: exitedSinceRef.current,
        now: Date.now(),
      });
      exitedSinceRef.current = exited.since;
      if (exited.collect[0]) void collectExitedTab(exited.collect[0]);
      return;
    }
    delete idleSinceRef.current[id];
    const title = statuses[id]?.title;
    void invoke("drop_terminal_replay", { tabId: id }).catch(() => {});
    doCloseTab(id);
    toast(
      `${title && title !== "终端" ? `「${title}」` : "一段对话"}空闲了 30 分钟，已停下 Agent；记录在侧栏，点开发一句就接回`,
      "info",
    );
  };
  useEffect(() => {
    const timer = window.setInterval(() => idleTickRef.current(), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  // 重启后只回到上次看的那段：别的恢复占位若进程已经不在（应用重启过），收掉——它们的记录都在侧栏；
  // 网页重载（开发热更新）时进程还活着的照旧接回（pty_id_for_run 认得出）。
  // 退出时做到一半的（cutOff）留着：那一行「还没做完」要人看见
  useEffect(() => {
    const others = initialState.tabs.filter((t) => t.restored && !t.cutOff && t.id !== initialState.activeId && !t.reuseKey?.startsWith("project-main:"));
    if (others.length === 0) return;
    let cancelled = false;
    void (async () => {
      const drop = new Set<string>();
      for (const t of others) {
        const live = t.runId
          ? await invoke<{ ptyId: string; nativeRuntime: boolean } | null>("pty_id_for_run", { runId: t.runId }).catch(() => null)
          : null;
        if (!live) drop.add(t.id);
      }
      if (cancelled || drop.size === 0) return;
      for (const id of drop) void invoke("drop_terminal_replay", { tabId: id }).catch(() => {});
      setTabs((prev) => {
        const keep = prev.filter((t) => !(drop.has(t.id) && t.restored && t.id !== activeIdRef.current));
        return keep.length > 0 ? keep : prev;
      });
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ⌃Tab / ⌃⇧Tab：在最近看过的对话之间切（上一段 / 最早那段）
  const mruRef = useRef<string[]>([]);
  useEffect(() => {
    mruRef.current = [activeId, ...mruRef.current.filter((id) => id !== activeId)];
  }, [activeId]);
  const activateTabRef = useRef(activateTab);
  activateTabRef.current = activateTab;
  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.metaKey || e.altKey || e.key !== "Tab") return;
      const open = new Set(tabsRef.current.map((t) => t.id));
      const order = mruRef.current.filter((id) => open.has(id));
      if (order.length < 2) return;
      e.preventDefault();
      e.stopPropagation();
      // 会用了：侧栏来回点的提醒不用再出（coach-tips.ts）
      markCoachTipSeen("switchBack");
      activateTabRef.current(e.shiftKey ? order[order.length - 1] : order[1]);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [visible]);

  // 聊天 / 终端来回切（默认 ⌘⇧T / Ctrl+Shift+T，设置页可改）：捕获阶段挂 window，光标在终端里也先于 xterm 拿到
  const toggleSurfaceCombo = useAppStore(
    (s) => s.settings?.hotkeyToggleSurface ?? DEFAULT_TOGGLE_SURFACE_HOTKEY,
  );
  const toggleSurfaceRef = useRef(toggleSurface);
  toggleSurfaceRef.current = toggleSurface;
  useEffect(() => {
    if (!visible || !toggleSurfaceCombo) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || !eventMatchesCombo(e, toggleSurfaceCombo)) return;
      e.preventDefault();
      e.stopPropagation();
      // 切回聊天时光标还在被盖住的终端里，接着打的字会进 PTY：先放掉，聊天输入框随后自己要焦点
      const el = document.activeElement;
      if (el instanceof HTMLElement && el.closest(".xterm")) el.blur();
      markCoachTipSeen("surfaceKey");
      toggleSurfaceRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [visible, toggleSurfaceCombo]);

  // 关掉正看着的这段（Windows / Linux Ctrl+Shift+W；分屏时是光标所在那一侧）。macOS 的 ⌘W 是「文件 → 关闭对话」
  // 菜单加速键，先被菜单接走、经 menu:action 到 App.tsx，这里不再接，免得一次按键关两回
  const focusedIdRef = useRef(focusedId);
  focusedIdRef.current = focusedId;
  const requestCloseTabRef = useRef(requestCloseTab);
  requestCloseTabRef.current = requestCloseTab;
  useEffect(() => {
    if (!visible || IS_MAC) return;
    const combo = closeChatCombo(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || !eventMatchesCombo(e, combo)) return;
      e.preventDefault();
      e.stopPropagation();
      // 确认框开着时不接（同 App.tsx ⌘W）：再弹会把正在问的那件事顶掉
      if (confirmDialogOpen()) return;
      markCoachTipSeen("closeKey");
      void requestCloseTabRef.current(focusedIdRef.current);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [visible]);

  function doCloseTab(id: string) {
    // 按最新的标签列表算、用函数式更新提交：自动收标签（空闲 / 已退出 / 空白新对话）和新开标签同一拍发生时，
    // 拿当次渲染的旧列表 setTabs(next) 会把刚加的标签一起抹掉（2026-11-10 HER：Mesa 重启后首次开工分 4 路，第 1 路的标签凭空没了）
    const latest = tabsRef.current;
    const idx = latest.findIndex((t) => t.id === id);
    const remaining = latest.filter((t) => t.id !== id);
    const fresh: Tab = {
      id: crypto.randomUUID(),
      skipSeed: true,
      nativeMode: openSurfaceDefault(useAppStore.getState().settings?.openSurface) === "chat",
    };
    let nextActiveId = activeId;
    setTabs((prev) => {
      const next = prev.filter((t) => t.id !== id);
      // 至少保留一个标签
      return next.length > 0 ? next : [fresh];
    });
    if (remaining.length === 0) {
      nextActiveId = fresh.id;
      setActiveId(fresh.id);
    } else if (id === activeId) {
      nextActiveId = remaining[Math.max(0, idx - 1)].id;
      setActiveId(nextActiveId);
    }
    // 多栏修正：从协作桌剔除被关或与新主标签重合的栏位
    setExtraPaneIds((prev) => prev.filter((x) => x !== id && x !== nextActiveId));
    if (focusedPaneId === id) setFocusedPaneId(nextActiveId);
    // 被关标签的 TerminalView 卸载时会自行杀掉 PTY（其 unmount 清理路径）
    setStatuses((prev) => {
      const n = { ...prev };
      delete n[id];
      return n;
    });
    setSessionByTab((prev) => {
      const n = { ...prev };
      delete n[id];
      return n;
    });
    setWritableForks((prev) => {
      if (!(id in prev)) return prev;
      const n = { ...prev };
      delete n[id];
      return n;
    });
    setSurfaceModeByTab((prev) => {
      if (!(id in prev)) return prev;
      const n = { ...prev };
      delete n[id];
      return n;
    });
    setTabProgress((prev) => {
      if (!(id in prev)) return prev;
      const n = { ...prev };
      delete n[id];
      return n;
    });
    // run 脚本互斥登记与 liveSessions 兜底随标签关闭释放
    useAppStore.getState().clearLiveSessionsForTab(id);
    for (const [wsId, tabId] of Object.entries(runningScriptsRef.current)) {
      if (tabId === id) setRunningScript(wsId, null);
    }
  }

  // 退出前存回放：退出确认在 App.tsx（mesa:quit-requested），关窗口默认只藏到后台（window_close.rs）
  useEffect(() => {
    let disposed = false;
    // Rust 侧的退出前置信号（lib.rs ExitRequested）：发这条事件、等 350ms 再收尾退出——
    // 这里接住并分发各标签的回放存盘（JS onCloseRequested 实机不执行，2026-10-11 探针实证）
    let unlistenFlush: (() => void) | undefined;
    void listen("mesa:flush-before-close", () => {
      window.dispatchEvent(new CustomEvent("mesa:save-terminal-replays"));
      // 这时进程还没停（lib.rs 等 350ms 才收尾），状态还是退出前那一刻的：记下做到一半的那几段
      const live = statusesRef.current;
      const ids = pickCutOffTabs(
        tabsRef.current
          .filter((t) => !t.shellOnly && !t.customRuntimeId)
          .map((t) => {
            const st = live[t.id];
            return {
              id: t.id,
              running: st?.running ?? false,
              shell: st?.shell ?? false,
              attention: st?.attention ?? null,
              hasSession: !!(st?.sessionId ?? t.resumeSessionId),
              carried: !!t.cutOff,
            };
          }),
      );
      if (ids.length > 0) safeLocalSet(QUIT_CUT_OFF_STORAGE_KEY, serializeQuitCutOff(ids));
      else safeLocalRemove(QUIT_CUT_OFF_STORAGE_KEY);
    }).then((u) => {
      if (disposed) u();
      else unlistenFlush = u;
    });
    return () => {
      disposed = true;
      unlistenFlush?.();
    };
  }, []);

  // 运行中输入汇总（P5）：状态全部来自现有 statuses 上报，不新增轮询；
  // inputs 镜像进 store（terminalRunInputs），供工作区首页「待你处理」跨页聚合只读
  // （排序/分类由首页自行用 buildRunOverview 完成）。
  const setTerminalRunInputs = useAppStore((s) => s.setTerminalRunInputs);
  // 卡在哪（2026-11-06 run-blocker.ts）：十几个判断归成一个，调度台、收件箱、手机只读它；只按卡法本身变化重算，不跟着对话刷新
  const blockerOf = (t: (typeof tabs)[number]): RunBlocker | null => {
    const st = statuses[t.id];
    const ss = sessionByTab[t.id];
    const p = ss?.trustPrompt;
    const input = tabRunInput(t, st);
    const broken = channelTurnBroken(ss?.channel);
    return runBlocker({
      running: input.running,
      shell: input.shell,
      attention: input.attention,
      isGoal: !!input.taskId,
      trust: p ? { yes: p.options[p.yesIndex] ?? "", no: p.options[p.noIndex] ?? "", path: p.path } : null,
      menuQuestion: ss?.menuPrompt?.question ?? null,
      hasMenu: !!ss?.menuPrompt,
      waitTitle: ss?.waitScreen?.title ?? null,
      launchFailureCode: ss?.launchFailure?.code ?? null,
      loginScreen: loginScreenLabel(ss?.specialScreen ?? null, !!ss?.grokLoginStuck),
      connIssue: !!ss?.connIssue,
      turnFailure: broken?.kind === "failed" ? broken.reason : null,
      stalled: !!ss?.stalled,
    });
  };
  const blockerSig = tabs.map((t) => JSON.stringify(blockerOf(t))).join("\u0002");
  const queueSig = tabs.map((t) => `${sessionByTab[t.id]?.acpQueue?.items.length ?? 0}:${sessionByTab[t.id]?.acpQueue?.paused ? 1 : 0}:${extraPaneIds.includes(t.id) ? 1 : 0}:${channelTurnBroken(sessionByTab[t.id]?.channel)?.kind ?? ""}`).join("\u0002");
  const runInputs: RunOverviewInput[] = useMemo(
    () =>
      tabs.map((t) => {
        const input = tabRunInput(t, statuses[t.id]);
        const blocker = blockerOf(t);
        const q = sessionByTab[t.id]?.acpQueue;
        const queuedCount = q?.items.length ?? 0;
        return {
          ...input,
          ...(blocker ? { blocker } : {}),
          ...(queuedCount > 0 ? { queuedCount, queuePaused: Boolean(q?.paused) } : {}),
          ...(channelTurnBroken(sessionByTab[t.id]?.channel)?.kind === "cancelled" ? { turnCancelled: true } : {}),
          ...(t.cutOff ? { cutOff: true } : {}),
          ...(extraPaneIds.includes(t.id) ? { inSplitView: true } : {}),
        };
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tabs, statuses, blockerSig, queueSig],
  );
  useEffect(() => {
    setTerminalRunInputs(runInputs);
  }, [runInputs, setTerminalRunInputs]);
  // 别处（调度台、手机上的项目助手）要替人按信任菜单：仍是人点的那一下，只是从别处点；交给那个标签按原来的读屏核对再回车
  const trustAnswerReq = useAppStore((s) => s.trustAnswerReq);
  useEffect(() => {
    if (!trustAnswerReq) return;
    useAppStore.getState().setTrustAnswerReq(null);
    tabActionsRef.current.get(trustAnswerReq.tabId)?.answerTrust(trustAnswerReq.accept);
  }, [trustAnswerReq]);
  // 正看着的标签（分屏时是活跃那一栏）：侧栏项目树据此高亮「正在看的这段对话」、默认展开它的文件夹
  // 用 useEffect：侧栏整棵项目树跟着重算，不挤进切对话那一帧（点下去那行已由 pressedChatKey 先亮）
  const setTerminalActiveTabId = useAppStore((s) => s.setTerminalActiveTabId);
  useEffect(() => {
    setTerminalActiveTabId(focusedId);
  }, [focusedId, setTerminalActiveTabId]);

  const [workspaceList, setWorkspaceList] = useState<WorkspaceDto[]>([]);
  const projectPaths = useAppStore((s) => s.projectPaths);
  const resolvedProjectRoot = resolveProjectRoot(activeCwd, projectPaths, workspaceList, IS_WINDOWS);
  const projectSchedules = useProjectSchedulesSummary(resolvedProjectRoot);
  const hasLegacyAssistantHistory = useHasLegacyAssistantHistory(resolvedProjectRoot);
  const rightPaneSummary: RightPaneLiveSummary = useMemo(
    () => ({
      isGitRepo: Boolean(gitTotals?.isRepo),
      gitFileCount: gitTotals?.isRepo ? gitTotals.files.length : 0,
      gitAdd: gitTotals?.isRepo ? gitTotals.add : 0,
      gitDel: gitTotals?.isRepo ? gitTotals.del : 0,
      touchedFileCount: sessionTouchedFiles.length,
      openFileName: preview?.name ?? null,
      openFileCount: openPreviews.length,
      openFileDirty: previewDirty,
      previewPort: sortedBgPorts[0]?.port ?? null,
      asideCount: focusedAsideState?.activeThreads ?? 0,
      asideBusy: Boolean(focusedAsideState?.busy),
      compareCount: focusedId ? (chatCompareCountByTab[focusedId] ?? 0) : 0,
      bgRunCount: bgRuns.length,
      bgPortCount: sortedBgPorts.length,
      subagentCount: sessionWork.subagents.length,
      activeSubagentCount,
      sessionBgTaskCount: sessionWork.backgroundTasks.length,
      activeSessionBgTaskCount,
      scheduleCount: projectSchedules.totalCount,
      activeScheduleCount: projectSchedules.activeCount,
      scheduleNextLabel: projectSchedules.nextLabel,
    }),
    [
      gitTotals,
      sessionTouchedFiles.length,
      preview?.name,
      openPreviews.length,
      previewDirty,
      sortedBgPorts,
      focusedAsideState?.activeThreads,
      focusedAsideState?.busy,
      focusedId,
      chatCompareCountByTab,
      bgRuns.length,
      sessionWork.subagents.length,
      activeSubagentCount,
      sessionWork.backgroundTasks.length,
      activeSessionBgTaskCount,
      projectSchedules.totalCount,
      projectSchedules.activeCount,
      projectSchedules.nextLabel,
    ],
  );
  const reviewPathInProject = preview && resolvedProjectRoot && focusedSurfaceMode === "chat" &&
    isProjectMainKeyFor(tabs.find((tab) => tab.id === focusedId)?.reuseKey, resolvedProjectRoot, IS_WINDOWS)
    ? projectReviewParagraphPath(preview.path, resolvedProjectRoot, IS_WINDOWS) : null;
  const seedParagraphReview = useCallback((text: string, meta?: { line: number; endLine: number }) => {
    if (!preview || !reviewPathInProject || !focusedId) return;
    const plan = planReviewEntry({ intent: "feedback", files: [], activeTasks: [], selection: { path: reviewPathInProject, text } });
    if (!plan) return;
    asideReturnToFilesRef.current = true;
    openRightModule("aside");
    const seq = asideAskSeqRef.current++;
    const source: AsideSourceProvenance = {
      kind: "review-excerpt", label: plan.materialScope[0], filePath: preview.path, excerpt: text, ...meta,
    };
    setChatAsideAskByTab((prev) => ({ ...prev, [focusedId]: { text, seq, mode: "seed", source } }));
  }, [preview, reviewPathInProject, focusedId, openRightModule]);
  useEffect(() => {
    if (!visible) return;
    const project = terminalProjects.find((p) => resolvedProjectRoot && samePath(p.path, resolvedProjectRoot, IS_WINDOWS));
    useAppStore.getState().setContextLabel(project ? { project: project.name, projectPath: project.path, step: null } : null);
  }, [resolvedProjectRoot, terminalProjects, visible]);
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    void invoke<WorkspaceDto[]>("list_workspaces").then((rows) => {
      if (!cancelled) setWorkspaceList(rows);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [visible, refreshKey, reviewPath, wsPillTick]);
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    void (async () => {
      try {
        const candidates = resolvedProjectRoot ? workspaceList.filter((w) =>
          w.status === "active" && samePath(w.repoPath, resolvedProjectRoot, IS_WINDOWS),
        ) : [];
        const names = (
          await Promise.all(
            candidates.map(async (w) => {
              try {
                const h = await invoke<WorkspaceHealthDto>("workspace_health", {
                  id: w.id,
                });
                return h.readyToMerge ? w.name : null;
              } catch {
                return null;
              }
            }),
          )
        ).filter((n): n is string => n != null);
        if (!cancelled) setMergeReadyWs(names);
      } catch {
        if (!cancelled) {
          setMergeReadyWs([]);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [resolvedProjectRoot, workspaceList, visible, fsChangeTick]);

  // 工作区归档后刷新 pill（工作区集合已变）
  useEffect(() => {
    return safeListen("ws-archived", () => setWsPillTick((t) => t + 1));
  }, []);

  const focusedRecoveryRun = focusedStatus?.runId && sessionByTab[focusedId]?.quotaLimitHint ? { runId: focusedStatus.runId, agentId: focusedStatus.agentId, profileId: focusedStatus.profileId || null } : undefined;
  const focusedAgentId = focusedStatus?.agentId || focusedTab?.initialAgentId;
  const focusedWriterAgent = focusedAgentId ? { agentId: focusedAgentId, shellEnabled: !focusedTab?.readonly && focusedTab?.permission !== "discuss" } : null;

  return (
    <div
      ref={terminalRootRef}
      className="terminal-workbench relative flex h-full bg-chat-canvas"
      onKeyDownCapture={(event) => {
        if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "f") return;
        const target = event.target as HTMLElement;
        if (target.closest(".monaco-editor, .md-find-scope, .xterm, [data-terminal-search]")) return;
        const chatId = target.closest<HTMLElement>("[data-chat-host]")?.dataset.chatHost;
        if (!chatId && focusedSurfaceMode !== "chat") return;
        event.preventDefault();
        event.stopPropagation();
        openChatSearch(chatId ?? focusedId);
      }}
    >
      {/* 中带：终端标签区。单层顶栏启用时标题与右上三键经 portal 挂进全局顶栏，这里不再多画第二条顶栏。 */}
      <div className="@container/chat-head relative flex min-w-0 flex-1 flex-col bg-chat-canvas">
        {(() => {
          const s = statuses[focusedId];
          const meta =
            s?.sessionId
              ? headSessions.find((x) => x.agent === s.agentId && x.sessionId === s.sessionId)
              : undefined;
          const fallback = s?.title && s.title !== "终端" ? s.title : "终端";
          const title = meta
            ? sidebarChatTitle(tidySessionTitle(meta).title)
            : s && !s.shell && !s.running && !s.sessionId
              ? // 项目主对话还没发第一句时，和侧栏那一行同名
                tabs.find((x) => x.id === focusedId)?.reuseKey?.startsWith(PROJECT_MAIN_KEY_PREFIX)
                ? "主对话"
                : "新对话"
              : fallback;
          const p = tabProgress[focusedId];
          const portaledHead = Boolean(visible && titlebarSlots.title && titlebarSlots.actions);
          const resolvedProjectName = resolvedProjectRoot
            ? (terminalProjects.find((proj) => samePath(proj.path, resolvedProjectRoot, IS_WINDOWS))?.name ?? null)
            : null;
          const showProjectCrumb = Boolean(portaledHead && resolvedProjectName && title !== resolvedProjectName);

          const titleNode = (
            <div
              data-tauri-drag-region={IS_MAC || IS_WINDOWS ? true : undefined}
              className={`flex min-w-0 flex-1 items-center gap-1.5 ${
                portaledHead ? "h-full" : "h-8 px-1.5"
              }`}
            >
              {showProjectCrumb && (
                <>
                  <span
                    data-tauri-drag-region={IS_MAC || IS_WINDOWS ? true : undefined}
                    className="min-w-0 max-w-[10rem] truncate text-sm text-l3"
                    title={resolvedProjectName!}
                  >
                    {resolvedProjectName}
                  </span>
                  <span aria-hidden="true" className="shrink-0 text-sm text-l4">/</span>
                </>
              )}
              <span
                data-tauri-drag-region={IS_MAC || IS_WINDOWS ? true : undefined}
                className={`min-w-0 truncate ${
                  portaledHead ? "text-sm font-medium text-l1" : "text-xs text-l2"
                }`}
                title={showProjectCrumb ? `${resolvedProjectName} / ${title}` : title}
              >
                {title}
              </span>
              <button
                ref={headMenuButtonRef}
                type="button"
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  setOverviewAnchor(null);
                  setHeadMenu((cur) =>
                    cur ? null : { x: Math.max(8, r.left), y: Math.max(46, r.bottom + 8) },
                  );
                }}
                aria-haspopup="menu"
                aria-expanded={headMenu != null}
                title="更多对话操作"
                aria-label="更多操作"
                className={`flex size-6 shrink-0 items-center justify-center rounded-md transition-colors ${
                  headMenu ? "bg-hover text-l1" : "text-l3 hover:bg-hover hover:text-l1"
                }`}
              >
                <MoreHorizontal size={14} strokeWidth={1.6} aria-hidden="true" />
              </button>
              {p && p.state !== 0 && (
                <span
                  className={`shrink-0 text-micro ${p.state === 2 ? "text-err-text" : "text-l4"}`}
                  title={p.state === 2 ? "任务报错（终端上报）" : "任务进度（终端上报）"}
                >
                  {p.state === 1 && p.progress != null ? `${Math.round(p.progress)}%` : p.state === 2 ? "!" : "…"}
                </span>
              )}
              {s?.ptyId && (surfaceModeByTab[focusedId] ?? defaultSurface) !== "chat" && (
                <button
                  type="button"
                  title="插入技能或 MCP"
                  aria-label="插入技能或 MCP"
                  onClick={(event) => {
                    const r = event.currentTarget.getBoundingClientRect();
                    tabActionsRef.current
                      .get(focusedId)
                      ?.toggleInsert({ left: r.left, bottom: r.bottom });
                  }}
                  className="flex size-5 shrink-0 items-center justify-center rounded-full text-l4 hover:bg-hover hover:text-l2"
                >
                  <Sparkles size={13} strokeWidth={1.6} aria-hidden="true" />
                </button>
              )}
            </div>
          );

          const barSpec = topBarModeFor(focusedId);
          const count = gitTotals?.isRepo ? gitTotals.files.length : 0;
          const hasLines = Boolean(gitTotals && (gitTotals.add > 0 || gitTotals.del > 0));
          const link = focusedId ? sessionByTab[focusedId] : undefined;
          const st = focusedId ? statuses[focusedId] : undefined;
          const linkedAgent = link?.agentId ?? st?.agentId ?? focusedTab?.initialAgentId ?? null;
          const linkedSessionId =
            link?.sessionId ?? st?.sessionId ?? focusedTab?.resumeSessionId ?? null;
          const hasLinkedSession = Boolean(linkedAgent && linkedSessionId);
          const hasExportFile = Boolean(link?.agentId && link?.sessionId && link?.file);
          const sessionClients =
            hasLinkedSession && linkedAgent ? clientOpen.sessionClients(linkedAgent) : [];

          const group2Items = [
            ...(barSpec.menuSwitch
              ? [
                  {
                    label: barSpec.menuSwitch.label,
                    icon:
                      barSpec.menuSwitch.targetSurface === "terminal"
                        ? TerminalIcon
                        : MessagesSquare,
                    title:
                      barSpec.menuSwitch.targetSurface === "terminal"
                        ? barSpec.menuSwitch.switchNative
                          ? "空闲时停下协议进程，按这段对话改用终端模式打开"
                          : "同一进程切到终端界面，不重启"
                        : "把这段对话改用聊天模式打开",
                    onSelect: () => {
                      if (headMenuButtonRef.current) {
                        noteMouseToggleSurface(
                          headMenuButtonRef.current.getBoundingClientRect(),
                          toggleSurfaceCombo,
                        );
                      }
                      if (barSpec.menuSwitch!.targetSurface === "terminal") {
                        openTabInTerminalMode(focusedId);
                      } else {
                        openTabInChatMode(focusedId);
                      }
                    },
                  },
                ]
              : []),
            ...(!collabDesk.inCurrentScope && collabDesk.quickSplitPeerCount > 0
              ? [{ label: `并排同项目对话（${collabDesk.quickSplitPeerCount + 1}）`, icon: Columns2, title: "把同项目对话一键切为多栏并排，随时可切回列表视图", onSelect: collabDesk.quickSplitPeers }]
              : []),
            { label: "独立会审…", icon: Columns3, title: "默认一位主持 + 两位固定只读评审，首轮盲审隔离互不可见", onSelect: () => collabDesk.openPrimaryActionModal("independent-review") },
            { label: collabDesk.inCurrentScope ? "协作预设与常用桌…" : "多栏协作预设…", icon: Columns3, title: "查看预设编队与常用协作桌配置", onSelect: () => setDeskLauncherOpen(true) },
            ...(focusedSurfaceMode !== "chat" && compactBarHidden
              ? [
                  {
                    label: "显示启动配置行",
                    icon: PanelTopOpen,
                    title: "终端上方那一行（插入 / 修改 / 更多操作）",
                    onSelect: toggleCompactBar,
                  },
                ]
              : []),
            ...(hasLinkedSession
              ? [
                  {
                    label: "在外部终端继续",
                    icon: SquareArrowOutUpRight,
                    hint: appSettings?.externalTerminalFullAccess ? "完全访问" : undefined,
                    title: "在系统外部终端里接着这段对话继续聊",
                    onSelect: () => openExternalTerminalForTab(focusedId),
                  },
                ]
              : []),
            ...(sessionClients.length > 0
              ? [
                  {
                    label:
                      sessionClients.length === 1
                        ? openButtonLabel(sessionClients[0], "session")
                        : "在客户端打开…",
                    icon: ExternalLink,
                    title: "把这段对话交给已安装的桌面客户端打开",
                    onSelect: () => openTabInGuiClient(focusedId),
                  },
                ]
              : []),
            ...(activeCwd
              ? [
                  {
                    label: revealFolderLabel(IS_MAC, IS_WINDOWS),
                    icon: FolderOpen,
                    title: activeCwd,
                    onSelect: () =>
                      void invoke("reveal_in_folder", { path: activeCwd }).catch((e) =>
                        toast(String(e), "error"),
                      ),
                  },
                ]
              : []),
            ...(resolvedProjectRoot
              ? [
                  {
                    label: "项目设置",
                    icon: SlidersHorizontal,
                    title: "打开本项目的档案、AI 规则、任务偏好、定时任务与高级流程",
                    onSelect: () => openAdvancedProjectFlowSettings(resolvedProjectRoot),
                  },
                  ...(hasLegacyAssistantHistory
                    ? [{ label: "历史助手记录与只读诊断", icon: History, title: "只读查阅本项目旧助手问答、历史派活方案与诊断摘要", onSelect: () => useAppStore.getState().openAssistantHistory(resolvedProjectRoot) }]
                    : []),
                  {
                    label: "后台任务与长作业",
                    icon: TerminalIcon,
                    title: "在右栏查看后台任务，启动或停止本机长作业",
                    onSelect: () => openRightModule("tasks"),
                  },
                ]
              : []),
            ...(activeCwd && isScratchCwd(activeCwd)
              ? [
                  {
                    label: "转为项目…",
                    icon: FolderPlus,
                    title: "把当前随手聊目录登记成 Mesa 项目，不改动任何文件",
                    onSelect: () => convertCwdToProject(activeCwd),
                  },
                ]
              : []),
          ];

          const actionsNode = (
            <span className={`${portaledHead ? "" : "ml-auto "}flex shrink-0 items-center gap-0.5`}>
              <ResearchProgressButton cwd={resolvedProjectRoot} active={rightOpen && rightActive === "overview"} onOpen={() => openRightModule("overview")} />
              <ResearchChecklistButton cwd={resolvedProjectRoot} active={rightOpen && rightActive === "research"} onOpen={() => openRightModule("research")} />
              {(collabDesk.inCurrentScope || Boolean(collabDesk.activeReviewStageLabel)) && (
                <CollabMenuButton
                  inCurrentScope={collabDesk.inCurrentScope} listMode={collabDesk.listMode} visiblePaneCount={visiblePaneIds.length} memberCount={collabDesk.memberPaneIds.length} quickSplitPeerCount={collabDesk.quickSplitPeerCount}
                  maxVisiblePanes={computeSpaceLayout({ viewportWidth: window.innerWidth, rightPaneOpen: rightOpen, memberCount: collabDesk.memberPaneIds.length }).maxVisiblePanes}
                  reviewRecordCount={collabDesk.reviewRecordCount} activeReviewStageLabel={collabDesk.activeReviewStageLabel} legacyConsultCount={collabDesk.legacyConsultCount}
                  onBeforeOpen={() => { setOverviewAnchor(null); setHeadMenu(null); }}
                  onToggleViewMode={collabDesk.toggleViewMode} onQuickSplitPeers={collabDesk.quickSplitPeers} onOpenPrimaryAction={collabDesk.openPrimaryActionModal}
                  onOpenPresetsLauncher={() => setDeskLauncherOpen(true)} onOpenReviewPanel={collabDesk.openReviewPanel} onOpenConsultHistory={collabDesk.openConsultHistory} onExitDesk={collabDesk.requestExitDesk}
                />
              )}
              <OverviewTriggerButton
                buttonRef={overviewTriggerRef} rightPane={rightPane} drawerOpen={overviewDrawerOpen} popoverOpen={overviewAnchor != null}
                gitFileCount={count} gitAdd={gitTotals?.add ?? 0} gitDel={gitTotals?.del ?? 0}
                onToggleDrawer={() => { setHeadMenu(null); setOverviewAnchor(null); setOverviewDrawerOpen((v) => !v); }}
                onTogglePopover={(anchor) => { setHeadMenu(null); setOverviewAnchor((cur) => (cur ? null : anchor)); }}
              />
              <button
                type="button"
                onClick={() => { setOverviewAnchor(null); toggleRightPane(); }}
                aria-pressed={rightOpen}
                title={rightOpen ? "收起右侧工作栏" : count > 0 ? `展开右侧工作栏（${count} 个文件未提交${hasLines ? ` · +${gitTotals!.add} −${gitTotals!.del}` : ""}）` : "展开右侧工作栏"}
                aria-label={rightOpen ? "收起右侧工作栏" : "展开右侧工作栏"}
                className={`flex size-7 items-center justify-center rounded-md transition-colors ${rightOpen ? "bg-seg-sel text-l1" : "text-l2 hover:bg-hover hover:text-l1"}`}
              >
                <PanelRight size={15} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </span>
          );

          const popoversNode = (
            <>
              <RightPaneOverview
                open={overviewAnchor !== null}
                anchorRect={overviewAnchor}
                triggerRef={overviewTriggerRef}
                projectRoot={resolvedProjectRoot}
                cwdLabel={isScratchCwd(activeCwd) ? "随手聊" : basename(activeCwd) || activeCwd}
                summary={rightPaneSummary}
                git={{
                  cwd: gitPanelCwd,
                  isScratch: isScratchCwd(gitPanelCwd),
                  summary: gitTotals,
                  agentBusy: Boolean(
                    st?.attention === "working" ||
                      st?.attention === "confirm" ||
                      link?.pendingReply,
                  ),
                  onRefreshGit: bumpFsChangeTick,
                  onOpenReview: (path) => {
                    setReviewAction(null);
                    setReviewReturn(null);
                    setReviewPath(path);
                    setReviewRunId(null);
                  },
                  onOpenPr: gitPanelOpenPr,
                }}
                work={{
                  subagents: sessionWork.subagents,
                  backgroundTasks: sessionWork.backgroundTasks,
                  runs: bgRuns,
                  ports: sortedBgPorts,
                  onOpenTasks: openTasksPanel,
                }}
                schedules={resolvedProjectRoot ? { items: projectSchedules.schedules } : null}
                touchedFiles={sessionTouchedFiles}
                onOpenFile={(absPath, name) => openPreview(absPath, name, previewRoot(absPath, activeCwd, IS_WINDOWS))}
                onRunScript={(name, command) => runProjectScript(name, command, gitPanelCwd)}
                onSelect={(mod) => {
                  setOverviewAnchor(null);
                  openRightModule(mod);
                }}
                onClose={() => setOverviewAnchor(null)}
              />
              {headMenu && (
                <ContextMenu
                  x={headMenu.x}
                  y={headMenu.y}
                  onClose={() => setHeadMenu(null)}
                  items={[
                    focusedSurfaceMode === "chat"
                      ? {
                          label: "搜索聊天",
                          icon: Search,
                          hint: IS_MAC ? "⌘F" : "Ctrl+F",
                          title: "在这段对话的消息、命令和输出里找字",
                          onSelect: () => openChatSearch(focusedId),
                        }
                      : {
                          label: "查找终端输出",
                          icon: Search,
                          title: "在这段对话的终端输出里找字",
                          onSelect: () => tabActionsRef.current.get(focusedId)?.search(),
                        },
                    ...(hasLinkedSession && linkedAgent && linkedSessionId
                      ? [
                          {
                            label: "重命名对话",
                            icon: Pencil,
                            title: "给这段对话起一个好认的标题",
                            onSelect: () => {
                              setRenameModal({
                                tabId: focusedId,
                                agent: linkedAgent,
                                sessionId: linkedSessionId,
                                value: link?.title ?? focusedTab?.initialTitle ?? "",
                                saving: false,
                              });
                            },
                          },
                          {
                            label: "分叉成新对话",
                            icon: GitFork,
                            title: "把这段对话整段复制成新的一段接着聊，原对话不动",
                            onSelect: () => void forkChat(focusedId),
                          },
                        ]
                      : []),
                    ...(hasExportFile
                      ? [
                          {
                            label: "导出 Markdown",
                            icon: Download,
                            title: "将这段对话记录导出为 Markdown 文件",
                            onSelect: () => exportSessionByTab(focusedId),
                          },
                        ]
                      : []),
                    ...(group2Items.length > 0 ? [{ separator: true as const }, ...group2Items] : []),
                    ...(focusedSurfaceMode === "chat"
                      ? chatProcessMenuItems(normalizeChatProcess(appSettings?.chatProcess), (chatProcess) =>
                          void useAppStore.getState().updateSettings({ chatProcess }).catch((e) => alertDialog(String(e))),
                        )
                      : []),
                    { separator: true },
                    {
                      label: "关掉这段对话",
                      icon: ChatStopIcon,
                      hint: comboLabel(closeChatCombo(IS_MAC)),
                      title: "停下这段对话的 Agent、收起它；记录还在侧栏，再点开发一句就接回（在干活或等你确认的会先问你）",
                      onSelect: () => {
                        noteMouseCloseChat(
                          { left: headMenu.x - 28, right: headMenu.x, top: headMenu.y - 32, bottom: headMenu.y - 4 },
                          "below",
                        );
                        void requestCloseTab(focusedId);
                      },
                    },
                  ]}
                />
              )}
            </>
          );

          return (
            <>
              {portaledHead ? (
                <>
                  {createPortal(titleNode, titlebarSlots.title!)}
                  {createPortal(actionsNode, titlebarSlots.actions!)}
                </>
              ) : (
                <div className="flex h-10 items-center gap-1 overflow-hidden border-b border-hairline px-3">
                  {titleNode}
                  {actionsNode}
                </div>
              )}
              {popoversNode}
            </>
          );
        })()}
        {collabDesk.barNode}
        <UndeliveredMessagesBanner
          records={peerCoord.undeliveredMails}
          onDismiss={peerCoord.dismissUndeliveredMail}
        />
        <WorkspaceFlowStrip
          cwd={resolvedProjectRoot}
          turnCount={sessionByTab[focusedId]?.conv?.length ?? 0}
          recoveryRun={focusedRecoveryRun}
          focusedAgent={focusedWriterAgent}
          onOpenSignoff={() => openRightModule("research")}
          onOpenDesk={() => setDeskLauncherOpen(true)}
          onOpenTasks={() => openTasksPanel({ filter: "tasks" })}
          onPrefillPrompt={(text) => prefillToTab(focusedId, text)}
        />
        <div
          ref={splitAreaRef}
          className={`min-h-0 flex-1${splitActive ? " flex" : ""}`}
        >
          {/* 所有标签保持挂载，仅隐藏不可见标签，运行中的会话与 scrollback 得以保留。
              多栏协作桌/分屏靠 flex order 排列可见栏位，进出协作桌不重挂载 TerminalView、不丢输入框草稿 */}
          {tabs.map((t) => {
            const paneIdx = splitActive ? visiblePaneIds.indexOf(t.id) : -1;
            const tabVisible =
              visible &&
              (splitActive ? paneIdx >= 0 : t.id === activeId);
            const { paneClass, paneStyle, collapsed: paneCollapsed } = collabDesk.getPaneBox(
              paneIdx,
              tabVisible,
            );
            const view = (
              <TerminalView
                visible={tabVisible && !paneCollapsed}
                primaryFocus={t.id === focusedId}
                rightOpen={rightOpen}
                compactBarHidden={compactBarHidden}
                onToggleCompactBar={toggleCompactBar}
                layoutKey={`${rightOpen}-${layout.right}-${rightExpanded}-${collabDesk.layoutKeyToken}-${(surfaceModeByTab[t.id] ?? defaultSurface) === "chat" && peekByTab[t.id] ? "peek" : "full"}-${reader && readerTabId === t.id ? "reader" : "pane"}-${appSettings?.statusBar === false ? "nostatus" : "status"}`}
                embedInPeek={
                  (surfaceModeByTab[t.id] ?? defaultSurface) === "chat" &&
                  Boolean(peekByTab[t.id])
                }
                coveredByChat={
                  (surfaceModeByTab[t.id] ?? defaultSurface) === "chat" &&
                  !peekByTab[t.id]
                }
                gitTotals={t.id === focusedId ? gitTotals : null}
                termBg={statusBarColors.background}
                statusBarOn={appSettings?.statusBar ?? true}
                tabId={t.id}
                skipSeed={t.skipSeed}
                initialCwd={t.initialCwd}
                initialExtraEnv={t.initialExtraEnv}
                initialTitle={t.initialTitle}
                initialAgentId={t.initialAgentId}
                initialProfileId={t.initialProfileId}
                initialModel={t.initialModel}
                resumeSessionId={t.resumeSessionId}
                forkSessionId={t.forkSessionId}
                resumeProvider={t.resumeProvider}
                autoStart={t.autoStart}
                resumeKick={t.resumeKick}
                prefillCommand={t.prefillCommand}
                shellOnly={t.shellOnly}
                customRuntimeId={t.customRuntimeId}
                initialPrompt={t.initialPrompt}
                readonly={Boolean(t.readonly && (t.forkSource || t.discussOnly) && !writableForks[t.id])}
                permission={
                  writableForks[t.id]
                    ? "write_tree"
                    : t.permission ?? (t.readonly ? "discuss" : "write_tree")
                }
                effortOverride={t.effort ?? undefined}
                permissionMode={writableForks[t.id] ? null : (t.permissionMode ?? null)}
                nativeMode={!!t.nativeMode && nativeAllowedFor(t)}
                submitCsiU={
                  agents.find(
                    (a) => a.id === (statuses[t.id]?.agentId ?? t.initialAgentId),
                  )?.submitCsiU ?? false
                }
                restored={t.restored}
                stepClaimName={t.stepName}
                reuseKey={t.reuseKey}
                initialRunId={t.runId}
                taskId={t.taskId}
                launchSeed={t.launchSeed}
                externalCwd={t.id === focusedId ? enterCwd : null}
                onConsumeExternalCwd={consumeExternalCwd}
                onStatus={reportStatus}
                onSessionUpdate={reportSession}
                onActions={registerActions}
                onRestoreComplete={finishRestore}
                onConsumeResume={clearResumeSession}
                onForkChat={handleTabForkChat}
                onConversationInsert={conversationInsert}
                onSearchChat={openChatSearch}
                onPatchLaunch={patchTabLaunch}
                getConversationActions={getConversationActions}
                onOpenPath={handleTerminalOpenPath}
                onProgress={handleTabProgress}
                onNativeFallback={handleNativeFallback}
              />
            );
            return (
              <div
                key={t.id}
                data-desk-pane-idx={splitActive && paneIdx >= 0 ? paneIdx : undefined}
                className={paneClass}
                style={
                  tabVisible
                    ? { ...paneStyle, background: statusBarColors.background }
                    : paneStyle
                }
                onPointerDownCapture={
                  splitActive && tabVisible
                    ? () => setFocusedPaneId(t.id)
                    : undefined
                }
              >
                {splitActive && paneIdx >= 0 && paneCollapsed
                  ? collabDesk.renderSlimStrip(t.id, paneIdx)
                  : splitActive && paneIdx >= 0 && collabDesk.renderPaneHead(t.id, paneIdx, t.id === focusedId)}
                <div key="pane-body" className={paneCollapsed ? "hidden" : "flex min-h-0 flex-1 flex-col"}>
                  {(() => {
                    const chatOn =
                      (surfaceModeByTab[t.id] ?? defaultSurface) ===
                      "chat";
                    const peek = Boolean(peekByTab[t.id]);
                    // 阅读区打开时聊天层宿主搬进右栏槽位：在那里要自己定位（pane 里交给包装层）
                    const inReader = Boolean(reader) && readerTabId === t.id;
                    const agentKey =
                      sessionByTab[t.id]?.agentId ??
                      statuses[t.id]?.agentId ??
                      t.initialAgentId;
                    const det = agents.find((a) => a.id === agentKey);
                    return (
                  <div
                    className={
                      chatOn && peek
                        ? "relative flex min-h-0 flex-1 flex-col"
                        : "relative min-h-0 flex-1"
                    }
                  >
                    {/* 窥视 = 底栏真实分栏（终端按此高度 fit）。不能只裁全高 xterm 的
                        底部：Codex 主对话是 inline，内容靠上、底下空行，裁底就是白板。
                        切聊天/终端仍用绝对铺满。进程起来之后不再通知改行列。 */}
                    <div
                      className={
                        chatOn && peek
                          ? "relative order-2 flex min-h-[7.5rem] shrink-0 flex-col overflow-hidden border-t border-hairline"
                          : "absolute inset-0 flex flex-col"
                      }
                      style={
                        chatOn && peek
                          ? { height: `${Math.round(CHAT_PEEK_RATIO * 100)}%` }
                          : undefined
                      }
                    >
                      {/* 原生日志引导条与终端宿主都带固定 key：切聊天/终端或状态变化只增删兄弟节点，
                          TerminalView 始终原位更新、绝不因切换外壳而卸载重挂载（会杀掉运行中的 PTY） */}
                      {!chatOn && statuses[t.id]?.nativeRuntime && (
                        <div
                          key="native-log-bar"
                          className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline bg-strip px-3 py-1.5 text-xs text-l2"
                        >
                          <span className="truncate">
                            原生模式运行日志 · 对话、审批和提问都在聊天里进行
                          </span>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => switchSurface("chat")}
                              className="h-6 rounded-md bg-cta px-2 text-xs font-medium text-cta-text hover:opacity-90"
                            >
                              回聊天
                            </button>
                            <button
                              type="button"
                              onClick={() => void setTabNativeMode(t.id, false)}
                              className="h-6 rounded-md border border-field bg-inset px-2 text-xs text-l2 hover:bg-hover hover:text-l1"
                            >
                              切回终端模式
                            </button>
                          </div>
                        </div>
                      )}
                      <div key="term-view-host" className="relative min-h-0 flex-1">
                        <div className="absolute inset-0">{view}</div>
                      </div>
                    </div>
                    <div
                      className={
                        !chatOn
                          ? "hidden"
                          : peek
                            ? "relative order-1 min-h-0 min-w-0 flex-1"
                            : "absolute inset-0 z-20"
                      }
                    >
                      <div
                        data-chat-host={t.id}
                        className={
                          !inReader
                            ? "h-full"
                            : !chatOn
                              ? "hidden"
                              : peek
                                ? "relative order-1 min-h-0 min-w-0 flex-1"
                                : "absolute inset-0 z-20"
                        }
                      >
                      <StableChatSurface
                        // 藏着的标签（没在看、也不在阅读区右栏）：记录照常刷新，不重画，露出来那一下再画
                        frozen={!tabVisible && !inReader}
                        tabId={t.id}
                        reuseKey={t.reuseKey ?? null}
                        sessionId={statuses[t.id]?.sessionId ?? sessionByTab[t.id]?.sessionId ?? t.resumeSessionId ?? null}
                        sessionFile={sessionByTab[t.id]?.file ?? null}
                        asideSlot={
                          !inReader && !splitActive
                            ? (chatAsideSlots[t.id] ?? null)
                            : null
                        }
                        asideToggleRequest={chatAsideToggleByTab[t.id] ?? 0}
                        asideEmbedded={!inReader && !splitActive}
                        splitPane={splitActive}
                        asideEmbeddedOpen={
                          !inReader &&
                          !splitActive &&
                          rightOpen &&
                          rightActive === "aside" &&
                          t.id === focusedId
                        }
                        asideAskRequest={chatAsideAskByTab[t.id] ?? null}
                        onAsideRequestOpen={() => openRightModule("aside")}
                        onAsideRequestClose={() => { if (asideReturnToFilesRef.current && preview) { asideReturnToFilesRef.current = false; openRightModule("files"); } else closeRightPanel(); }}
                        onAsideStateChange={(summary) => reportChatAsideState(t.id, summary)}
                        onAsidePromoteToMain={(payload) => promoteAsideToMain(t.id, payload)}
                        onAsideJumpToSource={(src) => { if (src.filePath) { asideReturnToFilesRef.current = false; openPreview(src.filePath, src.label, previewRoot(src.filePath, activeCwd, IS_WINDOWS)); openRightModule("files"); } }}
                        compareSlot={!inReader && !splitActive ? (chatCompareSlots[t.id] ?? null) : null}
                        onCompareRequestOpen={!inReader && !splitActive ? () => openRightModule("compare") : undefined}
                        onCompareCountChange={(n) => reportChatCompareCount(t.id, n)}
                        searchRequest={chatSearchByTab[t.id] ?? 0}
                        // Mesa 经典单排输入框 + 框下统一控件行：聊天态不外挂底部状态栏，避免开聊后底栏下掉；
                        // 「设置 → 外观 → 底部状态栏」开关控制是否显示分支改动与上下文/额度指示，权限/项目/模型始终留在框下
                        metaSlots={null}
                        hasStatusBar={false}
                        showStatusMeta={appSettings?.statusBar ?? true}
                        git={t.id === focusedId && !(reader && readerTabId === t.id) && gitTotals?.isRepo ? gitTotals : null}
                        onOpenGit={() => openRightModule("git")}
                        messages={forkChatMessages(
                          sessionByTab[t.id]?.conv ?? [],
                          forkPreview[t.id],
                        )}
                        convChangeKind={sessionByTab[t.id]?.convChangeKind ?? null}
                        convChangeSeq={sessionByTab[t.id]?.convChangeSeq ?? 0}
                        state={
                          forkPreview[t.id]?.length && !sessionByTab[t.id]?.conv.length
                            ? "linked"
                            : (sessionByTab[t.id]?.state ?? "idle")
                        }
                        syncState={sessionByTab[t.id]?.sync ?? "waiting"}
                        loading={sessionByTab[t.id]?.pendingReply ?? false}
                        cwd={statuses[t.id]?.cwd ?? t.initialCwd ?? null}
                        discussKey={t.reuseKey?.startsWith("discuss:") ? t.reuseKey : null}
                        discussStepName={t.stepName ?? discussMetaOf(t)?.stepName ?? null}
                        discussProjectRoot={t.reuseKey?.startsWith("discuss:") ? null : (discussMetaOf(t)?.projectPath ?? null)}
                        running={statuses[t.id]?.running ?? false}
                        canResume={statuses[t.id]?.canResume ?? false}
                        attention={statuses[t.id]?.attention ?? null}
                        readOnly={Boolean(t.readonly && (t.forkSource || t.discussOnly) && !writableForks[t.id])}
                        readOnlyFork={Boolean(t.forkSource)}
                        readonlySupported={det?.readonlySupported ?? false}
                        busy={chatBusy}
                        skills={sessionByTab[t.id]?.skills ?? []}
                        mcps={sessionByTab[t.id]?.mcps ?? []}
                        onSend={(text) => sendChatToTab(t.id, text)}
                        onAllowWrite={() => void allowWritableFork(t.id)}
                        onOpenTerminal={() => {
                          if (inReader) {
                            setReaderSurface("terminal");
                            return;
                          }
                          // 纯协议原生没有终端画面也不再给运行日志：改用终端模式打开（停下按会话接回，切前有确认框）
                          openTabInTerminalMode(t.id);
                        }}
                        active={chatOn}
                        agentId={agentKey ?? null}
                        confirmDetail={
                          sessionByTab[t.id]?.confirmDetail ?? null
                        }
                        trustPrompt={sessionByTab[t.id]?.trustPrompt ?? null}
                        ptyQuiet={sessionByTab[t.id]?.ptyQuiet ?? false}
                        launchPick={sessionByTab[t.id]?.launchPick ?? null}
                        relay={sessionByTab[t.id]?.relay ?? null}
                        onRelayPick={(target) => tabActionsRef.current.get(t.id)?.pickRelay(target)}
                        onRelayLoad={() => tabActionsRef.current.get(t.id)?.loadRelayOptions()}
                        onRelayConfirm={(msg, handoff) => tabActionsRef.current.get(t.id)?.confirmRelay(msg, handoff) ?? Promise.resolve({ error: "终端尚未准备好" })}
                        recordPending={Boolean(t.resumeSessionId && !t.customRuntimeId && !sessionByTab[t.id])}
                        onRestore={() => tabActionsRef.current.get(t.id)?.restoreHere()}
                        cutOffAtQuit={!!t.cutOff}
                        onDismissCutOff={() => dismissCutOff(t.id)}
                        onDraftChange={(has) => reportDraft(t.id, has)}
                        onPickDir={(pick) => tabActionsRef.current.get(t.id)?.pickDir(pick)}
                        onNewProject={() => tabActionsRef.current.get(t.id)?.newProject()}
                        onPickLaunch={{
                          agent: (id) => tabActionsRef.current.get(t.id)?.pickLaunchAgent(id),
                          profile: (id) => tabActionsRef.current.get(t.id)?.pickLaunchProfile(id),
                          model: (m) => tabActionsRef.current.get(t.id)?.pickLaunchModel(m),
                          // 思考档与权限是标签级的本次选择（开工弹层同口径），写回标签、下次启动生效
                          effort: (lv) =>
                            setTabs((prev) =>
                              prev.map((x) => (x.id === t.id ? { ...x, effort: lv || null } : x)),
                            ),
                          permission: async (perm, mode, chosen) => {
                            if (collabDesk.memberPaneIds.includes(t.id)
                              && !await collabDesk.adjudicatePaneTierChange(t.id, chosen ?? (perm === "discuss" ? "discuss" : mode ?? "ask"))) {
                              return false;
                            }
                            setTabs((prev) =>
                              prev.map((x) =>
                                x.id === t.id
                                  ? {
                                      ...x,
                                      permission: perm,
                                      permissionMode: mode ?? null,
                                      ...(perm === "write_tree" ? { readonly: false } : {}),
                                    }
                                  : x,
                              ),
                            );
                            return true;
                          },
                          // 「最近用过」的搭配：Agent / 连接 / 模型写进标签的启动栏，思考档是标签级的本次选择
                          combo: (c) => {
                            tabActionsRef.current.get(t.id)?.applyLaunchCombo(c);
                            setTabs((prev) =>
                              prev.map((x) => (x.id === t.id ? { ...x, effort: c.effort || null } : x)),
                            );
                          },
                        }}
                        onAnswerTrust={(accept) => {
                          tabActionsRef.current.get(t.id)?.answerTrust(accept);
                        }}
                        onInterrupt={() =>
                          collabDesk.memberPaneIds.includes(t.id)
                            ? collabDesk.interruptPane(t.id)
                            : chatInterrupt(t.id)
                        }
                        onSendNow={(keys) => tabActionsRef.current.get(t.id)?.writePty(keys)}
                        acpQueue={sessionByTab[t.id]?.acpQueue ?? null}
                        checkpoints={sessionByTab[t.id]?.checkpoints ?? null}
                        acpQueueActions={{
                          withdraw: (id) => tabActionsRef.current.get(t.id)?.withdrawAcpQueued(id),
                          startEdit: (id) => tabActionsRef.current.get(t.id)?.startEditAcpQueued(id),
                          cancelEdit: () => tabActionsRef.current.get(t.id)?.cancelEditAcpQueued(),
                          commitEdit: (id, text) => tabActionsRef.current.get(t.id)?.commitEditAcpQueued(id, text),
                          sendNow: (id) => tabActionsRef.current.get(t.id)?.sendNowAcpQueued(id),
                          steer: (id) => tabActionsRef.current.get(t.id)?.steerAcpQueued(id),
                          sendImmediate: async (text) => {
                            const action = tabActionsRef.current.get(t.id);
                            if (!action) return "标签未就绪";
                            return (await action.sendImmediateAcp(text)).error;
                          },
                        }}
                        waitScreen={sessionByTab[t.id]?.waitScreen ?? null}
                        onWaitKey={(key) => tabActionsRef.current.get(t.id)?.pressWaitKey(key)}
                        onOpenLink={(url) => void openUrl(url).catch(() => {})}
                        firstRunNote={sessionByTab[t.id]?.firstRunNote ?? null}
                        launchFailure={sessionByTab[t.id]?.launchFailure ?? null}
                        onLaunchAgain={() => tabActionsRef.current.get(t.id)?.launchAgain()}
                        onDismissLaunchFailure={() => tabActionsRef.current.get(t.id)?.dismissLaunchFailure()}
                        launchBlock={sessionByTab[t.id]?.launchBlock ?? null}
                        onFixGeminiAuth={() => tabActionsRef.current.get(t.id)?.fixGeminiAuth()}
                        onDismissLaunchBlock={() => tabActionsRef.current.get(t.id)?.dismissLaunchBlock()}
                        specialScreen={sessionByTab[t.id]?.specialScreen ?? null}
                        onApprovalKey={(key) => {
                          chatApprovalKey(key, t.id);
                        }}
                        peek={peek}
                        onTogglePeek={() => setPeek(t.id, !peek, true)}
                        modelSwitch={runtimeModelSwitch(
                          det?.modelSwitch ?? null,
                          agentKey,
                          profiles.find((p) => p.id === statuses[t.id]?.profileId)?.accountType,
                        )}
                        hooksEnabled={Boolean(
                          appSettings?.hooksAttention?.[agentKey ?? ""] || sessionByTab[t.id]?.channel,
                        )}
                        channel={sessionByTab[t.id]?.channel ?? null}
                        nativeOn={nativeAllowedFor(t) ? !!t.nativeMode : null}
                        onNativeToggle={(on) => void setTabNativeMode(t.id, on)}
                        onChannelReply={(requestId, decision, answers, message) =>
                          replyChannel(t.id, requestId, decision, answers, message)
                        }
                        hasOlder={sessionByTab[t.id]?.convCursor != null}
                        loadingOlder={sessionByTab[t.id]?.loadingOlder ?? false}
                        onLoadOlder={(settle) =>
                          tabActionsRef.current
                            .get(t.id)
                            ?.loadOlderConversation(settle)
                        }
                        onChooseCwd={() =>
                          tabActionsRef.current.get(t.id)?.chooseCwd()
                        }
                        runtime={(() => {
                          const st = statuses[t.id] ?? null;
                          const runDet = st ? agents.find((a) => a.id === st.agentId) : null;
                          return {
                            status: st,
                            profileModels:
                              (st && profiles.find((p) => p.id === st.profileId)?.models) ?? [],
                            effort: runDet?.effort ?? null,
                            submitCsiU: runDet?.submitCsiU ?? false,
                            onRelaunch: (patch: { model?: string; effort?: string | null }) =>
                              tabActionsRef.current.get(t.id)?.relaunchWith(patch),
                            onInlineModelEffort: (patch: { model?: string; effort?: string | null }) =>
                              tabActionsRef.current.get(t.id)?.switchModelEffortInSession(patch),
                          };
                        })()}
                        onTuiCommand={(cmd) =>
                          tabActionsRef.current.get(t.id)?.runTuiCommand(cmd)
                        }
                        menuPrompt={sessionByTab[t.id]?.menuPrompt ?? null}
                        tuiPanel={sessionByTab[t.id]?.tuiPanel ?? false}
                        tuiNotice={sessionByTab[t.id]?.tuiNotice ?? null}
                        liveReply={sessionByTab[t.id]?.liveReply ?? null}
                        liveReplySource={sessionByTab[t.id]?.liveReplySource ?? null}
                        liveReplyStyled={sessionByTab[t.id]?.liveReplyStyled ?? null}
                        liveTokens={sessionByTab[t.id]?.liveTokens ?? null}
                        liveThinking={sessionByTab[t.id]?.liveThinking ?? null}
                        promptSuggestion={sessionByTab[t.id]?.promptSuggestion ?? sessionByTab[t.id]?.channel?.extras?.suggestion ?? null}
                        mesaCommands={mesaCommandsFor(t.id)}
                        externalInsert={chatInsertByTab[t.id] ?? null}
                        onExternalInsertConsumed={() =>
                          setChatInsertByTab((prev) => {
                            const next = { ...prev };
                            delete next[t.id];
                            return next;
                          })
                        }
                        onRestartPermission={() =>
                          // 先让上面的 permission 写进标签、下一帧再重开：重开时读的是新 props
                          window.setTimeout(
                            () => tabActionsRef.current.get(t.id)?.restartWithPermission(),
                            0,
                          )
                        }
                        onInlinePermission={async (tier, adjudicated) => {
                          if (!adjudicated && collabDesk.memberPaneIds.includes(t.id)
                            && !await collabDesk.adjudicatePaneTierChange(t.id, tier)) return false;
                          return (await tabActionsRef.current.get(t.id)?.switchPermissionInSession(tier)) ?? false;
                        }}
                        onAnswerMenu={(i, opts) => {
                          tabActionsRef.current.get(t.id)?.answerMenu(i, opts);
                        }}
                        planStartBlocked={Boolean(t.discussOnly && t.permission === "discuss")}
                        onPlanLeft={(tier) =>
                          // 方案确认上点了开工：CLI 已离开计划模式，标签不再是先出方案（徽标、接着聊的启动参数都跟上）。
                          // tier = null 是回到这家 CLI 自己的设置（Kimi Approve、CodeBuddy Yes）；只讨论的目标 / 想法不动
                          setTabs((prev) =>
                            prev.map((x) =>
                              x.id === t.id && x.permission === "discuss" && !x.discussOnly
                                ? { ...x, permission: "write_tree", permissionMode: tier, readonly: false }
                                : x,
                            ),
                          )
                        }
                        onAnswerAsk={(a) => {
                          tabActionsRef.current.get(t.id)?.answerAsk(a);
                        }}
                        onForkFrom={(text) => void forkChat(t.id, text)}
                        connIssue={sessionByTab[t.id]?.connIssue ?? null}
                        quotaLimitHint={sessionByTab[t.id]?.quotaLimitHint ?? null}
                        onApplyQuotaSwitch={(resend) =>
                          tabActionsRef.current.get(t.id)?.applyQuotaSwitch(resend)
                        }
                        onDismissQuotaLimitHint={() =>
                          tabActionsRef.current.get(t.id)?.dismissQuotaLimitHint()
                        }
                        onSwitchConnection={(id) =>
                          tabActionsRef.current.get(t.id)?.switchConnection(id)
                        }
                        onDismissConnIssue={() =>
                          tabActionsRef.current.get(t.id)?.dismissConnIssue()
                        }
                        grokLoginStuck={sessionByTab[t.id]?.grokLoginStuck ?? false}
                        onGrokLogout={() => tabActionsRef.current.get(t.id)?.grokLogout()}
                        onDismissGrokLogin={() => tabActionsRef.current.get(t.id)?.dismissGrokLogin()}
                        onOpenProfiles={() => setPage("profiles")}
                        onOpenFile={(file) => {
                          void (async () => {
                            if (!rightOpen || !previewRef.current) {
                              const externalOpen = await invoke<boolean>("file_viewer_is_open").catch(() => false);
                              if (externalOpen) {
                                await openFileInWindow({
                                  path: file.path,
                                  root: file.root,
                                  line: file.line && file.line > 0 ? file.line : undefined,
                                }).catch(() => {});
                                return;
                              }
                            }
                            openPreview(file.path, basename(file.path), file.root, [], file.line);
                          })();
                        }}
                      />
                      </div>
                    </div>
                  </div>
                      );
                    })()}
                  {/* 终端底部状态栏：在 pane 内部、贴 xterm 画面下缘，与终端同底同色
                      （视觉上是终端自己画的状态行）。常驻渲染——未启动也有 cwd/未启动态，
                      高度恒定不跳动；ResizeObserver 兜底尺寸变化后的 fit。
                      设置页「底部状态栏」统一开关（终端/聊天两层同进退，默认开）：开关只影响
                      栏的存在与否，两层一致 → 切层时终端几何不变、不触发 codex resize
                      reflow（每次 SIGWINCH 重放整个 transcript，上游恒开）；关掉后新 fit 的
                      终端约多两行。
                      分屏时各 pane 显示各标签；git 段只跟随活跃 pane（数据是 focusedId 的）。
                      聊天层（非 peek）状态栏走 chat 变体：底色涂 var(--color-canvas) 与聊天画布同源、
                      内容与输入卡同一条 max-w-4xl 中轴、模型胶囊灰调（蓝强调只留状态点）——
                      终端层不变（与 xterm 同底拼无缝卡）。
                      data-statusbar-host：阅读区打开时随 xterm 宿主一并搬进覆盖层右栏槽位 */}
                  {(() => {
                    if (!(appSettings?.statusBar ?? true)) return null;
                    const chatBar =
                      (surfaceModeByTab[t.id] ?? defaultSurface) ===
                        "chat" && !peekByTab[t.id];
                    return (
                  <div data-statusbar-host={t.id} className={chatBar ? "hidden" : "shrink-0"}>
                  {!chatBar && (() => {
                    const st = statuses[t.id] ?? null;
                    const sess = sessionByTab[t.id] ?? null;
                    const lp = sess?.launchPick ?? null;
                    const effProfileId = st?.profileId ?? lp?.profileId ?? t.initialProfileId ?? null;
                    const effLaunchModel =
                      st?.launchModel ??
                      (lp?.model?.trim() || lp?.models?.[0] || t.initialModel?.trim() || null);
                    const effAgentId = st?.agentId ?? lp?.agentId ?? t.initialAgentId;
                    const effSessionId = st?.sessionId ?? lp?.resumeSessionId ?? t.resumeSessionId ?? null;
                    const prof = effProfileId
                      ? profiles.find((p) => p.id === effProfileId)
                      : null;
                    const det = effAgentId
                      ? agents.find((a) => a.id === effAgentId)
                      : null;
                    const focused = t.id === focusedId;
                    const gitOk = focused && !(reader && readerTabId === t.id);
                    return (
                      <StableTerminalStatusBar
                        frozen={!tabVisible}
                        variant="terminal"
                        chatEmpty={false}
                        fallbackAgentId={effAgentId ?? null}
                        fallbackSessionId={effSessionId}
                        status={st}
                        fallbackCwd={t.initialCwd ?? ""}
                        profileId={effProfileId}
                        profileName={prof?.name ?? null}
                        profileModels={prof?.models ?? []}
                        launchModel={effLaunchModel}
                        modelSwitch={runtimeModelSwitch(
                          det?.modelSwitch ?? null,
                          effAgentId,
                          prof?.accountType,
                        )}
                        effort={det?.effort ?? null}
                        git={gitOk ? gitTotals : null}
                        mergeReady={gitOk ? mergeReadyWs : []}
                        gitCwd={gitPanelCwd}
                        submitCsiU={det?.submitCsiU ?? false}
                        onOpenGit={() => {
                          openRightModule("git");
                        }}
                        onGenerateMsg={generateCommitMsg}
                        onCommitPush={commitPushMsg}
                        onCwdChange={(c) =>
                          tabActionsRef.current.get(t.id)?.setCwd(c)
                        }
                        onTermLog={(line) =>
                          tabActionsRef.current.get(t.id)?.logLine(line)
                        }
                        onTuiCommand={(cmd) =>
                          tabActionsRef.current.get(t.id)?.runTuiCommand(cmd)
                        }
                        contextUsed={
                          lastContextTokens(sessionByTab[t.id]?.conv ?? []) ??
                          channelContextUsage(sessionByTab[t.id]?.channel)?.used ??
                          null
                        }
                        contextWindowFallback={
                          channelContextUsage(sessionByTab[t.id]?.channel)?.window ?? null
                        }
                        contextSnapshot={lastContextSnapshot(sessionByTab[t.id]?.conv ?? [])}
                        contextMessages={sessionByTab[t.id]?.conv ?? null}
                        tabId={t.id}
                        channel={sessionByTab[t.id]?.channel ?? null}
                        onRelaunch={(patch) => tabActionsRef.current.get(t.id)?.relaunchWith(patch)}
                        colors={statusBarColors}
                      />
                    );
                  })()}
                  </div>
                    );
                  })()}
                </div>
              </div>
            );
          })}
          {collabDesk.renderDividers(splitAreaRef)}
        </div>
        {/* 底部停靠的辅助终端抽屉（仅当用户把辅助终端切到「底栏」且展开时显示） */}
        <div
          ref={setAuxTermBottomSlot}
          className={
            rightPane.terminalDock === "bottom" && bottomTerminalOpen
              ? "flex h-56 shrink-0 flex-col border-t border-hairline bg-canvas"
              : "hidden"
          }
        />
        {/* 专注内容：右栏铺满即表达主次，中带不加压暗遮罩（v3.44 用户否决压黑） */}
      </div>

      {/* 统一右侧工作栏（Scheme D · 按需动态标签 + 空态启动页 + 6 模块按需承载）：
          所有标签均以 hidden 保活而非卸载，切模块 / 收起右栏不丢 Monaco 撤销栈、文件树展开态、改动批注、辅助 Shell 或侧边对话记录。 */}
      {rightOpen && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整右侧面板宽度"
          title="拖动调整宽度；双击恢复默认宽度"
          onPointerDown={startRightResize}
          onDoubleClick={() => {
            const width = clampRightWidth(RIGHT_PANEL_DEFAULT_WIDTH);
            setRightExpanded(false);
            setRightWidth(width);
            normalRightWidthRef.current = width;
            safeLocalSet(
              RIGHT_PANEL_WIDTH_KEY,
              String(Math.round(width)),
            );
          }}
          className="group relative w-1.5 shrink-0 cursor-col-resize"
        >
          {/* 平时透明极细（w-0.5），悬停才显色（waveterm 手法）；外层 w-1.5 只是抓取热区，拖拽逻辑不变 */}
          <span className="absolute inset-y-0 left-0.5 w-0.5 bg-transparent transition-colors group-hover:bg-field" />
        </div>
      )}
      {(() => {
        const previewList = openPreviews.length > 0 ? openPreviews : preview ? [preview] : [];
        const promotedFileTabs =
          rightPane.tabs.length === 1 &&
          rightPane.tabs[0] === "files" &&
          rightActive === "files" &&
          previewList.length > 0;
        const rightPaneInTitlebar = Boolean(
          visible && rightOpen && !chromeHidden && !assistantDocked && titlebarSlots.rightPane,
        );
        const selectPromotedFile = (item: { path: string; name: string; root?: string | null }) => {
          if (preview && samePath(item.path, preview.path, IS_WINDOWS)) {
            if (previewVersionsPath === item.path) setPreviewVersionsPath(null);
            setFilesViewPref("preview");
            return;
          }
          openPreview(item.path, item.name, item.root ?? activeCwd);
        };
        const rightTabBarNode = (
          <RightPaneTabBar
            tabs={rightPane.tabs}
            active={rightActive}
            expanded={rightExpanded}
            summary={rightPaneSummary}
            integrated={rightPaneInTitlebar}
            widthPx={
              rightPaneInTitlebar
                ? IS_WINDOWS
                  ? Math.max(120, layout.right - 138)
                  : layout.right
                : undefined
            }
            promotedFiles={previewList}
            activeFilePath={preview?.path ?? null}
            dirtyFilePath={preview && previewDirty ? preview.path : null}
            onSelectFile={selectPromotedFile}
            onCloseFile={(path) => void closePreviewItem(path)}
            onPopOutFile={preview ? () => void popOutPreviewToWindow() : undefined}
            onSelectTab={(mod) => openRightModule(mod)}
            onCloseTab={closeRightModuleTab}
            onAddModule={(mod) => openRightModule(mod)}
            onToggleExpand={toggleRightExpanded}
            onClosePane={closeRightPanel}
          />
        );
        const effectiveFilesTreeWidth = Math.max(
          FILES_TREE_MIN_WIDTH,
          Math.min(
            filesTreeWidth,
            Math.max(FILES_TREE_MIN_WIDTH, layout.right - FILES_PREVIEW_MIN_WIDTH),
          ),
        );
        const previewKind = preview ? projectFilePreviewKind(preview.path) : null;
        const previewEffectiveRoot = preview
          ? previewRoot(preview.path, preview.root ?? activeCwd, IS_WINDOWS)
          : activeCwd;
        const isBinaryPreview =
          previewKind !== null && previewKind !== "text" && previewKind !== "notebook";
        const openPreviewExternal = () => {
          if (!preview) return;
          void invoke("open_in_system", {
            path: preview.path,
            root: previewEffectiveRoot,
          }).catch((e) => toast(String(e), "error"));
        };
        const togglePreviewMore = (anchor: { x: number; y: number }) =>
          setPreviewMoreMenu((cur) => (cur ? null : anchor));
        const returnFromVersions = () => {
          if (preview && previewVersionsPath === preview.path) {
            setPreviewVersionsPath(null);
          }
          setFilesViewPref("preview");
        };
        return (
          <>
            {rightPaneInTitlebar && createPortal(rightTabBarNode, titlebarSlots.rightPane!)}
            <div
              ref={rightPaneRef}
              style={rightOpen ? { width: layout.right } : undefined}
              className={
                rightOpen
                  ? `${rightPaneInTitlebar ? "" : "-mt-px "}flex min-h-0 shrink-0 flex-col border-l border-hairline bg-strip/60`
                  : "hidden"
              }
            >
              {!rightPaneInTitlebar && rightTabBarNode}

              {/* 空态启动页（所有标签关完或首次空态打开右栏） */}
              {rightActive === "empty" && (
                <RightPaneLauncher
                  cwd={activeCwd}
                  cwdLabel={isScratchCwd(activeCwd) ? "随手聊" : basename(activeCwd) || activeCwd}
                  summary={rightPaneSummary}
                  touchedFiles={sessionTouchedFiles}
                  onOpenModule={(mod) => openRightModule(mod)}
                  onOpenFile={(absPath, name) =>
                    openPreview(absPath, name, previewRoot(absPath, activeCwd, IS_WINDOWS))
                  }
                  onOpenUrl={openPreviewUrl}
                />
              )}

              {/* 文件模块：预览居左紧贴聊天、文件树退居最右边缘并支持一键收起 */}
              <div
                className={
                  rightActive === "files" ? "flex min-h-0 flex-1 flex-col" : "hidden"
                }
              >
                {!promotedFileTabs && preview && previewList.length > 1 && (
                  <RightPaneSecondaryFileTabs
                    files={previewList}
                    activePath={preview.path}
                    dirty={previewDirty}
                    onSelect={selectPromotedFile}
                    onClose={(p) => void closePreviewItem(p)}
                    onPopOut={() => void popOutPreviewToWindow()}
                  />
                )}

                {previewMoreMenu && preview && (
                  <ContextMenu
                    x={previewMoreMenu.x}
                    y={previewMoreMenu.y}
                    alignRight
                    onClose={() => setPreviewMoreMenu(null)}
                    items={[
                      { label: "在新窗口打开", icon: AppWindow, onSelect: () => void popOutPreviewToWindow() },
                      ...(focusedId ? [{ label: "加入本次对话", icon: MessagesSquare, onSelect: () => attachFilesToActiveChat([preview.path]) }] : []),
                      {
                        label: "另存为…",
                        icon: Download,
                        onSelect: () => setPreviewSaveAsReq({
                          srcPath: preview.path,
                          suggestedName: basename(preview.path) || "copy.md",
                          defaultDir: pathWithinDialect(preview.path, activeCwd, IS_WINDOWS) ? (parentDir(preview.path) ?? activeCwd) : activeCwd,
                          textOverride: null,
                        }),
                      },
                      { label: rightExpanded ? "退出右栏铺满" : "右栏铺满", icon: rightExpanded ? Minimize2 : Maximize2, onSelect: toggleRightExpanded },
                      { label: previewVersionsPath === preview.path ? "返回文件预览" : "文件版本", icon: History, onSelect: () => void togglePreviewVersions() },
                      ...(/\.pdf$/i.test(preview.path) || previewNotePaired
                        ? [{ label: "沉浸阅读", icon: BookOpen, onSelect: () => void (/\.pdf$/i.test(preview.path) ? openReaderForPdf(preview.path) : openReaderForNote(preview.path)) }]
                        : []),
                      { separator: true },
                      {
                        label: "用系统默认应用打开",
                        icon: ExternalLink,
                        onSelect: openPreviewExternal,
                      },
                      {
                        label: revealFolderLabel(IS_MAC, IS_WINDOWS),
                        icon: FolderOpen,
                        onSelect: () =>
                          void invoke("reveal_in_folder", { path: preview.path }).catch((e) =>
                            toast(String(e), "error"),
                          ),
                      },
                      {
                        label: "复制路径",
                        icon: Copy,
                        onSelect: () =>
                          void navigator.clipboard
                            .writeText(preview.path)
                            .catch(() => toast("复制路径失败", "error")),
                      },
                    ]}
                  />
                )}

                <div
                  className={
                    filesSideBySide
                      ? "flex min-h-0 flex-1 flex-row"
                      : "flex min-h-0 flex-1 flex-col"
                  }
                >
                  {/* 左侧（紧贴聊天）：文件预览区 */}
                  <div
                    className={
                      filesSideBySide || filesView === "preview"
                        ? "flex min-h-0 min-w-0 flex-1 flex-col"
                        : "hidden"
                    }
                  >
                    {preview ? (
                      <EvidenceJumpContext.Provider value={evidence.open}><Suspense
                        fallback={
                          <div className="min-h-0 flex-1 px-4">
                            <LoadingRows />
                          </div>
                        }
                      >
                        {previewVersionsPath === preview.path ? (
                          <>
                            <RightPaneFileBar
                              path={preview.path}
                              root={previewEffectiveRoot}
                              dirty={previewDirty}
                              onBreadcrumbClick={returnFromVersions}
                              onOpenExternal={openPreviewExternal}
                              moreOpen={previewMoreMenu !== null}
                              onToggleMore={togglePreviewMore}
                              treeVisible={filesSideBySide}
                              onToggleTree={toggleFilesSplit}
                            />
                            <FileVersionsPanel
                              root={previewEffectiveRoot}
                              path={preview.path}
                              onClose={() => {
                                setPreviewVersionsPath(null);
                                setFilesViewPref("preview");
                              }}
                            />
                          </>
                        ) : (
                          <>
                            {isBinaryPreview && (
                              <RightPaneFileBar
                                path={preview.path}
                                root={previewEffectiveRoot}
                                dirty={previewDirty}
                                isImage={previewKind === "image"}
                                inlineAnnotating={Boolean(focusedId && focusedSurfaceMode === "chat")}
                                onEditImageInChat={
                                  focusedId && previewKind === "image"
                                    ? (mode) => editPreviewImageInChat(preview.path, "", mode)
                                    : undefined
                                }
                                extraActions={
                                  <>
                                    {focusedId && isVisualCheckableKind(previewKind) && (
                                      <button
                                        type="button"
                                        disabled={visualCheckingPath !== null}
                                        onClick={() => void runDocVisualCheck(preview.path, previewEffectiveRoot)}
                                        title="将文档前 8 页渲染为高清图片并交给当前 AI 逐页排查排版、公式、表格与遮挡问题"
                                        className="inline-flex h-6 shrink-0 items-center gap-1 rounded px-2 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
                                      >
                                        <Eye size={13} strokeWidth={1.8} />
                                        {visualCheckingPath === preview.path ? "渲染中…" : "视觉自检"}
                                      </button>
                                    )}
                                    {focusedId && isDataPeekPath(preview.path) && (
                                      <button
                                        type="button"
                                        disabled={dataPeekingPath !== null}
                                        onClick={() => void runDataPeek(preview.path, previewEffectiveRoot)}
                                        title="流式只读探查行列数、字段类型、缺失率、数值分布与样例行并发给当前 AI（不改动原文件）"
                                        className="inline-flex h-6 shrink-0 items-center gap-1 rounded px-2 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
                                      >
                                        <Search size={13} strokeWidth={1.8} />
                                        {dataPeekingPath === preview.path ? "探查中…" : "只读探查"}
                                      </button>
                                    )}
                                    <FileVersionsButton
                                      root={previewEffectiveRoot}
                                      path={preview.path}
                                      refreshKey={String(refreshKey)}
                                      variant="toolbar"
                                      onOpen={togglePreviewVersions}
                                    />
                                  </>
                                }
                                onOpenExternal={openPreviewExternal}
                                moreOpen={previewMoreMenu !== null}
                                onToggleMore={togglePreviewMore}
                                treeVisible={filesSideBySide}
                                onToggleTree={toggleFilesSplit}
                              />
                            )}
                            {((visualCheckErr && visualCheckErr.path === preview.path) ||
                              (dataPeekErr && dataPeekErr.path === preview.path)) && (() => {
                              const activeErr =
                                visualCheckErr && visualCheckErr.path === preview.path
                                  ? {
                                      message: visualCheckErr.message,
                                      showDiag: isMissingDepVisualError(visualCheckErr.message),
                                      clear: () => setVisualCheckErr(null),
                                    }
                                  : {
                                      message: dataPeekErr!.message,
                                      showDiag: isMissingDepDataPeekError(dataPeekErr!.message),
                                      clear: () => setDataPeekErr(null),
                                    };
                              return (
                                <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-hairline bg-strip px-3 py-1.5 text-xs text-l2">
                                  <span className="min-w-0 flex-1 break-words">{activeErr.message}</span>
                                  <div className="flex shrink-0 items-center gap-1.5">
                                    {activeErr.showDiag && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          useAppStore.getState().setSettingsSectionReq("diag");
                                          setPage("settings");
                                        }}
                                        className="rounded border border-field bg-strip px-2 py-0.5 text-xs font-medium text-l1 transition-colors hover:bg-hover"
                                      >
                                        去依赖体检
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={activeErr.clear}
                                      aria-label="关闭提示"
                                      className="flex h-5 w-5 items-center justify-center rounded text-l3 transition-colors hover:bg-hover hover:text-l1"
                                    >
                                      <X size={12} strokeWidth={1.8} />
                                    </button>
                                  </div>
                                </div>
                              );
                            })()}
                            {previewKind === "pdf" ? (
                              <><EvidenceReturnBar from={evidence.from} check={evidence.check} onBack={evidence.back} />
                              <PdfContinuousView
                                path={preview.path}
                                jumpReq={evidence.jumpReq}
                                onQuoteChecker={evidence.onQuoteChecker}
                                cwdHint={previewEffectiveRoot}
                                maxFitMultiplier={1.5}
                                onAskAi={askAiFromPdf}
                                onAskAside={focusedId && focusedSurfaceMode === "chat" ? (txt, pg, fn, fp) => void seedSideChatFromPdf(focusedId, txt, pg, fn, fp) : undefined}
                                chatAnnotationScope={focusedId && focusedSurfaceMode === "chat" ? focusedId : null}
                                onCaptureAgent={focusedId ? capturePdfImageToChat : undefined}
                                onOrganize={organizePdfExcerpt}
                                onOpenReader={() => void openReaderForPdf(preview.path)}
                              /></>
                            ) : previewKind === "docx" ? (
                              <DocxPreview
                                path={preview.path}
                                cwdHint={previewEffectiveRoot}
                                onEditImageInChat={focusedId ? editPreviewImageInChat : undefined}
                              />
                            ) : previewKind === "slides" ? (
                              <SlidesPreview
                                path={preview.path}
                                cwdHint={previewEffectiveRoot}
                              />
                            ) : previewKind === "xlsx" ? (
                              <XlsxPreview
                                path={preview.path}
                                cwdHint={previewEffectiveRoot}
                                compact
                              />
                            ) : previewKind === "legacy-doc" ? (
                              <UnsupportedPreview
                                path={preview.path}
                                cwdHint={previewEffectiveRoot}
                                convertible
                                hint="旧版 Office 或 OpenDocument 文档：用 Word / PowerPoint 另存为 .docx / .pptx 后可以在这里预览。"
                              />
                            ) : previewKind === "image" ? (
                              <ImagePreview
                                path={preview.path}
                                cwdHint={previewEffectiveRoot}
                                hideName
                                hideToolbar
                                chatAnnotationScope={focusedId && focusedSurfaceMode === "chat" ? focusedId : null}
                                onEditInChat={focusedId ? (mode) => editPreviewImageInChat(preview.path, "", mode) : undefined}
                              />
                            ) : (
                              <FilePreviewEditor
                                path={preview.path}
                                root={previewEffectiveRoot}
                                hideFileName
                                headerTall
                                folderTick={fsChangeTick}
                                leading={
                                  <PreviewBreadcrumbPill
                                    path={preview.path}
                                    root={previewEffectiveRoot}
                                    dirty={previewDirty}
                                  />
                                }
                                trailing={
                                  <>
                                    {focusedId && isDataPeekPath(preview.path) && (
                                      <button
                                        type="button"
                                        disabled={dataPeekingPath !== null}
                                        onClick={() => void runDataPeek(preview.path, previewEffectiveRoot)}
                                        title="流式只读探查行列数、字段类型、缺失率、数值分布与样例行并发给当前 AI（不改动原文件）"
                                        className="inline-flex h-6 items-center gap-1 rounded px-2 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
                                      >
                                        <Search size={13} strokeWidth={1.8} />
                                        {dataPeekingPath === preview.path ? "探查中…" : "只读探查"}
                                      </button>
                                    )}
                                    <FileVersionsButton
                                      root={previewEffectiveRoot}
                                      path={preview.path}
                                      refreshKey={String(refreshKey)}
                                      variant="toolbar"
                                      onOpen={togglePreviewVersions}
                                    />
                                    <PreviewTrailingControls
                                      onOpenExternal={openPreviewExternal}
                                      moreOpen={previewMoreMenu !== null}
                                      onToggleMore={togglePreviewMore}
                                      treeVisible={filesSideBySide}
                                      onToggleTree={toggleFilesSplit}
                                    />
                                  </>
                                }
                                revealLine={
                                  previewReveal && previewReveal.path === preview.path
                                    ? previewReveal.line
                                    : null
                                }
                                revealNonce={
                                  previewReveal && previewReveal.path === preview.path
                                    ? previewReveal.nonce
                                    : undefined
                                }
                                onOpenFile={(absPath) =>
                                  openPreview(
                                    absPath,
                                    basename(absPath),
                                    previewRoot(absPath, previewEffectiveRoot, IS_WINDOWS),
                                  )
                                }
                                onDirtyChange={setPreviewDirty}
                                onDiscuss={discussMdExcerpt}
                                onParagraphReview={reviewPathInProject ? seedParagraphReview : undefined}
                                chatAnnotationScope={focusedId && focusedSurfaceMode === "chat" ? focusedId : null}
                                onEditImageInChat={focusedId ? editPreviewImageInChat : undefined}
                                onOpenReader={
                                  /\.(md|markdown)$/i.test(preview.path)
                                    ? () => void openReaderForNote(preview.path)
                                    : undefined
                                }
                              />
                            )}
                          </>
                        )}
                      </Suspense></EvidenceJumpContext.Provider>
                    ) : null}
                  </div>

                  {/* 最右侧（窗口外缘）：文件树（预览并排时使用单行 h-9 搜索头与左侧动作条齐平） */}
                  <div
                    style={filesSideBySide ? { width: effectiveFilesTreeWidth } : undefined}
                    className={
                      filesSideBySide
                        ? "relative flex min-h-0 shrink-0 flex-col border-l border-hairline"
                        : filesView === "tree"
                          ? "flex min-h-0 flex-1 flex-col"
                          : "hidden"
                    }
                  >
                    {filesSideBySide && (
                      <div
                        role="separator"
                        aria-orientation="vertical"
                        aria-label="调整文件树宽度"
                        title="拖动调整文件树宽度"
                        onPointerDown={startFilesTreeResize}
                        className="group absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize"
                      >
                        <span className="absolute inset-y-0 left-[3px] w-0.5 bg-transparent transition-colors group-hover:bg-field" />
                      </div>
                    )}
                    <FileTree
                      cwd={activeCwd}
                      showHidden={showHidden}
                      onShowHidden={setShowHidden}
                      refreshKey={refreshKey}
                      activePath={preview?.path ?? null}
                      watchActive={visible}
                      compactHeader={filesSideBySide}
                      onRefresh={() => setRefreshKey((k) => k + 1)}
                      onOpenFile={openPreview}
                      onOpenTerminal={openTerminalAt}
                      onFsEvent={bumpFsChangeTick}
                      onRootChange={closePreviewForRootChange}
                      onRootNavigated={setTreeRoot}
                      onPathMutated={handleTreePathMutated}
                      onAttachToChat={focusedId ? attachFilesToActiveChat : null}
                      saveAsRequest={previewSaveAsReq}
                      onClearSaveAsRequest={() => setPreviewSaveAsReq(null)}
                      onRecoverDirectory={() => tabActionsRef.current.get(focusedId)?.chooseCwd()}
                      onOpenReader={(path) =>
                        void (/\.pdf$/i.test(path) ? openReaderForPdf(path) : openReaderForNote(path))
                      }
                      actions={
                        <>
                          <button
                            type="button"
                            onClick={() => setShowHidden((v) => !v)}
                            title={showHidden ? "隐藏系统与缓存目录" : "显示隐藏文件与缓存目录（. / __pycache__ / node_modules）"}
                            aria-label={showHidden ? "不显示隐藏文件" : "显示隐藏文件"}
                            aria-pressed={showHidden}
                            className={`flex h-7 w-7 items-center justify-center rounded-md transition-colors hover:bg-hover ${
                              showHidden ? "bg-seg-sel text-l1" : "text-l3 hover:text-l1"
                            }`}
                          >
                            {showHidden ? <EyeOff size={14} strokeWidth={1.8} /> : <Eye size={14} strokeWidth={1.8} />}
                          </button>
                          <button
                            type="button"
                            onClick={() => setRefreshKey((k) => k + 1)}
                            title="刷新文件树"
                            aria-label="刷新文件树"
                            className={iconActionClass}
                          >
                            <RefreshCw size={14} strokeWidth={1.8} />
                          </button>
                        </>
                      }
                    />
                  </div>
                </div>
              </div>

        {/* 改动模块（唯一常驻保活实例：支持行级批注回流主对话 + 非 Git 目录本轮修改兜底） */}
        <div
          className={
            rightActive === "git" ? "flex min-h-0 flex-1 flex-col" : "hidden"
          }
        >
          <GitPanel
            cwd={gitPanelCwd}
            visible={visible}
            panelOpen={rightOpen && rightActive === "git"}
            activeWork={anyTabRunning}
            refreshKey={fsChangeTick}
            onTotals={reportGitTotals}
            onOpenFile={(absPath) =>
              openPreview(absPath, basename(absPath), previewRoot(absPath, gitPanelCwd, IS_WINDOWS))
            }
            onInsertToChat={
              focusedId
                ? (text) => conversationInsert(focusedId, text, { send: false })
                : undefined
            }
            recentTouchedFiles={sessionTouchedFiles}
            onOpenPr={gitPanelOpenPr}
            worktreeMerge={gitWorktreeMerge}
            onWorktreeRemoved={(wtPath, repoPath) => {
              setGitCwdOverview(null);
              for (const pid of visiblePaneIds) {
                const pCwd = statuses[pid]?.cwd ?? tabs.find((x) => x.id === pid)?.initialCwd;
                if (pCwd && pathWithin(pCwd, wtPath)) {
                  if (collabDesk.memberPaneIds.includes(pid)) collabDesk.removeMember(pid);
                  setTabs((prev) => prev.map((x) => (x.id === pid ? { ...x, initialCwd: repoPath } : x)));
                }
              }
              bumpFsChangeTick();
            }}
            onOpenReview={(path, runId) => {
              setReviewAction(null);
              setReviewReturn(null);
              setReviewPath(path);
              setReviewRunId(runId ?? null);
            }}
          />
        </div>

        {/* 辅助终端右栏停靠插槽（通过 portal 与底抽屉共享同一个存活的 RightPaneTerminal） */}
        <div
          ref={setAuxTermRightSlot}
          className={
            rightActive === "terminal" && rightPane.terminalDock === "right"
              ? "flex min-h-0 flex-1 flex-col"
              : "hidden"
          }
        />

        {/* 本地预览模块（保活：打开后切回改动/文件再切回不重刷 iframe） */}
        {rightPane.tabs.includes("preview") && (
          <div
            className={
              rightActive === "preview" ? "flex min-h-0 flex-1 flex-col" : "hidden"
            }
          >
            <RightPanePreview
              cwd={activeCwd}
              visible={visible && rightOpen && rightActive === "preview"}
              ports={sortedBgPorts}
              initialUrl={pendingPreviewUrl}
              hasBrowserMcp={hasBrowserMcp}
              onConsumeInitialUrl={() => setPendingPreviewUrl(null)}
              onSendToChat={(text) => {
                if (focusedId) conversationInsert(focusedId, text, { send: false });
              }}
              onOpenBrowserMcpSetup={openBrowserMcpSetup}
            />
          </div>
        )}

        {/* 侧边对话模块（嵌入统一右栏，彻底消除右侧双栏打架；按标签各自保活） */}
        <div
          className={
            rightActive === "aside" ? "flex min-h-0 flex-1 flex-col" : "hidden"
          }
        >
          {tabs.map((t) => {
            const showHost =
              t.id === focusedId &&
              (surfaceModeByTab[t.id] ?? defaultSurface) === "chat" &&
              !splitActive &&
              !(reader && readerTabId === t.id);
            return (
              <div
                key={`aside-host-${t.id}`}
                ref={chatAsideSlotRefFor(t.id)}
                className={showHost ? "flex min-h-0 flex-1 flex-col" : "hidden"}
              />
            );
          })}
          {(focusedSurfaceMode !== "chat" || splitActive) && (
            <div className="m-auto flex max-w-[18rem] flex-col items-center gap-2.5 px-4 text-center">
              <MessagesSquare size={22} strokeWidth={1.6} className="text-l4" aria-hidden="true" />
              <p className="text-xs leading-relaxed text-l3">
                {splitActive
                  ? "分屏模式下侧边对话在对应聊天窗格内叠加显示，按 /btw 即可唤起。"
                  : "侧边对话依附当前聊天记录只读追问，切换到聊天模式即可使用。"}
              </p>
              {focusedSurfaceMode !== "chat" && (
                <button
                  type="button"
                  onClick={() => openTabInChatMode(focusedId)}
                  className="h-7 rounded-md border border-field bg-canvas px-3 text-xs font-medium text-l1 transition-colors hover:bg-hover"
                >
                  改用聊天模式打开
                </button>
              )}
            </div>
          )}
        </div>

        {/* 临时「对照」模块（嵌入统一右栏，按标签保活，并排查看与自由复制选定轮次） */}
        <div className={rightActive === "compare" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
          {tabs.map((t) => {
            const showHost =
              t.id === focusedId &&
              (surfaceModeByTab[t.id] ?? defaultSurface) === "chat" &&
              !splitActive &&
              !(reader && readerTabId === t.id);
            return (
              <div
                key={`compare-host-${t.id}`}
                ref={chatCompareSlotRefFor(t.id)}
                className={showHost ? "flex min-h-0 flex-1 flex-col" : "hidden"}
              />
            );
          })}
          {(focusedSurfaceMode !== "chat" || splitActive) && (
            <div className="m-auto flex max-w-[18rem] flex-col items-center gap-2.5 px-4 text-center">
              <Columns2 size={22} strokeWidth={1.6} className="text-l4" aria-hidden="true" />
              <p className="text-xs leading-relaxed text-l3">
                {splitActive
                  ? "退出分屏后可在右侧并排打开任意几轮问答做对照。"
                  : "问答对照依附当前聊天记录，切换到聊天模式即可使用。"}
              </p>
              {focusedSurfaceMode !== "chat" && (
                <button
                  type="button"
                  onClick={() => openTabInChatMode(focusedId)}
                  className="h-7 rounded-md border border-field bg-canvas px-3 text-xs font-medium text-l1 transition-colors hover:bg-hover"
                >
                  改用聊天模式打开
                </button>
              )}
            </div>
          )}
        </div>

        {/* 统一工作概览模块（由 `+ → 概览` 或轻侧栏「完整全貌 ›」进入） */}
        <div hidden={rightActive !== "overview"} className={rightActive === "overview" ? "flex min-h-0 flex-1 flex-col" : undefined}>
          <RightPaneOverviewPane
            projectRoot={resolvedProjectRoot} active={rightOpen && rightActive === "overview" && visible} summary={rightPaneSummary}
            git={{ cwd: gitPanelCwd, isScratch: isScratchCwd(gitPanelCwd), summary: gitTotals, agentBusy: Boolean(focusedId && (statuses[focusedId]?.attention === "working" || statuses[focusedId]?.attention === "confirm" || sessionByTab[focusedId]?.pendingReply)), onRefreshGit: bumpFsChangeTick, onOpenReview: (p) => { setReviewAction(null); setReviewReturn(null); setReviewPath(p); setReviewRunId(null); }, onOpenPr: gitPanelOpenPr }}
            work={{ subagents: sessionWork.subagents, backgroundTasks: sessionWork.backgroundTasks, runs: bgRuns, ports: sortedBgPorts, onOpenTasks: openTasksPanel }}
            schedules={resolvedProjectRoot ? { items: projectSchedules.schedules } : null} touchedFiles={sessionTouchedFiles}
            onOpenFile={(absPath, name) => openPreview(absPath, name, previewRoot(absPath, activeCwd, IS_WINDOWS))}
            onRunScript={(name, command) => runProjectScript(name, command, gitPanelCwd)} onSelectModule={openRightModule}
            onOpenProjectFile={({ path: absPath, root, line, fromOverview }) => { if (fromOverview) fileOpenedFromOverviewRef.current = true; openPreview(absPath, basename(absPath), previewRoot(absPath, root, IS_WINDOWS), undefined, line); }}
            onOpenResearchChecklist={() => openRightModule("research")} onOpenSchedules={() => openRightModule("schedules")}
          />
        </div>

        {/* 项目定时任务详情模块（直接侧边启停、运行、新建与管理文献雷达） */}
        <div hidden={rightActive !== "schedules"} className={rightActive === "schedules" ? "flex min-h-0 flex-1 flex-col" : undefined}>
          <RightPaneSchedules projectRoot={resolvedProjectRoot} active={rightOpen && rightActive === "schedules" && visible} />
        </div>

        {/* 科研唯一签字台与任务清单模块（M1b） */}
        <div hidden={rightActive !== "research"} className={rightActive === "research" ? "flex min-h-0 flex-1 flex-col" : undefined}>
          {!resolvedProjectRoot ? <SignoffNoProject /> : <RightPaneResearchSignoff
            key={pathKey(resolvedProjectRoot, IS_WINDOWS)}
            projectRoot={resolvedProjectRoot}
            active={rightActive === "research" && visible}
            activeCwd={activeCwd}
            checkpoints={focusedSessionLink?.checkpoints}
            asideCarryNotes={asideSignoffNotes}
            onClearAsideCarryNote={(idx) => setAsideSignoffNotes((prev) => prev.filter((_, i) => i !== idx))}
            onInsertReworkToChat={focusedId ? (text) => conversationInsert(focusedId, text, { send: false }) : undefined}
            onPrefillPrompt={(text) => prefillToTab(focusedId, text)} onOpenDesk={() => setDeskLauncherOpen(true)}
            onOpenWideReview={(path) => { setReviewAction(null); setReviewReturn(null); setReviewPath(path); setReviewRunId(null); }}
          />}
        </div>

        {/* 后台任务与本地端口模块 */}
        {rightActive === "tasks" && (
          <RightPaneTasks
            subagents={sessionWork.subagents}
            sessionTasks={sessionWork.backgroundTasks}
            tabId={focusedId}
            session={focusedAgentId && focusedSessionLink?.file ? { agent: focusedAgentId, file: focusedSessionLink.file } : null}
            runs={bgRuns}
            ports={sortedBgPorts}
            runsState={bgRunsState}
            portsState={bgPortsState}
            loading={bgTasksLoading}
            error={bgTasksError}
            focusRequest={tasksFocus}
            cwd={resolvedProjectRoot} recoveryRun={focusedRecoveryRun}
            onPrefillPrompt={(text) => prefillToTab(focusedId, text)} onOpenSignoff={() => openRightModule("research")}
            onRefresh={() => void refreshBackgroundTasks({ showSpinner: true })}
            onOpenPreviewUrl={openPreviewUrl}
          />
        )}

        {/* 右栏底部自动隐藏的后台状态条：仅在有活跃子 Agent / 后台任务 / 后台 Run / 本地端口且未停在「后台任务」页签时出现 */}
        {rightActive !== "tasks" &&
          (activeSubagentCount > 0 ||
            activeSessionBgTaskCount > 0 ||
            bgRuns.length > 0 ||
            sortedBgPorts.length > 0) && (
            <button
              type="button"
              onClick={() => openTasksPanel({ filter: "all" })}
              title="打开子 Agent、后台任务与本地端口面板"
              className="flex h-7 shrink-0 items-center gap-2 border-t border-hairline bg-strip px-2.5 text-left text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
            >
              <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-ok-text" aria-hidden="true" />
              <Activity size={12} strokeWidth={1.8} className="shrink-0 text-l4" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate tabular-nums">
                {[
                  activeSubagentCount > 0 ? `${activeSubagentCount} 个子 Agent 进行中` : "",
                  activeSessionBgTaskCount > 0 ? `${activeSessionBgTaskCount} 个后台命令` : "",
                  bgRuns.length > 0 ? `${bgRuns.length} 个后台运行` : "",
                  sortedBgPorts.length > 0 ? `${sortedBgPorts.length} 个本地端口` : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
              <span className="shrink-0 text-l4">查看</span>
            </button>
          )}
            </div>
            <OverviewInspectorDrawer
              open={!rightOpen && overviewDrawerOpen} projectRoot={resolvedProjectRoot}
              cwdLabel={isScratchCwd(activeCwd) ? "随手聊" : basename(activeCwd) || activeCwd} summary={rightPaneSummary}
              git={{ cwd: gitPanelCwd, isScratch: isScratchCwd(gitPanelCwd), summary: gitTotals, agentBusy: Boolean(focusedId && (statuses[focusedId]?.attention === "working" || statuses[focusedId]?.attention === "confirm" || sessionByTab[focusedId]?.pendingReply)), onRefreshGit: bumpFsChangeTick, onOpenReview: (p) => { setReviewAction(null); setReviewReturn(null); setReviewPath(p); setReviewRunId(null); }, onOpenPr: gitPanelOpenPr }}
              work={{ subagents: sessionWork.subagents, backgroundTasks: sessionWork.backgroundTasks, runs: bgRuns, ports: sortedBgPorts, onOpenTasks: openTasksPanel }}
              schedules={resolvedProjectRoot ? { items: projectSchedules.schedules } : null} touchedFiles={sessionTouchedFiles}
              onOpenFile={(absPath, name) => openPreview(absPath, name, previewRoot(absPath, activeCwd, IS_WINDOWS))}
              onRunScript={(name, command) => runProjectScript(name, command, gitPanelCwd)}
              onSelectModule={openRightModule} onCloseDrawer={() => setOverviewDrawerOpen(false)}
            />
          </>
        );
      })()}

      {/* 辅助终端单一保活实例：始终 portal 在同一持久节点内，切右栏/底部停靠仅搬运 DOM 节点，绝不卸载杀掉正在跑的 Shell */}
      {auxTermHost &&
        (auxTermBottomSlot || auxTermRightSlot) &&
        createPortal(
          <RightPaneTerminal
            cwd={activeCwd}
            visible={
              visible &&
              (rightPane.terminalDock === "bottom"
                ? bottomTerminalOpen
                : rightOpen && rightActive === "terminal")
            }
            dock={rightPane.terminalDock}
            runRequest={auxRunRequest}
            onToggleDock={toggleTerminalDock}
            onCloseBottom={() => setBottomTerminalOpen(false)}
            onSendToChat={(text) => {
              if (focusedId) conversationInsert(focusedId, text, { send: false });
            }}
            onAskAside={
              focusedId && focusedSurfaceMode === "chat" && !splitActive
                ? (text) => askSideChat(focusedId, text)
                : undefined
            }
          />,
          auxTermHost,
        )}

      {reviewPath && (
        <WorkspaceReviewView
          worktreePath={reviewPath}
          runId={reviewRunId}
          reviewLocked={reviewLocked}
          initialAction={reviewAction}
          initialActionKey={reviewRequestId}
          onClose={() => {
            const back = reviewReturnRef.current;
            setReviewPath(null);
            setReviewRunId(null);
            setReviewAction(null);
            setReviewRequestId(null);
            setReviewReturn(null);
            setReviewLocked(false);
            const s = useAppStore.getState();
            // 「回给 Agent」「看复现日志」先交终端请求再关评审：人要看的就是这页的终端，不回跳
            if (!back || s.pendingTerminal) return;
            if (back.target) {
              s.setSelectProjectReq(back.target.projectRoot);
              s.setProjectSurfaceReq(back.target.surface);
              s.setPage("workspaces");
            } else if (
              back.fromPage &&
              back.fromPage !== "terminal" &&
              back.fromPage !== s.page
            ) {
              s.setPage(back.fromPage);
            }
          }}
        />
      )}

      {/* 沉浸式阅读区（z-40 页面模态档）：底下终端/PTY/右栏全程保持挂载，只是被盖住；
          右栏 xterm 由上面的 useLayoutEffect 把阅读会话标签的宿主节点搬进 termSlot */}
      {reader && (
        <Suspense fallback={null}>
          <ReaderOverlay
            // 抽查核对档与平时阅读各有一套栏宽记忆，换档要重挂才按各自的读
            key={reader.spotCheck ? "spot" : "read"}
            pdfPath={reader.pdfPath}
            projectRoot={reader.projectRoot}
            notePath={reader.notePath ?? null}
            hasAgentTab={readerTabId !== null}
            agentTabId={readerTabId}
            agentResumed={readerKey !== null && readerResumedKey === readerKey}
            agentStatus={readerTabId ? (statuses[readerTabId] ?? null) : null}
            agentSession={
              readerTabId ? (sessionByTab[readerTabId] ?? null) : null
            }
            needsProfile={readerNeedsProfile}
            onInject={injectToReader}
            onRestartAgent={restartReaderAgent}
            onGoProfiles={() => setPage("profiles")}
            onClose={closeReader}
            onNotePathChange={(p) => {
              readerNotePathRef.current = p;
            }}
            termSlot={bindReaderTermSlot}
            statusBarSlot={bindReaderStatusSlot}
            agentSurface={readerSurface}
            agentPeek={Boolean(readerTabId && peekByTab[readerTabId])}
            onAgentSurface={setReaderSurface}
            spotCheck={reader.spotCheck ?? null}
            onSpotSend={sendSpotCheck}
            onSpotAllClear={clearSpotCheck}
            onAskAside={readerTabId ? (txt, pg, fn, fp) => void seedSideChatFromPdf(readerTabId, txt, pg, fn, fp) : undefined}
          />
        </Suspense>
      )}

      {/* 顶栏 ⋯ 菜单「在客户端打开 / 在外部终端继续 / 重命名对话」复用弹窗 */}
      {clientOpen.dialog}
      <ExternalTerminalDialog
        target={externalDialogTarget}
        onClose={() => setExternalDialogTarget(null)}
      />
      <Modal
        open={renameModal !== null}
        title="重命名对话"
        size="sm"
        onClose={() => {
          if (!renameModal?.saving) setRenameModal(null);
        }}
        footer={
          <>
            <button
              type="button"
              disabled={renameModal?.saving}
              onClick={() => setRenameModal(null)}
              className={ghostActionClass}
            >
              取消
            </button>
            <button
              type="button"
              disabled={renameModal?.saving}
              onClick={() => void submitRenameChat()}
              className={primaryActionClass}
            >
              {renameModal?.saving ? "保存中…" : "保存"}
            </button>
          </>
        }
      >
        <div className="space-y-2 py-1">
          <input
            autoFocus
            value={renameModal?.value ?? ""}
            disabled={renameModal?.saving}
            onChange={(e) =>
              setRenameModal((cur) => (cur ? { ...cur, value: e.target.value } : null))
            }
            onCompositionStart={renameImeRef.current.onCompositionStart}
            onCompositionEnd={renameImeRef.current.onCompositionEnd}
            onKeyDown={(e) => {
              if (renameImeRef.current.blocksKey(e)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                void submitRenameChat();
              }
            }}
            placeholder="留空则恢复默认标题"
            aria-label="对话标题"
            className={`${fieldClass} h-9 w-full`}
          />
          <p className="text-micro text-l4">
            修改只保存在本地索引，不会改写 CLI 原始会话文件。
          </p>
        </div>
      </Modal>
      {collabDesk.launcherNode}
    </div>
  );
}
