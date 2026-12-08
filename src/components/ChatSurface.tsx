import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowDown, Folder, GitBranch, MessageSquarePlus, X } from "lucide-react";
import type { GitSummary } from "./GitPanel";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import ConversationView, { PlanCard } from "./ConversationView";
import { formatReviewAnnotations, splitPlanSections, type ReviewAnnotation } from "../inline-review";
import { createImeLock } from "../ime-guard";
import { memoWithLatestFunctions } from "../stable-props";
import ChatSearch from "./ChatSearch";
import ChatOutlineButton from "./ChatOutlineButton";
import {
  CHAT_OUTLINE_MIN_TURNS,
  extractChatOutline,
  pickVisibleOutlineMessageIndex,
  type OutlineMessageProbe,
} from "../chat-outline";
import { locateChatQuote, messageIdentity } from "../chat-navigation";
import { ChatImageCaptionContext, ChatImageEditContext, ChatStepStartContext } from "./ChatMarkdown";
import { ChatCardReplyContext } from "./ChatCards";
import { useChatImageGen } from "./ChatImageGen";
import { useChatAside } from "./ChatAsideCard";
import type { AsidePaneSummary, AsidePromotePayload } from "../chat-aside";
import {
  extractLastUserPrompt,
  formatLocalClock,
  formatResumeCountdown,
  parseResetTimestampFromError,
  planResetAtForAgent,
  previewPromptSnippet,
} from "../quota-resume";
import { splitImageGenDirective } from "../chat-image-gen";
import { goStartDiscussedStep } from "../discuss-step-start";
import { relayChipText, type RelayTarget } from "../chat-relay";
import ChatComposer, { useFlashOnSeq, type ComposerNotice, type ComposerSeed } from "./ChatComposer";
import { coldCacheAt, coldCacheHint, idleLabel, lastMessageAt } from "../prompt-cache";
import { cacheComboSurface, cachedComboSurface } from "../runtime-model-effort";
import ContextRing, { contextFmtTokens } from "./ContextRing";
import {
  breakdownRequest,
  contextUsageSupported,
  estimateLocalBreakdown,
} from "../context-breakdown";
import { splitDocPaths, splitImagePaths } from "../chat-image";
import ChatEmptyStart from "./ChatEmptyStart";
import NewChatOverviewCard from "./NewChatOverviewCard";
import { effortDepth, effortTone } from "../effort-depth";
import MesaThinkingDots from "./MesaThinkingDots";
import { firstCompleteTurnIndex } from "../conversation-tools";
import { useAutoLoadOlder, wasPrepended } from "../auto-load-older";
import { useReadingAnchor } from "../reading-anchor";
import { chatGreeting, resolveChatCwd, starterContextFor } from "../chat-empty-start";
import { useAppStore } from "../store";
import { inSessionPermissionSwitch, PERMISSION_CYCLE_ONLY } from "../switch-strategy";
import { isLightTheme } from "../themes";
import { MesaMark, MesaStatusLead } from "./MesaMark";
import { LiveScreenPreview, StreamingMarkdown } from "./ChatLivePreview";
import ChatModelMenu from "./ChatModelMenu";
import type { NativeModeToggle } from "./ChatBetaBadge";
import ChatQuotaRing from "./ChatQuotaRing";
import { useComposerMeterPreview } from "./ComposerAura";
import ChatPermissionBadge, { confirmPermissionChoice, effectivePermissionTier } from "./ChatPermissionBadge";
import ChatProjectPicker, { type DirPick } from "./ChatProjectPicker";
import ChatBranchPicker from "./ChatBranchPicker";
import { nextPermissionTier, rememberChatPermission } from "../chat-permission";
import { readCombos, recordCombo, type LaunchCombo } from "../launch-combos";
import type {
  ConnIssueState,
  QuotaLimitHint,
  LaunchPickState,
  NativePermissionMode,
  RelayPickState,
  TabStatus,
} from "../pages/TerminalPage";
import type { MenuAnswer, TuiMenu } from "../tui-menu";
import type { PermissionTierId } from "../chat-permission";
import { dropAskedEchoOffset, liveReplySupported, sameAsEarlierReply, unsyncedTailOffset, type LiveStyledLine } from "../live-reply";
import { unsyncedMarkdownTail } from "../live-markdown";
import { CUT_OFF_CONTINUE_TEXT } from "../terminal-tab-persistence";
import { useRevealedText } from "../text-reveal";
import { lastContextSnapshot, lastContextTokens, userTextHistory, type MesaCommand } from "../composer-assist";
import { AGENTS, type ProjectDto } from "../types";
import type {
  ChatMessageDto,
  DetectResult,
  McpServerDto,
  SessionSyncState,
  SkillDto,
} from "../types";
import { IS_MAC, IS_WINDOWS } from "../hotkeys";
import { draftKeyFor } from "../composer-drafts";
import { abbrevHome, pathWithin, samePath } from "../path-utils";
import { dropHitsRect } from "../terminal-input";
import {
  approvalExtraHint,
  chatHeaderStatus,
  chatMessageKey,
  CHAT_NO_SESSION_TEXT,
  composerShowsInterrupt,
  settleHoldMs,
  slashHandoff,
} from "../chat-handoff";
import {
  chatStatus,
  chatStatusParts,
  settleStatus,
  type ShownStatus,
} from "../chat-status";
import { confirmChoices } from "../chat-reply";
import ChatDecisionCard, { decisionShowsNumbers, type ChatDecision } from "./ChatDecisionCard";
import { useCliNewer } from "../cli-verified";
import { connIssueDecision, grokLoginDecision, replyEndsWithQuestion } from "../chat-decision";
import { cwdChipLabel } from "../terminal-welcome";
import { escInterruptSafe } from "../agent-caps";
import { midTurnSpec, queueSendHint, queuedNote, runningPlaceholder, stopTitle } from "../mid-turn-send";
import type { TrustPrompt } from "../trust-prompt";
import {
  launchFailureHint,
  type FirstRunNote,
  type LaunchBlock,
  type LaunchFailure,
  type SpecialScreen,
  type WaitKey,
  type WaitScreen,
} from "../terminal-wait";
import type { AskAction } from "../tui-ask";
import { applyNativeAsk, initialNativeAsk, nativeAskForm, parseNativeQuestions, type NativeAskState } from "../native-ask";
import { classifierBillingNotice, classifierNoticeText, setClassifierNoticeAutoSkip } from "../cli-notices";
import { isPlanMenu, latestPlanText, planCardChoices, planChoice, planFeedbackText, planMenuTitle } from "../plan-approval";
import {
  channelContextUsage,
  channelDeliversLiveText,
  channelInfersApproval,
  channelLivePlan,
  channelSourceNote,
  channelOutcome,
  channelTurnOpen,
  interruptRoute,
  isQuestionApproval,
  approvalChoices,
  approvalChoiceTitle,
  approvalPreview,
  shortNotice,
  approvalReceipt,
  approvalTitle,
  menuOutgrowsChannel,
  nativeInlinePermissionSpec,
  nativeRuntimeKind,
  quietScreenMayBeWaiting,
  type ChannelReplyDecision,
  type ChatChannelSnapshot,
} from "../chat-channel";
import { supportsMesaQueue, supportsMesaQueueSteer, type AcpQueueState } from "../acp-queue";
import AcpQueuedBubbles, { type AcpQueueActions } from "./AcpQueuedBubbles";
import LiveTurnTimeline from "./LiveTurnTimeline";
import CheckpointRewindDialog from "./CheckpointRewindDialog";
import {
  formatRestoreSummary,
  type CheckpointEntry,
  type CheckpointPreview,
  type CheckpointRestoreResult,
} from "../turn-checkpoints";
import { persistedCurrentTurnCallIds } from "../live-turn";
import { nativeRuntime, nativeStopViaChannel } from "../chat-fidelity";
import { approvalRisk } from "../approval-risk";

/**
 * 对话区不陪 ChatSurface 重画（2026-11-25 打点）：实时预览逐帧放字、生成计时每秒一跳，ChatSurface 一直在重画，
 * 原先整段对话（连带每条 Markdown）跟着逐帧重画；props 没变就跳过。queuedNote 里嵌着 action.onClick
 */
const StableConversationView = memoWithLatestFunctions(ConversationView, { queuedNote: 3 });

/** 思考流里的轻量行内粗体（如 Codex 推理摘要 `**小标题**`）：保留原样换行与紧凑行高，不露出裸星号 */
function renderThinkingInline(text: string): ReactNode {
  if (!text.includes("**")) return text;
  const parts: ReactNode[] = [];
  const re = /\*\*([^\n*]+?)\*\*/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    parts.push(
      <strong key={k++} className="font-medium text-l2">
        {m[1]}
      </strong>,
    );
    last = m.index + m[0].length;
  }
  if (last === 0) return text;
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/**
 * 实时思考预览（全十家统一，2026-11-27）：默认限高 6 行并自动滚到底展示最新几行（溢出时顶部渐隐），
 * 既能看到思考持续推进又不撑爆对话区；点「展开」随时看当前完整思考原文，正文到来后整体让位。
 */
function LiveThinkingPreview({
  text,
  elapsed,
  sweep,
}: {
  text: string;
  elapsed: number;
  sweep: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el || expanded) return;
    if (el.clientHeight > 0) {
      setOverflow(el.scrollHeight > el.clientHeight + 4);
      el.scrollTop = el.scrollHeight;
    } else {
      // 无布局环境（JSDOM 测试）按行数 / 字数估算是否超过 6 行视窗
      setOverflow(text.split("\n").length > 6 || text.length > 260);
    }
  }, [text, expanded]);
  const showToggle = overflow || expanded;
  const clamped = !expanded;
  return (
    <div className="mb-2">
      <div className="mb-1 flex min-w-0 items-center gap-2 text-xs text-l3">
        <MesaStatusLead text="思考中" motion="thinking" sweep={sweep} />
        {elapsed >= 10 && (
          <span className="shrink-0 tabular-nums text-l4" aria-hidden="true">
            {fmtElapsed(elapsed)}
          </span>
        )}
        {showToggle && (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
            className="shrink-0 text-micro text-l4 hover:text-l2"
          >
            {expanded ? "收起" : "展开"}
          </button>
        )}
      </div>
      <div className="border-l border-hairline pl-3">
        <div
          ref={boxRef}
          className={`ccode-chat-meta whitespace-pre-wrap break-words leading-relaxed text-l3 ${
            clamped ? `ccode-thinking-window${overflow ? " ccode-thinking-window-fade" : ""}` : ""
          }`}
        >
          {renderThinkingInline(text)}
        </div>
        {expanded && overflow && (
          <button
            type="button"
            onClick={() => setExpanded(false)}
            className="mt-1 text-micro text-l4 hover:text-l2"
          >
            收起
          </button>
        )}
      </div>
    </div>
  );
}

