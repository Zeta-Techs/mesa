import { memo, useCallback, useEffect, useMemo, useState, type ReactNode, type RefObject } from "react";
import { ArrowDown } from "lucide-react";
import ConversationView, { PlanCard } from "./ConversationView";
import { memoWithLatestFunctions } from "../stable-props";
import {
  useChatScrollChrome,
  type ChatScrollController,
} from "../chat-scroll-controller";
import type { ImageStageMode } from "../chat-image";
import { ChatImageCaptionContext, ChatImageEditContext, ChatStepStartContext } from "./ChatMarkdown";
import { ChatCardReplyContext } from "./ChatCards";
import { formatLocalClock, formatResumeCountdown, previewPromptSnippet, retryableUserPrompt } from "../quota-resume";
import { splitImageGenDirective } from "../chat-image-gen";
import { stripMesaStatePrompt } from "../chat-relay";
import { splitDocPaths, splitImagePaths } from "../chat-image";
import NewChatOverviewCard from "./NewChatOverviewCard";
import { InlineTaskBlocksHost } from "./InlineTaskBlock";
import { ResearchKickoffStatusCards } from "./KickoffHost";
import MainChatActionCards from "./MainChatActionCards";
import MainChatAdoptionInviteCard from "./MainChatAdoptionInviteCard";
import MainChatImpactCard from "./MainChatImpactCard";
import MainChatReceiptCards from "./MainChatReceiptCards";
import MainChatReturnNote from "./MainChatReturnNote";
import MainChatSubsessionStrip from "./MainChatSubsessionStrip";
import ResearchMainStartCard from "./ResearchMainStartCard";
import MesaThinkingDots from "./MesaThinkingDots";
import { chatGreeting } from "../chat-empty-start";
import { hidesLiveSteps, normalizeChatProcess } from "../chat-process";
import { useAppStore } from "../store";
import { IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import { isProjectMainKeyFor } from "../quick-chat";
import { safeListen } from "../safe-listen";
import { listIndependentReviewRecords, type IndependentReviewRecordDto } from "../independent-review";
import { lookupIndependentReviewAssociations } from "../review-launch-guard";
import { ReviewReplyCard, type ReviewFollowupTarget } from "./ReviewReplyCard";
import { isLightTheme } from "../themes";
import { MesaMark } from "./MesaMark";
import ChatLiveTail from "./ChatLiveTail";
import ChatTurnOutcome from "./ChatTurnOutcome";
import ChatDecisionCard, { type ChatDecision } from "./ChatDecisionCard";
import LiveTurnTimeline from "./LiveTurnTimeline";
import type { ComposerSeed } from "./ChatComposer";
import type { ConnIssueState, LaunchPickState, QuotaLimitHint } from "../pages/TerminalPage";
import type { LiveStyledLine } from "../live-reply";
import type { ChatMessageDto } from "../types";
import { CHAT_NO_SESSION_TEXT } from "../chat-handoff";
import type { ChatStatus, ChatStatusInput, ChatStatusParts } from "../chat-status";
import type { TrustPrompt } from "../trust-prompt";
import type { FirstRunNote } from "../terminal-wait";
import {
  channelLivePlan,
  channelSourceNote,
  type ChatChannelSnapshot,
} from "../chat-channel";
import type { CheckpointEntry } from "../turn-checkpoints";
import { buildLiveTimeline, persistedCurrentTurnCallIds } from "../live-turn";

/**
 * 对话区不陪 ChatSurface 重画（2026-11-25 打点）：实时预览逐帧放字、生成计时每秒一跳，
 * 聊天层高频热区现已迁入 ChatLiveTail，对话区 props 没变即跳过。queuedNote 里嵌着 action.onClick
 */
const StableConversationView = memoWithLatestFunctions(ConversationView, { queuedNote: 3 });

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
 * 底部渐隐与「回到最新」浮钮（2026-12-11 独立订阅滚动管家）：
 * 翻越离底阈值或新消息状态变动时仅重画这小块浮层，绝不触发 ChatTimeline / ChatSurface 重画；
 * 底部渐隐采用固定 48px 容器内双层透明度平滑过渡（150ms），消除离开底部 3px 时遮罩高度骤翻一倍的跳变。
 */
const ChatScrollChrome = memo(function ChatScrollChrome({
  scrollController,
  generating,
  onScrollBottom,
}: {
  scrollController: ChatScrollController;
  generating: boolean;
  onScrollBottom: () => void;
}) {
  const { awayFromBottom, atEnd, hasNew } = useChatScrollChrome(scrollController);
  return (
    <>
      <div
        aria-hidden="true"
        data-tall={atEnd ? undefined : ""}
        className="pointer-events-none sticky bottom-0 -mt-12 h-12"
      >
        <div
          className={`ccode-chat-fade absolute inset-x-0 bottom-0 h-6 transition-opacity duration-150 ${
            atEnd ? "opacity-100" : "opacity-0"
          }`}
        />
        <div
          data-tall=""
          className={`ccode-chat-fade absolute inset-0 transition-opacity duration-150 ${
            atEnd ? "opacity-0" : "opacity-100"
          }`}
        />
      </div>
      {(awayFromBottom || hasNew) && (
        // 回到最新悬浮按钮：生成中 = 三枚琥珀光标呼吸（悬停换 ↓）；
        // 不在生成且有新消息 = 「↓ 有新消息」小胶囊；只是翻上去了 = 只有 ↓ 的圆钮。
        <div data-scroll-control className="pointer-events-none sticky bottom-3 z-10 h-0">
          <div className="absolute inset-x-0 bottom-0 flex justify-center">
            <button
              type="button"
              onClick={onScrollBottom}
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
    </>
  );
});

interface ChatTimelineProps {
  /** 可选顶条槽位（如多人对话成员条），仅挂载时占 32px，单人对话完全不渲染 */
  topBar?: ReactNode;
  /** 可选时间线尾槽位（如多人对话计划条与只读成员气泡） */
  multipartyTimeline?: ReactNode;
  /** 原生模式先出方案收尾确认卡 */
  nativePlanCard?: ReactNode;
  scrollRef: RefObject<HTMLDivElement | null>;
  greetRef: RefObject<HTMLDivElement | null>;
  scrollController: ChatScrollController;
  emptyLayout: boolean;
  showOverviewCard: boolean;
  /** 通知外层 ChatSurface 空态里是否有科研/主对话卡片正在展示，以便底区同步贴底对齐左侧操作坞 */
  onEmptyHasCardChange?: (active: boolean) => void;
  theme?: string;
  launchPick?: LaunchPickState | null;
  /** null＝这里不摆概览（多栏并排），连开关也不显示 */
  newChatOverviewOn: boolean | null;
  state: string;
  messages: ChatMessageDto[];
  shownMessages: ChatMessageDto[];
  firstShown: number;
  stuckWaiting: boolean;
  decision: ChatDecision | null;
  onTogglePeek?: () => void;
  peek?: boolean;
  onOpenTerminal: () => void;
  editImage: (absPath: string, mode?: ImageStageMode) => void;
  imageGenCaptions: Map<string, string>;
  imageGenProgress: ReactNode;
  onEnableImageGen: () => void;
  stepStart: (() => void) | null;
  sendFromCard: (text: string) => Promise<string | null>;
  stickToBottom: () => boolean;
  cwd?: string | null;
  tabId?: string | null;
  sessionId?: string | null;
  reuseKey?: string | null;
  permTier?: string | null;
  active?: boolean;
  onReviewFollowup?: (target: ReviewFollowupTarget) => void;
  focusIndex: number;
  focusKeywords?: string[];
  focusSeq: number;
  restoreAnchorKey?: string | null;
  generating: boolean;
  settling: boolean;
  attention?: "working" | "confirm" | "done" | null;
  channel?: ChatChannelSnapshot | null;
  livePreview: string[];
  livePreviewMode: "markdown" | "screen";
  livePreviewStyled: LiveStyledLine[] | null;
  thinkingPreview: string;
  statusInput: ChatStatusInput;
  statusBase: ChatStatus;
  statusPartsBase: ChatStatusParts;
  progressSignal: string;
  liveTokens: number | null;
  trustPrompt?: TrustPrompt | null;
  liveReplyCapable: boolean;
  onSeedInsert: (seed: string | ComposerSeed | null) => void;
  onForkFrom?: (text: string) => void;
  onAskAside: (selected: string) => void;
  checkpoints?: readonly CheckpointEntry[] | null;
  hasOlder?: boolean;
  readOnly?: boolean;
  onRewindTurn?: (checkpoint: CheckpointEntry, userText: string) => void;
  onOpenFile?: (file: { path: string; root: string; line: number | null }) => void;
  queuedNote: { text: string; title: string; action?: { label: string; title: string; onClick: () => void } | null };
  running: boolean;
  connIssue?: ConnIssueState | null;
  firstRunNote?: FirstRunNote | null;
  agentDisplayLabel: string;
  quotaLimitHint?: QuotaLimitHint | null;
  onApplyQuotaSwitch?: (resend: boolean) => void;
  onDismissQuotaLimitHint?: () => void;
  quotaResume: { targetAtMs: number; prompt: string } | null;
  quotaResumeNow: number;
  onClearQuotaResume: () => void;
  onDismissConnIssue?: () => void;
  onSend: (text: string) => Promise<string | null> | void;
  quotaHitActive: boolean;
  lastUserPromptForResume: string | null;
  detectedResetAtMs: number | null;
  onScheduleQuotaResumeAt: (targetAtMs: number) => void;
  helpHere?: [string, number];
  onOpenHelpView: (root: string) => void;
  isNativeRuntime: boolean;
  onScrollBottom: () => void;
  turnMarkKeyForIndex?: (localIndex: number) => string | null;
  markedKeys?: ReadonlySet<string>;
  onToggleMark?: (markKey: string) => void;
  comparedKeys?: ReadonlySet<string>;
  onOpenCompare?: (markKey: string) => void;
}

export default function ChatTimeline({
  topBar,
  multipartyTimeline,
  nativePlanCard,
  scrollRef,
  greetRef,
  scrollController,
  emptyLayout,
  showOverviewCard,
  onEmptyHasCardChange,
  theme,
  launchPick,
  newChatOverviewOn,
  state,
  messages,
  shownMessages,
  firstShown,
  stuckWaiting,
  decision,
  onTogglePeek,
  peek,
  onOpenTerminal,
  editImage,
  imageGenCaptions,
  imageGenProgress,
  onEnableImageGen,
  stepStart,
  sendFromCard,
  stickToBottom,
  cwd,
  tabId,
  sessionId,
  reuseKey,
  permTier,
  active = true,
  onReviewFollowup,
  focusIndex,
  focusKeywords,
  focusSeq,
  restoreAnchorKey,
  generating,
  settling,
  attention,
  channel,
  livePreview,
  livePreviewMode,
  livePreviewStyled,
  thinkingPreview: thinkingText,
  statusInput,
  statusBase,
  statusPartsBase,
  progressSignal,
  liveTokens,
  trustPrompt,
  liveReplyCapable,
  onSeedInsert,
  onForkFrom,
  onAskAside,
  checkpoints,
  hasOlder,
  readOnly,
  onRewindTurn,
  onOpenFile,
  queuedNote,
  running,
  connIssue,
  firstRunNote,
  agentDisplayLabel,
  quotaLimitHint,
  onApplyQuotaSwitch,
  onDismissQuotaLimitHint,
  quotaResume,
  quotaResumeNow,
  onClearQuotaResume,
  onDismissConnIssue,
  onSend,
  quotaHitActive,
  lastUserPromptForResume,
  detectedResetAtMs,
  onScheduleQuotaResumeAt,
  helpHere,
  onOpenHelpView,
  isNativeRuntime,
  onScrollBottom,
  turnMarkKeyForIndex,
  markedKeys,
  onToggleMark,
  comparedKeys,
  onOpenCompare,
}: ChatTimelineProps) {
  function openFileDefault(file: { path: string; root: string; line: number | null }) {
    if (onOpenFile) {
      onOpenFile(file);
      return;
    }
    useAppStore.getState().setPreviewReq({
      path: file.path,
      name: file.path.split(/[\\/]/).pop() ?? file.path,
      root: file.root,
      line: file.line ?? undefined,
    });
  }

  // 活跃回合内用户手动展开的工具 callId：在 LiveTurnTimeline 与 ConversationView 之间共享，
  // 工具落盘移交时原位保持展开，回合结束时也不强收用户正在看的那一轮。
  const [expandedCallIds, setExpandedCallIds] = useState<Set<string>>(() => new Set());
  const [researchStartActive, setResearchStartActive] = useState(false);
  const [kickoffCardsActive, setKickoffCardsActive] = useState(false);
  const [inlineTasksActive, setInlineTasksActive] = useState(false);
  const [receiptCardsActive, setReceiptCardsActive] = useState(false);
  const [actionCardsActive, setActionCardsActive] = useState(false);
  const [adoptionInviteActive, setAdoptionInviteActive] = useState(false);
  const [impactCardActive, setImpactCardActive] = useState(false);
  const reviewScopeKey = active && cwd && sessionId && isProjectMainKeyFor(reuseKey, cwd, IS_WINDOWS)
    ? JSON.stringify([cwd, sessionId]) : null;
  const [reviewReplies, setReviewReplies] = useState<{ scope: string; byMessage: Map<string, IndependentReviewRecordDto[]> } | null>(null);
  useEffect(() => {
    if (!reviewScopeKey || !cwd || !sessionId) return;
    let current = true;
    let request = 0;
    const refresh = async () => {
      const generation = ++request;
      const [origins, records] = await Promise.all([
        lookupIndependentReviewAssociations({ projectRoot: cwd, originConversationId: sessionId }),
        listIndependentReviewRecords(cwd),
      ]).catch(() => [[], []] as const);
      if (!current || generation !== request) return;
      const byMessage = new Map<string, IndependentReviewRecordDto[]>();
      for (const origin of origins) {
        const record = records.find((item) => item.reviewId === origin.reviewId);
        if (!record || !origin.originTurnId) continue;
        const replies = byMessage.get(origin.originTurnId) ?? [];
        if (!replies.some((item) => item.reviewId === record.reviewId)) replies.push(record);
        byMessage.set(origin.originTurnId, replies);
      }
      setReviewReplies({ scope: reviewScopeKey, byMessage });
    };
    void refresh();
    const off = safeListen<string>("project-auto-collab-updated", (event) => {
      if (event.payload && samePath(event.payload, cwd, IS_WINDOWS)) void refresh();
    });
    return () => { current = false; off(); };
  }, [cwd, sessionId, reviewScopeKey]);
  const reviewFooters = useMemo(() => {
    if (!reviewReplies || reviewReplies.scope !== reviewScopeKey) return undefined;
    return new Map([...reviewReplies.byMessage].map(([message, records]) => [message,
      <div className="mt-2 w-full space-y-1" aria-label="此消息的独立会审回复">
        {records.map((record) => <ReviewReplyCard key={record.reviewId} record={record} onFollowup={onReviewFollowup} />)}
      </div>,
    ]));
  }, [reviewReplies, reviewScopeKey, onReviewFollowup]);
  const lastUserKey = useMemo(() => {
    if (messages.length === 0) return undefined;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i]!;
      if (message.role === "user") return message.id ?? message.timestamp ?? message.blocks[0]?.text ?? "";
    }
    return null;
  }, [messages]);
  const emptyHasExtraCard =
    researchStartActive ||
    kickoffCardsActive ||
    inlineTasksActive ||
    receiptCardsActive ||
    actionCardsActive ||
    adoptionInviteActive ||
    impactCardActive;
  const emptyHasCard = showOverviewCard || emptyHasExtraCard;
  useEffect(() => {
    onEmptyHasCardChange?.(emptyHasExtraCard);
  }, [onEmptyHasCardChange, emptyHasExtraCard]);
  const toggleExpandedCallId = useCallback((callId: string) => {
    setExpandedCallIds((prev) => {
      const next = new Set(prev);
      if (next.has(callId)) next.delete(callId);
      else next.add(callId);
      return next;
    });
  }, []);

  // 「简洁」：进行中不列步骤、不铺思考，正在做什么由底部状态行说（ChatSurface 传的 stepsHidden 同源）
  const hideLiveSteps = useAppStore((s) => hidesLiveSteps(normalizeChatProcess(s.settings?.chatProcess)));
  const thinkingPreview = hideLiveSteps ? "" : thinkingText;

  const awaiting = attention === "confirm" || channel?.turn?.status === "awaiting_approval";
  const persistedIds = useMemo(
    () =>
      (generating || settling) && channel?.connection !== "disconnected" && (channel?.liveTools?.length ?? 0) > 0
        ? persistedCurrentTurnCallIds(shownMessages)
        : new Set<string>(),
    [generating, settling, channel?.connection, channel?.liveTools, shownMessages],
  );
  const liveTimelineModel = useMemo(
    () =>
      !hideLiveSteps && (generating || settling) && channel?.connection !== "disconnected" && (channel?.liveTools?.length ?? 0) > 0
        ? buildLiveTimeline(channel!.liveTools!, persistedIds)
        : null,
    [hideLiveSteps, generating, settling, channel, persistedIds],
  );
  // 全屏只留一处 M▁ 主演：当未落盘实时工具行正在跑且未出正文/思考时，由它领衔 M▁，上方已落盘工具与底部状态行同步让位
  const liveTimelineLeadCallId =
    liveTimelineModel?.leadRunningCallId &&
    (awaiting || (generating && !decision && livePreview.length === 0 && !thinkingPreview))
      ? liveTimelineModel.leadRunningCallId
      : null;

  return (
    <>
      {topBar}
      {/* 小结留在滚动区外：卡片区停在半截时，回来也要一眼看到 */}
      <MainChatReturnNote cwd={cwd} tabId={tabId} reuseKey={reuseKey} active={active} generating={generating} />
      {/* 顶部卡片区自己滚动、封顶六成高：影响清单一长，不能把对话和输入框挤出窗口 */}
      <div
        data-main-chat-cards="1"
        className="relative z-10 flex max-h-[60%] shrink-0 flex-col overflow-y-auto overscroll-contain"
      >
      <ResearchKickoffStatusCards
        cwd={cwd}
        tabId={tabId}
        reuseKey={reuseKey}
        onActiveChange={setKickoffCardsActive}
      />
      <MainChatSubsessionStrip
        cwd={cwd}
        tabId={tabId}
        reuseKey={reuseKey}
        active={active}
      />
      <MainChatReceiptCards
        cwd={cwd}
        tabId={tabId}
        reuseKey={reuseKey}
        active={active}
        onActiveChange={setReceiptCardsActive}
      />
      <MainChatActionCards
        cwd={cwd}
        tabId={tabId}
        sessionId={sessionId}
        reuseKey={reuseKey}
        active={active}
        generating={generating}
        messages={shownMessages}
        onOpenFile={openFileDefault}
        onSeedInsert={onSeedInsert}
        onActiveChange={setActionCardsActive}
      />
      <MainChatAdoptionInviteCard
        cwd={cwd}
        tabId={tabId}
        reuseKey={reuseKey}
        active={active}
        onSeedInsert={onSeedInsert}
        onActiveChange={setAdoptionInviteActive}
      />
      <MainChatImpactCard
        cwd={cwd}
        tabId={tabId}
        reuseKey={reuseKey}
        active={active}
        onOpenFile={openFileDefault}
        onActiveChange={setImpactCardActive}
      />
      </div>
      <div
        ref={scrollRef}
        onWheel={(e) => scrollController.onWheel(e.deltaY)}
        onTouchStart={(e) => {
          const y = e.touches[0]?.clientY;
          if (y !== undefined) scrollController.onTouchStart(y);
        }}
        onTouchMove={(e) => {
          const y = e.touches[0]?.clientY;
          if (y !== undefined) scrollController.onTouchMove(y);
        }}
        onKeyDown={(e) => scrollController.onKeyDown(e.key)}
        onPointerDown={(e) => scrollController.onPointerDown(e.target)}
        onScroll={scrollController.onScroll}
        // 浏览器自带的滚动锚定关掉，由 useReadingAnchor 一家做（两家叠着会补两遍）
        className={
          emptyLayout
            ? emptyHasCard
              ? "ccode-chat-scroll relative z-10 min-h-0 flex-1 overflow-auto [overflow-anchor:none]"
              : "relative z-10 min-h-0 flex-1"
            : "ccode-chat-scroll relative z-10 min-h-0 flex-1 overflow-auto [overflow-anchor:none]"
        }
      >
        {/* 栏宽跟聊天字号走（App.css .ccode-chat-column，回答一行约 52 字），与输入框、底部状态栏同一条中轴：
            外层 px-4、内层不再加内边距，和 ChatComposer 同构——正文左缘、气泡右缘与输入框两边对齐（2026-10-25） */}
        {!emptyLayout && (
          <div
            aria-hidden="true"
            className="ccode-chat-fade-top pointer-events-none sticky top-0 z-20 -mb-4 h-4"
          />
        )}
        <div className="flex min-h-full flex-col px-4">
        <div
          className={`ccode-chat-column mx-auto flex w-full flex-1 flex-col ${
            emptyLayout && !emptyHasCard ? "pb-3 pt-4" : "pb-8 pt-8"
          }`}
        >
          {emptyLayout && (
            // 空态问候 + 可折叠科研概览卡（2026-12-06 用户拍板）：
            // 有概览卡时采用固定顶锚点（不用 my-auto），点击热力图展开当日对话时整张卡纹丝不动不抖动，
            // 仅由下方抽屉自然向下延展；收起概览卡时上下等权 flex-1 使输入框严格垂直居中
            <div
              ref={greetRef}
              className={`mx-auto flex w-full flex-col gap-3 ${
                emptyHasCard
                  ? researchStartActive ? "max-w-[45rem] pb-4" : "max-w-[40rem] pb-8 pt-6"
                  : "mt-auto max-w-[45rem] pb-4"
              }`}
            >
              {!researchStartActive && (
                <div className="flex items-center justify-between gap-3 px-1">
                  <div className="flex items-baseline gap-3 text-xl font-medium tracking-tight text-l1">
                    <MesaMark
                      light={isLightTheme(theme)}
                      blink
                      className="h-[0.85em] w-auto shrink-0"
                    />
                    <span>{chatGreeting(new Date().getHours())}</span>
                  </div>
                  {!launchPick?.resumeSessionId && newChatOverviewOn !== null && (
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
              )}
              {!launchPick?.resumeSessionId && (
                <ResearchMainStartCard
                  quiet={adoptionInviteActive}
                  cwd={cwd}
                  tabId={tabId}
                  reuseKey={reuseKey}
                  onSeedInsert={onSeedInsert}
                  onActiveChange={setResearchStartActive}
                />
              )}
              {showOverviewCard && !researchStartActive && !kickoffCardsActive && <NewChatOverviewCard />}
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
            multipartyTimeline ? null : <div className="flex flex-1" />
          ) : (
            // 点对话里的图 = 接着改：放进输入框、展开看图标注台（ChatMarkdown ChatImageEditContext）
            <ChatImageEditContext.Provider value={editImage}>
            <ChatImageCaptionContext.Provider value={imageGenCaptions}>
            <ChatStepStartContext.Provider value={stepStart}>
            <ChatCardReplyContext.Provider value={sendFromCard}>
            <StableConversationView
              messages={shownMessages}
              messageFooters={reviewFooters}
              stickToBottom={stickToBottom}
              cwd={cwd}
              focusIndex={focusIndex < 0 ? -1 : focusIndex - firstShown}
              focusKeywords={focusKeywords}
              focusRequest={focusSeq}
              restoreAnchorKey={restoreAnchorKey}
              working={generating || settling}
              awaiting={awaiting}
              expandedCallIds={expandedCallIds}
              onToggleCallId={toggleExpandedCallId}
              hideLiveSteps={hideLiveSteps}
              suppressLiveMark={
                !generating ||
                Boolean(liveTimelineLeadCallId) ||
                livePreview.length > 0 ||
                Boolean(thinkingPreview) ||
                Boolean(
                  generating &&
                    !decision &&
                    !channel?.retry &&
                    livePreview.length === 0 &&
                    !thinkingPreview &&
                    (Boolean(trustPrompt) || statusBase.text !== null),
                )
              }
              // 消息里整行的图片 / 文档路径还原成附件卡，不当文字塞回输入框
              onEditResend={(raw) => {
                // 出图模式发的那句：去掉 Mesa 写的那一行，出图胶囊重新打开
                const withoutState = stripMesaStatePrompt(raw);
                const gen = splitImageGenDirective(withoutState);
                if (gen) onEnableImageGen();
                const text = gen ? gen.said : withoutState;
                const split = splitImagePaths(text);
                const docs = splitDocPaths(split.text);
                onSeedInsert({ text: docs.text, paths: [...split.images, ...docs.docs] });
              }}
              onForkHere={onForkFrom}
              onQuote={(quote) => onSeedInsert({ text: "", paths: [], quote })}
              onAskAside={onAskAside}
              onInsertReview={(text) => onSeedInsert({ text, paths: [] })}
              checkpoints={checkpoints}
              hasOlder={Boolean(hasOlder || firstShown > 0)}
              onRewindTurn={readOnly ? undefined : onRewindTurn}
              onOpenFile={openFileDefault}
              queuedNote={queuedNote}
              turnMarkKeyForIndex={turnMarkKeyForIndex}
              markedKeys={markedKeys}
              onToggleMark={onToggleMark}
              comparedKeys={comparedKeys}
              onOpenCompare={onOpenCompare}
            />
            </ChatCardReplyContext.Provider>
            </ChatStepStartContext.Provider>
            </ChatImageCaptionContext.Provider>
            </ChatImageEditContext.Provider>
          )}
          {/* 多人对话只读成员问答（计划条 + 成员冒泡，仅挂入成员并有问答时渲染） */}
          {multipartyTimeline}
          <InlineTaskBlocksHost
            cwd={cwd}
            tabId={tabId}
            reuseKey={reuseKey}
            permTier={permTier}
            readOnly={readOnly}
            onActiveChange={setInlineTasksActive}
          />
          {/* 原生 ACP 实时计划进度（plan / plan_update）：当前轮未落盘前直接画在实时回复上方 */}
          {(generating || settling) && channelLivePlan(channel).length > 0 && (
            <div data-live-channel-plan="1">
              <PlanCard entries={channelLivePlan(channel)} />
            </div>
          )}
          {/* 原生活跃回合实时工具时间线（与 ConversationView 共用极简平铺行与 M▁ 领衔）：已落盘步骤自动让位，手动展开跨落盘继承 */}
          {liveTimelineModel && liveTimelineModel.totalCount > 0 && (
            <LiveTurnTimeline
              tools={channel!.liveTools!}
              persistedIds={persistedIds}
              model={liveTimelineModel}
              cwd={cwd}
              leadCallId={liveTimelineLeadCallId}
              awaiting={awaiting}
              expandedCallIds={expandedCallIds}
              onToggleCallId={toggleExpandedCallId}
              onOpenFile={openFileDefault}
            />
          )}
          <ChatLiveTail
            scrollController={scrollController}
            generating={generating}
            hasDecision={Boolean(decision)}
            hasRetry={Boolean(channel?.retry)}
            hasTrustPrompt={Boolean(trustPrompt)}
            theme={theme}
            cwd={cwd}
            livePreview={livePreview}
            livePreviewMode={livePreviewMode}
            livePreviewStyled={livePreviewStyled}
            thinkingPreview={thinkingPreview}
            statusInput={statusInput}
            statusBase={statusBase}
            statusPartsBase={statusPartsBase}
            progressSignal={progressSignal}
            liveTokens={liveTokens}
            liveReplyCapable={liveReplyCapable}
            peek={peek}
            onTogglePeek={onTogglePeek}
            onOpenFile={openFileDefault}
            suppressBottomLead={Boolean(liveTimelineLeadCallId)}
            statusUnderReply={hideLiveSteps && statusBase.kind === "tool"}
            between={
              <>
                {/* 出图进度（ChatImageGen.tsx）：按出图工具的调用记录画，不靠这家 Agent 报状态 */}
                {imageGenProgress}
                {running && !connIssue && channel?.retry && (
                  <p role="status" className="mb-2 flex items-center gap-1.5 text-xs text-l2">
                    <span className="size-1.5 shrink-0 rounded-full bg-warn-text" aria-hidden="true" />
                    <span>{channel.retry}</span>
                  </p>
                )}
                {running && !generating && !connIssue && (
                  <ChatTurnOutcome
                    channel={channel}
                    onRetry={
                      readOnly || quotaLimitHint || quotaResume || decision || !retryableUserPrompt(messages)
                        ? null
                        : () => onSend(retryableUserPrompt(messages)!)
                    }
                  />
                )}
                {running && channel?.connection === "disconnected" && (
                  <p role="status" className="mb-2 flex items-center gap-1.5 text-xs text-l2">
                    <span className="size-1.5 shrink-0 rounded-full bg-warn-text" aria-hidden="true" />
                    <span>{channelSourceNote(channel)}</span>
                  </p>
                )}
                {firstRunNote && (firstRunNote.theme || firstRunNote.security) && (
                  <FirstRunLine note={firstRunNote} agent={agentDisplayLabel} />
                )}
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
                        onClearQuotaResume();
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
                      onClick={onClearQuotaResume}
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
                        onClick={() => onScheduleQuotaResumeAt(detectedResetAtMs)}
                        className="rounded-md border border-field bg-canvas px-2 py-0.5 text-micro font-medium text-l1 transition-colors hover:bg-hover"
                      >
                        预约 {formatLocalClock(detectedResetAtMs)} 续发
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => onScheduleQuotaResumeAt(Date.now() + 15 * 60_000)}
                          className="rounded-md border border-field bg-canvas px-2 py-0.5 text-micro text-l2 transition-colors hover:bg-hover hover:text-l1"
                        >
                          15 分钟后续发
                        </button>
                        <button
                          type="button"
                          onClick={() => onScheduleQuotaResumeAt(Date.now() + 60 * 60_000)}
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
                      onClick={() => onOpenHelpView(helpHere[0])}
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
              </>
            }
          />
          {nativePlanCard}
          {/* 模板设定与第一步邀请接在对话末尾：在哪儿套的模板都在这儿接着办 */}
          {!emptyLayout && (
            <ResearchMainStartCard
              cwd={cwd}
              tabId={tabId}
              reuseKey={reuseKey}
              onSeedInsert={onSeedInsert}
              started
              quiet={adoptionInviteActive}
              lastUserKey={lastUserKey}
            />
          )}
        </div>
        </div>
        {!emptyLayout && (
          <ChatScrollChrome
            scrollController={scrollController}
            generating={generating}
            onScrollBottom={onScrollBottom}
          />
        )}
      </div>
    </>
  );
}
