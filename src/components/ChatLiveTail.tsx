import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { isLightTheme } from "../themes";
import { useRevealedText } from "../text-reveal";
import {
  chatStatusParts,
  settleStatus,
  type ChatStatus,
  type ChatStatusInput,
  type ChatStatusParts,
  type ShownStatus,
} from "../chat-status";
import type { ChatScrollController } from "../chat-scroll-controller";
import type { LiveStyledLine } from "../live-reply";
import { MesaStatusLead } from "./MesaMark";
import { LiveScreenPreview, StreamingMarkdown, type LivePreviewOpenFile } from "./ChatLivePreview";

/** 安静多久才给「看实时输出」 */
const QUIET_HINT_MS = 10_000;

/** 1234 → 1.2k；千以下原样 */
function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1).replace(/.0$/, "")}k` : String(n);
}

function fmtElapsed(sec: number): string {
  if (sec < 60) return `${sec} 秒`;
  return `${Math.floor(sec / 60)} 分 ${String(sec % 60).padStart(2, "0")} 秒`;
}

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
    <div className="mb-2" data-live-thinking="1">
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

export interface ChatLiveTailProps {
  scrollController: ChatScrollController;
  generating: boolean;
  hasDecision: boolean;
  hasRetry: boolean;
  hasTrustPrompt: boolean;
  theme?: string;
  cwd?: string | null;
  livePreview: string[];
  livePreviewMode: "markdown" | "screen";
  livePreviewStyled: LiveStyledLine[] | null;
  thinkingPreview: string;
  statusInput: ChatStatusInput;
  statusBase: ChatStatus;
  statusPartsBase: ChatStatusParts;
  /** 进展指纹（消息数、工具启动、思考、状态行等）：任一变化刷新安静计时 */
  progressSignal: string;
  liveTokens: number | null;
  liveReplyCapable: boolean;
  peek?: boolean;
  onTogglePeek?: () => void;
  onOpenFile?: LivePreviewOpenFile;
  /** 当活跃实时工具时间线已经由 M▁ 领衔时，底部状态行不重复画第二个 M▁ */
  suppressBottomLead?: boolean;
  /** 「简洁」下工具正在跑：过程里没有它的行，状态行不给还没落盘的那句话让位 */
  statusUnderReply?: boolean;
  /** 插在流式预览/思考与底部状态行之间的插槽（出图进度、重试提示、配额条、确认决策卡） */
  between?: ReactNode;
}

/**
 * 聊天层高频流式热区（2026-12-11 从 ChatSurface / ChatTimeline 抽离）：
 * - 独自承载 60fps 匀速吐字（正文流与思考流独立双通道互不冲刷）、1s 耗时计时器与 800ms 状态防抖；
 * - AI 每吐一个字或每秒跳表仅重画本组件，绝不触发 3000 行的 ChatSurface、历史对话与输入框陪跑重画；
 * - 流式吐字撑高时通过 scrollController.followIfSticking() 贴底，用户已向上浏览时零干扰。
 */
const ChatLiveTail = memo(function ChatLiveTail({
  scrollController,
  generating,
  hasDecision,
  hasRetry,
  hasTrustPrompt,
  theme,
  cwd,
  livePreview,
  livePreviewMode,
  livePreviewStyled,
  thinkingPreview,
  statusInput,
  statusBase,
  statusPartsBase,
  progressSignal,
  liveTokens,
  liveReplyCapable,
  peek,
  onTogglePeek,
  onOpenFile,
  suppressBottomLead = false,
  statusUnderReply = false,
  between,
}: ChatLiveTailProps) {
  // 1s 生成耗时表：生成开始起表，每秒仅重画本组件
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

  // 最近一次看得见的进展：安静满 10 秒才给「看实时输出」
  const [progressAt, setProgressAt] = useState(() => Date.now());
  useEffect(() => {
    setProgressAt(Date.now());
  }, [progressSignal]);
  const quiet = generating && Date.now() - progressAt >= QUIET_HINT_MS;

  // 状态字最短停留 800ms（settleStatus）：不跟着连跳，仅重画本组件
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

  const status = shownStatus?.status ?? statusBase;
  const settledParts = shownStatus?.parts ?? statusPartsBase;
  const statusText = hasTrustPrompt ? "等你确认是否信任这个目录" : status.text;
  const statusParts = hasTrustPrompt
    ? chatStatusParts(statusInput, status, "等你确认是否信任这个目录")
    : settledParts;
  const statusMotion = statusParts.motion;

  // 正文流与思考流各自独立的匀速放字通道，互不重置、互不冲刷
  const replyRaw = livePreview.length > 0 ? livePreview.join("\n") : "";
  const revealedReply = useRevealedText(replyRaw, generating);
  const revealedThinking = useRevealedText(thinkingPreview, generating);

  useLayoutEffect(() => {
    if (revealedReply || revealedThinking) {
      scrollController.followIfSticking();
    }
  }, [revealedReply, revealedThinking, scrollController]);

  const showReply = livePreview.length > 0;
  const showThinking = Boolean(thinkingPreview);
  const showStatusLead = !suppressBottomLead && statusText !== null;
  const showBottomStatus =
    generating &&
    !hasDecision &&
    !hasRetry &&
    (!showReply || statusUnderReply) &&
    !showThinking &&
    (showStatusLead ||
      genElapsed >= 10 ||
      (liveTokens !== null && liveTokens > 0) ||
      Boolean(onTogglePeek && !peek && !liveReplyCapable && quiet));

  return (
    <>
      {showReply &&
        (livePreviewMode === "markdown" ? (
          <StreamingMarkdown
            text={revealedReply}
            showCaret={generating && !hasDecision && !showThinking && !statusUnderReply}
            light={isLightTheme(theme)}
            cwd={cwd}
            onOpenFile={onOpenFile}
          />
        ) : (
          <LiveScreenPreview
            styledLines={livePreviewStyled}
            text={revealedReply}
            maxChars={revealedReply.length}
            showCaret={generating && !hasDecision && !showThinking && !statusUnderReply}
            light={isLightTheme(theme)}
          />
        ))}
      {showThinking && (
        <LiveThinkingPreview
          text={revealedThinking}
          elapsed={genElapsed}
          sweep={!hasTrustPrompt}
        />
      )}
      {between}
      {showBottomStatus && (
        // 生成中那一行（2026-10-21 初版，2026-11-15 升级方向 A：光标五态编舞 + 动作合一）：
        // - 旁路工具、思考摘要、计划步骤或「思考中」由 MesaStatusLead 按结构化语义分层展示；
        // - 正在跑的工具已由上方工具行领衔 M▁（!showStatusLead）时，此处不再空挂第二个 M▁，
        //   仅在满 10 秒 / 有 token 计数 / 需「看实时输出」时补尾注。
        <div className="mb-2 flex min-w-0 items-center gap-2 text-xs text-l3">
          {showStatusLead && (
            <MesaStatusLead
              text={statusText}
              motion={statusMotion}
              parts={statusParts}
              sweep={!hasTrustPrompt}
            />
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
    </>
  );
});

export default ChatLiveTail;