export default function ChatSurface({
  messages,
  state,
  syncState,
  loading,
  active = true,
  searchRequest = 0,
  agentId,
  confirmDetail,
  cwd,
  discussKey,
  discussStepName,
  discussProjectRoot,
  running,
  canResume,
  attention,
  readOnly,
  readOnlyFork = false,
  readonlySupported,
  busy,
  skills,
  mcps,
  onSend,
  onAllowWrite,
  onOpenTerminal,
  onInterrupt,
  onApprovalKey,
  peek = false,
  onTogglePeek,
  modelSwitch,
  hooksEnabled = false,
  hasOlder = false,
  loadingOlder = false,
  onLoadOlder,
  onChooseCwd,
  trustPrompt = null,
  onAnswerTrust,
  ptyQuiet = false,
  launchPick = null,
  relay = null,
  onRelayPick,
  onRelayLoad,
  recordPending = false,
  onPickLaunch,
  onRestore,
  cutOffAtQuit = false,
  onDismissCutOff,
  onDraftChange,
  onPickDir,
  onNewProject,
  runtime = null,
  onTuiCommand,
  menuPrompt = null,
  onAnswerMenu,
  onPlanLeft,
  planStartBlocked = false,
  onAnswerAsk,
  tuiPanel = false,
  tuiNotice = null,
  liveReply = null,
  liveReplySource = null,
  liveReplyStyled = null,
  liveTokens = null,
  liveThinking = null,
  promptSuggestion = null,
  onRestartPermission,
  onInlinePermission,
  mesaCommands = [],
  externalInsert = null,
  onExternalInsertConsumed,
  onOpenFile,
  connIssue = null,
  quotaLimitHint = null,
  onApplyQuotaSwitch,
  onDismissQuotaLimitHint,
  onSwitchConnection,
  onDismissConnIssue,
  grokLoginStuck = false,
  onGrokLogout,
  onDismissGrokLogin,
  onOpenProfiles,
  onForkFrom,
  channel = null,
  nativeOn = null,
  onNativeToggle,
  onChannelReply,
  onSendNow,
  acpQueue = null,
  acpQueueActions,
  checkpoints = null,
  onPreviewCheckpoint,
  onRestoreCheckpoint,
  waitScreen = null,
  onWaitKey,
  onOpenLink,
  firstRunNote = null,
  launchFailure = null,
  onLaunchAgain,
  onDismissLaunchFailure,
  launchBlock = null,
  onFixGeminiAuth,
  onDismissLaunchBlock,
  specialScreen = null,
  metaSlots = null,
  hasStatusBar = false,
  showStatusMeta = true,
  git = null,
  onOpenGit,
  onEmptySlideChange,
  tabId = null,
  sessionId = null,
  sessionFile = null,
  asideSlot = null,
  asideToggleRequest = 0,
  asideEmbedded = false,
  asideEmbeddedOpen = false,
  asideAskRequest = null,
  onAsideRequestOpen,
  onAsideRequestClose,
  onAsideStateChange,
  onAsidePromoteToMain,
}: {
  messages: ChatMessageDto[];
  state: "idle" | "detecting" | "linked" | "timeout";
  syncState: SessionSyncState;
  loading: boolean;
  /** 聊天层当前可见（常驻挂载仅隐藏后，用作输入框聚焦信号） */
  active?: boolean;
  searchRequest?: number;
  agentId?: string | null;
  confirmDetail?: string | null;
  cwd?: string | null;
  /** 商量任务书的对话（标签复用键 discuss:…）：回复里的「开始」可点，去那一步开工确认（discuss-step-start.ts） */
  discussKey?: string | null;
  /** 标签记着的步骤名，或会话记录里的步骤名（没有复用键的旧商量对话靠它和 discussProjectRoot 认） */
  discussStepName?: string | null;
  /** 没有复用键、但会话记录认出是商量任务书的对话：项目根 */
  discussProjectRoot?: string | null;
  running: boolean;
  canResume: boolean;
  attention: "done" | "working" | "confirm" | null;
  readOnly: boolean;
  /** 只读是因为这是分叉出来的那段（标签写「只读分叉」）；别的只读（先出方案接回的）只写「只读」 */
  readOnlyFork?: boolean;
  readonlySupported: boolean;
  busy?: boolean;
  skills: SkillDto[];
  mcps: McpServerDto[];
  onSend: (text: string) => Promise<string | null>;
  onAllowWrite: () => void;
  onOpenTerminal: () => void;
  onInterrupt?: () => void;
  onApprovalKey?: (key: "y" | "n" | "esc" | "enter") => void;
  peek?: boolean;
  onTogglePeek?: () => void;
  modelSwitch?: DetectResult["modelSwitch"];
  hooksEnabled?: boolean;
  hasOlder?: boolean;
  loadingOlder?: boolean;
  /** 拉到更早一页后先 await settle（等手停）再写进列表 */
  onLoadOlder?: (settle?: () => Promise<void>) => void | Promise<void>;
  /** 空态目录行：点选工作目录（未启动时走终端标签 chooseCwd） */
  onChooseCwd?: () => void;
  /** 终端里正停着「是否信任这个目录」菜单（会话文件出现之前） */
  trustPrompt?: TrustPrompt | null;
  onAnswerTrust?: (accept: boolean) => void;
  /** Agent 在跑但终端 4 秒没出字（TUI 静止，多半停在菜单 / 登录上） */
  ptyQuiet?: boolean;
  /** 开聊前的 Agent / 配置 / 模型选择（与终端启动栏同一份；进程起来后不再显示） */
  launchPick?: LaunchPickState | null;
  /** 聊天里换一家接着做（docs/design-chat-relay.md）：这段对话有记录才可用 */
  relay?: RelayPickState | null;
  onRelayPick?: (target: RelayTarget | null) => void;
  onRelayLoad?: () => void;
  /** 接一段旧对话的标签刚开、状态还没报上来：记录在路上，不画空态 */
  recordPending?: boolean;
  onPickLaunch?: {
    agent: (id: string) => void;
    profile: (id: string) => void;
    model: (model: string) => void;
    effort: (level: string) => void;
    permission: (
      permission: "discuss" | "write_tree",
      mode?: NativePermissionMode | null,
    ) => void;
    /** 「最近用过」的一套搭配：Agent + 连接 + 模型 + 思考档一起换 */
    combo?: (combo: LaunchCombo) => void;
  };
  /** 恢复占位：接回这个标签上次的会话 */
  onRestore?: () => void;
  /** 上次退出 Mesa 时这一轮做到一半（terminal-tab-persistence.ts QUIT_CUT_OFF_STORAGE_KEY） */
  cutOffAtQuit?: boolean;
  onDismissCutOff?: () => void;
  /** 输入框里有没有没发的字或附件（标签那边据此决定切走时能不能顺手收掉这个标签） */
  onDraftChange?: (hasDraft: boolean) => void;
  /** 开聊前换项目 / 文件夹（项目芯片弹层、把文件夹拖进来）：选了项目由标签那边带上项目默认的 Agent */
  onPickDir?: (pick: DirPick) => void;
  /** 项目弹层「新建项目…」 */
  onNewProject?: () => void;
  /** 运行中「模型 · 思考」芯片要的数据（与终端底栏同一份） */
  runtime?: {
    status: TabStatus | null;
    profileModels: string[];
    effort: DetectResult["effort"];
    submitCsiU: boolean;
    /** 停下 Agent、带新模型 / 思考档接回原对话（会写回 CLI 全局配置的切换走这条） */
    onRelaunch?: (patch: { model?: string; effort?: string | null }) => void;
    /** 原生模式会话内原地热切模型 / 思考档（ACP / Claude 原生，不重启进程） */
    onInlineModelEffort?: (patch: { model?: string; effort?: string | null }) => void | Promise<boolean>;
  } | null;
  /** 写一条 TUI 命令并盯屏（标签动作 runTuiCommand） */
  onTuiCommand?: (cmd: string) => void;
  /** 切换命令之后 CLI 弹出的确认 / 选择菜单 */
  menuPrompt?: TuiMenu | null;
  /** 选菜单第 index 项；带 text 时先把字打进那一行再回车（Claude 方案确认的「Tell Claude what to change」） */
  onAnswerMenu?: (index: number, opts?: MenuAnswer) => void;
  /** 方案确认上点了开工（或结束计划模式）、键已按下：这段对话离开只讨论，按 tier 走（null = 这家 CLI 自己的设置） */
  onPlanLeft?: (tier: NativePermissionMode | null) => void;
  /** 只讨论的目标 / 任务卡想法（discussOnly）：方案卡不给开工，只留「接着改方案」「先不开工」 */
  planStartBlocked?: boolean;
  /** 答 Claude 的提问表单（menuPrompt.ask，tui-ask.ts） */
  onAnswerAsk?: (action: AskAction) => void;
  /** 终端里开着一个只能在终端看的面板（/cost、/usage 的 Settings 面板等，tui-panel.ts） */
  tuiPanel?: boolean;
  /** 终端里弹了一条要按回车才继续的通知（tui-panel.ts parseTuiNotice）：正文行 */
  tuiNotice?: string[] | null;
  /** 终端画面或结构化旁路里这一轮正在写的回复（live-reply.ts / chat-channel.ts）；会话文件追上的行由这里剔掉 */
  liveReply?: string[] | null;
  /** liveReply 的来源：markdown = 原生 / 结构化通道原始 Markdown（Codex / Qwen / OpenCode / ACP / Claude 原生）；screen = 终端读屏 */
  liveReplySource?: "markdown" | "screen" | null;
  /** 读屏来源时按行还原的样式片段，与 liveReply 一一对应 */
  liveReplyStyled?: LiveStyledLine[] | null;
  /** Claude 转圈行里这一轮已生成的 token 数（Windows 上 Claude 不边写边画，靠它看出还在出字）；没有为 null */
  liveTokens?: number | null;
  /** 终端思考框里正在显示的思考（live-reply.ts extractLiveThinking：Grok、Kimi）：正文出来前照原样显示在实时预览的位置 */
  liveThinking?: string | null;
  /** Claude 输入框里那行灰字：它猜你下一句想说什么（prompt-suggestion.ts）；输入框空着时照样灰着显示，Tab 填入 */
  promptSuggestion?: string | null;
  /** 运行中换权限：停下 Agent、带新权限接回原会话（标签动作 restartWithPermission） */
  onRestartPermission?: () => void;
  /** 会话里直接换权限（Kimi / Codex / Qwen，不重开）：发这家的换档命令，返回 false 表示切换失败 */
  onInlinePermission?: (tier: "ask" | "auto" | "full") => Promise<boolean> | void;
  /** 斜杠面板上半组「Mesa」操作（新对话、压缩、分叉、看改动、导出、打开终端） */
  mesaCommands?: MesaCommand[];
  /** 外部送进来的一段话或要标注的图（终端/右栏选中文字或图片）：edit 给了打开看图标注台；send=true 直接发，否则填进输入框 */
  externalInsert?: { text: string; send: boolean; token: number; edit?: string } | null;
  onExternalInsertConsumed?: () => void;
  /** 点击消息或工具记录里的文件：由宿主决定同步到独立窗口还是在右侧文件栏打开 */
  onOpenFile?: (file: { path: string; root: string; line: number | null }) => void;
  /** 连接出问题（额度 / 限流 / 钥匙 / 服务 / 模型，conn-issue.ts 扫终端认出）+ 同家可换的连接 */
  connIssue?: ConnIssueState | null;
  quotaLimitHint?: QuotaLimitHint | null;
  onApplyQuotaSwitch?: (resend: boolean) => void;
  onDismissQuotaLimitHint?: () => void;
  /** 换到这条连接接着这段对话（标签动作 switchConnection：停下、换连接、按原会话接回） */
  onSwitchConnection?: (profileId: string) => void;
  onDismissConnIssue?: () => void;
  /** Grok 卡在续期过期的官方登录上（grok_login.rs）：卡片给「退出官方登录，接着这段对话」 */
  grokLoginStuck?: boolean;
  onGrokLogout?: () => void;
  onDismissGrokLogin?: () => void;
  /** 没有可换的连接时去「连接」页添加 */
  onOpenProfiles?: () => void;
  /** 助手消息「从这里分叉」：带着到这条为止的对话开一个分叉标签 */
  onForkFrom?: (text: string) => void;
  /** 结构化旁路快照（chat-channel.ts）：审批的结构化内容、能否从聊天层答 */
  channel?: ChatChannelSnapshot | null;
  /** 这段对话开没开「原生模式」（模型菜单底部说明页里的开关）；这家还没点亮为 null，不出开关 */
  nativeOn?: boolean | null;
  onNativeToggle?: (on: boolean) => void;
  /** 经 CLI 官方通道回复审批（Qwen / OpenCode / Codex） */
  /** answers：原生模式 Claude 提问表单的答案（题目 → 答案，native-ask.ts） */
  onChannelReply?: (
    requestId: string,
    decision: ChannelReplyDecision | string,
    answers?: Record<string, string>,
    /** 拒绝时交给模型的话（原生模式 Claude 计划卡「接着改方案」的意见） */
    message?: string,
  ) => void | Promise<boolean>;
  /** 往终端写一串键（「立即发送」：这家 CLI 让排着的那句马上处理的键，mid-turn-send.ts） */
  onSendNow?: (keys: string) => void;
  /** 原生 ACP 模式 Mesa 侧待发队列（显示在对话流最底，支持原地编辑、撤回与立即发送） */
  acpQueue?: AcpQueueState | null;
  acpQueueActions?: AcpQueueActions;
  /** 本对话回合工作区检查点列表（供用户气泡「回退到此步」预览与恢复文件） */
  checkpoints?: readonly CheckpointEntry[] | null;
  /** 可选自定义预览/回退注入（未传时直调 Tauri checkpoint_preview / checkpoint_restore） */
  onPreviewCheckpoint?: (cp: CheckpointEntry) => Promise<CheckpointPreview>;
  onRestoreCheckpoint?: (cp: CheckpointEntry) => Promise<CheckpointRestoreResult>;
  /** 终端里「在等你」的那一块（terminal-wait.ts waitScreenOf）；noInputBox = 这家有画面布局表且屏上没有它的输入框 */
  waitScreen?: (WaitScreen & { noInputBox: boolean }) | null;
  /** 通用卡上的按键：照这家的口径写进终端（标签动作 pressWaitKey） */
  onWaitKey?: (key: WaitKey) => void;
  onOpenLink?: (url: string) => void;
  /** Claude Code 第一次启动时替人走完的配色 / 安全须知（聊天里留一行说明） */
  firstRunNote?: FirstRunNote | null;
  /** Agent 一启动就退出、还没接上会话：退出码与终端最后几行 */
  launchFailure?: LaunchFailure | null;
  onLaunchAgain?: () => void;
  onDismissLaunchFailure?: () => void;
  /** 启动被拦、聊天层能给出处理办法（Gemini 还没把认证方式设成 API Key） */
  launchBlock?: LaunchBlock | null;
  onFixGeminiAuth?: () => void;
  onDismissLaunchBlock?: () => void;
  /** 认得出的首次启动屏（Gemini 要存密钥、Cursor 要登录，terminal-wait.ts specialScreenOf） */
  specialScreen?: SpecialScreen | null;
  /**
   * 底部状态栏（聊天变体）留给「权限 · 项目 | 模型」的左右两格（TerminalStatusBar chatMetaRef）。
   * 两格都在、输入框不在居中空态时挂进去（输入框下面只有一行，2026-10-23）；否则画在输入框下面
   */
  metaSlots?: { left: HTMLElement | null; right: HTMLElement | null } | null;
  /** 外层当前挂载了聊天底部状态栏：非空态首帧等待 metaSlots 挂好时不回退画内联 footer，避免切会话跳动 40px */
  hasStatusBar?: boolean;
  /** 是否在框下控件行展示分支改动与上下文/额度指示（随「设置 → 外观 → 底部状态栏」联动；权限、项目、新对话分支与模型始终保留） */
  showStatusMeta?: boolean;
  /** 当前工作目录的 git 状态摘要：对话中在框下左侧显示分支与改动行数 */
  git?: GitSummary | null;
  onOpenGit?: () => void;
  /** 空态沉底滑动中（260ms）通知外层暂隐状态栏自身元素，由滑动中的底栏落地无缝交接 */
  onEmptySlideChange?: (sliding: boolean) => void;
  /** 这个标签（出图模式按它记这个对话选的出图模型、认出图工具的调用） */
  tabId?: string | null;
  /** 已关联的会话：标签从侧栏重开时按它找回这个对话选过的出图模型，以及侧边提问上下文 */
  sessionId?: string | null;
  /** 已关联的会话文件路径：聊天页「问它一句」直读原记录，免等扫描缓存 */
  sessionFile?: string | null;
  /** pane-body 右侧全高插槽：宽屏或嵌入统一右栏时侧边提问经 portal 挂入 */
  asideSlot?: HTMLElement | null;
  /** 顶栏侧边提问图标触发的开合请求序号（递增翻转） */
  asideToggleRequest?: number;
  /** 侧边提问是否嵌入统一右侧工作栏 */
  asideEmbedded?: boolean;
  /** 嵌入模式下统一右栏当前是否处于「侧边对话」页签 */
  asideEmbeddedOpen?: boolean;
  /** 外部发往侧边对话的提问请求（如从辅助终端选区「问侧边对话」） */
  asideAskRequest?: { text: string; seq: number } | null;
  /** 侧边对话主动打开（如 /btw）时通知统一右栏打开并切到「侧边对话」 */
  onAsideRequestOpen?: () => void;
  /** 侧边对话主动收起（如 Esc）时通知统一右栏 */
  onAsideRequestClose?: () => void;
  /** 上报侧边提问栏开合与活跃状态给顶栏图标点亮 */
  onAsideStateChange?: (summary: AsidePaneSummary) => void;
  /** 将侧边对话升级为新的独立主对话标签（填入新标签输入框，不自动发送） */
  onAsidePromoteToMain?: (payload: AsidePromotePayload) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  // 模型菜单底部的「原生模式」开关：这家没点亮（nativeOn 为 null）就不出
  const native = useMemo<NativeModeToggle | null>(
    () => (nativeOn == null || !onNativeToggle ? null : { on: nativeOn, onToggle: onNativeToggle }),
    [nativeOn, onNativeToggle],
  );
  const [rootWidth, setRootWidth] = useState<number | null>(null);
  useEffect(() => {
    // 宽屏挂进 pane-body 右列时量整个 pane-body（含左右两列）的宽度，避免打开右栏后左栏变窄触发 overlay 来回震荡
    const el = asideSlot?.parentElement ?? rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    setRootWidth(el.clientWidth || null);
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w && w > 0) setRootWidth(Math.round(w));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [asideSlot]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollFadeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const followRef = useRef(true);
  // 程序贴底之后一小段（STICK_GRACE_MS）里，人没动手、位置却往上退：是 WKWebView 把刚设的位置退了回去
  //（2026-10-28 本机实录：点「回到最新」后十几毫秒就被拉回原处），不算人往上翻，再贴一次；有限次数，防止跟浏览器来回拉锯
  const scrollInputAtRef = useRef(Number.NEGATIVE_INFINITY);
  const stuckAtRef = useRef(Number.NEGATIVE_INFINITY);
  const restickRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  const [hasNew, setHasNew] = useState(false);
  // 往上翻了一段：底部正中浮一枚「回到最新」（2026-10-26 用户）。离底一点就冒出来太吵（同日用户：「不要离底立马就显现，
  // 用户可能需要的时候再显示」），一屏又太晚（同日二改）：离底超过三分之一屏（至少 160px）才出；底下来了新内容另由 hasNew 叫出来
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  // 正停在最底（离底不到 2px）：底部渐隐只盖内容栏的 pb-6 留白；一往上翻就换成高的那段，
  // 字在 48px 里慢慢淡掉，不再在输入框上方剩半截字（2026-10-28 用户：「输入框上面有一条缝」）
  const [atEnd, setAtEnd] = useState(true);
  const [stuckWaiting, setStuckWaiting] = useState(false);
  const [seedInsert, setSeedInsert] = useState<string | ComposerSeed | null>(null);
  // 回合检查点回退确认弹层与结果提示
  const [rewindModal, setRewindModal] = useState<{
    checkpoint: CheckpointEntry;
    userText: string;
    loading: boolean;
    preview: CheckpointPreview | null;
    error: string | null;
    restoring: boolean;
    restoreToComposer: boolean;
  } | null>(null);
  const [rewindNotice, setRewindNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!rewindNotice) return;
    const t = window.setTimeout(() => setRewindNotice(null), 5000);
    return () => window.clearTimeout(t);
  }, [rewindNotice]);

  const openRewindDialog = useCallback(
    (checkpoint: CheckpointEntry, userText: string) => {
      setRewindModal({
        checkpoint,
        userText,
        loading: true,
        preview: null,
        error: null,
        restoring: false,
        restoreToComposer: true,
      });
      const loader = onPreviewCheckpoint
        ? onPreviewCheckpoint(checkpoint)
        : invoke<CheckpointPreview>("checkpoint_preview", {
            sessionKey: checkpoint.sessionKey,
            checkpointId: checkpoint.id,
          });
      void loader
        .then((preview) => {
          setRewindModal((cur) =>
            cur && cur.checkpoint.id === checkpoint.id
              ? { ...cur, loading: false, preview, error: null }
              : cur,
          );
        })
        .catch((err) => {
          setRewindModal((cur) =>
            cur && cur.checkpoint.id === checkpoint.id
              ? { ...cur, loading: false, error: `无法预览检查点差异：${String(err)}` }
              : cur,
          );
        });
    },
    [onPreviewCheckpoint],
  );

  // 输入框当前的字（不进 state，打字不重画）：空态「请几家研讨」带过去当问题
  const draftTextRef = useRef("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [composerFocus, setComposerFocus] = useState(0);
  // 撞限额/限流后由用户亲手点击的一次性「重置后自动续发」预约（不自动开启，发新消息或点取消立即清除）
  const planQuotaRows = useAppStore((s) => s.planQuotaRows);
  const [quotaResume, setQuotaResume] = useState<{ targetAtMs: number; prompt: string } | null>(null);
  const [quotaResumeNow, setQuotaResumeNow] = useState(() => Date.now());
  const quotaHitActive = Boolean(
    quotaLimitHint ||
      connIssue?.kind === "quota" ||
      connIssue?.kind === "rate_limit",
  );
  const lastUserPromptForResume = useMemo(
    () => (quotaHitActive || quotaResume ? extractLastUserPrompt(messages) : null),
    [quotaHitActive, quotaResume, messages],
  );
  const detectedResetAtMs = useMemo(() => {
    if (!quotaHitActive) return null;
    const now = Date.now();
    return (
      planResetAtForAgent(planQuotaRows, agentId, now) ??
      parseResetTimestampFromError(connIssue?.message, now)
    );
  }, [quotaHitActive, planQuotaRows, agentId, connIssue?.message]);

  useEffect(() => {
    if (!quotaResume) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setQuotaResumeNow(now);
      if (now >= quotaResume.targetAtMs) {
        window.clearInterval(timer);
        const prompt = quotaResume.prompt;
        setQuotaResume(null);
        onDismissConnIssue?.();
        onDismissQuotaLimitHint?.();
        void onSend(prompt);
      }
    }, 1000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quotaResume]);

  // 切换到另一段会话时清除旧预约，防止发到别的对话里
  useEffect(() => {
    setQuotaResume(null);
  }, [sessionId, sessionFile]);

  function scheduleQuotaResumeAt(targetAtMs: number) {
    if (!lastUserPromptForResume) return;
    setQuotaResumeNow(Date.now());
    setQuotaResume({ targetAtMs, prompt: lastUserPromptForResume });
  }
  const [focus, setFocus] = useState<{ identity: string; fromEnd: number; query: string; seq: number } | null>(null);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const focusMessage = useCallback((index: number, query: string) => {
    const list = messagesRef.current;
    if (index < 0 || !list[index]) { setFocus(null); return; }
    followRef.current = false;
    const identity = messageIdentity(list[index]);
    const fromEnd = list.slice(index + 1).filter((message) => messageIdentity(message) === identity).length;
    setFocus((prev) => ({ identity, fromEnd, query, seq: (prev?.seq ?? 0) + 1 }));
  }, []);
  const outlineItems = useMemo(() => extractChatOutline(messages), [messages]);
  const [outlineActiveIndex, setOutlineActiveIndex] = useState(-1);
  const [scrollViewportHeight, setScrollViewportHeight] = useState(0);
  const outlineItemsRef = useRef(outlineItems);
  outlineItemsRef.current = outlineItems;
  const outlineRafRef = useRef(0);
  const outlineJumpLockUntilRef = useRef(0);
  const focusIndex = useMemo(() => {
    if (!focus) return -1;
    const matches = messages.flatMap((message, index) => messageIdentity(message) === focus.identity ? [index] : []);
    return matches[matches.length - 1 - focus.fromEnd] ?? -1;
  }, [messages, focus]);
  // 传给对话区的检索词：同一个引用（StableConversationView 只比一层）
  const focusQuery = focus?.query;
  const focusKeywords = useMemo(() => (focusQuery ? [focusQuery] : undefined), [focusQuery]);
  useEffect(() => {
    if (searchRequest) { followRef.current = false; setSearchOpen(true); }
  }, [searchRequest]);
  const editImage = useCallback((absPath: string) => setSeedInsert({ text: "", paths: [], edit: absPath }), []);
  const sendFromComposerRef = useRef<(text: string) => Promise<string | null>>(async () => null);
  const sendFromCard = useCallback((text: string) => sendFromComposerRef.current(text), []);
  const stepStart = useMemo(
    () =>
      discussKey || (discussProjectRoot && discussStepName)
        ? () => void goStartDiscussedStep({ reuseKey: discussKey, projectRoot: discussProjectRoot, stepName: discussStepName })
        : null,
    [discussKey, discussProjectRoot, discussStepName],
  );
  const [homeDir, setHomeDir] = useState("");
  const loadingOlderRef = useRef(false);
  const prevFirstKeyRef = useRef<string | null>(null);
  // 被分页切断的半轮先不显示（它的提问在更早一页里），否则收起行的时长 / 条数会在加载更早一页后变
  const firstShown = firstCompleteTurnIndex(messages, hasOlder, focusIndex);
  const firstShownRef = useRef(firstShown);
  firstShownRef.current = firstShown;
  const shownMessages = useMemo(() => messages.slice(firstShown), [messages, firstShown]);

  const syncVisibleOutlineTurn = useCallback(() => {
    const el = scrollRef.current;
    const items = outlineItemsRef.current;
    if (!el || el.clientHeight === 0 || items.length < CHAT_OUTLINE_MIN_TURNS) return;
    if (performance.now() < outlineJumpLockUntilRef.current) return;
    const scRect = el.getBoundingClientRect();
    const nodes = el.querySelectorAll<HTMLElement>("[data-outline-msg]");
    const probes: OutlineMessageProbe[] = [];
    const offset = firstShownRef.current;
    for (const node of nodes) {
      const localIdx = Number(node.dataset.outlineMsg);
      if (Number.isNaN(localIdx)) continue;
      const r = node.getBoundingClientRect();
      probes.push({
        messageIndex: offset + localIdx,
        top: r.top - scRect.top,
        bottom: r.bottom - scRect.top,
      });
    }
    const next = pickVisibleOutlineMessageIndex(items, probes, {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    });
    setOutlineActiveIndex(next);
  }, []);

  const scheduleOutlineSync = useCallback(() => {
    if (outlineRafRef.current) return;
    outlineRafRef.current = requestAnimationFrame(() => {
      outlineRafRef.current = 0;
      syncVisibleOutlineTurn();
    });
  }, [syncVisibleOutlineTurn]);

  useEffect(() => {
    return () => {
      if (outlineRafRef.current) {
        cancelAnimationFrame(outlineRafRef.current);
        outlineRafRef.current = 0;
      }
    };
  }, []);

  useEffect(() => {
    if (outlineItems.length < CHAT_OUTLINE_MIN_TURNS) {
      setOutlineActiveIndex(-1);
      return;
    }
    if (followRef.current) {
      setOutlineActiveIndex(-1);
      return;
    }
    scheduleOutlineSync();
  }, [outlineItems, firstShown, scheduleOutlineSync]);

  useEffect(() => {
    void invoke<string>("home_dir")
      .then(setHomeDir)
      .catch(() => {});
  }, []);

  // 「卡住」= 进程在跑、会话文件 8 秒还没出现。聊天发送会先乐观显示用户那条，
  // 所以只看「除了自己刚发的还有没有别的」——原先要求 messages.length === 0，
  // 发第一条就被乐观消息挡掉，这个出口永远不触发（2026-10-17 主目录信任菜单实测）
  // 还要求终端静止：模型慢、首轮思考久时 TUI 的转圈动画一直在出字，那不是卡住，
  // 不该把终端拉出来挡住聊天（2026-10-17 用户截图：正常开聊也弹出半屏终端）
  const onlyPendingUser = messages.every((m) => m.role === "user");
  const maybeStuck = running && syncState === "waiting" && onlyPendingUser && ptyQuiet;
  useEffect(() => {
    if (!maybeStuck) {
      setStuckWaiting(false);
      return;
    }
    const t = setTimeout(() => setStuckWaiting(true), 8000);
    return () => clearTimeout(t);
  }, [maybeStuck]);

  // 卡住、认不出的确认、斜杠命令打开的选择器：不再自动弹出底部终端（2026-10-27 用户拍板），改出「终端在等你」通用卡
  //（waitDecision）。选择器开着由这里记：发了会打开选择器的命令 / 点了芯片里的选择器之后，到屏上回到输入框为止
  const [pickerOpen, setPickerOpen] = useState(false);
  // 最近一次从聊天层发出的时间：回合结束后又发过（斜杠命令开了全屏画面）时，「终端在等你」照旧读屏判断（quietScreenMayBeWaiting）
  const [lastSentAt, setLastSentAt] = useState(0);
  const pickerSeenRef = useRef(false);
  useEffect(() => {
    if (!pickerOpen) return;
    if (waitScreen) pickerSeenRef.current = true;
    else if (pickerSeenRef.current) setPickerOpen(false);
    const t = setTimeout(() => setPickerOpen(false), 30_000);
    return () => clearTimeout(t);
  }, [pickerOpen, waitScreen]);
  function openPicker() {
    pickerSeenRef.current = false;
    setPickerOpen(true);
  }
  // 「在等确认」刚出现先等一会儿：hooks / 旁路的事件比屏上画出菜单早到，扫屏认菜单还有 250ms 节流，
  // 这一下读到的是半截画面，认不出就先冒一张通用卡、随即换成菜单卡（同原先自动露出终端的 1.5 秒宽限）
  const [confirmAged, setConfirmAged] = useState(false);
  useEffect(() => {
    setConfirmAged(false);
    if (attention !== "confirm") return;
    const t = setTimeout(() => setConfirmAged(true), 1500);
    return () => clearTimeout(t);
  }, [attention]);

  function scrollBottom() {
    const el = scrollRef.current;
    if (!el) return;
    followRef.current = true;
    if (performance.now() - stuckAtRef.current > STICK_GRACE_MS) restickRef.current = 0;
    stuckAtRef.current = performance.now();
    setHasNew(false);
    setAwayFromBottom(false);
    setAtEnd(true);
    outlineJumpLockUntilRef.current = 0;
    setOutlineActiveIndex(-1);
    el.scrollTop = el.scrollHeight;
  }

  // 阅读位置：上面多了更早一页、图片晚到撑高时把正看着的那行留在原处，跟着底部时贴底（reading-anchor.ts）。
  // 人刚点开了什么（过程、长文）而内容变高：先锚住，再按现在离底多远重算跟不跟
  // 跟着底部时长对话的画面范围钉在末尾（ConversationView → virtual-window.ts tailWindow）；固定函数，不让对话列表白白重画
  const stickToBottom = useCallback(() => followRef.current, []);
  useReadingAnchor(scrollRef, {
    stickToBottom: () => followRef.current,
    onUserShift: () => {
      const el = scrollRef.current;
      if (el) followRef.current = nearBottom(el);
    },
  });

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const prepended =
      loadingOlderRef.current &&
      wasPrepended(prevFirstKeyRef.current, shownMessages.map(chatMessageKey));
    prevFirstKeyRef.current = shownMessages[0] ? chatMessageKey(shownMessages[0]) : null;
    // 头部真的多了更早一页：位置由 useReadingAnchor 在绘制前挪回，这次不算「有新消息」。
    // 等更早一页的途中最新窗口刷新了（只在尾部追加）不算前插，标记留给真前插那次
    // 跟着底部时前插也照样贴底：不满一屏自动补页（接回旧对话时最新一页常被一条大附件挤得只剩两三条）接上来，
    // 原先在这里直接返回，停在最上面（2026-10-28 用户：发第一条之后画面跳到上面去了）
    if (loadingOlderRef.current && prepended) {
      loadingOlderRef.current = false;
      if (!followRef.current) return;
    }
    // 贴底当帧就贴（不等下一帧）：切到一段刚摆出来的对话时，先画一帧停在最上面、再跳到底，看着是一跳。
    // 下一帧再补一次，接住这一帧之后才排好版的内容
    if (followRef.current) {
      scrollBottom();
      requestAnimationFrame(scrollBottom);
    } else setHasNew(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownMessages]);
  // 加载结束（loadingOlder 与新消息同一批到）还没前插：这页没带来更早的消息，补偿标记作废
  useLayoutEffect(() => {
    if (!loadingOlder) loadingOlderRef.current = false;
  }, [loadingOlder]);
  // 待发队列里原地编辑结束（保存或取消）后，把焦点还回主输入框
  const acpQueueCount = acpQueue?.items.length ?? 0;
  const acpEditingId = acpQueue?.editingId ?? null;
  const prevAcpEditingIdRef = useRef<string | null>(acpEditingId);
  useEffect(() => {
    const prev = prevAcpEditingIdRef.current;
    prevAcpEditingIdRef.current = acpEditingId;
    if (prev && !acpEditingId && active) {
      setComposerFocus((n) => n + 1);
    }
  }, [acpEditingId, active]);

  // 拖放监听只挂一次：开聊前能不能换目录随渲染变，经 ref 读最新的
  const dropPickDirRef = useRef<((pick: DirPick) => void) | null>(null);
  // 拖着文件悬在聊天区上方：盖一层「松开添加」（2026-10-23 用户：像 ChatGPT 那样拖进输入框）
  const [dropHover, setDropHover] = useState(false);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const unlisten = getCurrentWebviewWindow().onDragDropEvent((event) => {
      const hits = (position: { x: number; y: number }) => {
        const rect = rootRef.current?.getBoundingClientRect();
        return Boolean(rect && rect.width > 0 && dropHitsRect(position, rect, window.devicePixelRatio || 1));
      };
      const p = event.payload;
      if (p.type === "enter" || p.type === "over") {
        if (!cancelled) setDropHover(hits(p.position));
        return;
      }
      if (!cancelled) setDropHover(false);
      if (p.type !== "drop" || !hits(p.position)) return;
      const paths = p.paths.filter((x) => x.length > 0);
      if (paths.length === 0) return;
      // 拖进来的成附件卡（同「+ → 文件或图片」，图片和 PDF 带缩略图），发送时一行一个路径
      const seed = { text: "", paths };
      // 开聊前拖进来一个文件夹 = 在这个文件夹里聊（项目弹层底部写着「也可以把文件夹拖进来」）；文件照旧当附件
      const pickDir = dropPickDirRef.current;
      if (pickDir && paths.length === 1) {
        const path = paths[0];
        void invoke("list_dir", { path, showHidden: false })
          .then(() => {
            if (!cancelled) pickDir({ kind: "folder", path });
          })
          .catch(() => {
            if (!cancelled) setSeedInsert(seed);
          });
        return;
      }
      if (!cancelled) setSeedInsert(seed);
    });
    return () => {
      cancelled = true;
      void unlisten.then((fn) => fn());
    };
  }, [active]);

  const headerStatus = chatHeaderStatus({
    state,
    syncState,
    running,
    canResume,
    messageCount: messages.length,
  });
  // 正常启动期的「识别会话 / 等待会话文件」属内部衔接过程，不在底栏一闪而过（真正卡住 >8s 时消息区有专门提示）；
  // 仅在超时态（timeout）保留底栏状态注记
  const resumePickOpen = Boolean(launchPick?.resumePick && !running);
  const statusNote =
    launchPick?.preview === "shown" && !running
      ? null
      : state === "timeout"
        ? headerStatus
        : null;
  const canSend = state !== "timeout" || running || canResume;
  // 开聊前选择（Agent·模型 / 权限）：可改、没起进程、还没有对话
  const launchPickOpen = Boolean(launchPick?.editable && !running && messages.length === 0);
  dropPickDirRef.current = launchPickOpen && onPickDir ? onPickDir : null;
  // 首句已发出、或未启动的旧对话刚发出消息、进程还在起的那一两秒（running 还没翻）：
  // 无论新聊还是接回旧对话（含 shellActive 已翻或 previewState 刚清空），都保留权限徽标与模型芯片不卸载，
  // 彻底杜绝底栏先消失、等 running 翻真再闪回的顿挫感
  const launching = Boolean(launchPick && !running && !canResume && messages.length > 0);

  // 空态：输入框挪到画面中间偏上，起手提示与「接着上一段」在它下方（2026-10-17 二轮收敛）。
  // 只看没接的对话还在读记录时不进空态，免得问候语闪一下；标签刚开、这段对话的状态还没报上来时同样不进
  //（recordPending，2026-10-24 用户：切对话画面跳一下——先画一帧居中的空态再沉到底）
  const emptyStart =
    state === "idle" &&
    messages.length === 0 &&
    acpQueueCount === 0 &&
    !stuckWaiting &&
    launchPick?.preview !== "loading" &&
    !recordPending;
  // 输入框上方的看图标注台开着时不用居中空态：输入框沉到底，把整块高度让给图（2026-10-23 用户：图太小了）
  const [imageStageOpen, setImageStageOpen] = useState(false);
  const emptyLayout = emptyStart && !imageStageOpen;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const updateHeight = () => {
      const h = el.clientHeight;
      setScrollViewportHeight((prev) => (prev === h ? prev : h));
      scheduleOutlineSync();
    };
    updateHeight();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(updateHeight);
    ro.observe(el);
    return () => ro.disconnect();
  }, [emptyLayout, scheduleOutlineSync]);
  // 发送第一句从居中空态沉底时：同步锁住底栏贴着输入框一起滑完 260ms，落地那一帧再无缝交给 TerminalStatusBar，
  // 避免底栏在输入盒刚起步时瞬移到底部并卸载重挂
  const [prevEmptyLayout, setPrevEmptyLayout] = useState(emptyLayout);
  const [slidingFromEmpty, setSlidingFromEmpty] = useState(false);
  if (prevEmptyLayout !== emptyLayout) {
    setPrevEmptyLayout(emptyLayout);
    const reduced =
      typeof window !== "undefined" &&
      Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
    if (prevEmptyLayout && !emptyLayout && !reduced) {
      setSlidingFromEmpty(true);
    } else if (emptyLayout) {
      setSlidingFromEmpty(false);
    }
  }
  useEffect(() => {
    onEmptySlideChange?.(slidingFromEmpty);
    if (!slidingFromEmpty) return;
    // 兜底：标签切走或无布局环境下也能确保收回滑动标志
    const t = window.setTimeout(() => setSlidingFromEmpty(false), 450);
    return () => window.clearTimeout(t);
  }, [slidingFromEmpty, onEmptySlideChange]);

  const newChatHorizonOn = useAppStore((s) => s.settings?.newChatHorizon ?? true);
  const newChatOverviewOn = useAppStore((s) => s.settings?.newChatOverview ?? true);
  // 开聊那一帧问候语和起手提示是被整块卸掉的：空态时记下它们的位置和一份克隆，切出空态时把克隆
  // 垫在原位上淡出 150ms，让位而不是闪没（2026-10-29 用户）。克隆是纯展示，不挂事件、不吃点击
  // 仅在空态 / 概览开关变化时快照一次，避免每次悬停/打字/点热力图都深拷贝整张概览卡 DOM 导致顿挫
  const greetRef = useRef<HTMLDivElement>(null);
  const startRef = useRef<HTMLDivElement>(null);
  const emptyGhostRef = useRef<{ el: HTMLElement; top: number; left: number; width: number; height: number }[]>([]);
  const wasEmptyLayoutRef = useRef(false);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (root && emptyLayout) {
      const rr = root.getBoundingClientRect();
      emptyGhostRef.current = [greetRef.current, startRef.current].flatMap((node) => {
        if (!node) return [];
        const r = node.getBoundingClientRect();
        if (r.width === 0) return [];
        return [{ el: node.cloneNode(true) as HTMLElement, top: r.top - rr.top, left: r.left - rr.left, width: r.width, height: r.height }];
      });
    } else if (root && wasEmptyLayoutRef.current && !emptyStart && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      for (const g of emptyGhostRef.current) {
        if (typeof g.el.animate !== "function") continue;
        Object.assign(g.el.style, {
          position: "absolute",
          margin: "0",
          top: `${g.top}px`,
          left: `${g.left}px`,
          width: `${g.width}px`,
          height: `${g.height}px`,
          pointerEvents: "none",
          overflow: "hidden",
        });
        g.el.setAttribute("aria-hidden", "true");
        // 垫在最底层：滑动中的输入框（positioned、在后）盖在它上面
        root.insertBefore(g.el, root.firstChild);
        g.el
          .animate([{ opacity: 1 }, { opacity: 0 }], { duration: 150, easing: "ease-out", fill: "forwards" })
          .addEventListener("finish", () => g.el.remove());
      }
    }
    if (!emptyLayout) emptyGhostRef.current = [];
    wasEmptyLayoutRef.current = emptyLayout;
  }, [emptyLayout, emptyStart, newChatOverviewOn]);
  async function loadOlder(settle?: () => Promise<void>) {
    if (!onLoadOlder) return;
    // 人往上翻到顶附近才算不跟底了；还贴着底（刚打开、最新一页不满三屏就自动接更早的）时接上来仍贴底——
    // 原先一律不跟，切到一段对话先在底部闪一下、接上更早一页后停在上面（2026-10-26 用户）
    const el = scrollRef.current;
    if (!el || !nearBottom(el)) followRef.current = false;
    loadingOlderRef.current = true;
    await onLoadOlder(settle);
  }
  useAutoLoadOlder(scrollRef, {
    enabled: hasOlder && !!onLoadOlder && !emptyStart,
    busy: loadingOlder,
    onLoad: loadOlder,
    fillKey: messages.length,
  });
  const projectPaths = useAppStore((s) => s.projectPaths);
  const recentRepos = useAppStore((s) => s.recentRepos);
  const theme = useAppStore((s) => s.settings?.theme);
  // 新对话视觉开关（已提至上方供 emptyGhostRef 依赖使用）
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const generating =
    loading || (running && attention === "working");
  // 这一轮已经过去多久：生成开始时起表，每秒走一下，停了清零
  const [genStartedAt, setGenStartedAt] = useState<number | null>(null);
  const [, setGenTick] = useState(0);
  useEffect(() => {
    setGenStartedAt(generating ? Date.now() : null);
  }, [generating]);
  useEffect(() => {
    if (genStartedAt === null) return;
    const t = window.setInterval(() => setGenTick((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [genStartedAt]);
  const genElapsed = genStartedAt === null ? 0 : Math.floor((Date.now() - genStartedAt) / 1000);
  // 「这一轮现在在做什么」（chat-status.ts）：说在做的事，不说阶段；过程里已经在动的那一行不在这里重复
  const activity = channel?.activity ?? null;
  const activities = channel?.activities ?? null;
  // 旁路直接给了实时思考原文（ACP / Claude 原生 / Codex / Qwen / OpenCode）时，原文整段显示在预览位置（shownThinking），
  // 状态行只写「思考中」，不再把思考截成 48 字单行摘要
  const thinking = channel?.thinkingLive ? null : (channel?.thinking ?? null);
  const statusLine = channel?.statusLine ?? null;
  const statusInput = useMemo(
    () => ({
      messages,
      activity,
      activities,
      thinking,
      statusLine,
      cwd: cwd ?? null,
      isWindows: IS_WINDOWS,
    }),
    [messages, activity, activities, thinking, statusLine, cwd],
  );
  const statusBase = useMemo(() => chatStatus(statusInput), [statusInput]);
  const statusPartsBase = useMemo(() => chatStatusParts(statusInput, statusBase), [statusInput, statusBase]);
  // 状态字最短停留（settleStatus）：一秒里连跳几条时不跟着闪，停够了换成那一刻最新的一条；每一轮从头算。
  // 「思考中」与 M▁ 同一帧出（2026-10-26，原先刚发出 1.5 秒只亮光标）
  const shownStatusRef = useRef<ShownStatus | null>(null);
  const [shownStatus, setShownStatus] = useState<ShownStatus | null>(null);
  useEffect(() => {
    if (!generating) {
      shownStatusRef.current = null;
      setShownStatus(null);
      return;
    }
    let timer = 0;
    const apply = () => {
      const r = settleStatus(shownStatusRef.current, statusBase, Date.now(), statusPartsBase);
      if (r.shown !== shownStatusRef.current) {
        shownStatusRef.current = r.shown;
        setShownStatus(r.shown);
      }
      if (r.retryInMs !== null) timer = window.setTimeout(apply, r.retryInMs);
    };
    apply();
    return () => window.clearTimeout(timer);
  }, [generating, statusBase, statusPartsBase]);
  // 刚开始生成、还没排进去的那一帧直接用算出来的（和第一条一样，不必空一帧）
  const status = shownStatus?.status ?? statusBase;
  const settledParts = shownStatus?.parts ?? statusPartsBase;
  const statusText = trustPrompt ? "等你确认是否信任这个目录" : status.text;
  const statusParts = trustPrompt ? chatStatusParts(statusInput, status, "等你确认是否信任这个目录") : settledParts;
  const statusMotion = statusParts.motion;
  // 最近一次「看得见的进展」：新消息、预览出字、旁路换了工具 / 思考 / CLI 自己报的现状。安静满 10 秒才给「看实时输出」
  const [progressAt, setProgressAt] = useState(() => Date.now());
  useEffect(() => {
    setProgressAt(Date.now());
  }, [messages.length, liveReply, liveThinking, channel?.thinkingLive, activity?.startedAt, thinking, statusLine]);
  // 当前实际是否在跑纯协议运行时（Kimi / Claude / Gemini 等）：没有终端交互画面、不往日志屏敲快捷键
  const isNativeRuntime = Boolean(runtime?.status?.nativeRuntime || nativeRuntimeKind(channel?.kind));
  const quiet = generating && Date.now() - progressAt >= QUIET_HINT_MS;
  const extraHint = approvalExtraHint(agentId, hooksEnabled);
  const liveReplyCapable = liveReplySupported(agentId ?? "") || channelDeliversLiveText(channel) || isNativeRuntime;
  // 一轮刚结束、会话文件还没把最后一段写进来：预览和展开的过程再留一会儿，追上了（或时限到了，settleHoldMs）再收。
  // 原先一停就撤预览、过程同时收起，最后一段落盘前画面空一下才出来（2026-10-19 用户 Codex 实测）
  // 停下与进入收尾在同一次渲染里定（下方 prevGenerating）：原先 settling 在停下后的副作用里才置上，中间提交一帧
  // working=false，这一轮先收起、下一帧又展开成生成中、追上后再收起，三次整段重画连成近一秒的卡顿（2026-11-25 实测）
  const [settling, setSettling] = useState(false);
  const [prevGenerating, setPrevGenerating] = useState(generating);
  /** 进入收尾那一刻的消息列表：之后会话文件带来新内容就算追上了 */
  const [settleBase, setSettleBase] = useState<ChatMessageDto[] | null>(null);
  useEffect(() => {
    if (!settling || !settleBase) return;
    const t = window.setTimeout(() => setSettling(false), settleHoldMs(settleBase));
    return () => window.clearTimeout(t);
  }, [settling, settleBase]);
  // 实时预览：原生 / 结构化通道流式 Markdown 或终端读屏富文本（生成中、审批暂停与刚结束收尾期间显示，追上了自动让位）
  const livePreviewMode: "markdown" | "screen" =
    liveReplySource ?? (channelDeliversLiveText(channel) ? "markdown" : "screen");
  const emptyPreview = { livePreview: [] as string[], livePreviewStyled: null as LiveStyledLine[] | null };
  // 还没落进会话文件的那截回复（不看在不在生成：停下那一刻要靠它判断还要不要收尾）
  const previewCandidate = (() => {
    const empty = emptyPreview;
    if (!liveReply?.length || connIssue || grokLoginStuck) return empty;
    // 读屏来源在弹审批 / 菜单 / 面板时终端上画的是菜单不是回复；原生/结构化 Markdown 来源直接走协议正文流，审批期间照常保留说明文字
    if (
      livePreviewMode === "screen" &&
      (attention === "confirm" || trustPrompt || menuPrompt || tuiPanel)
    ) {
      return empty;
    }
    let lastUser = -1;
    let prevUser = -1;
    messages.forEach((m, i) => {
      if (m.role === "user" && m.blocks.some((b) => b.kind === "text")) {
        prevUser = lastUser;
        lastUser = i;
      }
    });
    const replyText = (from: number, to: number) =>
      messages
        .slice(from, to)
        .filter((m) => m.role !== "user")
        .flatMap((m) => m.blocks.filter((b) => b.kind === "text").map((b) => b.text))
        .join("\n");
    const synced = replyText(lastUser + 1, messages.length);
    if (livePreviewMode === "markdown") {
      // 协议通道每轮 start_turn 已重置 live_text，不做读屏专用的 sameAsPrevReply 拦截，免得吞掉「好的」等短开头
      return { livePreview: unsyncedMarkdownTail(liveReply, synced), livePreviewStyled: null };
    }
    // 分几段的提问（带项目说明的第一句）在终端里隔着空行回显，读屏只认得第一段：其余几段不当回复
    const asked =
      lastUser >= 0
        ? messages[lastUser].blocks
            .filter((b) => b.kind === "text")
            .map((b) => b.text)
            .join("\n")
        : "";
    const echoOff = dropAskedEchoOffset(liveReply, asked);
    const live = liveReply.slice(echoOff);
    const alignedStyled =
      liveReplyStyled && liveReplyStyled.length === liveReply.length ? liveReplyStyled.slice(echoOff) : null;
    // 读到的整段都是上一轮（或更早几轮残留的长回复）已经画出来的正文：读屏在新回显画出来之前或跑长工具期间读到了旧轮，不当这一轮的预览。
    // 只在整段都对得上时才拦，新回复里碰巧有一行与上一轮相同不受影响（2026-10-27 / 2026-11-23 用户截图）
    if (
      lastUser >= 0 &&
      sameAsEarlierReply(live, replyText(prevUser + 1, lastUser), prevUser > 0 ? replyText(0, prevUser) : "")
    ) {
      return empty;
    }
    const tailOff = unsyncedTailOffset(live, synced);
    if (tailOff < 0) return empty;
    return {
      livePreview: live.slice(tailOff),
      livePreviewStyled: alignedStyled ? alignedStyled.slice(tailOff) : null,
    };
  })();
  const markdownAwaitingApproval = livePreviewMode === "markdown" && running && attention === "confirm";
  if (prevGenerating !== generating) {
    setPrevGenerating(generating);
    // 停下时会话文件已追上（没有没落盘的预览）就直接收；审批暂停期本轮仍未结束，不启收尾倒计时
    const pendingTail = !generating && !markdownAwaitingApproval && previewCandidate.livePreview.length > 0;
    setSettling(pendingTail);
    setSettleBase(pendingTail ? messages : null);
  }
  const { livePreview, livePreviewStyled } =
    generating || settling || markdownAwaitingApproval ? previewCandidate : emptyPreview;
  // 终端里正在想（Grok 的思考框）：正文出来前照终端原样显示在实时预览的位置，竖线、「◆ Thinking…」、折叠的「…」已在读屏时去掉
  // （2026-10-26 用户：就要原生的思考显示，只把无关的去掉）；正文一出来就让位
  // 结构化通道（ACP / Claude 原生 / Codex / Qwen / OpenCode）直接给出实时思考原文（channel.thinkingLive），照思考预览框流式显示
  const shownThinking = liveThinking || (channel?.thinkingLive ?? null);
  const thinkingPreview =
    livePreview.length === 0 &&
    generating &&
    shownThinking &&
    attention !== "confirm" &&
    !trustPrompt &&
    !connIssue &&
    !menuPrompt &&
    !tuiPanel
      ? shownThinking
      : "";
  // 实时预览多出一行：贴着底的就当帧跟到底。原先只在消息列表变化时贴底（生成中 700ms 一次的轮询），新出的那一行先落在
  // 底部留白和渐隐里，等下一次轮询整段才往上跳一行，看着像那一行在原位闪一下才出新内容（2026-10-22 用户 Claude 长回复）
  // 一块一块到的预览匀速放出来（text-reveal.ts）：到一块贴一块看着一顿一顿的；不在生成了一次放完
  const livePreviewText = useRevealedText(livePreview.length > 0 ? livePreview.join("\n") : thinkingPreview, generating);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && followRef.current && livePreviewText) el.scrollTop = el.scrollHeight;
  }, [livePreviewText]);
  // 会话文件追上了（预览全被盖掉，或者新内容进来了）就收；终端渲染与原文对不上的零星几行不再多挂 4 秒
  useEffect(() => {
    if (settling && (livePreview.length === 0 || messages !== settleBase)) setSettling(false);
  }, [settling, settleBase, messages, livePreview.length]);

  // 「等你决定」：审批 > 启动信任 > 连接出问题 > 确认菜单（同一时刻只出一张卡）。
  // 屏上认出了审批菜单（menuPrompt）就按菜单原文给按钮，不再给「批准 / 拒绝」两个按键——
  // 各家审批多是带序号的菜单，只认回车 / 方向键 / 序号，按 y 不一定管用（2026-10-18 Claude 2.1.292 实测）
  // 旁路给了这次审批的结构化内容（命令原文 / 要改的差异）：卡片上画出来；能从聊天层答的直接给按钮
  const channelApproval = channel?.approval ?? null;
  const preview = approvalPreview(channelApproval);
  // 屏上菜单读不出问句（上方只有要点、标题已滚出屏）时，旁路给的一句话提示（如「Auto mode setup is ready for review」）当卡片标题，
  // 不再另画成预览框（2026-12-04 用户截图）
  const menuNotice =
    menuPrompt && !menuPrompt.question && channel?.turn?.status === "awaiting_approval" && preview?.kind === "text"
      ? shortNotice(preview.text)
      : null;
  // CLI 比 Mesa 核对过的新（cli-verified.ts）：卡上的选项是读屏认出来的，画面变了可能按不准，提醒一句
  const cliNewer = useCliNewer(agentId);
  // 风险提示（approval-risk.ts）：删文件 / 强推 / 项目外路径 / 看不见的字符…；有风险时不给「本会话都允许」
  const approvalCwd = cwd ? resolveChatCwd(cwd, homeDir ?? "") || null : null;
  const channelRisk = approvalRisk(channelApproval, approvalCwd, IS_WINDOWS);
  const channelChoices = channelApproval
    ? approvalChoices(channelApproval, agentId ?? null).filter((c) => !(channelRisk.noAlways && c.decision === "allow_always"))
    : [];
  // 原生 Claude 的审批：拒绝能带一句话交给模型（can_use_tool deny.message），它照着换做法、这一轮不停——
  // 卡开着时输入框里写的就是这句（Codex「No, and tell Codex what to do differently」、Claude Code 拒绝时 Tab 加说明同一用意）
  const denyWithText = channel?.kind === "claude-native";
  // 原生模式 Claude 的提问表单（AskUserQuestion 的题目结构由通道直接给）：照终端模式同一种表单画，答案一次经通道交回
  const nativeQs = useMemo(() => parseNativeQuestions(channelApproval?.questions), [channelApproval?.questions]);
  const [nativeAsk, setNativeAsk] = useState<{ id: string; st: NativeAskState } | null>(null);
  const nativeAskId =
    nativeQs.length > 0 && channelApproval?.replyable && channelApproval.requestId ? channelApproval.requestId : null;
  // 原生模式 Claude 的计划确认（ExitPlanMode 带方案全文、能从聊天答）
  const nativePlanId =
    nativeRuntimeKind(channel?.kind) && channelApproval?.plan && channelApproval.replyable && channelApproval.requestId
      ? channelApproval.requestId
      : null;
  const nativeAskState = nativeAskId
    ? nativeAsk?.id === nativeAskId
      ? nativeAsk.st
      : initialNativeAsk(nativeQs)
    : null;
  // 终端菜单的选项比旁路能回的多（Qwen 只收允许 / 拒绝）：让给下面照终端原文的菜单卡，命令原文照样画在卡上
  const menuOutgrows = Boolean(
    menuPrompt && !menuPrompt.ask && menuOutgrowsChannel(channel ?? null, agentId ?? null, menuPrompt.options.length),
  );
  // 计划模式写完方案、问要不要开工（plan-approval.ts，Claude / CodeBuddy / Gemini / Kimi）：卡上整篇方案 + 按方案开工 / 接着改方案
  const planMenu = isPlanMenu(menuPrompt ?? null, channelApproval?.toolName) ? menuPrompt! : null;
  const planChoices = planMenu ? planMenu.options.map((o, i) => planChoice(o, i)) : [];
  const planRevise = planChoices.find((c) => c.kind === "revise") ?? null;
  const revisePlan = (feedback: string) =>
    planRevise && onAnswerMenu?.(planRevise.index, { text: feedback, openFirst: planRevise.openFirst });
  function planDecision(menu: TuiMenu): ChatDecision {
    // 方案原文：旁路（Claude hooks）> 会话文件里写方案文件 / 结束计划的那次调用 > 屏上读得到的那一截
    const known = channelApproval?.plan ?? latestPlanText(messages);
    const text = known ?? menu.plan?.text ?? null;
    const file = channelApproval?.toolName === "ExitPlanMode" ? channelApproval.path : null;
    const pick = (c: { index: number; kind: string; tier: PermissionTierId | null }) => () =>
      onAnswerMenu?.(c.index, {
        // 开工 / 结束计划模式：键真按下去了，这段对话就不再是只讨论
        onDone:
          c.kind === "go" || c.kind === "leave"
            ? () => onPlanLeft?.(c.tier === "discuss" ? null : c.tier)
            : undefined,
      });
    return {
      key: `plan:${menu.options.join("|")}`,
      title: planMenuTitle(menu, Boolean(text)),
      hint: planStartBlocked
        ? "这是只讨论的目标 / 想法，这里不开工：要动手回项目页点「开工」，或把目标改成要验收的，在那边做"
        : cliNewer
        ? "这版 CLI Mesa 还没核对过：选项按终端原文认，按不对就点「露出终端」在终端里选"
        : "开工后这段对话接着按选的那一档走，不用重开；也可以在终端里答，哪边先答算哪边",
      options: [],
      plan: {
        text,
        fromScreen: !known && Boolean(text),
        path: file ? (file.split(/[\\/]/).pop() ?? file) : null,
        cwd,
        // 只讨论的目标 / 想法：开工、结束计划模式都不给（没有验收环，开工就直接改项目文件）
        go: planCardChoices(planChoices, planStartBlocked).go
          .map((c) => ({
            label: c.label,
            description: c.description,
            primary: c.index === menu.selected,
            title: `在终端菜单里选「${c.original}」`,
            onClick: pick(c),
          })),
        others: planCardChoices(planChoices, planStartBlocked).others
          .map((c) => ({ label: c.label, title: `${c.description}（终端里的「${c.original}」）`, onClick: pick(c) })),
        onRevise: planRevise
          ? (feedback) => {
              const t = planFeedbackText(feedback);
              if (t) revisePlan(t);
            }
          : null,
      },
    };
  }
  // 「终端在等你」通用卡（terminal-wait.ts）：认不出的确认、卡住、选择器开着、启动后停在没有输入框的画面上。
  // 原先这几种都自动弹出底部终端，2026-10-27 用户拍板改成卡片，去终端只在卡上由人点
  const showWaitCard =
    Boolean(waitScreen && running) &&
    ((attention === "confirm" && confirmAged) ||
      pickerOpen ||
      stuckWaiting ||
      (ptyQuiet && Boolean(waitScreen?.noInputBox) && quietScreenMayBeWaiting(channel, lastSentAt)));
  function waitDecision(screen: WaitScreen, detail?: string | null): ChatDecision {
    return {
      key: `wait:${screen.title}`,
      title: screen.title ? `终端在等你：${screen.title}` : `${agentLabel(agentId)} 在终端里等你处理`,
      detail: detail ?? null,
      hint: cliNewer
        ? "这版 CLI Mesa 还没核对过，下面是终端原文；按键直接发给终端，处理完卡片自己收起"
        : "Mesa 认不出这一步，下面是终端原文；按键直接发给终端，处理完卡片自己收起",
      options: [],
      screen: {
        lines: screen.lines,
        live: true,
        numbered: screen.numbered,
        links: screen.links,
        typeIn: screen.typeIn,
        horizontal: screen.horizontal,
        multiSelect: screen.multiSelect,
        tabKey: screen.tabKey,
        yesNo: screen.yesNo,
        keys: true,
        // Grok 非 prompt 态 Esc 会触发整进程退出确认（escInterruptSafe）
        esc: escInterruptSafe(agentId),
        onKey: (k) => onWaitKey?.(k),
        onOpenLink: (url) => onOpenLink?.(url),
      },
    };
  }
  // 一启动就退出、还没接上会话：退出码与终端最后几行（不再只在终端里留一行红字）
  const failureDecision: ChatDecision | null =
    launchFailure && !running
      ? {
          key: `launch-failed:${launchFailure.code}:${launchFailure.lines.join("\n")}`,
          tone: "error",
          title: `${agentLabel(agentId)} 没能启动`,
          detail: `它一启动就退出了${launchFailure.code > 0 ? `（退出码 ${launchFailure.code}）` : ""}。终端里的最后几行：`,
          hint: launchFailureHint(launchFailure.lines, launchFailure.code),
          options: [
            ...(onDismissLaunchFailure ? [{ label: "知道了", tone: "quiet" as const, onClick: onDismissLaunchFailure }] : []),
            ...(onLaunchAgain
              ? [{ label: "重新启动", primary: true, receipt: "已重新启动，等它起来", onClick: onLaunchAgain }]
              : []),
          ],
          screen: {
            lines: launchFailure.lines,
            live: false,
            numbered: 0,
            links: [],
            typeIn: false,
            keys: false,
            esc: false,
            onKey: () => {},
            onOpenLink: (url) => onOpenLink?.(url),
          },
        }
      : null;
  // Gemini 还没选认证方式：启动前就拦下了，卡上一键只改认证方式（先备份）再启动（2026-10-27 用户拍板）
  const blockDecision: ChatDecision | null =
    launchBlock?.kind === "gemini-auth" && !running
      ? {
          key: "launch-block:gemini-auth",
          title: "Gemini 还要设一下认证方式",
          detail: launchBlock.message,
          hint: "只改 ~/.gemini/settings.json 里认证方式这一项，改之前先备份，在连接页「恢复备份」能改回去；密钥照旧只在启动时交给它，不存进钥匙串",
          options: [
            ...(onDismissLaunchBlock ? [{ label: "先不用", onClick: onDismissLaunchBlock }] : []),
            ...(onFixGeminiAuth
              ? [
                  {
                    label: "设成 API Key 并启动",
                    primary: true,
                    title: "改 ~/.gemini/settings.json 的认证方式（先备份），然后启动 Gemini",
                    receipt: "已改认证方式（先备份了），正在启动",
                    onClick: onFixGeminiAuth,
                  },
                ]
              : []),
          ],
        }
      : null;
  // 认得出的首次启动屏：Gemini 要把密钥存进钥匙串、Cursor 要先登录
  const specialDecision: ChatDecision | null =
    !running || !specialScreen
      ? null
      : specialScreen.kind === "gemini-key-store"
        ? {
            key: "special:gemini-key-store",
            title: "Gemini 要把密钥存进系统钥匙串",
            detail:
              "Gemini 在问你要不要把这条连接的密钥存进系统钥匙串。Mesa 平时只在启动时把密钥交给它、不另外存；继续的话，以后在终端里单独运行 Gemini 也会用这把密钥。",
            hint: "不想存就点「取消」，再到连接页把这条连接「设为全局默认」：Gemini 改成直接用 Mesa 启动时交给它的密钥",
            options: [
              { label: "取消", title: "往终端按 Esc", onClick: () => onWaitKey?.("esc") },
              { label: "存进钥匙串并继续", primary: true, title: "往终端按回车", onClick: () => onWaitKey?.("enter") },
            ],
          }
        : {
            key: `special:cursor-login:${specialScreen.url ?? ""}`,
            title: "Cursor 要先登录",
            detail: specialScreen.url
              ? "已经给出登录链接：在浏览器里登录 Cursor 账号，登录好这张卡会自己收起。"
              : "Cursor CLI 只用 Cursor 自己的账号，第一次要在浏览器里登录一次。",
            hint: "也可以到「连接」页用官方账号登录 Cursor",
            options: [
              ...(onOpenProfiles ? [{ label: "去连接页", onClick: onOpenProfiles }] : []),
              specialScreen.url
                ? { label: "在浏览器打开登录页", primary: true, title: specialScreen.url, onClick: () => onOpenLink?.(specialScreen.url!) }
                : { label: "去浏览器登录", primary: true, title: "往终端按回车，Cursor 会打开浏览器", onClick: () => onWaitKey?.("enter") },
            ],
          };
  // 这次对话的工作目录里 AI 写了还没处理完的人工请求（2026-11-02）：对话里就能点开卡片回答，不用回收件箱
  const helpPending = useAppStore((s) => s.helpPending);
  const setHelpViewReq = useAppStore((s) => s.setHelpViewReq);
  const helpHere = cwd
    ? Object.entries(helpPending).find(([root]) => pathWithin(cwd, root, IS_WINDOWS))
    : undefined;
  const billingNotice = classifierBillingNotice(tuiNotice);
  // 「等你确认」只因为回复以问句收尾（没有菜单、旁路审批、hooks 说明）：在输入框里回话就行，不出批准卡
  const onlyAsked = !channelApproval && !confirmDetail && replyEndsWithQuestion(messages);
  const decision: ChatDecision | null =
    failureDecision
      ? failureDecision
      : blockDecision
      ? blockDecision
      : specialDecision
      ? specialDecision
      : // 方案确认排在旁路审批前：Qwen 的结束计划旁路只给「允许 / 拒绝」，屏上那张有几种开工法
    planMenu && !trustPrompt
      ? planDecision(planMenu)
      : nativePlanId && !trustPrompt
      ? {
          // 原生模式 Claude 的计划确认（ExitPlanMode 经通道来，方案全文在审批里）：开工 = 批准并按所选权限档接着走、接着改 = 带意见拒绝
          key: `native-plan:${nativePlanId}`,
          title: "方案写好了，要按它开工吗？",
          hint: planStartBlocked
            ? "这是只讨论的目标 / 想法，这里不开工：要动手回项目页点「开工」，或把目标改成要验收的，在那边做"
            : "开工后这段对话按你选的权限档接着走，不用重开",
          options: [],
          plan: {
            text: channelApproval?.plan ?? null,
            fromScreen: false,
            path: channelApproval?.path ? (channelApproval.path.split(/[\\/]/).pop() ?? channelApproval.path) : null,
            cwd,
            go: planStartBlocked
              ? []
              : [
                  {
                    label: "按方案开工（帮我批准）",
                    description: "日常操作自动放行，有风险才问你",
                    primary: true,
                    receipt: "已开工，日常操作自动放行",
                    onClick: () => {
                      void Promise.resolve(onChannelReply?.(nativePlanId, "allow")).then((ok) => {
                        if (ok === false) return;
                        onPlanLeft?.("auto");
                        onInlinePermission?.("auto");
                      });
                    },
                  },
                  {
                    label: "按方案开工（每次问我）",
                    description: "改文件、跑命令前都先问你",
                    primary: false,
                    receipt: "已开工，改文件、跑命令前会先问你",
                    onClick: () => {
                      void Promise.resolve(onChannelReply?.(nativePlanId, "allow")).then((ok) => {
                        if (ok === false) return;
                        onPlanLeft?.("ask");
                      });
                    },
                  },
                ],
            others: [],
            onRevise: (feedback: string) => {
              void onChannelReply?.(nativePlanId, "deny", undefined, feedback);
            },
            reviseReceipt: "已把意见交回去，它在改方案",
          },
        }
      : nativeAskId && nativeAskState && !trustPrompt
      ? {
          key: `native-ask:${nativeAskId}`,
          title: `${agentLabel(agentId)} 在问你`,
          options: [],
          ask: {
            form: nativeAskForm(nativeQs, nativeAskState),
            pending: false,
            onAction: (action: AskAction) => {
              const r = applyNativeAsk(nativeQs, nativeAskState, action);
              setNativeAsk({ id: nativeAskId, st: r.state });
              if (r.result?.kind === "submit") onChannelReply?.(nativeAskId, "allow", r.result.answers);
              else if (r.result?.kind === "cancel") onChannelReply?.(nativeAskId, "deny");
            },
          },
        }
      : channelApproval && channelChoices.length && !trustPrompt && !menuOutgrows
      ? {
          key: `channel:${channelApproval.requestId ?? ""}`,
          title: approvalTitle(channelApproval, agentLabel(agentId)),
          detail:
            channelApproval.kind === "execute"
              ? channelApproval.detail
              : channelApproval.path
                ? abbrevHome(channelApproval.path, homeDir ?? "", IS_WINDOWS)
                : channelApproval.detail,
          detailTitle: channelApproval.kind === "execute" ? null : channelApproval.path,
          detailMono: channelApproval.kind !== "execute" && Boolean(channelApproval.path),
          hint: isNativeRuntime ? null : "终端里也可直接操作",
          preview,
          risk: channelRisk.notes,
          lockOnReply: true,
          onReplyText: denyWithText
            ? (text: string) => void onChannelReply?.(channelApproval.requestId!, "deny", undefined, text)
            : null,
          options: channelChoices.map((c) => ({
            label: c.label,
            primary: c.primary,
            tone: c.decision === "deny" ? "deny" : undefined,
            title: c.title ?? approvalChoiceTitle(c.decision, denyWithText, channelApproval.alwaysLabel),
            receipt: c.receipt ?? approvalReceipt(c.decision, channelApproval.alwaysLabel),
            onClick: () => onChannelReply?.(channelApproval.requestId!, c.choiceId ?? c.decision),
          })),
        }
      : isQuestionApproval(channelApproval) && !menuPrompt && !trustPrompt
      ? // hooks 报来的提问（如 Claude AskUserQuestion）先等宽限期让专用表单卡认出来，免得先闪一下兜底卡；
        // OpenCode / Qwen / Codex 等非推断旁路立刻展示可交互提问卡
        channelInfersApproval(channel) && !confirmAged
        ? null
        : waitScreen
        ? {
            key: `question:${channelApproval?.requestId ?? ""}`,
            title: waitScreen.title ? `${agentLabel(agentId)} 在等你回答：${waitScreen.title}` : `${agentLabel(agentId)} 在等你回答`,
            detail: channelApproval?.detail ?? null,
            hint: "可直接用下方按键或输入框回答，也可以点右上角去终端操作；回答后自动继续",
            preview,
            options: [],
            screen: {
              lines: waitScreen.lines,
              live: true,
              numbered: waitScreen.numbered,
              links: waitScreen.links,
              typeIn: waitScreen.typeIn,
              horizontal: waitScreen.horizontal,
              multiSelect: waitScreen.multiSelect,
              tabKey: waitScreen.tabKey,
              yesNo: waitScreen.yesNo,
              keys: true,
              esc: escInterruptSafe(agentId),
              onKey: (k) => onWaitKey?.(k),
              onOpenLink: (url) => onOpenLink?.(url),
            },
          }
        : {
            key: `question:${channelApproval?.requestId ?? ""}`,
            title: `${agentLabel(agentId)} 在等你回答`,
            hint: "请在终端完成这份提问；回答后会自动继续同步",
            preview,
            options: [],
          }
      : attention === "confirm" && !menuPrompt && !trustPrompt && !onlyAsked && waitScreen
      ? // 宽限里先不出卡（菜单多半马上认出来），过了还认不出才出通用卡
        confirmAged
        ? waitDecision(waitScreen, confirmDetail ?? channelApproval?.detail ?? null)
        : null
      : attention === "confirm" && !menuPrompt && !trustPrompt && !onlyAsked
      ? {
          key: `approval:${confirmDetail ?? ""}`,
          title: channelApproval ? approvalTitle(channelApproval, agentLabel(agentId)) : `${agentLabel(agentId)} 在等你确认`,
          // 程序状态旁路（Grok）没有 hooks 日志，卡上写它自己报的那一句（「写一个探针文件」）
          detail: confirmDetail ?? channelApproval?.detail ?? "终端里有待处理的批准、登录或菜单选择",
          hint: extraHint,
          preview,
          risk: channelRisk.notes,
          options: [
            ...confirmChoices(confirmDetail).map((choice) => ({
              label: choice.label,
              primary: choice.key === "y",
              title: `往终端按 ${choice.key}`,
              onClick: () => onApprovalKey?.(choice.key),
            })),
            // Grok 非 prompt 态 Esc 会触发整进程退出确认（escInterruptSafe）：不给「取消」
            ...(escInterruptSafe(agentId)
              ? [{ label: "取消", title: "往终端按 Esc（取消当前提示）", onClick: () => onApprovalKey?.("esc") }]
              : []),
          ],
        }
      : trustPrompt
        ? {
            key: `trust:${trustPrompt.path ?? ""}`,
            // 标题是一句问话，路径另起一行等宽缩写（悬停看全路径）：原先整条路径塞在标题括号里，长了把问句挤断
            title: "信任这个目录吗？",
            detail: trustPrompt.path ? abbrevHome(trustPrompt.path, homeDir ?? "", IS_WINDOWS) : null,
            detailMono: Boolean(trustPrompt.path),
            detailTitle: trustPrompt.path ?? null,
            hint: `${agentLabel(agentId)} 启动前要你确认：信任后它可以读、改、运行这个目录里的文件；不信任会直接退出`,
            risk:
              homeDir && trustPrompt.path && samePath(trustPrompt.path, homeDir, IS_WINDOWS)
                ? ["这是你的主目录，范围很大：只是随便问问的话，可以改到「随手聊」目录再开始"]
                : null,
            options: [
              {
                label: "信任此目录",
                primary: true,
                title: `在终端菜单里选「${trustPrompt.options[trustPrompt.yesIndex]}」`,
                onClick: () => onAnswerTrust?.(true),
              },
              {
                label: "不信任，退出",
                tone: "deny",
                title: `在终端菜单里选「${trustPrompt.options[trustPrompt.noIndex]}」`,
                onClick: () => onAnswerTrust?.(false),
              },
            ],
          }
        : connIssue
          ? connIssueDecision(connIssue, agentLabel(agentId), {
              onSwitch: (id) => onSwitchConnection?.(id),
              onDismiss: () => onDismissConnIssue?.(),
              onOpenProfiles,
              onOpenNetwork: () => {
                const st = useAppStore.getState();
                st.setSettingsSectionReq("network");
                st.setPage("settings");
              },
            })
        : grokLoginStuck
          ? grokLoginDecision({
              onLogout: () => onGrokLogout?.(),
              onDismiss: () => onDismissGrokLogin?.(),
            })
        : menuPrompt?.ask
          ? {
              // Claude 的提问表单（AskUserQuestion，tui-ask.ts）：卡片照表单画，答法按表单的键走
              key: `ask:${menuPrompt.ask.kind === "question" ? menuPrompt.ask.question : "review"}`,
              title: menuPrompt.question ?? "Claude 在问你",
              options: [],
              ask: {
                form: menuPrompt.ask,
                pending: Boolean(menuPrompt.pending),
                onAction: (action) => onAnswerAsk?.(action),
              },
            }
        : menuPrompt
          ? {
              key: `menu:${menuPrompt.question ?? ""}:${menuPrompt.options.join("|")}`,
              title: menuPrompt.question ?? menuNotice ?? "终端里在等你选一项",
              detail: menuPrompt.detail,
              // 审批菜单：旁路给了要做的事（命令 / 差异）就画在卡上，选项仍照终端原文
              preview: channel?.turn?.status === "awaiting_approval" && !menuNotice ? preview : null,
              // 风险照样写（approval-risk.ts）；选项是终端原文，不像通道卡那样去掉「以后都允许」
              risk: channel?.turn?.status === "awaiting_approval" ? channelRisk.notes : null,
              hint: cliNewer
                ? "这版 CLI Mesa 还没核对过：选项照终端原文，按不对就点「露出终端」在终端里选"
                : "选项照终端原文；高亮的是终端当前默认的那一项",
              // 不替用户选：把 CLI 的选项原样摆出来（tui-menu.ts）
              options: menuPrompt.options.map((opt, i) => ({
                label: opt,
                primary: i === menuPrompt.selected,
                title: `在终端菜单里选「${opt}」`,
                onClick: () => onAnswerMenu?.(i),
              })),
            }
          : tuiNotice && billingNotice
            ? {
                // 认得出的「auto mode 分类器计费」说明（cli-notices.ts，2026-11-06）：中文说清不用处理，可勾以后自动略过
                key: `tui-notice:${tuiNotice.join("\n")}`,
                title: "Claude Code 的一条计费说明，不用处理",
                detail: classifierNoticeText(billingNotice.gateway),
                hint: "英文原文在终端里（点「露出终端」看）；以后自动略过可在设置「AI 与 Agent」里关掉",
                options: [
                  { label: "知道了，继续", primary: true, title: "往终端按回车", onClick: () => onApprovalKey?.("enter") },
                  {
                    label: "以后自动略过",
                    title: "这次继续，以后这条说明由 Mesa 替你按回车（只这一条）",
                    onClick: () => {
                      setClassifierNoticeAutoSkip(true);
                      onApprovalKey?.("enter");
                    },
                  },
                ],
              }
          : tuiNotice
            ? {
                // Claude 一轮中途弹的通知（2026-10-21：经第三方网关时 auto mode 分类器计费说明），按回车前这一轮停着；
                // 原先被当成面板、按钮是 Esc（按了是取消）
                key: `tui-notice:${tuiNotice.join("\n")}`,
                title: "终端里弹了一条提示，按回车才会接着做",
                detail: tuiNotice.join("\n"),
                hint: "提示原文照终端显示；只是说明，回车继续不改任何设置",
                options: [{ label: "继续", primary: true, title: "往终端按回车", onClick: () => onApprovalKey?.("enter") }],
              }
          : tuiPanel
            ? {
                // 面板开着时会话文件不动，原先这里一直写「正在生成回复」（2026-10-19 用户发 /cost 实测）
                key: "tui-panel",
                title: "这条命令的结果显示在终端的面板里",
                detail: "像 /cost、/usage 这类命令会在终端里打开一个面板，聊天层读不到里面的内容。看完关掉面板就能接着聊。",
                // Grok 非 prompt 态 Esc 会触发整进程退出确认（escInterruptSafe）：只留「露出终端 / 打开终端」
                options: escInterruptSafe(agentId)
                  ? [{ label: "关闭面板", title: "往终端按 Esc", onClick: () => onApprovalKey?.("esc") }]
                  : [],
              }
            : showWaitCard && waitScreen
              ? waitDecision(waitScreen)
              : null;
  // 出了新问题就滚到底：卡片贴着输入框，不能藏在视口外
  const decisionKey = decision?.key ?? null;
  useEffect(() => {
    if (decisionKey) requestAnimationFrame(scrollBottom);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [decisionKey]);

  async function sendFromComposer(text: string): Promise<string | null> {
    if (quotaResume) setQuotaResume(null);
    // 方案确认开着时（终端菜单或原生模式 ExitPlanMode），输入框里写的是对方案的意见：
    // 走方案卡的改方案出口，不让回车误触发「开工」或把意见当普通消息绕过审批
    if (decision?.plan?.onRevise) {
      const t = planFeedbackText(text);
      if (!t) return "写下要改哪里";
      decision.plan.onRevise(t);
      return null;
    }
    // 原生 Claude 审批开着时，输入框里写的话 = 带着这句拒绝（它照着换做法），不当新消息绕过这一问
    if (decision?.onReplyText) {
      decision.onReplyText(text);
      return null;
    }
    // 卡片上的选项带序号时，输入框里只打一个序号 = 选那一项（2026-10-28 用户截图：连接出错卡上想选第 1 项，打了「1」「2」
    // 却当成消息发给了一条钥匙已被拒的连接）。序号超出范围、或带别的字，照旧当回复发出
    const picked = decision && decisionShowsNumbers(decision) ? /^\s*([1-9])\s*$/.exec(text) : null;
    if (picked && decision!.options[Number(picked[1]) - 1]) {
      decision!.options[Number(picked[1]) - 1].onClick();
      return null;
    }
    // 提问表单开着时（终端读屏或原生模式 AskUserQuestion / Codex requestUserInput），输入框里写的就是当前题的自由回答；
    // 确认页没有地方写字，让人先在卡片上提交或取消
    if (decision?.ask) {
      if (decision.ask.pending) return "上一步还在交给终端，稍等一下再发";
      if (decision.ask.form.kind === "review") return "先在上面点「提交回答」或「整组不答」";
      // 只打一个序号 = 选这一题的第几项（同通用卡；卡上每项行尾标了序号）
      const n = /^\s*([1-9])\s*$/.exec(text);
      const form = decision.ask.form;
      if (n && Number(n[1]) <= form.options.length) {
        decision.ask.onAction({ kind: "pick", index: Number(n[1]) - 1 });
        return null;
      }
      if (form.secret) return "这一题是敏感输入，请在上方卡片的掩码输入框里填写";
      if (form.allowFree === false && form.options.length > 0) return "请从上方卡片的选项里点选，或输入对应序号";
      decision.ask.onAction({ kind: "text", text, submit: true });
      return null;
    }
    // 原生 ACP 回合未结束前协议拒收新 prompt：在发出前直接给清楚提示
    if (running && generating && midTurn.delivery === "blocked") {
      return "这一轮还没结束，等它结束或先点停止再发";
    }
    // 从聊天层开聊：记下这套搭配，下次在这个项目里点一下就能换回来（launch-combos.ts）
    if (launchPickOpen && launchPick && cwd && launchPick.profileId) {
      recordCombo(
        resolveChatCwd(cwd, homeDir),
        {
          agentId: launchPick.agentId,
          profileId: launchPick.profileId,
          model: launchPick.model.trim(),
          effort: launchPick.effort,
        },
        IS_WINDOWS,
      );
    }
    const event = slashHandoff(text, modelSwitch?.kind ?? null);
    if (event === "picker_model" && !isNativeRuntime) openPicker();
    setLastSentAt(Date.now());
    // 自己发一句 = 要看接下来的回复：不管刚才翻到哪里都回到底部、接着跟（同各家聊天应用；2026-10-28 用户：
    // 发第一条之后画面停在上面，还得手拖下来看回复）
    followRef.current = true;
    scrollBottom();
    return onSend(text);
  }
  sendFromComposerRef.current = sendFromComposer;

  const stopViaChannel = interruptRoute({
    agentId,
    nativeMode: Boolean(nativeOn),
    actualNativeRuntime: isNativeRuntime,
    splitRuntimeAgent: nativeRuntime(agentId),
    stopViaChannel: nativeStopViaChannel(agentId),
    channel,
  }).viaChannel;

  // 生成中又发一句：这家 CLI 怎么处理（下一步就交 / 这一轮说完再交 / 原生 ACP 等回合结束）、怎么「立即发送」
  const midTurn = midTurnSpec(agentId, {
    csiU: runtime?.submitCsiU ?? false,
    channelKind: channel?.kind ?? null,
    nativeMode: Boolean(nativeOn),
  });
  const sendNow = running && generating && onSendNow ? midTurn.sendNow : null;
  // 点过「立即发送」的那一轮不再给钮（那句还要等会话文件记下才从「排队」变正式，期间别让人连点）
  const [sentNowAt, setSentNowAt] = useState<number | null>(null);
  useEffect(() => {
    if (!generating) setSentNowAt(null);
  }, [generating]);
  function pressSendNow() {
    if (!sendNow) return;
    setSentNowAt(Date.now());
    onSendNow?.(sendNow.keys);
  }
  const note = queuedNote(midTurn);

  // 终端选中文字交给对话（终端会话「Mesa内嵌终端优化」的右键菜单 / 浮条 → 父级分派到这里）
  const externalToken = externalInsert?.token ?? null;
  useEffect(() => {
    if (!externalInsert) return;
    if (externalInsert.edit) setSeedInsert({ text: externalInsert.text, paths: [], edit: externalInsert.edit });
    else if (externalInsert.send) void onSend(externalInsert.text);
    else setSeedInsert(externalInsert.text);
    onExternalInsertConsumed?.();
    // 只在新请求到来时处理一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalToken]);
  const recallHistory = useMemo(() => userTextHistory(messages), [messages]);
  // 出图模式（ChatImageGen.tsx）：输入框胶囊、发前检查、没调用出图工具的提示、图下的模型名
  const imageGen = useChatImageGen({
    tabId,
    sessionId,
    agentId: agentId ?? null,
    skills,
    generating,
    attention,
  });
  const imageMissNotice = imageGen.missedNotice((said) => setSeedInsert({ text: said, paths: [] }));
  async function confirmRewind() {
    if (!rewindModal || rewindModal.loading || rewindModal.restoring) return;
    const { checkpoint, userText, preview, restoreToComposer } = rewindModal;
    const hasFileDiff = !preview || preview.files.length > 0;
    if (hasFileDiff && generating) return;
    setRewindModal((cur) => (cur ? { ...cur, restoring: true, error: null } : null));
    try {
      let summary = "";
      if (hasFileDiff) {
        const res = onRestoreCheckpoint
          ? await onRestoreCheckpoint(checkpoint)
          : await invoke<CheckpointRestoreResult>("checkpoint_restore", {
              sessionKey: checkpoint.sessionKey,
              checkpointId: checkpoint.id,
            });
        summary = formatRestoreSummary(res);
      }
      if (restoreToComposer && userText) {
        const gen = splitImageGenDirective(userText);
        if (gen) imageGen.composer.setOn(true);
        const text = gen ? gen.said : userText;
        const split = splitImagePaths(text);
        const docs = splitDocPaths(split.text);
        setSeedInsert({ text: docs.text, paths: [...split.images, ...docs.docs] });
      }
      setRewindModal(null);
      if (summary) setRewindNotice(summary);
    } catch (err) {
      setRewindModal((cur) =>
        cur ? { ...cur, restoring: false, error: `回退工作区文件失败：${String(err)}` } : null,
      );
    }
  }
  // 侧边「问它一句（不打断）」（ChatAsideCard.tsx）：不打断主对话、不覆盖主框草稿、支持 10 家 Agent 与卡内连续追问
  const asideProfileId = runtime?.status?.profileId ?? launchPick?.profileId ?? null;
  const asideModel =
    runtime?.status?.modelSeen ||
    runtime?.status?.model ||
    runtime?.status?.launchModel ||
    launchPick?.model?.trim() ||
    launchPick?.models[0] ||
    null;
  const insertAsideToMain = useCallback((text: string) => setSeedInsert({ text, paths: [] }), []);
  const focusMainComposer = useCallback(() => setComposerFocus((v) => v + 1), []);
  const aside = useChatAside({
    sessionId,
    sessionFile,
    agentId: agentId ?? launchPick?.agentId ?? runtime?.status?.agentId ?? null,
    profileId: asideProfileId,
    model: asideModel,
    cwd: cwd ?? null,
    messages,
    containerWidth: rootWidth,
    asideSlot,
    toggleRequest: asideToggleRequest,
    embedded: asideEmbedded,
    embeddedOpen: asideEmbeddedOpen,
    askRequest: asideAskRequest,
    onRequestOpen: onAsideRequestOpen,
    onRequestClose: onAsideRequestClose,
    onSummaryChange: onAsideStateChange,
    onInsertToMain: insertAsideToMain,
    onPromoteToMain: onAsidePromoteToMain,
    onReturnFocus: focusMainComposer,
  });
  const composerCommands = useMemo(
    () => (readOnly ? [...mesaCommands, aside.command] : [...mesaCommands, aside.command, imageGen.command]),
    // command 每次渲染重建，只按它的提示字变
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mesaCommands, readOnly, aside.command, imageGen.command.hint],
  );

  // 项目表（项目芯片弹层、权限菜单拿哪件事举例、「最近用过」标题里的项目名都要）
  const projectsVersion = useAppStore((s) => s.projectsVersion);
  const [projects, setProjects] = useState<ProjectDto[]>([]);
  useEffect(() => {
    let cancelled = false;
    invoke<ProjectDto[]>("list_projects")
      .then((list) => {
        if (!cancelled) setProjects(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [projectsVersion]);
  const [resolvedGitRepo, setResolvedGitRepo] = useState<string | null>(null);
  const showProjectPicker = Boolean(cwd && launchPick?.editable && !running && messages.length === 0);
  useEffect(() => {
    if (!showProjectPicker || !cwd) setResolvedGitRepo(null);
  }, [showProjectPicker, cwd]);
  const projectDisplayCwd = showProjectPicker && resolvedGitRepo ? resolvedGitRepo : cwd;
  const chatDir = resolveChatCwd(projectDisplayCwd, homeDir);
  const workContext = starterContextFor(chatDir, projects, IS_WINDOWS);
  const cwdLabel = projectDisplayCwd
    ? cwdChipLabel({ cwd: projectDisplayCwd, home: homeDir, projectPaths, recentRepos, isWindows: IS_WINDOWS })
    : "";

  // 权限写在输入框身上：切到完全访问时上沿细线亮一下、只讨论虚线框（其余档不加东西）
  const launchAgentLabel = AGENTS.find((a) => a.id === launchPick?.agentId)?.label ?? "这家 CLI";
  const launchAgentVersion = useAppStore((s) => s.agents.find((a) => a.id === launchPick?.agentId)?.version ?? null);
  // 纯协议运行时及连着的 Codex 通道直接走官方协议原地热切权限（不走 /permissions 读屏路径，不拉起后台 TUI）
  const codexChannelInline = channel?.kind === "codex" && channel.connection === "connected";
  const inlinePermission = launchPick
    ? isNativeRuntime || codexChannelInline
      ? nativeInlinePermissionSpec(channel?.kind, launchPick.agentId)
      : inSessionPermissionSwitch(launchPick.agentId, launchAgentVersion)
    : null;
  const permTier =
    launchPick && !readOnly
      ? effectivePermissionTier(launchPick.permission, launchPick.permissionMode, launchPick.permissionNote)
      : null;
  const composerTone = permTier === "full" ? "full" : permTier === "discuss" || readOnly ? "discuss" : null;
  // 权限字平时灰；人亲手切到完全访问时与输入框上沿细线同一下亮 caution（2026-10-23 用户）。
  // 只认人换档：切换对话、刚打开时档位读进来都不亮（2026-10-25 用户：每切一段对话都亮很难看）
  const [fullPickSeq, setFullPickSeq] = useState(0);
  const toneFlash = useFlashOnSeq(fullPickSeq);
  const {
    preview: composerMeterPreview,
    showPreview: showComposerMeter,
    clearPreview: clearComposerMeter,
  } = useComposerMeterPreview();
  const pickPermission = onPickLaunch
    ? (
        permission: "discuss" | "write_tree",
        mode?: NativePermissionMode | null,
        chosen?: "discuss" | NativePermissionMode,
      ) => {
        onPickLaunch.permission(permission, mode);
        // 人亲手选的档按连接记：完全访问记下，之后这条连接开的对话默认完全访问；换成别的档（含会话内切回无启动参数的请求批准）就忘掉
        if (launchPick && launchPick.rememberPermission) {
          rememberChatPermission(launchPick.profileId, permission, chosen === "discuss" ? null : (chosen ?? mode));
        }
        if (permission === "write_tree" && mode === "full" && permTier !== "full") setFullPickSeq((n) => n + 1);
      }
    : undefined;
  // ⇧Tab 轮换权限：只在开聊前（开聊后换档要重开，留给菜单里那条确认）
  async function cyclePermission() {
    if (!launchPick || !pickPermission) return;
    const next = nextPermissionTier(permTier, (id) =>
      id === "discuss" ? launchPick.readonlySupported : launchPick.permissionModes.includes(id),
    );
    if (!next) return;
    if (next === "full" && !(await confirmPermissionChoice(launchAgentLabel, "full", false, launchPick?.rememberPermission))) return;
    if (next === "discuss") pickPermission("discuss", null);
    else pickPermission("write_tree", next);
  }

  // 输入框里有图、当前模型确知看不了图：附件下面说一句（模型能力库，ChatModelMenu 查）
  const [imageKind, setImageKind] = useState<"plain" | "marks" | null>(null);
  const [imageWarning, setImageWarning] = useState<string | null>(null);

  // 「最近在这个项目用过」的搭配：连接已删的不列
  const storeProfiles = useAppStore((s) => s.profiles);
  const combos = useMemo(
    () =>
      launchPickOpen && chatDir
        ? readCombos(chatDir, IS_WINDOWS).filter((c) =>
            storeProfiles.some((p) => p.id === c.profileId && p.agent === c.agentId),
          )
        : [],
    // launchPick 变了（刚开过聊、换了项目）重新读
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [launchPickOpen, chatDir, storeProfiles, launchPick?.agentId, launchPick?.profileId],
  );
  const contextSnapshot = useMemo(() => lastContextSnapshot(messages), [messages]);
  const channelUsage = channelContextUsage(channel);
  const contextUsed = contextSnapshot?.used ?? lastContextTokens(messages) ?? channelUsage?.used ?? null;

  // 回到一段很长的对话、缓存多半已过期：框上方提醒一句「这一发会整段重读，先压缩？」（prompt-cache.ts）。
  // 只提醒不拦：照常发送就照常发；点过「照常发送」同一轮不再说
  const compactRun = mesaCommands.find((c) => c.cmd === "/compact")?.run ?? null;
  const cacheAccount =
    storeProfiles.find((p) => p.id === runtime?.status?.profileId)?.accountType ?? null;
  const cacheInput = {
    agentId: agentId ?? "",
    accountType: cacheAccount,
    lastAt: lastMessageAt(messages),
    tokens: contextUsed,
  };
  const coldAt = coldCacheAt(cacheInput);
  const [, setColdTick] = useState(0);
  useEffect(() => {
    if (coldAt === null) return;
    const wait = coldAt - Date.now();
    if (wait <= 0) return;
    const t = window.setTimeout(() => setColdTick((n) => n + 1), wait + 1000);
    return () => window.clearTimeout(t);
  }, [coldAt]);
  const [coldDismissed, setColdDismissed] = useState<string | null>(null);
  const [acpPlanDismissed, setAcpPlanDismissed] = useState<string | null>(null);
  const coldHint =
    running && !generating && !decision && compactRun
      ? coldCacheHint({ ...cacheInput, now: Date.now() })
      : null;
  // 接力：换配置层选了「换一家接着做」，发下一句时才交接——输入框上挂一行说清楚，可撤
  const relayLoadRef = useRef(onRelayLoad);
  relayLoadRef.current = onRelayLoad;
  const relayPickRef = useRef(onRelayPick);
  relayPickRef.current = onRelayPick;
  const relayLoad = useCallback(() => relayLoadRef.current?.(), []);
  const relayPickStable = useCallback((t: RelayTarget | null) => relayPickRef.current?.(t), []);
  const relayMenu =
    relay?.available && onRelayPick ? { state: relay, onPick: relayPickStable, onLoad: relayLoad } : null;
  const relayNotice: ComposerNotice | null = relay?.pick
    ? {
        text: relayChipText(relay.pick, agentLabel(relay.pick.agentId)),
        title: "Mesa 写一份交接简报（项目 .ccode/ 下）交给它",
        actions: [{ label: "不换了", onClick: () => relayPickStable(null) }],
      }
    : null;
  // 退出 Mesa 时做到一半：接回由人点，点了发一句固定的话让它先核对做到哪
  const cutOffNotice: ComposerNotice | null =
    cutOffAtQuit && !running
      ? {
          text: "上次退出 Mesa 时，这一轮还没做完",
          title: `退出时它正在做事，做到一半停下了。点「让它接着做」会接回这段对话并发一句：\n${CUT_OFF_CONTINUE_TEXT}`,
          actions: [
            { label: "让它接着做", onClick: () => void sendFromComposer(CUT_OFF_CONTINUE_TEXT), primary: true },
            { label: "不用了", onClick: () => onDismissCutOff?.() },
          ],
        }
      : null;
  const cacheNotice: ComposerNotice | null =
    coldHint && coldHint.key !== coldDismissed
      ? {
          text: `离上一轮已过 ${idleLabel(coldHint.idleMinutes)}，缓存多半已过期：下一句会把约 ${contextFmtTokens(coldHint.tokens)} token 的整段对话重新读一遍`,
          title:
            "模型服务端的提示缓存过期后，下一次请求按全价重读整段历史（官方订阅约 1 小时过期，API 密钥约 5 分钟）。" +
            "先压缩：把历史压成摘要再接着聊，之后每句都便宜；照常发送：保留全文，只这一句贵。",
          actions: [
            { label: "先压缩", onClick: compactRun!, primary: true },
            { label: "照常发送", onClick: () => setColdDismissed(coldHint.key) },
          ],
        }
      : null;

  // Mesa 经典框下控件行（统一贴在输入框正下方）：左「权限 · 项目 · 分支/改动」，右「上下文 · 额度 · 模型」
  const metaSlotted = !emptyLayout && !slidingFromEmpty && Boolean(metaSlots?.left && metaSlots?.right);
  const gitChip =
    showStatusMeta && !showProjectPicker && git?.isRepo ? (
      <button
        type="button"
        onClick={onOpenGit}
        title={[
          git.files.length > 0 ? `${git.files.length} 个文件有改动` : "没有未提交的改动",
          git.ahead > 0 ? `${git.ahead} 个提交还没推送` : null,
          git.behind > 0 ? `远程有 ${git.behind} 个新提交还没拉取` : null,
          "点击打开改动面板：看 diff、提交、推送",
        ]
          .filter(Boolean)
          .join("\n")}
        className="flex min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
      >
        <span className="flex min-w-0 items-center gap-1 text-l2">
          <GitBranch size={11} strokeWidth={1.6} aria-hidden="true" className="shrink-0" />
          <span className="min-w-0 max-w-[10rem] truncate">{git.branch || "HEAD"}</span>
        </span>
        {git.files.length > 0 && (
          <span className="flex shrink-0 items-center gap-1 font-mono tabular-nums">
            <span className="text-add">+{git.add}</span>
            <span className="text-del">−{git.del}</span>
          </span>
        )}
      </button>
    ) : null;
  const permissionControl =
    launchPick && !readOnly && (launchPickOpen || resumePickOpen || launching || running || canResume) ? (
      <ChatPermissionBadge
        agentLabel={launchAgentLabel}
        agentId={launchPick.agentId}
        context={workContext}
        cycleHint={launchPickOpen || resumePickOpen}
        permission={launchPick.permission}
        mode={launchPick.permissionMode}
        modes={launchPick.permissionModes}
        readonlySupported={launchPick.readonlySupported}
        note={launchPick.permissionNote}
        remember={launchPick.rememberPermission}
        observed={running ? launchPick.observedTier : null}
        editable={launchPickOpen || resumePickOpen || (!running && canResume)}
        onPermission={pickPermission}
        live={running && onRestartPermission ? { busy: generating, onRestart: onRestartPermission } : null}
        inline={running && inlinePermission && onInlinePermission ? { spec: inlinePermission, onSwitch: onInlinePermission } : null}
        cycleOnly={PERMISSION_CYCLE_ONLY.has(launchPick.agentId)}
        flash={toneFlash}
        align="left"
      />
    ) : null;
  const metaLeft = (
    <>
      {permissionControl}
      {showProjectPicker && cwd ? (
        <>
          <ChatProjectPicker
            cwd={projectDisplayCwd ?? cwd}
            homeDir={homeDir}
            label={cwdLabel}
            projects={projects}
            recentRepos={recentRepos ?? []}
            isWindows={IS_WINDOWS}
            onPick={(pick) => onPickDir?.(pick)}
            onChooseFolder={() => onChooseCwd?.()}
            onNewProject={onNewProject}
          />
          <ChatBranchPicker
            cwd={cwd}
            homeDir={homeDir}
            isWindows={IS_WINDOWS}
            onResolvedRepo={setResolvedGitRepo}
            onPickWorktree={(worktreePath, repoPath) =>
              onPickDir?.({ kind: "worktree", path: worktreePath, repoPath })
            }
          />
        </>
      ) : (
        <>
          {cwd && (
            <span className="flex min-w-0 items-center gap-1 px-1 text-micro text-l3" title={cwd}>
              <Folder size={11} strokeWidth={1.6} aria-hidden="true" className="shrink-0 text-l4" />
              <span className="min-w-0 max-w-[10rem] truncate">{cwdLabel}</span>
            </span>
          )}
          {gitChip}
        </>
      )}
      {statusNote ? (
        <span
          className="ml-1 min-w-0 truncate text-micro text-l4"
          title={statusNote === "等待会话文件" ? "会话文件还没出现；Agent 起来后会自动接上" : statusNote}
        >
          {statusNote}
        </span>
      ) : null}
      {readOnly && (
        <span
          className="ml-1 shrink-0 rounded-md bg-inset px-1.5 py-0.5 text-micro text-warn-text"
          title={
            readonlySupported
              ? `${readOnlyFork ? "该分叉会话" : "这段对话"}启用了 Agent 原生只读/计划模式`
              : "该 Agent 没有原生只读参数，仅提供提示约束"
          }
        >
          {readOnlyFork ? "只读分叉" : "只读"}
        </span>
      )}
      {readOnly && (
        <button
          type="button"
          onClick={onAllowWrite}
          className="shrink-0 rounded px-1 text-micro text-warn-text hover:bg-hover"
        >
          允许修改
        </button>
      )}
    </>
  );
  // 「模型 · 思考」菜单 + 当前账号订阅余量/网关余额静默单环 + 居中/滑动期常显上下文饼盘
  const activeQuotaProfileId =
    (launchPickOpen || resumePickOpen || launching) && launchPick?.profileId
      ? launchPick.profileId
      : runtime?.status?.profileId ?? launchPick?.profileId ?? null;
  const activeContextModel =
    (launchPickOpen || resumePickOpen || launching) && launchPick
      ? launchPick.model.trim() || launchPick.models[0] || null
      : runtime?.status?.modelSeen ||
        runtime?.status?.model ||
        runtime?.status?.launchModel ||
        launchPick?.model?.trim() ||
        launchPick?.models[0] ||
        null;
  const [inlineContextState, setInlineContextState] = useState<{ key: string; win: number | null }>(() => {
    const c = cachedComboSurface(activeQuotaProfileId, activeContextModel);
    return {
      key: activeQuotaProfileId ? `${activeQuotaProfileId}\t${activeContextModel ?? ""}` : "",
      win: c?.context && c.context > 0 ? c.context : null,
    };
  });
  const inlineComboKey = activeQuotaProfileId ? `${activeQuotaProfileId}\t${activeContextModel ?? ""}` : "";
  const cachedInlineWin = (() => {
    const c = cachedComboSurface(activeQuotaProfileId, activeContextModel);
    return c?.context && c.context > 0 ? c.context : null;
  })();
  const inlineContextWindow =
    (inlineContextState.key === inlineComboKey ? inlineContextState.win : cachedInlineWin) ??
    channelUsage?.window ??
    null;
  useEffect(() => {
    if (metaSlotted || !activeQuotaProfileId) return;
    const key = `${activeQuotaProfileId}\t${activeContextModel ?? ""}`;
    let cancelled = false;
    invoke<import("../types").ComboSurfaceDto>("combo_surface", {
      profileId: activeQuotaProfileId,
      model: activeContextModel,
    })
      .then((c) => {
        cacheComboSurface(activeQuotaProfileId, activeContextModel, c);
        if (!cancelled) {
          setInlineContextState({ key, win: c?.context && c.context > 0 ? c.context : null });
        }
      })
      .catch(() => {
        if (!cancelled) setInlineContextState({ key, win: null });
      });
    return () => {
      cancelled = true;
    };
  }, [metaSlotted, activeQuotaProfileId, activeContextModel]);
  const activeContextAgent = launchPick?.agentId ?? runtime?.status?.agentId ?? "";
  const inlineLocalBreakdown = useMemo(
    () =>
      !metaSlotted && contextUsed && contextUsed > 0 && messages.length > 0
        ? estimateLocalBreakdown(messages, contextUsed, inlineContextWindow)
        : null,
    [metaSlotted, messages, contextUsed, inlineContextWindow],
  );
  const inlineContextRing =
    !metaSlotted &&
    inlineContextWindow &&
    (contextUsed || contextUsageSupported(activeContextAgent)) ? (
      <ContextRing
        showPercent
        ratio={Math.min(1, (contextUsed ?? 0) / inlineContextWindow)}
        used={contextUsed ?? 0}
        window={inlineContextWindow}
        agentId={activeContextAgent}
        breakdown={breakdownRequest(runtime?.status ?? null)}
        localBreakdown={inlineLocalBreakdown}
        running={running}
        busy={generating}
        onCompact={mesaCommands.find((c) => c.cmd === "/compact")?.run ?? null}
        snapshot={contextSnapshot}
        onMeterPreview={showComposerMeter}
        onMeterClear={clearComposerMeter}
      />
    ) : null;
  const quotaRing = activeQuotaProfileId ? (
    <ChatQuotaRing
      profileId={activeQuotaProfileId}
      onMeterPreview={showComposerMeter}
      onMeterClear={clearComposerMeter}
    />
  ) : null;

  const modelControl =
    (launchPickOpen || resumePickOpen || launching) && onPickLaunch ? (
      <ChatModelMenu
        kind="launch"
        pick={launchPick!}
        onAgent={onPickLaunch.agent}
        onProfile={onPickLaunch.profile}
        onModel={onPickLaunch.model}
        onEffort={onPickLaunch.effort}
        onPermission={pickPermission ?? onPickLaunch.permission}
        combos={combos}
        combosWhere={cwdLabel || null}
        onCombo={onPickLaunch.combo}
        relay={launchPick?.resumePick ? relayMenu : null}
        imageKind={imageKind}
        onImageWarning={setImageWarning}
        onOpenTerminal={onOpenTerminal}
        native={native}
        align="right"
        onOpenChange={setModelMenuOpen}
      />
    ) : (running || canResume) && runtime && onTuiCommand ? (
      <ChatModelMenu
        kind="runtime"
        channel={channel}
        live={running}
        status={runtime.status}
        profileModels={runtime.profileModels}
        modelSwitch={modelSwitch ?? null}
        effort={runtime.effort}
        submitCsiU={runtime.submitCsiU}
        onTuiCommand={onTuiCommand}
        onPicker={openPicker}
        contextUsed={contextUsed}
        contextWindowFallback={channelUsage?.window ?? null}
        contextSnapshot={contextSnapshot}
        showRing={false}
        onCompact={mesaCommands.find((c) => c.cmd === "/compact")?.run ?? null}
        onRelaunch={runtime.onRelaunch}
        onInlineSwitch={runtime.onInlineModelEffort}
        onSwitchConnection={onSwitchConnection && runtime.status?.sessionId ? onSwitchConnection : null}
        busy={generating}
        relay={relayMenu}
        imageKind={imageKind}
        onImageWarning={setImageWarning}
        onOpenTerminal={onOpenTerminal}
        native={native}
        align="right"
        onOpenChange={setModelMenuOpen}
        next={
          !running && canResume && launchPick && onPickLaunch
            ? {
                models: launchPick.models,
                model: launchPick.model,
                onModel: onPickLaunch.model,
                effortLevels: launchPick.effortLevels,
                effortReason: launchPick.effortReason,
                effortProbeNote: launchPick.effortProbeNote,
                effort: launchPick.effort,
                onEffort: onPickLaunch.effort,
              }
            : null
        }
      />
    ) : null;
  const metaRight = (
    <>
      {launchPick?.autoNote && (
        <span className="shrink-0 animate-pulse-brief text-micro text-l4">{launchPick.autoNote}</span>
      )}
      {showStatusMeta ? inlineContextRing : null}
      {showStatusMeta ? quotaRing : null}
      {modelControl}
    </>
  );

  const showOverviewCard = emptyLayout && newChatOverviewOn && !launchPick?.resumeSessionId;
  const activeEffortValue =
    (launchPickOpen || resumePickOpen || launching) && launchPick
      ? launchPick.effort
      : (runtime?.status?.effortOverride ?? runtime?.status?.effortSeen ?? launchPick?.effort ?? "");
  const activeEffortLevels =
    (launchPickOpen || resumePickOpen || launching) && launchPick
      ? launchPick.effortLevels
      : (runtime?.effort?.levels ?? launchPick?.effortLevels ?? []);
  const activeEffortTone = effortTone(effortDepth(activeEffortValue, activeEffortLevels), activeEffortValue);

  return (
    <div
      ref={rootRef}
      data-chat-drop="1"
      className="relative flex h-full min-h-0 w-full bg-chat-canvas"
    >
      <div className="ccode-chat-host relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {/* 新对话极简地平光晕（2026-12-06 用户拍板）：只在空态柔和托起底部微光，开聊后自动卸载零开销 */}
      {emptyLayout && newChatHorizonOn && (
        <div aria-hidden="true" data-new-chat-horizon="1" className="ccode-new-chat-horizon" />
      )}
      {searchOpen && <ChatSearch messages={messages} request={searchRequest} hasOlder={hasOlder} loadingOlder={loadingOlder}
        onLoadOlder={onLoadOlder ? () => { followRef.current = false; void loadOlder(); } : undefined}
        onFocus={focusMessage}
        onClose={() => { setSearchOpen(false); setFocus(null); setComposerFocus((value) => value + 1); }} />}
      {!emptyLayout && !searchOpen && outlineItems.length >= CHAT_OUTLINE_MIN_TURNS && (
        <ChatOutlineButton
          items={outlineItems}
          activeIndex={outlineActiveIndex}
          viewportHeight={scrollViewportHeight}
          onJump={(idx) => {
            outlineJumpLockUntilRef.current = performance.now() + 450;
            setOutlineActiveIndex(idx);
            focusMessage(idx, "");
          }}
        />
      )}
      {dropHover && (
        <div className="pointer-events-none absolute inset-2 z-40 flex items-center justify-center rounded-lg border-2 border-dashed border-cta/60 bg-chat-canvas/85">
          <p className="text-sm text-l2">松开，添加到消息里</p>
        </div>
      )}
      {/* 聊天头部整条取消（2026-09-13）：标题归标签条，身份/模型/目录/状态点归底部状态栏
          （chat 变体）——两行头部与它们完全重复。原头部独有功能就近收编：
          停止 → 发送钮同体（正在生成变「进行中」符号钮，点击往终端发 Esc 暂停，会话保留）；
          只读分叉/允许修改与未就绪状态注记 → 输入框左下角 micro 行；
          ＋ 只插入技能/MCP；分叉和回放在启动行 ⋯。
          「等你决定」（信任 / 确认菜单 / 审批）原是这里的三种横条，2026-10-17 第一期合成对话末尾的
          ChatDecisionCard，贴着输入框（docs/design-chat-layer.md §5）。 */}

      <div
        ref={scrollRef}
        onWheel={() => {
          scrollInputAtRef.current = performance.now();
          outlineJumpLockUntilRef.current = 0;
        }}
        onTouchStart={() => {
          scrollInputAtRef.current = performance.now();
          outlineJumpLockUntilRef.current = 0;
        }}
        onKeyDown={() => {
          scrollInputAtRef.current = performance.now();
          outlineJumpLockUntilRef.current = 0;
        }}
        onPointerDown={(e) => {
          // 「回到最新」浮钮本身不算翻动
          if (!(e.target as HTMLElement).closest?.("[data-scroll-control]")) {
            scrollInputAtRef.current = performance.now();
            outlineJumpLockUntilRef.current = 0;
          }
        }}
        onScroll={() => {
          const el = scrollRef.current;
          if (!el) return;
          // 切到终端层 / 别的标签时整层 display:none，WebKit 把滚动位置清成 0 并发一次 scroll：这不是人翻的，
          // 跟底与否、「回到最新」都不动（切回来由 useReadingAnchor 放回原处）
          if (el.clientHeight === 0) return;
          // 滚动条「闲置淡出」：滚动期间打标，停 0.9s 摘掉（样式见 App.css .ccode-chat-scroll）
          el.dataset.scrolling = "1";
          if (scrollFadeTimer.current) clearTimeout(scrollFadeTimer.current);
          scrollFadeTimer.current = setTimeout(() => {
            delete el.dataset.scrolling;
          }, 900);
          const atBottom = nearBottom(el);
          // 跟着底时只有往上挪了才算人要离开：贴底之后内容又在上方长高（整段记录接上、窗口换段）也会发一次滚动事件，
          // 那时离底远了但位置没往上走，照旧跟底——原先这一下就断了跟底，画面停在中间一帧再跳回底（2026-10-26 实测）
          const now = performance.now();
          const pulledBack =
            followRef.current &&
            !atBottom &&
            now - stuckAtRef.current < STICK_GRACE_MS &&
            scrollInputAtRef.current < stuckAtRef.current;
          if (pulledBack && restickRef.current < MAX_RESTICK) {
            restickRef.current += 1;
            requestAnimationFrame(() => {
              const cur = scrollRef.current;
              if (cur && followRef.current) cur.scrollTop = cur.scrollHeight;
            });
          } else {
            followRef.current = atBottom || (followRef.current && el.scrollTop >= lastScrollTopRef.current - 1);
          }
          lastScrollTopRef.current = el.scrollTop;
          setAwayFromBottom(farFromBottom(el));
          setAtEnd(el.scrollHeight - el.scrollTop - el.clientHeight < 2);
          if (atBottom) setHasNew(false);
          scheduleOutlineSync();
        }}
        // 浏览器自带的滚动锚定关掉，由 useReadingAnchor 一家做（两家叠着会补两遍）
        className={
          emptyLayout
            ? showOverviewCard
              ? "ccode-chat-scroll relative z-10 min-h-0 flex-1 overflow-auto [overflow-anchor:none]"
              : "relative z-10 min-h-0 flex-[0.75_1_0]"
            : "ccode-chat-scroll relative z-10 min-h-0 flex-1 overflow-auto [overflow-anchor:none]"
        }
      >
        {/* 栏宽跟聊天字号走（App.css .ccode-chat-column，回答一行约 52 字），与输入框、底部状态栏同一条中轴：
            外层 px-4、内层不再加内边距，和 ChatComposer 同构——正文左缘、气泡右缘与输入框两边对齐（2026-10-25） */}
        <div className="flex min-h-full flex-col px-4">
        <div className="ccode-chat-column mx-auto flex w-full flex-1 flex-col pb-6 pt-8">
          {emptyLayout && (
            // 空态问候 + 可折叠科研概览卡（2026-12-06 用户拍板）：
            // 有概览卡时采用固定顶锚点（不用 my-auto），点击热力图展开当日对话时整张卡纹丝不动不抖动，
            // 仅由下方抽屉自然向下延展；收起概览卡时保持经典垂直居中空态
            <div
              ref={greetRef}
              className={`mx-auto flex w-full flex-col gap-3 ${
                showOverviewCard
                  ? "max-w-[40rem] pb-8 pt-6"
                  : "mt-auto max-w-[45rem] pb-5"
              }`}
            >
              <div className="flex items-center justify-between gap-3 px-1">
                <div className="flex items-baseline gap-3 text-xl font-medium tracking-tight text-l1">
                  <MesaMark
                    light={isLightTheme(theme)}
                    blink
                    className="h-[0.85em] w-auto shrink-0"
                  />
                  <span>{chatGreeting(new Date().getHours())}</span>
                </div>
                {!launchPick?.resumeSessionId && (
                  <button
                    type="button"
                    onClick={() => {
                      void useAppStore
                        .getState()
                        .updateSettings({ newChatOverview: !newChatOverviewOn })
                        .catch(() => {});
                    }}
                    className="rounded-md border border-hairline/75 bg-l1/[0.03] px-2 py-0.5 text-micro text-l3 transition-colors hover:border-hairline hover:bg-hover hover:text-l1"
                  >
                    {newChatOverviewOn ? "收起概览" : "显示概览"}
                  </button>
                )}
              </div>
              {showOverviewCard && <NewChatOverviewCard />}
            </div>
          )}
          {state === "idle" && messages.length === 0 ? (
            stuckWaiting && !decision ? (
              <div className="flex flex-1 flex-col items-center justify-center pb-20 text-center">
                <p className="max-w-md text-sm text-warn-text">
                  {CHAT_NO_SESSION_TEXT}
                  ——信任此目录 / 登录 / 菜单选择通常在终端里
                </p>
                <div className="mt-3 flex items-center gap-2">
                  {onTogglePeek && (
                    <button
                      type="button"
                      onClick={onTogglePeek}
                      className="rounded-md border border-field bg-raised px-3 py-1.5 text-xs text-l2 hover:bg-inset hover:text-l1"
                    >
                      {peek ? "终端已露出" : "露出终端"}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={onOpenTerminal}
                    className="rounded-md border border-field bg-raised px-3 py-1.5 text-xs text-l2 hover:bg-inset hover:text-l1"
                  >
                    打开终端处理
                  </button>
                </div>
              </div>
            ) : null
          ) : state === "detecting" && messages.length === 0 ? (
            <div className="flex flex-1 items-center justify-center pb-20 text-sm text-l4">
              正在连接当前会话…
            </div>
          ) : messages.length === 0 ? (
            <div className="flex flex-1" />
          ) : (
            // 点对话里的图 = 接着改：放进输入框、展开看图标注台（ChatMarkdown ChatImageEditContext）
            <ChatImageEditContext.Provider value={editImage}>
            <ChatImageCaptionContext.Provider value={imageGen.captions}>
            <ChatStepStartContext.Provider value={stepStart}>
            <ChatCardReplyContext.Provider value={sendFromCard}>
            <StableConversationView
              messages={shownMessages}
              stickToBottom={stickToBottom}
              cwd={cwd}
              focusIndex={focusIndex < 0 ? -1 : focusIndex - firstShown}
              focusKeywords={focusKeywords}
              focusRequest={focus?.seq ?? 0}
              working={generating || settling}
              awaiting={attention === "confirm" || channel?.turn?.status === "awaiting_approval"}
              suppressLiveMark={
                !generating ||
                livePreview.length > 0 ||
                Boolean(thinkingPreview) ||
                Boolean(
                  generating &&
                    !decision &&
                    !channel?.retry &&
                    livePreview.length === 0 &&
                    !thinkingPreview &&
                    statusText !== null,
                )
              }
              // 消息里整行的图片 / 文档路径还原成附件卡，不当文字塞回输入框
              onEditResend={(raw) => {
                // 出图模式发的那句：去掉 Mesa 写的那一行，出图胶囊重新打开
                const gen = splitImageGenDirective(raw);
                if (gen) imageGen.composer.setOn(true);
                const text = gen ? gen.said : raw;
                const split = splitImagePaths(text);
                const docs = splitDocPaths(split.text);
                setSeedInsert({ text: docs.text, paths: [...split.images, ...docs.docs] });
              }}
              onForkHere={onForkFrom}
              onQuote={(quote) => setSeedInsert({ text: "", paths: [], quote })}
              onAskAside={(selected) => aside.seedExcerpt(selected)}
              onInsertReview={(text) => setSeedInsert({ text, paths: [] })}
              checkpoints={checkpoints}
              hasOlder={Boolean(hasOlder || firstShown > 0)}
              onRewindTurn={readOnly ? undefined : openRewindDialog}
              onOpenFile={(file) => {
                if (onOpenFile) {
                  onOpenFile(file);
                  return;
                }
                useAppStore.getState().setPreviewReq({
                  path: file.path,
                  name: file.path.split(/[\\/]/).pop() ?? file.path,
                  root: file.root,
                  line: file.line,
                });
              }}
              queuedNote={{
                ...note,
                text: sentNowAt ? "已叫它马上处理" : note.text,
                action:
                  sendNow && !sentNowAt
                    ? { label: sendNow.label, title: sendNow.title, onClick: pressSendNow }
                    : null,
              }}
            />
            </ChatCardReplyContext.Provider>
            </ChatStepStartContext.Provider>
            </ChatImageCaptionContext.Provider>
            </ChatImageEditContext.Provider>
          )}
          {/* 原生 ACP 实时计划进度（plan / plan_update）：当前轮未落盘前直接画在实时回复上方 */}
          {(generating || settling) && channelLivePlan(channel).length > 0 && (
            <div data-live-channel-plan="1">
              <PlanCard entries={channelLivePlan(channel)} />
            </div>
          )}
          {/* 原生活跃回合实时工具时间线（流式输出、ACP diff、子 Agent 折叠进展）：已落盘步骤自动让位 */}
          {(generating || settling) &&
            channel?.connection !== "disconnected" &&
            (channel?.liveTools?.length ?? 0) > 0 && (
              <LiveTurnTimeline
                tools={channel!.liveTools!}
                persistedIds={persistedCurrentTurnCallIds(shownMessages)}
                cwd={cwd}
              />
            )}
          {livePreview.length > 0 &&
            (livePreviewMode === "markdown" ? (
              <StreamingMarkdown
                text={livePreviewText}
                showCaret={generating && !decision}
                light={isLightTheme(theme)}
                cwd={cwd}
                onOpenFile={(file) => {
                  if (onOpenFile) {
                    onOpenFile(file);
                    return;
                  }
                  useAppStore.getState().setPreviewReq({
                    path: file.path,
                    name: file.path.split(/[\\/]/).pop() ?? file.path,
                    root: file.root,
                    line: file.line,
                  });
                }}
              />
            ) : (
              <LiveScreenPreview
                styledLines={livePreviewStyled}
                text={livePreviewText}
                maxChars={livePreviewText.length}
                showCaret={generating && !decision}
                light={isLightTheme(theme)}
              />
            ))}
          {livePreview.length === 0 && thinkingPreview && (
            <LiveThinkingPreview
              text={livePreviewText}
              elapsed={genElapsed}
              sweep={!trustPrompt}
            />
          )}
          {/* 出图进度（ChatImageGen.tsx）：按出图工具的调用记录画，不靠这家 Agent 报状态 */}
          {imageGen.progress}
          {running && !connIssue && channel?.retry && (
            <p role="status" className="mb-2 flex items-center gap-1.5 text-xs text-l2">
              <span className="size-1.5 shrink-0 rounded-full bg-warn-text" aria-hidden="true" />
              <span>{channel.retry}</span>
            </p>
          )}
          {running && !generating && !connIssue && channelOutcome(channel) && (
            channel?.turn?.status === "cancelled" ? (
              <p role="status" className="mb-2 inline-flex items-center gap-1.5 text-xs text-l3">
                <span
                  className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-full border border-field"
                  aria-hidden="true"
                >
                  <span className="size-1.5 rounded-xs bg-l3" />
                </span>
                <span>{channelOutcome(channel)}</span>
              </p>
            ) : (
              <p role="status" className="mb-2 flex items-center gap-1.5 text-xs text-l2">
                <span className="size-1.5 shrink-0 rounded-full bg-warn-text" aria-hidden="true" />
                <span>{channelOutcome(channel)}</span>
              </p>
            )
          )}
          {running && channel?.connection === "disconnected" && (
            <p role="status" className="mb-2 flex items-center gap-1.5 text-xs text-l2">
              <span className="size-1.5 shrink-0 rounded-full bg-warn-text" aria-hidden="true" />
              <span>{channelSourceNote(channel)}</span>
            </p>
          )}
          {firstRunNote && (firstRunNote.theme || firstRunNote.security) && <FirstRunLine note={firstRunNote} agent={agentLabel(agentId)} />}
          {quotaLimitHint && !decision && (
            <div
              role="status"
              className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-hairline bg-inset px-2.5 py-1.5 text-xs text-l2"
            >
              <span className="min-w-0 flex-1 truncate">
                <span className="font-medium text-caution-text">「{quotaLimitHint.currentName}」</span>
                额度已满，可换用
                <span className="mx-1 font-medium text-l1">「{quotaLimitHint.altName}」</span>
                继续
                {quotaLimitHint.altUsedPct != null ? (
                  <span className="ml-1 text-micro text-l4">（已用 {quotaLimitHint.altUsedPct}%）</span>
                ) : null}
              </span>
              {quotaLimitHint.canResend && onApplyQuotaSwitch && (
                <button
                  type="button"
                  onClick={() => onApplyQuotaSwitch(true)}
                  className="rounded-md border border-cta-bd bg-cta px-2 py-0.5 text-xs font-medium text-cta-text hover:brightness-110"
                >
                  换号重发上一句
                </button>
              )}
              {onApplyQuotaSwitch && (
                <button
                  type="button"
                  onClick={() => onApplyQuotaSwitch(false)}
                  className="rounded-md border border-field px-2 py-0.5 text-xs text-l2 hover:bg-hover hover:text-l1"
                >
                  挂接力待发送
                </button>
              )}
              {onDismissQuotaLimitHint && (
                <button
                  type="button"
                  onClick={onDismissQuotaLimitHint}
                  aria-label="关闭换号提示"
                  className="rounded px-1 text-l3 hover:bg-hover hover:text-l1"
                >
                  ×
                </button>
              )}
            </div>
          )}
          {/* 普通对话撞限额/限流后的手动一次性预约续发条：绝不暗中自动开启，须人亲手点击 */}
          {quotaResume ? (
            <div
              role="status"
              className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-hairline bg-inset px-2.5 py-1.5 text-xs text-l2"
            >
              <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-cta" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate tabular-nums">
                已预约{" "}
                <span className="font-medium text-l1">
                  {formatResumeCountdown(quotaResume.targetAtMs, quotaResumeNow)}
                </span>
                （{formatLocalClock(quotaResume.targetAtMs)}）续发上一句：
                <span className="text-l3">「{previewPromptSnippet(quotaResume.prompt)}」</span>
              </span>
              <button
                type="button"
                onClick={() => {
                  const p = quotaResume.prompt;
                  setQuotaResume(null);
                  onDismissConnIssue?.();
                  onDismissQuotaLimitHint?.();
                  void onSend(p);
                }}
                className="rounded-md border border-field px-2 py-0.5 text-micro text-l2 transition-colors hover:bg-hover hover:text-l1"
              >
                立即续发
              </button>
              <button
                type="button"
                onClick={() => setQuotaResume(null)}
                className="rounded-md px-1.5 py-0.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
              >
                取消预约
              </button>
            </div>
          ) : quotaHitActive && lastUserPromptForResume && !generating && !readOnly ? (
            <div
              role="status"
              className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-hairline bg-inset/70 px-2.5 py-1.5 text-xs text-l3"
            >
              <span className="min-w-0 flex-1 truncate">
                {detectedResetAtMs
                  ? `预计 ${formatLocalClock(detectedResetAtMs)} 额度重置（${formatResumeCountdown(detectedResetAtMs, Date.now())}），可预约到点自动续发上一句`
                  : "撞限额或限流了？可手动预约到点自动续发上一句（仅续发一次）"}
              </span>
              {detectedResetAtMs ? (
                <button
                  type="button"
                  onClick={() => scheduleQuotaResumeAt(detectedResetAtMs)}
                  className="rounded-md border border-field bg-canvas px-2 py-0.5 text-micro font-medium text-l1 transition-colors hover:bg-hover"
                >
                  预约 {formatLocalClock(detectedResetAtMs)} 续发
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => scheduleQuotaResumeAt(Date.now() + 15 * 60_000)}
                    className="rounded-md border border-field bg-canvas px-2 py-0.5 text-micro text-l2 transition-colors hover:bg-hover hover:text-l1"
                  >
                    15 分钟后续发
                  </button>
                  <button
                    type="button"
                    onClick={() => scheduleQuotaResumeAt(Date.now() + 60 * 60_000)}
                    className="rounded-md border border-field bg-canvas px-2 py-0.5 text-micro text-l2 transition-colors hover:bg-hover hover:text-l1"
                  >
                    1 小时后续发
                  </button>
                </>
              )}
            </div>
          ) : null}
          {helpHere && !decision && (
            <p role="status" className="mb-2 flex items-center gap-2 text-xs text-l2">
              {/* 不说「AI 写了」：项目根是几段对话共用的，问题未必是眼前这段写的（2026-11-03 用户截图：出图对话下挂着 21 个旧问题） */}
              <span className="size-1.5 shrink-0 rounded-full bg-warn-text" aria-hidden="true" />
              <span>这个目录里有 {helpHere[1]} 个等你拍板的问题（不回会按兜底继续）</span>
              <button
                type="button"
                onClick={() => setHelpViewReq(helpHere[0])}
                className="rounded-sm border border-field px-1.5 py-0.5 text-l2 hover:bg-hover hover:text-l1"
              >
                <span className="text-xs">回答</span>
              </button>
            </p>
          )}
          {decision && (
            <ChatDecisionCard
              decision={decision}
              onOpenTerminal={onOpenTerminal}
              onPeek={isNativeRuntime ? undefined : onTogglePeek && !peek ? onTogglePeek : undefined}
              nativeRuntime={isNativeRuntime}
            />
          )}
          {generating &&
            !decision &&
            !channel?.retry &&
            livePreview.length === 0 &&
            !thinkingPreview &&
            (statusText !== null ||
              genElapsed >= 10 ||
              (liveTokens !== null && liveTokens > 0) ||
              Boolean(onTogglePeek && !peek && !liveReplyCapable && quiet)) && (
            // 生成中那一行（2026-10-21 初版，2026-11-15 升级方向 A：光标五态编舞 + 动作合一）：
            // - 旁路工具、思考摘要、计划步骤或「思考中」由 MesaStatusLead 按结构化语义分层展示；
            // - 正在跑的工具已落盘进 ConversationView（statusText === null）时，M▁ 直接领衔上方工具行，
            //   此处不再空挂第二个无字 M▁，仅在满 10 秒 / 有 token 计数 / 需「看实时输出」时补尾注。
            <div className="mb-2 flex min-w-0 items-center gap-2 text-xs text-l3">
              {statusText !== null && (
                <MesaStatusLead text={statusText} motion={statusMotion} parts={statusParts} sweep={!trustPrompt} />
              )}
              {genElapsed >= 10 && (
                <span className="shrink-0 tabular-nums text-l4" aria-hidden="true">
                  {fmtElapsed(genElapsed)}
                </span>
              )}
              {liveTokens !== null && liveTokens > 0 && (
                <span className="shrink-0 tabular-nums text-l4" title="终端转圈行里这一轮已经收到的 token 数">
                  已生成 {fmtTokens(liveTokens)} token
                </span>
              )}
              {/* 聊天层按会话文件同步，一段写完才落盘；有实时预览的家不给（2026-10-17 用户：点开终端比聊天层先显示，体验不好），
                  别家安静满 10 秒才给 */}
              {onTogglePeek && !peek && !liveReplyCapable && quiet && (
                <button
                  type="button"
                  onClick={onTogglePeek}
                  className="shrink-0 rounded-sm px-1 text-l4 underline decoration-dotted underline-offset-2 hover:text-l2"
                >
                  看实时输出
                </button>
              )}
            </div>
          )}
          {/* 原生模式（Codex / ACP）先出方案收尾：展示方案确认卡，支持逐段批注与无重启切出先出方案并直接开工 */}
          {(() => {
            if (
              !running ||
              generating ||
              settling ||
              decision ||
              readOnly ||
              planStartBlocked ||
              launchPick?.permission !== "discuss" ||
              (channel?.kind !== "acp" && channel?.kind !== "codex") ||
              channel.connection !== "connected" ||
              channel.turn?.status === "cancelled" ||
              channel.turn?.status === "failed" ||
              !onInlinePermission ||
              shownMessages.length === 0
            ) {
              return null;
            }
            const lastMsg = shownMessages[shownMessages.length - 1];
            if (!lastMsg || lastMsg.role !== "assistant" || lastMsg.queued) return null;
            const lastText = lastMsg.blocks
              .filter((b) => b.kind === "text")
              .map((b) => b.text)
              .join("\n")
              .trim();
            if (!lastText) return null;
            const spec = nativeInlinePermissionSpec(channel.kind, agentId);
            if (!spec || (!spec.args.auto && !spec.args.ask)) return null;
            const planKey = chatMessageKey(lastMsg);
            if (acpPlanDismissed === planKey) return null;
            return (
              <NativePlanReadyCard
                key={planKey}
                agentLabel={launchAgentLabel}
                planText={lastText}
                canAuto={Boolean(spec.args.auto)}
                canAsk={Boolean(spec.args.ask)}
                onStart={async (tier) => {
                  const ok = await onInlinePermission(tier);
                  if (ok === false) return;
                  setAcpPlanDismissed(planKey);
                  onPlanLeft?.(tier);
                  void sendFromComposer("按上面的方案开始实施。");
                }}
                onRevise={(text) => {
                  void sendFromComposer(text);
                }}
                onDismiss={() => setAcpPlanDismissed(planKey)}
              />
            );
          })()}
        </div>
        </div>
        {!emptyLayout && (
          // 对话流底部渐隐（2026-10-22 配色）：字滚到输入框上方时淡进画布，不是一刀切；负边距不占高度，不挡点击。
          // 挂在滚动区本身（不在内容栏里）：粘底层不能越出所在块的内容框，放在内容栏里时停在底部会落到 pb-6 留白之上、
          // 正好压在最后一行上（同日用户：「底部隐现的太多了」）。放这里停在底部时先盖住留白，只轻扫「思考中」那一行下缘；
          // 往上翻时贴边这一段淡得明显（同日用户：「渐隐更突出一点，思考中只底部一点点」；曲线见 App.css .ccode-chat-fade）。
          // 高度与内容栏 pb-6 相同（2026-10-27 用户：「思考中」遮得太多、底部每次都发糊，贴着输入框还漏一条半透明的字）：
          // 停在底部时只盖留白、不碰最后一行；往上翻时字在这 24px 里收尽，贴着输入框那一截已是实底，不再透出一条字
          // 往上翻着时换成 48px 的长渐隐（atEnd）：24px 只够盖住半行，翻上去时贴着输入框总剩一条半截的字（2026-10-28 用户「一条缝」）
          <div
            aria-hidden="true"
            data-tall={atEnd ? undefined : ""}
            className={`ccode-chat-fade pointer-events-none sticky bottom-0 ${atEnd ? "-mt-6 h-6" : "-mt-12 h-12"}`}
          />
        )}
        {!emptyLayout && (awayFromBottom || hasNew) && (
          // 回到最新（2026-10-26 用户：往上翻找内容时要有个悬浮按钮回到最新）：离底超过三分之一屏，或底下来了新内容才出现。
          // 零高粘底层挂在滚动区本身，
          // 按钮浮在可视区底边上方、和对话栏同一条中轴，不占版面（出现 / 收起不推动正文）。
          // 扁平浮层圆钮（同日四改撤掉立体珠：和全站格格不入）。
          // 三种样子：生成中 = 三枚琥珀光标随机变换队形并呼吸，鼠标移上去 / 键盘聚焦换成 ↓；
          // 不在生成、有新消息 = 「↓ 有新消息」小胶囊；只是翻上去了 = 只有 ↓ 的圆钮。
          // 生成中不写「有新消息」：一直在出字，那句话没有信息量
          <div data-scroll-control className="pointer-events-none sticky bottom-3 z-10 h-0">
            <div className="absolute inset-x-0 bottom-0 flex justify-center">
              <button
                type="button"
                onClick={scrollBottom}
                // 光标换队时会探出内容框一点点：Chromium（WebView2）给 button 的 overflow 不是 visible，会冒出滚动条，行内写死
                style={{ overflow: "visible" }}
                aria-label={generating ? "回到最新（正在生成）" : hasNew ? "跳到最新消息" : "回到最新"}
                className={`ccode-float-surface group/jump pointer-events-auto relative flex h-8 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-full border border-hairline text-l2 transition-colors hover:border-field hover:text-l1 ${
                  hasNew && !generating ? "pl-2.5 pr-3" : "w-8"
                }`}
              >
                {generating ? (
                  <>
                    {/* 生成中：三枚琥珀光标随机变换队形，带呼吸（MesaThinkingDots / App.css .ccode-jump-dots） */}
                    <MesaThinkingDots className="absolute inset-0 transition-opacity group-hover/jump:opacity-0 group-focus-visible/jump:opacity-0" />
                    <span className="relative flex size-3.5 items-center justify-center">
                      <ArrowDown
                        size={14}
                        strokeWidth={2}
                        aria-hidden="true"
                        className="absolute opacity-0 transition-opacity group-hover/jump:opacity-100 group-focus-visible/jump:opacity-100"
                      />
                    </span>
                  </>
                ) : (
                  <ArrowDown size={14} strokeWidth={2} aria-hidden="true" />
                )}
                {/* 字号写在内层：全站 button { font: inherit } 会吞掉按钮上的 text-*，否则跟着聊天字号变大 */}
                {hasNew && !generating && <span className="text-xs">有新消息</span>}
              </button>
            </div>
          </div>
        )}
      </div>

      <ChatComposer
        disabled={!canSend}
        busy={busy}
        skills={skills}
        mcps={mcps}
        onSend={sendFromComposer}
        draftKey={draftKeyFor({ sessionId, tabId })}
        queueTray={
          acpQueue && acpQueue.items.length > 0 && acpQueueActions ? (
            <AcpQueuedBubbles
              queue={acpQueue}
              turnOpen={Boolean(supportsMesaQueue(channel, Boolean(nativeOn)) && channelTurnOpen(channel))}
              canSteer={supportsMesaQueueSteer(channel, Boolean(nativeOn))}
              cwd={cwd}
              actions={acpQueueActions}
            />
          ) : null
        }
        onEditLatestQueued={
          acpQueue && acpQueue.items.length > 0 && acpQueueActions && !acpQueue.editingId && !acpQueue.sendingNowId
            ? () => {
                const latest = acpQueue.items[acpQueue.items.length - 1];
                if (!latest) return false;
                acpQueueActions.startEdit(latest.id);
                return true;
              }
            : null
        }
        onImmediateSend={
          running && generating && !decision && midTurn.delivery === "mesa_queue" && acpQueueActions?.sendImmediate
            ? async (text) => {
                setLastSentAt(Date.now());
                followRef.current = true;
                scrollBottom();
                return acpQueueActions.sendImmediate!(text);
              }
            : null
        }
        onTriggerQueuedSendNow={
          running && generating && !decision
            ? () => {
                if (
                  acpQueue &&
                  acpQueue.items.length > 0 &&
                  !acpQueue.editingId &&
                  !acpQueue.sendingNowId &&
                  acpQueueActions
                ) {
                  acpQueueActions.sendNow(acpQueue.items[0].id);
                  return true;
                }
                if (sendNow && !sentNowAt && shownMessages.some((m) => m.queued)) {
                  pressSendNow();
                  return true;
                }
                return false;
              }
            : null
        }
        focusWhen={active}
        agentId={agentId}
        seedInsert={seedInsert}
        focusRequest={composerFocus}
        onLocateQuote={(quote) => {
          const index = locateChatQuote(messages, quote);
          if (index < 0) return false;
          setSearchOpen(false);
          focusMessage(index, quote.text);
          return true;
        }}
        onSeedConsumed={() => setSeedInsert(null)}
        // 占位字不带结尾的「…」（2026-10-25 用户对照 Claude 客户端：系统字体里它画成底线上的三个点，读作「...」）
        placeholder={
          decision?.ask
            ? decision.ask.form.kind === "review"
              ? "先在上面提交或取消这组回答"
              : "写你自己的答案，发出去就交这一题"
            : decision?.plan?.onRevise
            ? "要改方案就写在这里，发出去它先改方案、不开工"
            : decision?.onReplyText
            ? "先在上面选一项；不同意就直接写想让它怎么做"
            : decision
            ? "先在上面选一项，或者直接回复"
            : readOnly
            ? `这是${readOnlyFork ? "只读分叉" : "只读对话"}；可以提问、分析和规划`
            : generating && running
              ? runningPlaceholder(
                  midTurn,
                  midTurn.delivery === "mesa_queue" && acpQueueActions?.sendImmediate
                    ? IS_MAC
                      ? "⌘"
                      : "Ctrl+"
                    : null,
                )
            : messages.length === 0
              ? "问一个问题"
              : undefined
        }
        // Claude 猜的下一句：只在它停在输入框、没有等你决定的事时给（生成中屏上那行是排队提示，不是建议）
        suggestion={running && !generating && !decision ? promptSuggestion : null}
        // Mesa 经典单排输入框 + 框下统一控件行：左「权限 · 项目 · 分支/改动」，右「上下文 · 额度 · 模型」
        footer={
          metaSlotted ? null : slidingFromEmpty && hasStatusBar ? (
            <div className="ccode-chat-column mx-auto flex h-full w-full min-w-0 items-center justify-between gap-3 px-0.5">
              <div className="flex min-w-0 items-center gap-2 leading-[18px]">{metaLeft}</div>
              <div className="flex min-w-0 shrink-0 items-center gap-2 leading-[18px]">{metaRight}</div>
            </div>
          ) : (
            <div
              data-composer-footer="1"
              className="mt-1.5 flex h-7 min-w-0 items-center justify-between gap-3 px-0.5"
            >
              <div className="flex min-w-0 items-center gap-2 leading-[18px]">{metaLeft}</div>
              <div className="flex min-w-0 shrink-0 items-center gap-2 leading-[18px]">{metaRight}</div>
            </div>
          )
        }
        floatingFooter={hasStatusBar && slidingFromEmpty}
        onEmptySlideSettled={() => setSlidingFromEmpty(false)}
        running={composerShowsInterrupt({
          running,
          attention,
          pendingReply: loading,
        })}
        onInterrupt={onInterrupt}
        narrow={emptyLayout}
        cwd={cwd ?? null}
        mesaCommands={composerCommands}
        dynamicSlashCommands={channel?.connection === "disconnected" ? null : (channel?.commands ?? null)}
        recallHistory={recallHistory}
        tone={composerTone}
        toneFlash={toneFlash}
        meterPreview={composerMeterPreview}
        onCyclePermission={
          (launchPickOpen || resumePickOpen) && launchPick && !readOnly ? () => void cyclePermission() : undefined
        }
        imageWarning={imageWarning}
        onImagesChange={setImageKind}
        onDraftChange={onDraftChange}
        draftTextRef={draftTextRef}
        onImageStageChange={setImageStageOpen}
        queueHint={queueSendHint(midTurn)}
        stopTitle={stopTitle(midTurn, agentId, { viaChannel: stopViaChannel })}
        stopViaChannel={stopViaChannel}
        notice={
          rewindNotice
            ? {
                text: rewindNotice,
                actions: [{ label: "知道了", onClick: () => setRewindNotice(null) }],
              }
            : (relayNotice ?? cutOffNotice ?? imageMissNotice ?? cacheNotice)
        }
        imageGen={readOnly ? null : imageGen.composer}
        onAside={aside.openCard}
        showPet
        petAwaiting={attention === "confirm" || channel?.turn?.status === "awaiting_approval"}
        petYielding={modelMenuOpen}
        effortTone={activeEffortTone}
      />
      {emptyLayout && (
        // 输入框后面同一层级渲染，切出空态时输入框不重挂载（已输入的字、焦点都在）；
        // 概览卡展开时输入框稳稳贴近底部留出上方大气呼吸距，收起概览卡时恢复经典居中
        <div
          ref={startRef}
          className={`relative z-10 min-h-0 overflow-auto ${showOverviewCard ? "shrink-0 pb-2" : "flex-1"}`}
        >
          <div className="mx-auto w-full max-w-[45rem] px-4">
            <ChatEmptyStart
              cwd={cwd}
              homeDir={homeDir}
              onPickPrompt={(text) => setSeedInsert(text)}
              resumeSessionId={launchPick?.resumeSessionId ?? null}
              onRestore={onRestore}
              onPickProject={
                // 与输入框里的项目芯片同一条换目录路径；开聊后目录不能再换，不给
                launchPick?.editable && !running && onPickDir
                  ? (path) => onPickDir({ kind: "project", path })
                  : undefined
              }
              onShowScreen={onOpenTerminal}
              onConsult={(projectRoot) =>
                useAppStore.getState().openConsult({ projectRoot, question: draftTextRef.current.trim() || undefined })
              }
            />
          </div>
        </div>
      )}
      {metaSlotted && metaSlots?.left && createPortal(metaLeft, metaSlots.left)}
      {metaSlotted && metaSlots?.right && createPortal(metaRight, metaSlots.right)}
      {peek && (
        <button
          type="button"
          onClick={onTogglePeek}
          title="收起露出的终端画面"
          className="shrink-0 border-t border-hairline bg-inset px-3 py-1 text-center text-micro text-l4 hover:bg-hover hover:text-l2"
        >
          下方是同一会话的终端 · 点此收起
        </button>
      )}
      </div>
      {aside.pane}
      {rewindModal && (
        <CheckpointRewindDialog
          checkpoint={rewindModal.checkpoint}
          userText={rewindModal.userText}
          loading={rewindModal.loading}
          preview={rewindModal.preview}
          error={rewindModal.error}
          restoring={rewindModal.restoring}
          generating={generating}
          restoreToComposer={rewindModal.restoreToComposer}
          onToggleRestoreToComposer={(checked) =>
            setRewindModal((cur) => (cur ? { ...cur, restoreToComposer: checked } : null))
          }
          onConfirm={() => void confirmRewind()}
          onClose={() => setRewindModal(null)}
        />
      )}
    </div>
  );
}

/** 安静多久才给「看实时输出」 */
const QUIET_HINT_MS = 10_000;

/** 离底不到 56px 算贴着底部：跟着新消息走 */
/** 程序贴底后多久之内，没人动手的往上退算浏览器退回（见 stuckAtRef） */
const STICK_GRACE_MS = 1500;
/** 这段时间里最多再贴几次：贴不住就算了，交给下一次内容变化 */
const MAX_RESTICK = 6;

function nearBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 56;
}

/** 离底超过三分之一屏（至少 160px）：这时才给「回到最新」浮钮——离底一点点（看一眼上一段）自己滚回去就行，
 *  按钮冒出来反而挡字；翻过三分之一屏多半是在往回找东西了 */
function farFromBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight > Math.max(160, el.clientHeight / 3);
}

/** 1234 → 1.2k；千以下原样 */
function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1).replace(/.0$/, "")}k` : String(n);
}

function fmtElapsed(sec: number): string {
  if (sec < 60) return `${sec} 秒`;
  return `${Math.floor(sec / 60)} 分 ${String(sec % 60).padStart(2, "0")} 秒`;
}

function agentLabel(agentId: string | null | undefined): string {
  return AGENTS.find((a) => a.id === agentId)?.label ?? "Agent";
}

/** Claude Code 第一次启动时 Mesa 替人走完的两步：一行说明，安全须知原文可展开（不替人看，只是不挡路） */
function FirstRunLine({ note, agent }: { note: FirstRunNote; agent: string }) {
  const [open, setOpen] = useState(false);
  const done = [
    note.theme ? `配色选了「${note.theme}」` : null,
    note.security ? "安全须知已确认" : null,
  ].filter(Boolean);
  return (
    <div className="mb-3 text-xs leading-5 text-l3">
      <div className="flex items-start gap-2">
        <span className="mt-[7px] size-1.5 shrink-0 rounded-full bg-done" aria-hidden="true" />
        <span>
          {agent} 第一次启动，Mesa 替你完成了：{done.join("，")}
          {note.security && (
            <>
              {" · "}
              <button
                type="button"
                onClick={() => setOpen((v) => !v)}
                className="text-cta-pill-text underline decoration-dashed underline-offset-2 hover:text-l1"
              >
                {open ? "收起原文" : "看安全须知原文"}
              </button>
            </>
          )}
          {note.theme && <span className="text-l4">（以后可在终端里用 /theme 改）</span>}
        </span>
      </div>
      {open && note.security && (
        <pre className="ml-3.5 mt-1.5 whitespace-pre-wrap rounded-lg border border-hairline bg-inset px-3 py-2 font-mono text-xs leading-5 text-l2">
          {note.security.join("\n")}
        </pre>
      )}
    </div>
  );
}

/**
 * 原生模式（Codex / ACP）先出方案收尾方案卡：
 * 方案正文已在上方对话流完整排好，卡片保持紧凑不重复铺全文，默认提供「逐段批注」「按方案开工（帮我批准 / 请求批准）」「继续讨论」；
 * 点「逐段批注」可在卡片内按章节逐条写意见，一键打包发回继续改方案（仍在先出方案内，不切权限）。
 */
function NativePlanReadyCard({
  agentLabel,
  planText,
  canAuto,
  canAsk,
  onStart,
  onRevise,
  onDismiss,
}: {
  agentLabel: string;
  planText: string;
  canAuto: boolean;
  canAsk: boolean;
  onStart: (tier: "auto" | "ask") => Promise<void>;
  onRevise: (text: string) => void;
  onDismiss: () => void;
}) {
  const sections = useMemo(() => splitPlanSections(planText), [planText]);
  const [annotateOpen, setAnnotateOpen] = useState(false);
  const [activeSec, setActiveSec] = useState<string | null>(null);
  const [secDraft, setSecDraft] = useState("");
  const [annotations, setAnnotations] = useState<ReviewAnnotation[]>([]);
  const [startingTier, setStartingTier] = useState<"auto" | "ask" | null>(null);
  const secImeRef = useRef(createImeLock());
  useEffect(() => () => secImeRef.current.dispose(), []);

  async function handleStart(tier: "auto" | "ask") {
    if (startingTier) return;
    setStartingTier(tier);
    try {
      await onStart(tier);
    } finally {
      setStartingTier(null);
    }
  }

  function addSectionAnnotation(sec: { id: string; heading: string; body: string }) {
    if (!secDraft.trim()) return;
    setAnnotations((prev) => [
      ...prev,
      {
        id: `${sec.id}:${Date.now()}`,
        source: `方案 · ${sec.heading}`,
        excerpt: sec.body || sec.heading,
        comment: secDraft.trim(),
      },
    ]);
    setSecDraft("");
    setActiveSec(null);
  }

  function submitAnnotations() {
    if (annotations.length === 0) return;
    const text = formatReviewAnnotations(annotations, "请按以下方案批注修改方案，先不开工：");
    if (!text) return;
    onRevise(text);
    setAnnotations([]);
    setAnnotateOpen(false);
  }

  return (
    <div
      data-acp-plan-bar="1"
      className="relative mb-3 overflow-hidden rounded-xl border border-composer-edge bg-composer shadow-[0_8px_24px_-12px_rgb(0_0_0/0.42)]"
    >
      <div className="flex flex-wrap items-center gap-2 px-3.5 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium text-l1">
            {agentLabel} 写好了方案，等你决定要不要开工
          </div>
          <div className="mt-0.5 text-micro text-l4">
            {sections.length > 1 ? `已识别 ${sections.length} 个章节 · ` : ""}
            确认后将无重启切出先出方案并直接实施
          </div>
        </div>
        {sections.length > 0 && (
          <button
            type="button"
            disabled={Boolean(startingTier)}
            onClick={() => {
              setAnnotateOpen((v) => !v);
              setActiveSec(null);
            }}
            className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 text-micro transition-colors disabled:opacity-45 ${
              annotateOpen
                ? "border-field bg-seg-sel text-l1"
                : "border-hairline bg-canvas/70 text-l2 hover:border-field hover:bg-hover hover:text-l1"
            }`}
          >
            <MessageSquarePlus size={12} aria-hidden="true" />
            <span>{annotateOpen ? "收起批注" : "逐段批注"}</span>
            {annotations.length > 0 && (
              <span className="ml-0.5 rounded-full border border-hairline bg-inset px-1.5 font-mono text-micro text-l2">
                {annotations.length}
              </span>
            )}
          </button>
        )}
      </div>

      {annotateOpen && sections.length > 0 && (
        <div className="border-t border-hairline/70 bg-canvas/60 px-3.5 py-2.5">
          <div data-plan-annotate-list="1" className="max-h-64 space-y-2 overflow-y-auto ccode-chat-scroll">
            {sections.map((sec) => (
              <div key={sec.id} className="ccode-well rounded-lg border border-hairline px-2.5 py-2">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-xs font-medium text-l1">{sec.heading}</span>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveSec(sec.id);
                      setSecDraft("");
                    }}
                    className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1"
                  >
                    <MessageSquarePlus size={11} aria-hidden="true" />
                    <span>批注</span>
                  </button>
                </div>
                {sec.body && (
                  <div className="mt-1 line-clamp-3 whitespace-pre-wrap break-words text-xs leading-5 text-l3">
                    {sec.body}
                  </div>
                )}
                {activeSec === sec.id && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      addSectionAnnotation(sec);
                    }}
                    className="mt-2 flex items-center gap-1.5 border-t border-hairline pt-1.5"
                  >
                    <input
                      autoFocus
                      value={secDraft}
                      onChange={(e) => setSecDraft(e.target.value)}
                      onCompositionStart={secImeRef.current.onCompositionStart}
                      onCompositionEnd={secImeRef.current.onCompositionEnd}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && secImeRef.current.blocksKey(e)) e.preventDefault();
                      }}
                      aria-label={`批注方案：${sec.heading}`}
                      placeholder="写下对这一节的修改意见…"
                      className="h-7 min-w-0 flex-1 bg-transparent text-xs text-l1 caret-l1 outline-none placeholder:text-l4"
                    />
                    <button
                      type="submit"
                      disabled={!secDraft.trim()}
                      className="rounded-md border border-cta-bd bg-cta px-2 py-0.5 text-micro font-medium text-cta-text shadow-[inset_0_1px_0_rgb(255_255_255/0.16)] hover:brightness-105 disabled:opacity-40"
                    >
                      添加
                    </button>
                    <button
                      type="button"
                      aria-label="取消这一节批注"
                      onClick={() => setActiveSec(null)}
                      className="rounded p-1 text-l4 hover:bg-hover hover:text-l1"
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  </form>
                )}
              </div>
            ))}
          </div>
          {annotations.length > 0 && (
            <div
              data-plan-annotations="1"
              className="mt-2 rounded-lg border border-hairline bg-composer px-2.5 py-2 text-xs"
            >
              <div className="mb-1 flex items-center gap-2">
                <span className="font-medium text-l1">已添加 {annotations.length} 条方案批注</span>
                <button
                  type="button"
                  onClick={submitAnnotations}
                  className="ml-auto rounded-md border border-cta-bd bg-cta px-2.5 py-1 text-micro font-medium text-cta-text shadow-[inset_0_1px_0_rgb(255_255_255/0.16)] hover:brightness-105"
                >
                  按批注改方案
                </button>
                <button
                  type="button"
                  onClick={() => setAnnotations([])}
                  className="rounded px-1.5 py-1 text-micro text-l4 hover:bg-hover hover:text-l2"
                >
                  清空
                </button>
              </div>
              <ul className="space-y-1">
                {annotations.map((a) => (
                  <li key={a.id} className="flex items-start gap-1.5 text-micro text-l2">
                    <span className="min-w-0 flex-1">
                      <span className="font-medium text-l3">{a.source}</span>：{a.comment}
                    </span>
                    <button
                      type="button"
                      aria-label="删除这条方案批注"
                      onClick={() => setAnnotations((prev) => prev.filter((item) => item.id !== a.id))}
                      className="shrink-0 rounded p-0.5 text-l4 hover:bg-hover hover:text-l1"
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 border-t border-hairline/70 px-3.5 py-2 text-xs">
        <span className="mr-auto text-micro text-l4">
          {startingTier ? "正在切换权限并开始实施…" : "也可以直接在下方输入框提出修改意见"}
        </span>
        <button
          type="button"
          disabled={Boolean(startingTier)}
          onClick={onDismiss}
          className="rounded px-2 py-1 text-xs text-l4 hover:bg-hover hover:text-l2 disabled:opacity-45"
        >
          继续讨论
        </button>
        {canAsk && (
          <button
            type="button"
            disabled={Boolean(startingTier)}
            onClick={() => void handleStart("ask")}
            className={
              canAuto
                ? "rounded-md border border-hairline bg-canvas/55 px-2.5 py-1 text-xs text-l2 transition-colors hover:border-field hover:bg-hover hover:text-l1 disabled:opacity-45"
                : "ccode-decision-primary rounded-md border border-cta-bd bg-cta px-2.5 py-1 text-xs font-medium text-cta-text shadow-[inset_0_1px_0_rgb(255_255_255/0.18)] hover:brightness-105 disabled:opacity-45"
            }
          >
            按方案开工（请求批准）
          </button>
        )}
        {canAuto && (
          <button
            type="button"
            disabled={Boolean(startingTier)}
            onClick={() => void handleStart("auto")}
            className="ccode-decision-primary rounded-md border border-cta-bd bg-cta px-2.5 py-1 text-xs font-medium text-cta-text shadow-[inset_0_1px_0_rgb(255_255_255/0.18)] hover:brightness-105 disabled:opacity-45"
          >
            按方案开工（帮我批准）
          </button>
        )}
      </div>
    </div>
  );
}
