import { useLayoutEffect, useRef, useState, type MutableRefObject, type ReactNode, type RefObject } from "react";
import { ArrowDown } from "lucide-react";
import ConversationView, { PlanCard } from "./ConversationView";
import { memoWithLatestFunctions } from "../stable-props";
import type { ImageStageMode } from "../chat-image";
import { ChatImageCaptionContext, ChatImageEditContext, ChatStepStartContext } from "./ChatMarkdown";
import { ChatCardReplyContext } from "./ChatCards";
import { formatLocalClock, formatResumeCountdown, previewPromptSnippet } from "../quota-resume";
import { splitImageGenDirective } from "../chat-image-gen";
import { splitDocPaths, splitImagePaths } from "../chat-image";
import NewChatOverviewCard from "./NewChatOverviewCard";
import MesaThinkingDots from "./MesaThinkingDots";
import { chatGreeting } from "../chat-empty-start";
import { useAppStore } from "../store";
import { isLightTheme } from "../themes";
import { MesaMark, MesaStatusLead } from "./MesaMark";
import { LiveScreenPreview, StreamingMarkdown } from "./ChatLivePreview";
import ChatDecisionCard, { type ChatDecision } from "./ChatDecisionCard";
import LiveTurnTimeline from "./LiveTurnTimeline";
import type { ComposerSeed } from "./ChatComposer";
import type { ConnIssueState, LaunchPickState, QuotaLimitHint } from "../pages/TerminalPage";
import type { LiveStyledLine } from "../live-reply";
import type { ChatMessageDto } from "../types";
import { CHAT_NO_SESSION_TEXT } from "../chat-handoff";
import type { ChatStatusParts } from "../chat-status";
import type { TrustPrompt } from "../trust-prompt";
import type { FirstRunNote } from "../terminal-wait";
import {
  channelLivePlan,
  channelOutcome,
  channelSourceNote,
  type ChatChannelSnapshot,
} from "../chat-channel";
import type { CheckpointEntry } from "../turn-checkpoints";
import { persistedCurrentTurnCallIds } from "../live-turn";

/** 程序贴底后多久之内，没人动手的往上退算浏览器退回（见 stuckAtRef） */
export const STICK_GRACE_MS = 1500;
/** 这段时间里最多再贴几次：贴不住就算了，交给下一次内容变化 */
const MAX_RESTICK = 6;

/** 离底不到 56px 算贴着底部：跟着新消息走 */
export function nearBottom(el: HTMLElement): boolean {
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

interface ChatTimelineProps {
  /** 可选顶条槽位（如多人对话成员条），仅挂载时占 32px，单人对话完全不渲染 */
  topBar?: ReactNode;
  /** 可选时间线尾槽位（如多人对话计划条与只读成员气泡） */
  multipartyTimeline?: ReactNode;
  /** 原生模式先出方案收尾确认卡 */
  nativePlanCard?: ReactNode;
  scrollRef: RefObject<HTMLDivElement | null>;
  greetRef: RefObject<HTMLDivElement | null>;
  scrollFadeTimer: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  followRef: MutableRefObject<boolean>;
  scrollInputAtRef: MutableRefObject<number>;
  stuckAtRef: MutableRefObject<number>;
  restickRef: MutableRefObject<number>;
  lastScrollTopRef: MutableRefObject<number>;
  outlineJumpLockUntilRef: MutableRefObject<number>;
  emptyLayout: boolean;
  showOverviewCard: boolean;
  theme?: string;
  launchPick?: LaunchPickState | null;
  newChatOverviewOn: boolean;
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
  focusIndex: number;
  focusKeywords?: string[];
  focusSeq: number;
  generating: boolean;
  settling: boolean;
  attention?: "working" | "confirm" | "done" | null;
  channel?: ChatChannelSnapshot | null;
  livePreview: string[];
  livePreviewMode: "markdown" | "screen";
  livePreviewText: string;
  livePreviewStyled: LiveStyledLine[] | null;
  thinkingPreview: string;
  statusText: string | null;
  statusMotion: ChatStatusParts["motion"];
  statusParts: ChatStatusParts;
  genElapsed: number;
  liveTokens: number | null;
  trustPrompt?: TrustPrompt | null;
  liveReplyCapable: boolean;
  quiet: boolean;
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
  atEnd: boolean;
  awayFromBottom: boolean;
  hasNew: boolean;
  onAwayFromBottomChange: (value: boolean) => void;
  onAtEndChange: (value: boolean) => void;
  onClearHasNew: () => void;
  onScheduleOutlineSync: () => void;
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
  scrollFadeTimer,
  followRef,
  scrollInputAtRef,
  stuckAtRef,
  restickRef,
  lastScrollTopRef,
  outlineJumpLockUntilRef,
  emptyLayout,
  showOverviewCard,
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
  focusIndex,
  focusKeywords,
  focusSeq,
  generating,
  settling,
  attention,
  channel,
  livePreview,
  livePreviewMode,
  livePreviewText,
  livePreviewStyled,
  thinkingPreview,
  statusText,
  statusMotion,
  statusParts,
  genElapsed,
  liveTokens,
  trustPrompt,
  liveReplyCapable,
  quiet,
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
  atEnd,
  awayFromBottom,
  hasNew,
  onAwayFromBottomChange,
  onAtEndChange,
  onClearHasNew,
  onScheduleOutlineSync,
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

  return (
    <>
      {topBar}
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
          onAwayFromBottomChange(farFromBottom(el));
          onAtEndChange(el.scrollHeight - el.scrollTop - el.clientHeight < 2);
          if (atBottom) onClearHasNew();
          onScheduleOutlineSync();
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
            multipartyTimeline ? null : <div className="flex flex-1" />
          ) : (
            // 点对话里的图 = 接着改：放进输入框、展开看图标注台（ChatMarkdown ChatImageEditContext）
            <ChatImageEditContext.Provider value={editImage}>
            <ChatImageCaptionContext.Provider value={imageGenCaptions}>
            <ChatStepStartContext.Provider value={stepStart}>
            <ChatCardReplyContext.Provider value={sendFromCard}>
            <StableConversationView
              messages={shownMessages}
              stickToBottom={stickToBottom}
              cwd={cwd}
              focusIndex={focusIndex < 0 ? -1 : focusIndex - firstShown}
              focusKeywords={focusKeywords}
              focusRequest={focusSeq}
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
                if (gen) onEnableImageGen();
                const text = gen ? gen.said : raw;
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
                onOpenFile={openFileDefault}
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
          {imageGenProgress}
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
          {nativePlanCard}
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
      </div>
    </>
  );
}
