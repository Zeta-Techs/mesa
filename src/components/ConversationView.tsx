import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import {
  ArrowDownLeft,
  Bookmark,
  Bot,
  BookOpen,
  Brain,
  Check,
  Circle,
  CircleCheck,
  CircleDot,
  Columns2,
  Copy,
  FileMinus2,
  FilePlus2,
  FileText,
  FolderOpen,
  GitFork,
  Globe,
  ListTodo,
  MessageCircleQuestion,
  PencilLine,
  Plug,
  Quote,
  RotateCcw,
  Search,
  Send,
  SquareTerminal,
  Terminal,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import type { BlockDto, ChatMessageDto } from "../types";
import { Collapse, FoldMark } from "./PageFrame";
import ChatMarkdown, { ChatCodeBlock, ChatFileCard, ChatImageCard } from "./ChatMarkdown";
import ChatSelectionBar from "./ChatSelectionBar";
import ImageModelMark from "./ImageModelMark";
import TurnDiffCard from "./TurnDiffCard";
import { summarizeTurnDiff } from "../turn-diff";
import { checkpointForUserTurn, userTurnIndexMap, type CheckpointEntry } from "../turn-checkpoints";
import { rangePlainText } from "../chat-copy";
import { splitDocPaths, splitImagePaths } from "../chat-image";
import { splitLaunchPrompt } from "../project-context";
import { splitMesaStatePrompt, splitRelayPrompt, stripMesaStatePrompt } from "../chat-relay";
import { splitImageGenDirective } from "../chat-image-gen";
import ChatRelayCard from "./ChatRelayCard";
import { flashOutlineLanding } from "./ChatOutlineButton";
import { splitFenced } from "../text-fences";
import { extractToolResultImagePaths } from "../chat-reply";
import { useAppStore } from "../store";
import {
  exploreLabel,
  isExploreKind,
  detailTargets,
  formatSeconds,
  groupConversationSegments,
  problemText,
  segmentContainsIndex,
  turnPlan,
  turnSummary,
  turnToolEntries,
  type ConversationSegment,
  type PlanEntry,
  type ProcessItem,
  type ProcessTool,
} from "../conversation-tools";
import { activityFile, resultStatusLabel, type ActivityKind, type DiffLine } from "../tool-activity";
import { activityCaretMotion, type StatusCaretMotion } from "../chat-status";
import { MesaStatusMark } from "./MesaMark";
import { IS_WINDOWS } from "../hotkeys";
import { estimateSegmentHeight, useVirtualWindow } from "../virtual-window";
import { makeChatQuote, type ChatQuote } from "../chat-navigation";
import { absTime, shortWhen } from "../rel-time";
import { parseDeskDecoratedUserText } from "../collab-desk";
import { parseDeskShellCommand } from "../collab-desk-layout";
import {
  buildRetryDraftWithTailErrorBudget,
  detectConnectionFailureRecoveryAction,
  foldLogKeepHeadAndTail,
} from "../log-tail-excerpt";
import { prefersReducedMotion } from "../motion-pref";
import { EMPTY_OPEN_STATE, isOpen as isOpenState, normalizeChatProcess, processOpenByDefault, setOpen as setOpenState } from "../chat-process";

/** 纯文本块：保留换行，超长不带空格的串（长 URL、一串 aaaa）在气泡内折行，不撑出气泡（2026-10-19 用户截图） */
const WRAP_TEXT = "whitespace-pre-wrap [overflow-wrap:anywhere]";
/** 思考等纯文本块超过该长度先截断，点「展开全部」再看完整内容（AI 回复不截：一律按 Markdown 排版） */
const TEXT_CAP = 4000;
/** 用户长消息收起时只画开头这么多字（收起态只露十来行，再多也看不见，省得大段粘贴整块进 DOM） */
const USER_PREVIEW_CHARS = 2000;

/** 文本里的围栏代码块拆出来，用与 AI 回复同一套的代码块（头栏、复制、高亮）画；其余保持纯文本 */
function textWithFences(text: string, cwd?: string | null): ReactNode {
  const parts = splitFenced(text);
  if (parts.every((p) => !p.code)) return text;
  return parts.map((p, i) =>
    p.code ? (
      <ChatCodeBlock key={i} lang={p.lang} text={p.text} cwd={cwd} />
    ) : (
      // 代码块前后的换行只是围栏分隔，去掉避免多出空行
      <span key={i}>{p.text.replace(/^\n+|\n+$/g, "")}</span>
    ),
  );
}

/**
 * 用户消息正文：超过约 12 行收起、底部渐隐，「展开全部」看全文（2026-10-21：原先按 4000 字切原文、
 * 切口处直接断开）。是否超出在绘制前量（行高 × 13），短消息不挂渐隐
 */
function UserText({ text, cwd, forceOpen }: { text: string; cwd?: string | null; forceOpen: boolean }) {
  const parsed = useMemo(() => parseDeskDecoratedUserText(text), [text]);
  const cleanText = parsed.body || text;
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [overflow, setOverflow] = useState(cleanText.length > USER_PREVIEW_CHARS);
  const expanded = open || forceOpen;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const lh = parseFloat(getComputedStyle(el).lineHeight) || 20;
    setOverflow(cleanText.length > USER_PREVIEW_CHARS || el.scrollHeight > lh * 13);
  }, [cleanText]);
  const clamped = overflow && !expanded;
  if (parsed.autoReply) {
    const arExpanded = open || forceOpen;
    return (
      <div
        data-desk-auto-reply-card="1"
        className="rounded-lg border border-cta/30 bg-canvas/70 px-2.5 py-2 text-xs"
      >
        <div className="mb-1 flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 rounded bg-cta/12 px-1.5 py-0.5 text-micro font-medium text-cta">
            <ArrowDownLeft size={10.5} strokeWidth={2} aria-hidden="true" />
            <span>{parsed.autoReply.title}</span>
          </span>
          <span className="text-micro text-l4">{parsed.autoReply.summary}</span>
        </div>
        <div
          ref={ref}
          className={`${WRAP_TEXT} text-l2 ${arExpanded ? "" : "line-clamp-3"}`}
        >
          {textWithFences(arExpanded ? cleanText : cleanText.slice(0, 600), cwd)}
        </div>
        {!forceOpen && (cleanText.length > 160 || cleanText.includes("\n")) && (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            className="mt-1 text-micro text-cta hover:underline"
          >
            {open ? "收起回信" : "展开完整回信"}
          </button>
        )}
      </div>
    );
  }
  return (
    <div className={parsed.incoming ? "border-l-2 border-cta/45 pl-2.5" : undefined}>
      {parsed.incoming && (
        <div
          data-desk-incoming-tag="1"
          className="mb-1 inline-flex items-center gap-1 rounded-md border border-cta/30 bg-cta/10 px-1.5 py-0.5 text-micro font-medium text-cta"
        >
          <span>来自 {parsed.incoming.fromAlias}</span>
          <span className="opacity-60">·</span>
          <span>{parsed.incoming.roundLabel}</span>
        </div>
      )}
      <div ref={ref} className={`${WRAP_TEXT} ${clamped ? "ccode-chat-clamp" : ""}`}>
        {textWithFences(clamped ? cleanText.slice(0, USER_PREVIEW_CHARS) : cleanText, cwd)}
      </div>
      {overflow && !forceOpen && (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="mt-1 text-micro text-l3 hover:text-l1"
        >
          {open ? "收起" : "展开全部"}
        </button>
      )}
    </div>
  );
}
/** 展开后的差异 / 输出最多画这么多行，再多写明还剩几行 */
const DETAIL_LINES = 200;

export const ACTIVITY_ICON: Record<ActivityKind, LucideIcon> = {
  edit: PencilLine,
  write: FilePlus2,
  delete: FileMinus2,
  read: FileText,
  search: Search,
  list: FolderOpen,
  run: SquareTerminal,
  web: Globe,
  task: Bot,
  todo: ListTodo,
  ask: MessageCircleQuestion,
  skill: BookOpen,
  mcp: Plug,
  other: Wrench,
};

/** 编辑 / 写入的差异：增删行只铺底、正文中性（design-system「diff 行」口径），未改动段折成 ⋯ */
export function DiffView({ lines }: { lines: DiffLine[] }) {
  const shown = lines.slice(0, DETAIL_LINES);
  return (
    <div className="ccode-chat-code max-h-80 overflow-auto rounded-md border border-hairline bg-inset py-1 font-mono">
      {shown.map((l, i) =>
        l.op === "~" ? (
          <div key={i} className="px-2.5 text-l4">
            ⋯
          </div>
        ) : (
          <div
            key={i}
            className={`flex whitespace-pre-wrap break-all ${
              l.op === "+" ? "bg-diff-add-bg text-l2" : l.op === "-" ? "bg-diff-del-bg text-l2" : "text-l3"
            }`}
          >
            <span
              aria-hidden="true"
              className={`w-6 shrink-0 select-none text-center ${
                l.op === "+" ? "text-diff-add-fg" : l.op === "-" ? "text-diff-del-fg" : "text-l4"
              }`}
            >
              {l.op === " " ? "" : l.op === "+" ? "+" : "−"}
            </span>
            <span className="min-w-0 pr-2.5">{l.text || " "}</span>
          </div>
        ),
      )}
      {lines.length > shown.length && (
        <div className="px-2.5 pt-1 text-l4">还有 {lines.length - shown.length} 行没画出来</div>
      )}
    </div>
  );
}

/** 命令与输出 / 工具结果：等宽、可滚动；超长时折叠态同时保留开头与末尾关键错误行并标明省略量（R28 / M17），支持展开全部与整段复制 */
export function OutputView({ command, text, full = false, searchHit = false }: { command?: string | null; text?: string | null; full?: boolean; searchHit?: boolean }) {
  const [manualFull, setManualFull] = useState(false);
  const [copiedFull, setCopiedFull] = useState(false);
  const body = text ?? "";
  const folded = useMemo(() => foldLogKeepHeadAndTail(body, { maxCollapsedLines: DETAIL_LINES }), [body]);
  const showFull = full || manualFull || !folded.collapsed;
  const shownText = showFull ? body : folded.displayText;

  return (
    <div className="ccode-chat-code max-h-80 overflow-auto rounded-md border border-hairline bg-inset px-2.5 py-2 font-mono">
      {command && <div className="whitespace-pre-wrap break-all text-l2">$ {command}</div>}
      {/* text 不传（审批卡只看命令）就不画结果那一栏 */}
      {text === undefined ? null : body.trim() ? (
        <div data-search-block={searchHit || undefined} className={`whitespace-pre-wrap break-all text-l3 ${command ? "mt-1.5" : ""}`}>{shownText}</div>
      ) : (
        <div className={`text-l4 ${command ? "mt-1.5" : ""}`}>{text === null ? "还没有结果" : "没有输出"}</div>
      )}
      {!full && folded.collapsed && (
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 border-t border-hairline/60 pt-1 text-micro text-l4">
          <span>
            {manualFull
              ? `已展开全部 ${folded.totalLines} 行`
              : `已保留首尾错误与输出，中间省略 ${folded.omittedLineCount} 行`}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-log-toggle-full="1"
              onClick={() => setManualFull((v) => !v)}
              className="rounded px-1 text-l2 hover:bg-hover hover:text-l1"
            >
              {manualFull ? "收起中间段" : "展开全部"}
            </button>
            <button
              type="button"
              data-log-copy-full="1"
              onClick={() => {
                void navigator.clipboard?.writeText(body).then(() => {
                  setCopiedFull(true);
                  setTimeout(() => setCopiedFull(false), 1500);
                });
              }}
              className="rounded px-1 text-l2 hover:bg-hover hover:text-l1"
            >
              {copiedFull ? "已复制全文" : "复制全文"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** 这一轮的计划（各家待办 / update_plan 收成一份；同一轮只画最新那份，ACP plan 语义） */
export function PlanCard({ entries }: { entries: PlanEntry[] }) {
  const done = entries.filter((e) => e.status === "completed").length;
  return (
    <div className="ccode-well my-2 overflow-hidden rounded-xl border border-hairline shadow-[inset_0_1px_0_rgb(255_255_255/0.035)] ccode-chat-meta">
      <div className="flex items-center gap-1.5 border-b border-hairline/70 px-3.5 py-2 text-micro font-medium text-l3">
        <ListTodo size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-cta-pill-text" />
        <span>计划 · {done}/{entries.length} 已完成</span>
      </div>
      <ul className="space-y-1 px-3.5 py-2.5">
        {entries.map((e, i) => {
          const Icon = e.status === "completed" ? CircleCheck : e.status === "in_progress" ? CircleDot : Circle;
          return (
            <li key={i} className="flex items-start gap-2">
              <span className="ccode-icon-line">
                <Icon
                  size={13}
                  strokeWidth={1.8}
                  aria-hidden="true"
                  className={
                    e.status === "in_progress"
                      ? "text-cta-pill-text"
                      : e.status === "completed"
                        ? "text-ok-text/80"
                        : "text-l4"
                  }
                />
              </span>
              <span
                className={
                  e.status === "completed"
                    ? "text-l4 line-through"
                    : e.status === "in_progress"
                      ? "font-medium text-l1"
                      : "text-l2"
                }
              >
                {e.text}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function prettyInput(input: string): string {
  try {
    return JSON.stringify(JSON.parse(input), null, 2);
  } catch {
    return input;
  }
}

/** 在命中消息里标出第一个关键词并返回该节点，供滚进视野。失败则返回 null。 */
function markFirstKeyword(root: Element, keywords: string[]): HTMLElement | null {
  const terms = keywords
    .map((k) => k.toLowerCase())
    .filter((k) => k.length > 0);
  if (terms.length === 0) return null;
  const existing = root.querySelector("[data-search-mark='1']");
  if (existing instanceof HTMLElement) return existing;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const text = node.textContent ?? "";
    const lower = text.toLowerCase();
    const hit = terms.find((t) => lower.includes(t));
    if (!hit) continue;
    const idx = lower.indexOf(hit);
    const range = document.createRange();
    range.setStart(node, idx);
    range.setEnd(node, Math.min(text.length, idx + hit.length));
    const mark = document.createElement("mark");
    mark.dataset.searchMark = "1";
    mark.className = "rounded-sm bg-warn/40";
    try {
      range.surroundContents(mark);
      return mark;
    } catch {
      return node.parentElement;
    }
  }
  return null;
}

/**
 * 结构化对话渲染（用户右对齐气泡 / AI 直接排版 / 围栏代码块 / 长文本截断）。
 * 助手一轮里的过程（思考、工具调用、中途说明）收在「已工作 X 分 Y 秒」下面，展开是一行一行的动作
 * （「编辑 文件名 目录 +2 −2」「运行 命令」「查阅 · 读了 3 个文件」），点一行看差异 / 输出；最后的回答露在外面。
 * 会话页回放、项目对话预览与聊天层共用；滚动容器由调用方提供。
 */
export default function ConversationView({
  messages,
  stickToBottom,
  cwd,
  focusIndex = -1,
  focusKeywords,
  focusRequest = 0,
  restoreAnchorKey,
  working,
  awaiting,
  onEditResend,
  onForkHere,
  onQuote,
  onAskAside,
  onInsertReview,
  checkpoints = null,
  hasOlder = false,
  onRewindTurn,
  queuedNote,
  onOpenFile,
  suppressLiveMark = false,
  hideLiveSteps = false,
  expandedCallIds,
  onToggleCallId,
  turnMarkKeyForIndex,
  markedKeys,
  onToggleMark,
  comparedKeys,
  onOpenCompare,
  messageFooters,
}: {
  messages: ChatMessageDto[];
  /** 正跟着底部（聊天层的贴底状态）：长对话只画视野附近时把那一段钉在末尾（virtual-window.ts tailWindow） */
  stickToBottom?: () => boolean;
  /** 会话工作目录：AI 正文里相对图片/链接的解析基准（ChatMarkdown 用），也是过程行里文件写相对路径的基准 */
  cwd?: string | null;
  /** 搜索命中的消息下标；≥0 时高亮并滚进视野 */
  focusIndex?: number;
  /** 搜索关键词，用来在命中消息里标出那一句 */
  focusKeywords?: string[];
  focusRequest?: number;
  /** 跨切回/重挂恢复阅读位置时钉住目标消息逻辑键（如 chat:...），确保虚拟窗口首帧即画出该段 */
  restoreAnchorKey?: string | null;
  /** 最后一轮还在生成（聊天层传）：这一轮的过程铺开、不收起，正文不当回答切出去；还没回结果的那一行由 M▁ 领衔 */
  working?: boolean;
  /** 正在等你决定（聊天层有审批 / 确认卡）：还没回结果的那一行 M▁ 锁定琥珀常亮并写「等你决定」 */
  awaiting?: boolean;
  /** 底部状态栏已经在单独显示一条 M▁（如计划步骤或流式思考）时，过程行不再重复挂第二个 M▁ */
  suppressLiveMark?: boolean;
  /** 过程详细程度为「简洁」（聊天层传，它有底部状态行说正在做什么）：进行中这一轮不列思考与工具，只留正文和计划 */
  hideLiveSteps?: boolean;
  /** 活跃回合中由用户手动点开的工具 callId 集合（与 LiveTurnTimeline 共享，跨落盘与回合收尾继承展开态） */
  expandedCallIds?: ReadonlySet<string>;
  onToggleCallId?: (callId: string) => void;
  /** 用户消息「编辑后重发」：把这句放回输入框（聊天层传；回放页不传 = 不显示） */
  onEditResend?: (text: string) => void;
  /** 助手消息「从这里分叉」：带着到这条为止的对话开分叉标签（聊天层传；回放页不传 = 不显示） */
  onForkHere?: (text: string) => void;
  onQuote?: (quote: ChatQuote) => void;
  /** 选中文字浮条「问侧聊」：把选中片段预填入右侧侧边对话输入框（聊天层传；回放页不传 = 不显示） */
  onAskAside?: (selected: string) => void;
  /** 每轮改动摘要卡里的行内批注一键带入输入框（聊天层传；只读回放页不传） */
  onInsertReview?: (text: string) => void;
  /** 本对话已拍摄的回合工作区检查点（聊天层传；回放页不传 = 不显示「回退到此步」） */
  checkpoints?: readonly CheckpointEntry[] | null;
  /** 对话是否处于分页裁剪态（未加载最早页时检查点仅按唯一标题匹配） */
  hasOlder?: boolean;
  /** 点击用户气泡「回退到此步」：打开差异预览与确认回退弹窗 */
  onRewindTurn?: (checkpoint: CheckpointEntry, userText: string, message: ChatMessageDto) => void;
  /** 排队气泡下那一行怎么写（聊天层按这家 CLI 的真实行为传，mid-turn-send.ts）；action 只挂在最后一条排着的气泡上 */
  queuedNote?: {
    text: string;
    title: string;
    action?: { label: string; title: string; onClick: () => void } | null;
  };
  /** 过程行里读 / 写 / 改的文件名点了在右侧预览打开（聊天层传；回放页不传 = 文件名不可点，会话页没有右侧预览） */
  onOpenFile?: (file: { path: string; root: string; line: number | null }) => void;
  /** 将本地消息下标映射到所属提问轮次的稳定书签键（供气泡与回答底栏同步标记同一轮问答） */
  turnMarkKeyForIndex?: (localIndex: number) => string | null;
  /** 当前会话已标记轮次的稳定键集合 */
  markedKeys?: ReadonlySet<string>;
  /** 切换某轮问答书签 */
  onToggleMark?: (markKey: string) => void;
  /** 已放入右侧临时「对照」面板的轮次键集合 */
  comparedKeys?: ReadonlySet<string>;
  /** 将当前轮次临时打开到右侧对照面板 */
  onOpenCompare?: (markKey: string) => void;
  messageFooters?: ReadonlyMap<string, ReactNode>;
}) {
  const setDiffFocusReq = useAppStore((s) => s.setDiffFocusReq);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const hasTimestamps = messages.some((m) => m.timestamp != null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!hasTimestamps) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [hasTimestamps]);
  /** AI 回复的引用来源（键 = 消息根上的 data-chat-key）：选中文字浮出的「引用追问」按它认是哪条 */
  const quoteSources = useRef(new Map<string, { sources: ChatMessageDto[]; text: string }>());
  /** 悬停在消息上出现的操作（docs/design-chat-layer.md §5）：复制；用户消息另有「编辑后重发」，
   *  助手消息另有「从这里分叉」「引用追问」与相对时间。最后一条助手消息（未在生成中）常显，其余悬停出现。
   *  浮着不占高度（2026-10-25 用户：对话间距太松）：都挂在消息下面那段留白里
   *  （父元素 relative，下方留白 ≥ 这一行高，App.css .ccode-chat-user-row 一段）；用户消息的靠气泡右缘
   *  （同日用户：贴在气泡左边「怎么跑到左边去了」） */
  // 最新一条回答（未在生成中且其后无用户发言时，操作栏与相对时间常显）
  let lastAnswerIndex = -1;
  messages.forEach((m, i) => {
    if (m.role === "assistant" && !m.queued) lastAnswerIndex = i;
  });
  // 最后一条非排队消息刚好是这条助手回答且当前不在生成中 → 符号栏与相对时间常显
  const hasUserAfterLastAnswer =
    lastAnswerIndex >= 0 &&
    messages.slice(lastAnswerIndex + 1).some((m) => m.role === "user" && !m.queued);
  const pinLatestActions = !working && lastAnswerIndex >= 0 && !hasUserAfterLastAnswer;
  const turnIndexByMsg = useMemo(() => userTurnIndexMap(messages), [messages]);
  function messageActions(
    m: ChatMessageDto,
    mk: string,
    align: "left" | "right",
    sources: ChatMessageDto[] = [m],
    latest = false,
    userTurnIndex?: number,
    localIndex?: number,
  ) {
    const text = m.blocks
      .filter((b) => b.kind === "text")
      // 用户那句前面的接力抬头与主对话状态增量抬头不复制、不放回输入框
      .map((b) => (m.role === "user" ? stripMesaStatePrompt(splitRelayPrompt(b.text)?.said ?? b.text) : b.text))
      .join("\n\n")
      .trim();
    if (!text) return null;
    if (align === "left") quoteSources.current.set(mk, { sources, text });
    const alwaysVisible = align === "left" && latest && pinLatestActions;
    const markKey =
      (onToggleMark || onOpenCompare) && turnMarkKeyForIndex && typeof localIndex === "number"
        ? turnMarkKeyForIndex(localIndex)
        : null;
    const isMarked = Boolean(markKey && markedKeys?.has(markKey));
    const isCompared = Boolean(markKey && comparedKeys?.has(markKey));
    const ts =
      m.timestamp ??
      [...sources].reverse().find((src) => src.timestamp)?.timestamp ??
      null;
    const when = align === "left" ? shortWhen(ts, nowMs) : "";
    const checkpoint =
      align === "right" && onRewindTurn && checkpoints?.length
        ? checkpointForUserTurn(checkpoints, userTurnIndex, text, hasOlder, m.timestamp)
        : null;
    // 只放图标（2026-10-31 用户：去掉文字），说明在悬停提示和 aria-label 里
    const btn =
      "inline-flex h-7 w-7 items-center justify-center rounded-md text-l3 hover:bg-hover hover:text-l1 focus-visible:outline-2 focus-visible:outline-cta";
    return (
      <div
        data-copy-skip=""
        data-chat-actions={alwaysVisible ? "pinned" : "hover"}
        className={`absolute flex items-center gap-0.5 whitespace-nowrap ${
          alwaysVisible
            ? "opacity-100"
            : "opacity-0 transition-opacity group-hover/msg:opacity-100 focus-within:opacity-100"
        } ${
          align === "right" ? "right-0 top-full mt-0.5 justify-end" : "-left-1.5 top-full mt-1"
        }`}
      >
        <button
          type="button"
          className={btn}
          aria-label={copiedKey === mk ? "已复制" : "复制"}
          title="复制这条的 Markdown 原文；只要文字就先选中，在浮出的小条里点「复制」"
          onClick={() => {
            void navigator.clipboard
              .writeText(text)
              .then(() => {
                setCopiedKey(mk);
                window.setTimeout(() => setCopiedKey((k) => (k === mk ? null : k)), 1200);
              })
              .catch(() => {});
          }}
        >
          {copiedKey === mk ? (
            <Check size={13} strokeWidth={2} aria-hidden="true" />
          ) : (
            <Copy size={13} strokeWidth={1.8} aria-hidden="true" />
          )}
        </button>
        {align === "right" && onEditResend && (
          <button type="button" className={btn} onClick={() => onEditResend(text)} aria-label="编辑后重发" title="编辑后重发：把这句放回输入框，改完再发">
            <PencilLine size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
        {align === "right" && checkpoint && onRewindTurn && (
          <button
            type="button"
            className={btn}
            onClick={() => onRewindTurn(checkpoint, text, m)}
            aria-label="回退到此步"
            title="回退到此步：把文件恢复到发送这句之前的状态，对话也可以一起退回"
          >
            <RotateCcw size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
        {align === "left" && onForkHere && (
          <button
            type="button"
            className={btn}
            onClick={() => onForkHere(text)}
            aria-label="从这里分叉"
            title="从这里分叉：另开一段对话，带着到这条回复为止的内容接着聊（原对话不动）"
          >
            <GitFork size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
        {align === "left" && onQuote && (
          <button type="button" className={btn} aria-label="引用追问" title="引用追问：引用选中文字，未选择时引用整条回复；不会自动发送"
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              const selection = window.getSelection();
              const content = event.currentTarget.closest("[data-chat-message]")?.querySelector("[data-chat-answer]");
              const selected = selection && selection.rangeCount > 0 && content?.contains(selection.anchorNode) && content.contains(selection.focusNode) ? rangePlainText(selection.getRangeAt(0)) : "";
              onQuote(makeChatQuote(sources, text, selected));
            }}><Quote size={13} strokeWidth={1.8} aria-hidden="true" /></button>
        )}
        {markKey && onOpenCompare && (
          <button
            type="button"
            data-testid="chat-turn-compare"
            aria-label={isCompared ? "在右侧对照中查看这轮问答" : "放到右侧对照"}
            title={
              isCompared
                ? "已在右侧对照中 · 点击打开并定位"
                : "放到右侧对照：在右栏并排打开这轮问答，方便对照和自由复制"
            }
            onClick={() => onOpenCompare(markKey)}
            className={
              isCompared
                ? "inline-flex h-7 w-7 items-center justify-center rounded-md text-cta hover:bg-cta/12 focus-visible:outline-2 focus-visible:outline-cta"
                : btn
            }
          >
            <Columns2 size={13} strokeWidth={1.85} aria-hidden="true" />
          </button>
        )}
        {markKey && onToggleMark && (
          <button
            type="button"
            data-testid="chat-turn-bookmark"
            aria-pressed={isMarked}
            aria-label={isMarked ? "取消标记这轮问答" : "标记这轮问答"}
            title={isMarked ? "取消标记这轮问答" : "标记这轮问答：左侧刻度轨亮出强调色，点击直达"}
            onClick={() => onToggleMark(markKey)}
            className={
              isMarked
                ? "inline-flex h-7 w-7 items-center justify-center rounded-md text-cta hover:bg-cta/12 focus-visible:outline-2 focus-visible:outline-cta"
                : btn
            }
          >
            <Bookmark size={13} strokeWidth={1.85} fill={isMarked ? "currentColor" : "none"} aria-hidden="true" />
          </button>
        )}
        {when && (
          <span
            data-chat-time="1"
            title={absTime(ts) || undefined}
            className="ml-1.5 select-none text-xs tabular-nums text-l4"
          >
            {when}
          </span>
        )}
      </div>
    );
  }
  // 默认展开多少由设置定；用户点开 / 点收起过的以点的为准（chat-process.ts）
  const processLevel = useAppStore((s) => normalizeChatProcess(s.settings?.chatProcess));
  const [openState, setOpenKeys] = useState(EMPTY_OPEN_STATE);
  const turnsOpen = processOpenByDefault(processLevel, "turn");
  const [detailTarget, setDetailTarget] = useState<{ key: string; seq: number } | null>(null);
  const detailRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!detailTarget || !detailRef.current) return;
    detailRef.current.scrollIntoView({ block: "center" });
    detailRef.current.querySelector("button")?.focus({ preventScroll: true });
  }, [detailTarget]);
  const hitRef = useRef<HTMLDivElement | null>(null);
  const didFocusScroll = useRef("");
  const focusToken = JSON.stringify([focusIndex, focusKeywords, focusRequest]);
  // 高亮会临时包住 DOM 文本；内容刷新或换命中时重挂这一段，避免影响 React 的流式文本节点。
  const focusRenderKey = `${focusToken}:${JSON.stringify(messages[focusIndex]?.blocks)}`;
  const searchTerms = (focusKeywords ?? []).map((term) => term.toLocaleLowerCase()).filter(Boolean);
  const containsSearch = (text: string | null | undefined) => Boolean(text && searchTerms.some((term) => text.toLocaleLowerCase().includes(term)));

  useLayoutEffect(() => {
    if (focusIndex < 0) { didFocusScroll.current = ""; return; }
    const el = hitRef.current;
    if (!el) return;
    const marked = markFirstKeyword(el.querySelector("[data-search-block]") ?? el, focusKeywords ?? []);
    const isOutlineJump = (focusKeywords?.length ?? 0) === 0;
    const block = marked || !isOutlineJump ? "center" : "start";
    if (didFocusScroll.current !== focusToken) {
      const reduced = prefersReducedMotion();
      (marked ?? el).scrollIntoView({
        block,
        behavior: isOutlineJump && !reduced ? "smooth" : "auto",
      });
      if (isOutlineJump) flashOutlineLanding(el);
    }
    didFocusScroll.current = focusToken;
  });

  /** 消息稳定键：角色+时间戳+块数+首段文本特征。前插分页/轮询刷新后数组下标会移位，
   *  展开状态（过程/工具行/长文本）必须跟随内容而非位置 */
  function msgKey(m: ChatMessageDto, mi: number): string {
    if (m.id) return `${m.role}:id:${m.id}`;
    const firstText = m.blocks.find((b) => b.kind === "text")?.text ?? "";
    return `${m.role}:${m.timestamp ?? `#${mi}`}:${m.blocks.length}:${firstText.length}:${firstText.slice(0, 24)}`;
  }

  function toggleExpand(key: string, byDefault = false) {
    setOpenKeys((prev) => setOpenState(prev, [key], !isOpenState(prev, key, byDefault)));
  }

  /** 长文本截断渲染，key 用于记录展开状态；短文本/已展开走围栏代码拆分 */
  function richText(key: string, text: string, cls: string, forceOpen = false) {
    const isOpen = forceOpen || isOpenState(openState, key);
    if (text.length > TEXT_CAP && !isOpen) {
      return (
        <div className={cls}>
          {`${text.slice(0, TEXT_CAP)}…`}
          <button
            onClick={() => toggleExpand(key)}
            className="ml-2 text-l3 hover:text-l1"
          >
            展开全部
          </button>
        </div>
      );
    }
    const parts = splitFenced(text);
    // 无代码围栏时保持纯文本渲染（绝大多数消息走这里）
    if (parts.every((p) => !p.code)) {
      return (
        <div className={cls}>
          {text}
          {text.length > TEXT_CAP && (
            <button
              onClick={() => toggleExpand(key)}
              className="ml-2 text-l3 hover:text-l1"
            >
              收起
            </button>
          )}
        </div>
      );
    }
    return (
      <div className={cls}>
        {parts.map((p, i) =>
          p.code ? (
            <ChatCodeBlock key={i} lang={p.lang} text={p.text} cwd={cwd} />
          ) : (
            // 代码块前后的换行只是围栏分隔，去掉避免多出空行
            <span key={i}>{p.text.replace(/^\n+|\n+$/g, "")}</span>
          ),
        )}
        {text.length > TEXT_CAP && (
          <button
            onClick={() => toggleExpand(key)}
            className="ml-2 text-l3 hover:text-l1"
          >
            收起
          </button>
        )}
      </div>
    );
  }

  /** 正文块（用户 / 助手）。过程块都在「轮」里画；这里只兜底极少数夹在用户消息里的（如中断时的半截结果） */
  // at：这条消息自己的目录（Agent 中途 cd 过，回复里的相对路径按它解析），没有就用会话目录
  function renderBlock(b: BlockDto, key: string, isUser: boolean, forceOpen = false, at?: string | null) {
    const base = at || cwd;
    if (b.kind === "thinking" || b.kind === "tool_use" || b.kind === "tool_result") {
      return (
        <div key={key} className={`my-1 whitespace-pre-wrap break-all text-l3 font-mono ccode-chat-code`}>
          {b.toolName ? `${b.toolName} ` : ""}
          {!forceOpen && b.text.length > 200 ? `${b.text.slice(0, 200)}…` : b.text}
        </div>
      );
    }
    // text（用户消息同样截断：超大粘贴不全量渲染）；
    // 整行是图片路径的行剥离成内嵌图片卡（粘贴/拖拽图片在会话里就是一行路径文本）。
    // 用户消息开头 Mesa 塞的项目说明（项目里「＋ 新对话」发第一句时附上）不当人话显示，折成一行（2026-10-24 用户）
    const { pack, said: afterPack } = isUser ? splitLaunchPrompt(b.text) : { pack: null, said: b.text };
    // 接力抬头（换一家接着做时 Mesa 写在这句前面）不当人话：卡画在气泡外面（ChatRelayCard），这里只留人话
    const relay = isUser ? splitRelayPrompt(b.text) : null;
    const afterRelay = relay ? relay.said : afterPack;
    // 主对话状态增量抬头（发这句时 Mesa 在前面附带的后台回执摘要）不当人话渲染，折叠为一个小标记
    const mesaState = isUser ? splitMesaStatePrompt(afterRelay) : null;
    const afterMesaState = mesaState ? mesaState.said : afterRelay;
    // 出图模式发的：Mesa 写在前面的那一行（点名出图模型）画成一行小字，不当人话（chat-image-gen.ts）
    const imageGen = isUser ? splitImageGenDirective(afterMesaState) : null;
    const said = imageGen ? imageGen.said : afterMesaState;
    const { text: bodyText, images } = splitImagePaths(said);
    const imageRow = images.map((p) => (
      <ChatImageCard key={p} path={p} cwd={base} />
    ));
    if (isUser) {
      // 输入框发出去的文档附件（整行一个路径）画成文件卡，不当正文
      const { text: userText, docs } = splitDocPaths(bodyText);
      const packKey = `${key}:pack`;
      const packOpen = forceOpen || isOpenState(openState, packKey);
      const stateKey = `${key}:mesa-state`;
      const stateOpen = forceOpen || isOpenState(openState, stateKey);
      return (
        <div key={key} className="my-1">
          {pack && (
            <div className={bodyText ? "mb-1 ccode-chat-meta text-l4" : "ccode-chat-meta text-l4"}>
              <button
                type="button"
                onClick={() => toggleExpand(packKey)}
                title="Mesa 开这段对话时附上的项目说明：Agent 看得到，不算你说的话"
                className="underline decoration-dotted underline-offset-2 hover:text-l2"
              >
                {packOpen ? "收起项目说明" : "已附项目说明"}
              </button>
              {packOpen && <div className="mt-1 whitespace-pre-wrap break-words text-l3">{pack}</div>}
            </div>
          )}
          {mesaState && (
            <div
              data-mesa-state-marker="1"
              className={bodyText ? "mb-1 ccode-chat-meta text-l4" : "ccode-chat-meta text-l4"}
            >
              <button
                type="button"
                data-mesa-state-toggle="1"
                aria-expanded={stateOpen}
                onClick={() => toggleExpand(stateKey)}
                title="Mesa 随本句自动附带的项目最新回执增量：Agent 可据此了解后台进展，不作为你的原话渲染"
                className="inline-flex items-center gap-1 rounded bg-inset/80 px-1.5 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1"
              >
                <span>
                  {stateOpen
                    ? "收起 Mesa 状态"
                    : `〔Mesa 状态〕已附 ${mesaState.count} 条进展`}
                </span>
              </button>
              {stateOpen && (
                <div
                  data-mesa-state-detail="1"
                  className="mt-1 whitespace-pre-wrap break-words rounded border border-hairline/70 bg-inset/50 px-2 py-1 text-micro text-l3"
                >
                  {mesaState.rawBlock}
                </div>
              )}
            </div>
          )}
          {imageGen && (
            <div
              className="mb-1 flex flex-wrap items-center gap-x-1 ccode-chat-meta text-l4"
              title={
                imageGen.compare
                  ? "按出图模式发的对比：这几个出图模型各出一版，AI 每个都要调出图工具"
                  : "按出图模式发的：Mesa 在这句前面写明了用哪个出图模型，AI 要调出图工具来画"
              }
            >
              <span className="shrink-0">{imageGen.edit ? "改图" : "出图"}{imageGen.compare ? "对比" : ""}</span>
              {imageGen.models.map((m) => (
                <span key={m} className="flex min-w-0 items-center gap-1">
                  <span aria-hidden="true">·</span>
                  <ImageModelMark model={m} size={12} />
                  <span className="min-w-0 truncate font-mono">{m}</span>
                </span>
              ))}
            </div>
          )}
          {userText && <UserText text={userText} cwd={base} forceOpen={forceOpen} />}
          {imageRow}
          {docs.map((p) => (
            <ChatFileCard key={p} path={p} cwd={base} />
          ))}
        </div>
      );
    }
    // AI 正文一律走 Markdown 渲染（ChatMarkdown：原始 HTML 转义 + 本地图片内嵌）。原先超过 4000 字先截成
    // 纯文本原文，`**`、`#`、表格竖线全露出来，要点「展开全部」才排版（2026-10-21 去掉）
    return (
      <div key={key} className="my-1">
        {bodyText && <ChatMarkdown text={bodyText} cwd={base} />}
        {imageRow}
      </div>
    );
  }

  function renderBlocks(m: ChatMessageDto, mkey: string, isUser: boolean, forceOpen = false) {
    return m.blocks.map((b, bi) => renderBlock(b, `${mkey}:${bi}`, isUser, forceOpen, m.cwd));
  }

  // 过程行、计划、思考正文：聊天字号阶梯里的 0.94 档（App.css .ccode-chat-meta），随「聊天字号」设置走
  const rowText = "ccode-chat-meta";
  // 过程行里的命令 / 参数等宽字：0.86 档（原 text-xs 在 Mac 上只有 10.5px）
  const monoText = "font-mono ccode-chat-code";
  const iconSize = 15;

  /** 过程里的一行：图标 + 动词 + 对象 + 目录 / 补充 + 增删行数；有细节的整行可点开 */
  function processRow(
    key: string,
    row: {
      icon: LucideIcon;
      verb: string;
      target?: string;
      mono?: boolean;
      /** 对象是一句说明（「读了 3 个文件」）而不是文件 / 命令：降一级字色 */
      plain?: boolean;
      dir?: string | null;
      note?: string | null;
      noteMono?: boolean;
      added?: number | null;
      removed?: number | null;
      problem?: string | null;
      failed?: boolean;
      forceOpen?: boolean;
      /** 按「默认显示多少过程」这一行本来就开着 */
      defaultOpen?: boolean;
      searchHit?: boolean;
      /** 还在跑（进行中的一轮里没回结果的调用） */
      pending?: boolean;
      /** 这一轮最后一条在跑的顶层步骤：由 M▁ 字标领衔五态光标编舞（动作合一），不画静态小图标 */
      isLeadPending?: boolean;
      liveMotion?: StatusCaretMotion;
      /** 对象是文件、能打开：文件名单独成一个链接（点了在右侧预览），行的其余部分照旧展开细节 */
      openTarget?: { title: string; open: () => void } | null;
      /** 跨落盘共享的展开态（来自 LiveTurnTimeline 同 callId） */
      openOverride?: boolean;
      onToggleOverride?: () => void;
      detail?: () => ReactNode;
    },
  ) {
    const open = isOpenState(openState, key, row.defaultOpen) || Boolean(row.openOverride) || Boolean(row.forceOpen);
    const toggleRow = () => {
      if (row.onToggleOverride) row.onToggleOverride();
      else toggleExpand(key, row.defaultOpen);
    };
    const Icon = row.icon;
    // 还没回结果的一行：最后一条在跑的顶层步骤直接由 M▁ 领衔（动作合一，不再下面空挂一行无字 M▁）；
    // 等你决定时 M▁ 锁定琥珀常亮并标「等你决定」；回放里悬着没结果的调用（多半是当时被打断）什么都不标
    const live = row.pending && !row.problem;
    const activeLead = Boolean(live && row.isLeadPending && (awaiting || (working && !suppressLiveMark)));
    const shimmer = live && working && !awaiting && !activeLead;
    const targetCls = `min-w-0 truncate ${row.plain ? "text-l2" : "text-l1"} ${row.mono ? monoText : ""} ${activeLead && row.mono ? "ccode-status-cmd" : ""}`;
    const verb = <span className="shrink-0 text-l3">{row.verb}</span>;
    const head = (
      <>
        {verb}
        {row.target && <span className={targetCls}>{row.target}</span>}
      </>
    );
    const lead = activeLead ? (
      <MesaStatusMark motion={awaiting ? "steady" : (row.liveMotion ?? "cmd")} />
    ) : (
      <Icon size={iconSize} strokeWidth={1.7} aria-hidden="true" className="shrink-0 text-l4" />
    );
    const tail = (
      <>
        {row.dir && <span className="min-w-0 shrink truncate text-l4">{row.dir}</span>}
        {row.note && (
          <span className={`min-w-0 shrink-[2] truncate text-l4 ${row.noteMono ? monoText : ""}`}>
            {row.note}
          </span>
        )}
        {(row.added ?? 0) > 0 && <span className="shrink-0 tabular-nums text-add">+{row.added}</span>}
        {(row.removed ?? 0) > 0 && <span className="shrink-0 tabular-nums text-del">−{row.removed}</span>}
        {row.problem && <span className={`shrink-0 ${row.failed ? "text-err-text" : "text-warn-text"}`}>{row.problem}</span>}
        {live && awaiting && <span className="shrink-0 font-medium text-cta-pill-text">等你决定</span>}
      </>
    );
    const line = (
      <>
        {lead}
        {shimmer ? <span className="ccode-shimmer flex min-w-0 items-center gap-2">{head}</span> : head}
        {tail}
      </>
    );
    const rowCls = `flex min-w-0 items-center gap-2 min-h-8 py-0.5 ${rowText}`;
    // 文件名可点时一行拆成三段：图标 + 动词（展开）、文件名（打开预览）、其余（展开）——按钮里不能再套按钮。
    // 链接样式同回复正文里的 .md-file-link：虚下划线，悬停转实线
    if (row.openTarget && row.target) {
      const opener = (
        <button
          type="button"
          title={row.openTarget.title}
          onClick={row.openTarget.open}
          className={`${targetCls} shrink rounded-sm text-left underline decoration-dotted decoration-1 underline-offset-[0.22em] decoration-current/55 hover:decoration-solid hover:decoration-current ${shimmer ? "ccode-shimmer" : ""}`}
        >
          {row.target}
        </button>
      );
      const toggle = row.detail ? toggleRow : undefined;
      const lineSplit = toggle ? (
        <div className={`${rowCls} -mx-1.5 w-[calc(100%+0.75rem)] rounded-md px-1.5 hover:bg-hover`}>
          <button type="button" aria-expanded={open} onClick={toggle} className="flex shrink-0 items-center gap-2 text-left">
            {lead}
            {shimmer ? <span className="ccode-shimmer">{verb}</span> : verb}
          </button>
          {opener}
          <button
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            onClick={toggle}
            className="flex min-h-7 min-w-0 flex-1 items-center gap-2 self-stretch text-left"
          >
            {tail}
          </button>
        </div>
      ) : (
        <div className={rowCls}>
          {lead}
          {verb}
          {opener}
          {tail}
        </div>
      );
      if (!row.detail) return <div key={key}>{lineSplit}</div>;
      return (
        <div key={key} ref={detailTarget?.key === key ? detailRef : undefined} data-search-block={row.searchHit || undefined}>
          {lineSplit}
          <Collapse key={detailTarget && detailTargets(detailTarget.key, key) ? detailTarget.seq : "toggle"} open={open} className="mb-2 mt-1 pl-6">
            {row.detail()}
          </Collapse>
        </div>
      );
    }
    if (!row.detail) {
      return (
        <div key={key} className={rowCls}>
          {line}
        </div>
      );
    }
    return (
      <div key={key} ref={detailTarget?.key === key ? detailRef : undefined} data-search-block={row.searchHit || undefined}>
        <button
          type="button"
          aria-expanded={open}
          onClick={toggleRow}
          className={`${rowCls} -mx-1.5 w-[calc(100%+0.75rem)] rounded-md px-1.5 text-left hover:bg-hover`}
        >
          {line}
        </button>
        <Collapse key={detailTarget && detailTargets(detailTarget.key, key) ? detailTarget.seq : "toggle"} open={open} className="mb-2 mt-1 pl-6">
          {row.detail()}
        </Collapse>
      </div>
    );
  }

  function toolRow(key: string, t: ProcessTool, live = false, searching = false, isLeadPending = false) {
    searching = searching && (t.index === focusIndex || t.resultIndex === focusIndex);
    const resultHit = searching && t.resultIndex === focusIndex && t.index !== focusIndex;
    const a = t.activity;
    const problem = resultStatusLabel(t.status);
    // 进行中这一轮里还没回结果的调用：正在跑（或等你批准）
    const pending = live && t.result === null && a.verb !== "工具结果";
    const defaultOpen = !pending && !isExploreKind(a.kind) && processOpenByDefault(processLevel, "detail");
    const inCwd = Boolean(cwd && a.path && a.dir !== null && !/^[~/]|^[A-Za-z]:/.test(a.dir));
    const file = onOpenFile ? activityFile(a, cwd ?? null, IS_WINDOWS) : null;
    const detail = () => {
      if (a.diff && a.diff.length) {
        return (
          <>
            <DiffView lines={a.diff} />
            {(a.path || (problem && t.result)) && (
              <div className="mt-1 flex items-center gap-2 text-micro text-l4">
                {a.path && <span className="min-w-0 truncate">{a.path}</span>}
                {inCwd && cwd && (
                  <button
                    type="button"
                    className="shrink-0 rounded-sm px-1 text-l3 hover:bg-hover hover:text-l1"
                    onClick={() => setDiffFocusReq({ cwd, path: `${a.dir ?? ""}${a.target}` })}
                  >
                    在改动里查看
                  </button>
                )}
              </div>
            )}
            {(problem || searching) && t.result && (
              <div className="mt-1">
                <OutputView text={t.result} full={searching} searchHit={resultHit} />
              </div>
            )}
          </>
        );
      }
      if (a.kind === "run") {
        const connFixHint =
          t.status === "failed" ? detectConnectionFailureRecoveryAction(t.result) : null;
        return (
          <>
            <OutputView command={a.command} text={t.result} full={searching} searchHit={resultHit} />
            <details open={searching && containsSearch(a.input)} className="mt-1 text-xs text-l3">
              <summary className="min-h-7 cursor-pointer">调用参数</summary>
              <OutputView text={prettyInput(a.input)} full={searching} />
            </details>
            {t.status === "failed" && (onEditResend || connFixHint) && (
              <div className="mt-1 flex flex-wrap items-center gap-2">
                {onEditResend && (
                  <button
                    type="button"
                    className="min-h-7 rounded-md px-1.5 text-xs text-l2 hover:bg-hover hover:text-l1"
                    onClick={() => {
                      const draft = buildRetryDraftWithTailErrorBudget({
                        commandOrTarget: a.command ?? a.target,
                        rawOutput: t.result,
                      });
                      onEditResend(draft.promptText);
                    }}
                  >
                    让它检查后重试
                  </button>
                )}
                {connFixHint && (
                  <button
                    type="button"
                    data-fix-connection-from-log="1"
                    title={connFixHint.tailErrorLine}
                    className="min-h-7 rounded-md border border-warn-text/30 bg-warn/35 px-2 text-xs text-warn-text hover:brightness-105"
                    onClick={() => useAppStore.getState().setPage(connFixHint.fixDestination)}
                  >
                    去连接页修连接后继续
                  </button>
                )}
              </div>
            )}
          </>
        );
      }
      if (a.kind === "other" || a.kind === "mcp") {
        const resultImages = extractToolResultImagePaths(t.result);
        return (
          <>
            {a.input.trim() && a.input.trim() !== "{}" && (
              <div className="mb-1">
                <OutputView text={prettyInput(a.input)} full={searching} />
              </div>
            )}
            <OutputView text={t.result} full={searching} searchHit={resultHit} />
            {resultImages.length > 0 && (
              <div className="mt-1.5 flex flex-wrap gap-2">
                {resultImages.map((imgPath) => (
                  <ChatImageCard key={imgPath} path={imgPath} cwd={cwd} />
                ))}
              </div>
            )}
          </>
        );
      }
      return (
        <>
          {a.path && <div className="mb-1 truncate text-micro text-l4">{a.path}</div>}
          <OutputView command={a.command} text={t.result} full={searching} searchHit={resultHit} />
        </>
      );
    };
    const callId = t.callId ?? null;
    const callExpanded = Boolean(callId && expandedCallIds?.has(callId));
    const toggleCall = callId && onToggleCallId
      ? () => {
          const currentlyOpen = isOpenState(openState, key, defaultOpen) || callExpanded;
          if (callExpanded === currentlyOpen) onToggleCallId(callId);
          setOpenKeys((prev) => setOpenState(prev, [key], !currentlyOpen));
        }
      : undefined;
    const deskCmd = a.kind === "run" ? parseDeskShellCommand(a.command) : null;
    if (deskCmd) {
      const deskVerb =
        deskCmd.sub === "send"
          ? "跨栏派发"
          : deskCmd.sub === "ask"
            ? "中途提问"
            : deskCmd.sub === "answer"
              ? "答复同伴"
              : deskCmd.sub === "read"
                ? "读取同伴"
                : "查看同桌";
      const deskTarget =
        deskCmd.sub === "send" || deskCmd.sub === "ask" || deskCmd.sub === "answer"
          ? `→ ${deskCmd.target || "同伴"}`
          : deskCmd.sub === "read"
            ? deskCmd.target || "同伴"
            : "全桌状态";
      const deskNoteParts: string[] = [];
      if (deskCmd.batch) deskNoteParts.push(`批次 ${deskCmd.batch}`);
      if (deskCmd.sub === "send" && !pending && t.status !== "failed") {
        deskNoteParts.push(deskCmd.waitMode === "wait" ? "已收回复" : "已异步投递");
      }
      return processRow(key, {
        icon: deskCmd.sub === "send" ? Send : ACTIVITY_ICON[a.kind],
        verb: deskVerb,
        target: deskTarget,
        mono: false,
        note: deskNoteParts.join(" · ") || null,
        noteMono: false,
        problem,
        failed: t.status === "failed",
        forceOpen: searching && (containsSearch(a.input) || containsSearch(t.result)),
        searchHit: searching && !resultHit,
        pending,
        isLeadPending,
        liveMotion: activityCaretMotion(a.kind),
        openOverride: callExpanded,
        defaultOpen,
        onToggleOverride: toggleCall,
        detail: () => detail(),
      });
    }
    return processRow(key, {
      icon: ACTIVITY_ICON[a.kind],
      verb: a.verb,
      target: a.target,
      mono: a.kind === "run" && !a.note,
      dir: a.dir,
      note: a.note,
      noteMono: a.kind === "run",
      added: a.added,
      removed: a.removed,
      problem,
      failed: t.status === "failed",
      forceOpen: searching && (containsSearch(a.input) || containsSearch(t.result)),
      searchHit: searching && !resultHit,
      pending,
      isLeadPending,
      liveMotion: activityCaretMotion(a.kind),
      openOverride: callExpanded,
      defaultOpen,
      onToggleOverride: toggleCall,
      openTarget: file && onOpenFile ? { title: `在右侧预览打开 ${file.path}`, open: () => onOpenFile(file) } : null,
      detail: () => <>{detail()}{searching && a.kind !== "run" && a.kind !== "other" && a.kind !== "mcp" && containsSearch(a.input) && <details open><summary>调用参数</summary><OutputView text={prettyInput(a.input)} full /></details>}</>,
    });
  }

  function renderItem(item: ProcessItem, key: string, live = false, searching = false, isLeadPending = false) {
    if (item.kind === "thinking") {
      return processRow(key, {
        icon: Brain,
        verb: "思考",
        note: item.seconds !== null ? formatSeconds(item.seconds) : null,
        forceOpen: searching && containsSearch(item.text),
        defaultOpen: processOpenByDefault(processLevel, "thinking"),
        searchHit: searching && focusIndex >= item.index && focusIndex <= (item.endIndex ?? item.index),
        detail: () =>
          richText(
            `${key}:t`,
            item.text,
            `whitespace-pre-wrap border-l border-hairline pl-3 ${rowText} leading-relaxed text-l3`,
            searching,
          ),
      });
    }
    if (item.kind === "text") {
      // 过程里的中途说明：这一轮做完后降一级（.ccode-chat-aside），回答才是最醒目的字；还在写时它可能就是回答，不降
      return (
        <div key={key} data-search-block={searching && item.index === focusIndex || undefined} className={`my-2 ${live ? "" : "ccode-chat-aside"}`}>
          {renderBlock({ kind: "text", text: item.text, toolName: null }, key, false, false, messages[item.index]?.cwd)}
        </div>
      );
    }
    if (item.kind === "tool") return toolRow(key, item.tool, live, searching, isLeadPending);
    return processRow(key, {
      icon: Search,
      verb: "查阅",
      target: exploreLabel(item.tools),
      plain: true,
      problem: problemText(item.tools.map((t) => t.status), "处"),
      pending: live && item.tools.some((t) => t.result === null),
      isLeadPending,
      liveMotion: "read",
      forceOpen: searching && item.tools.some((t) => containsSearch(t.result) || containsSearch(t.activity.input)),
      defaultOpen: processOpenByDefault(processLevel, "detail"),
      detail: () => <div>{item.tools.map((t, i) => toolRow(`${key}:${i}`, t, live, searching, false))}</div>,
    });
  }

  function renderTurn(seg: Extract<ConversationSegment, { kind: "turn" }>) {
    const key = `turn:${msgKey(messages[seg.start], seg.start)}`;
    const hit = segmentContainsIndex(seg, focusIndex);
    const open = seg.live || hit || isOpenState(openState, key, turnsOpen);
    const summary = turnSummary(seg.items);
    const plan = turnPlan(seg.items);
    // 有计划卡就不再一行行列「更新待办」（同一份清单反复改，画最新那份就够）
    const listed = plan ? seg.items.filter((it) => !(it.kind === "tool" && it.tool.activity.kind === "todo")) : seg.items;
    // 搜索命中这一轮时照常列出，否则定位不到那一步
    const items = hideLiveSteps && seg.live && !hit ? listed.filter((it) => it.kind === "text") : listed;
    let lastPendingIdx = -1;
    if (seg.live) {
      for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i];
        if (
          it.kind === "tool" &&
          it.tool.result === null &&
          it.tool.activity.verb !== "工具结果" &&
          !resultStatusLabel(it.tool.status)
        ) {
          lastPendingIdx = i;
          break;
        }
        if (
          it.kind === "explore" &&
          it.tools.some((t) => t.result === null) &&
          !problemText(it.tools.map((t) => t.status), "处")
        ) {
          lastPendingIdx = i;
          break;
        }
      }
    }
    const records = turnToolEntries(items);
    const problems = records.filter(({ tool }) => tool.status !== "ok");
    const revealRecord = (record: (typeof records)[number]) => {
      const target = `${key}:${record.row}`;
      setOpenKeys((prev) => setOpenState(prev, [key, target, ...(record.parent ? [`${key}:${record.parent}`] : [])], true));
      setDetailTarget((prev) => ({ key: target, seq: (prev?.seq ?? 0) + 1 }));
    };
    const answerKey = `${key}:answer`;
    // 只想了想、没动手的一轮：写「已思考」，展开直接是思考正文，不再套一行「思考」
    const thoughtOnly = seg.items.every((item) => item.kind === "thinking");
    const label = thoughtOnly
      ? seg.seconds !== null
        ? `已思考 ${formatSeconds(seg.seconds)}`
        : "思考过程"
      : seg.seconds !== null
        ? `已工作 ${formatSeconds(seg.seconds)}`
        : summary.text || "过程";
    // 没有时长时摘要本身就是这一行（「运行 3 条命令」），不再前缀「过程 ·」（2026-10-25 用户：字太多）
    const summaryTail = seg.seconds !== null || thoughtOnly ? summary.text : "";
    return (
      <div
        key={hit ? `${key}:${focusRenderKey}` : key}
        data-chat-message="1"
        data-chat-key={answerKey}
        data-outline-msg={seg.start}
        ref={hit ? hitRef : undefined}
        data-search-hit={hit ? "1" : undefined}
        // 回答下面留 2rem：悬停操作浮在这段留白里（messageActions），也是到下一个问题的间距
        className={`group/msg relative max-w-full ${seg.live ? "mb-2" : "mb-8"} ${hit ? "rounded-md bg-seg-sel px-2 py-1" : ""}`}
      >
        {!seg.live && (
          <div className="flex flex-wrap items-center gap-x-2">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => toggleExpand(key, turnsOpen)}
            className={`flex max-w-full items-center gap-1.5 min-h-8 ${rowText} text-l3 hover:text-l1`}
          >
            <span className="shrink-0">{label}</span>
            {summaryTail && <span className="min-w-0 truncate text-l4">· {summaryTail}</span>}
            <FoldMark open={open} />
          </button>
          {problems.length > 0 && (
            <button type="button" className={`min-h-8 rounded-md px-1 ${rowText} text-warn-text hover:bg-hover focus-visible:outline-2 focus-visible:outline-cta`}
              title="展开并定位第一处异常的原始输出" onClick={() => revealRecord(problems[0])}>
              {summary.problem}
            </button>
          )}
          </div>
        )}
        {/* 生成中 → 结束是换一种画法，不是用户点收起：live 单独一个 key，结束时重挂、直接落在收起态。
            同一个 Collapse 跨过去时，结束那一帧先把整段思考正文铺开（下面 thoughtOnly 换成全文）、
            再播 200ms 收起，看着就是「展开一下又收起」 */}
        <Collapse key={seg.live ? "live" : detailTarget?.key.startsWith(`${key}:`) ? detailTarget.seq : "toggle"} open={open} className={seg.live ? "" : "mb-3 mt-1 border-t border-hairline pt-2"}>
          {plan && <PlanCard entries={plan} />}
          {thoughtOnly && !seg.live
            ? richText(
                `${key}:thought`,
                seg.items.map((item) => (item.kind === "thinking" ? item.text : "")).join("\n\n"),
                `whitespace-pre-wrap border-l border-hairline pl-3 ${rowText} leading-relaxed text-l3`,
                hit,
              )
            : items.map((item, i) => renderItem(item, `${key}:${i}`, seg.live, hit, i === lastPendingIdx))}
        </Collapse>
        {seg.answer && (
          <>
            <div data-chat-answer="1" data-search-block={hit && messages[focusIndex]?.blocks.some((block) => seg.answer!.blocks.includes(block)) || undefined}>{renderBlocks(seg.answer, answerKey, false, hit)}</div>
            {!seg.live && (() => {
              const turnDiff = summarizeTurnDiff(seg.items, cwd ?? null, IS_WINDOWS);
              return turnDiff ? (
                <TurnDiffCard
                  summary={turnDiff}
                  cwd={cwd}
                  onOpenFile={onOpenFile}
                  onInsertReview={onInsertReview}
                />
              ) : null;
            })()}
            {messageActions(
              seg.answer,
              answerKey,
              "left",
              messages.slice(seg.start, seg.end + 1).filter((message) => message.blocks.some((block) => seg.answer!.blocks.includes(block))),
              lastAnswerIndex >= seg.start && lastAnswerIndex <= seg.end,
              undefined,
              seg.start,
            )}
          </>
        )}
        {!seg.answer && !seg.live && (() => {
          const turnDiff = summarizeTurnDiff(seg.items, cwd ?? null, IS_WINDOWS);
          return turnDiff ? (
            <TurnDiffCard
              summary={turnDiff}
              cwd={cwd}
              onOpenFile={onOpenFile}
              onInsertReview={onInsertReview}
            />
          ) : null;
        })()}
      </div>
    );
  }

  let lastQueuedIndex = -1;
  messages.forEach((m, i) => {
    if (m.queued) lastQueuedIndex = i;
  });

  // 长对话只画视野附近的那一段（virtual-window.ts）；每段一个根元素、key 与这里一致，量高按 key 记
  const segments = useMemo(
    () => groupConversationSegments(messages, { live: working, cwd: cwd ?? null, isWindows: IS_WINDOWS }),
    [messages, working, cwd],
  );
  const segmentKeys = useMemo(
    () =>
      segments.map((seg) =>
        seg.kind === "turn" ? `turn:${msgKey(messages[seg.start], seg.start)}` : msgKey(seg.message, seg.index),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [segments],
  );
  // 回合从 live 切到完成态时：若用户刚才手动点开过本轮某条过程详情（含跨 LiveTurnTimeline 继承的 callId），
  // 保留这一轮展开不强行收起（2026-12-11 用户拍板）；未手动点开过的轮次照常直接落在收起态。
  // 同时跟踪 working 布尔翻转与 prevLiveTurns：哪怕首条 assistant 消息在落盘过程中 blocks.length / timestamp 变化导致 turnKey 换了，
  // 也能按最新一轮的当前 turnKey 精准命中 expandedCallIds。
  const [prevLiveState, setPrevLiveState] = useState<{ working: boolean; liveTurns: string[] }>({
    working: Boolean(working),
    liveTurns: [],
  });
  const curWorking = Boolean(working);
  const curLiveTurns = segments
    .map((seg, i) => (seg.kind === "turn" && seg.live ? segmentKeys[i] : null))
    .filter((k): k is string => k !== null);
  const sameLiveState =
    prevLiveState.working === curWorking &&
    prevLiveState.liveTurns.length === curLiveTurns.length &&
    prevLiveState.liveTurns.every((k, i) => k === curLiveTurns[i]);
  if (!sameLiveState) {
    const turnJustEnded = prevLiveState.working && !curWorking;
    const endedTurns = prevLiveState.liveTurns.filter((k) => !curLiveTurns.includes(k));
    const candidateIndices = new Set<number>();
    for (const tk of endedTurns) {
      const idx = segmentKeys.indexOf(tk);
      if (idx >= 0) candidateIndices.add(idx);
    }
    if (turnJustEnded) {
      for (let i = segments.length - 1; i >= 0; i--) {
        const seg = segments[i];
        if (seg.kind === "turn" && !seg.live) {
          candidateIndices.add(i);
          break;
        }
      }
    }
    if (candidateIndices.size > 0) {
      const keepOpen: string[] = [];
      for (const idx of candidateIndices) {
        const seg = segments[idx];
        const turnKey = segmentKeys[idx];
        if (!seg || seg.kind !== "turn" || seg.live || isOpenState(openState, turnKey, turnsOpen)) continue;
        const hasLocalDetail = [...openState.opened].some((k) => k.startsWith(`${turnKey}:`));
        const hasCallDetail = Boolean(
          expandedCallIds &&
            expandedCallIds.size > 0 &&
            seg.items.some((it) =>
              it.kind === "tool"
                ? Boolean(it.tool.callId && expandedCallIds.has(it.tool.callId))
                : it.kind === "explore"
                  ? it.tools.some((t) => Boolean(t.callId && expandedCallIds.has(t.callId)))
                  : false,
            ),
        );
        if (hasLocalDetail || hasCallDetail) keepOpen.push(turnKey);
      }
      if (keepOpen.length > 0) {
        setOpenKeys((prev) => setOpenState(prev, keepOpen, true));
      }
    }
    setPrevLiveState({ working: curWorking, liveTurns: curLiveTurns });
  }
  const pinSegment =
    focusIndex < 0
      ? -1
      : segments.findIndex((seg) => (seg.kind === "turn" ? segmentContainsIndex(seg, focusIndex) : seg.index === focusIndex));
  const restorePinSegment =
    pinSegment < 0 && restoreAnchorKey?.startsWith("chat:")
      ? (() => {
          const raw = restoreAnchorKey.slice(5);
          return segments.findIndex((seg, i) => {
            const sk = segmentKeys[i];
            return sk === raw || (seg.kind === "turn" && `${sk}:answer` === raw);
          });
        })()
      : -1;
  const view = useVirtualWindow({
    keys: segmentKeys,
    estimate: (i) => estimateSegmentHeight(segments[i], turnsOpen),
    pin: pinSegment >= 0 ? pinSegment : restorePinSegment,
    stickToTail: stickToBottom,
  });

  return (
    <>
      {view.enabled && <div ref={view.topRef} aria-hidden="true" data-vpad="top" style={{ height: view.topPad }} />}
      {segments.slice(view.start, view.end).map((seg) => {
        if (seg.kind === "turn") return renderTurn(seg);
        const m = seg.message;
        const mi = seg.index;
        const mk = msgKey(m, mi);
        const hit = mi === focusIndex;
        // 斜杠命令 / ! 命令及其本地输出（sessions.rs claude_command_block）：
        // 单行简短回执保持轻量一行；多行结构化输出（/usage、/list-agents、/context、/help）用等宽可折叠卡片承接
        if (m.blocks.length > 0 && m.blocks.every(isCommandBlock)) {
          return (
            <CommandRecordRow
              key={hit ? `${mk}:${focusRenderKey}` : mk}
              innerRef={hit ? hitRef : undefined}
              blocks={m.blocks}
              hit={hit}
            />
          );
        }
        const relayHead =
          m.role === "user" ? splitRelayPrompt(m.blocks.find((b) => b.kind === "text")?.text ?? "") : null;
        return m.role === "user" ? (
          // 用户消息：右对齐圆角气泡（bubble 令牌底，max-w 70%）
          <div
            key={hit ? `${mk}:${focusRenderKey}` : mk}
            ref={hit ? hitRef : undefined}
            data-outline-msg={mi}
            data-search-hit={hit ? "1" : undefined}
            // 每个新问题前留大空、连着发的几句不拉开（App.css .ccode-chat-user-row）；大圆角气泡（原 6px 像一张卡片）
            className={"group/msg mb-7 flex scroll-mt-6 flex-col items-end ccode-chat-user-row"}
          >
            {relayHead && (
              <div className="w-full">
                <ChatRelayCard
                  prompt={relayHead}
                  cwd={cwd}
                  renderMessages={(msgs) => <ConversationView messages={msgs} cwd={cwd} />}
                />
              </div>
            )}
            {(!relayHead || relayHead.said || m.blocks.some((b) => b.kind !== "text")) && (
            <div
              className={`relative max-w-[70%] bg-chat-bubble ccode-chat-user rounded-2xl px-3.5 py-2 ${
                hit && (focusKeywords?.length ?? 0) > 0 ? "ring-1 ring-cta-bd" : ""
              }`}
            >
              {renderBlocks(m, mk, true, hit)}
              {!m.queued && messageActions(m, mk, "right", [m], false, turnIndexByMsg.get(mi), mi)}
            </div>
            )}
            {m.queued && (
              // 上一轮还在生成时发的：已写进终端、由 CLI 处理（Mesa 不另设队列，所以没有撤回钮）。
              // 写法按这家 CLI 的真实行为（下一步就交 / 这一轮说完再交），能「立即发送」的给一个钮
              <span className="mt-0.5 flex items-center gap-1.5 text-micro text-l4">
                <span title={queuedNote?.title ?? "已经交给 AI，它这一轮说完就接着处理；要撤回请到终端里改掉排着的那条"}>
                  {queuedNote?.text ?? "排队中 · 这一轮结束后处理"}
                </span>
                {queuedNote?.action && mi === lastQueuedIndex && (
                  <button
                    type="button"
                    onClick={queuedNote.action.onClick}
                    title={queuedNote.action.title}
                    className="rounded-sm px-1 text-l3 underline decoration-dotted underline-offset-2 hover:bg-hover hover:text-l1"
                  >
                    {queuedNote.action.label}
                  </button>
                )}
              </span>
            )}
            {m.id && messageFooters?.get(m.id)}
          </div>
        ) : (
          <div
            key={hit ? `${mk}:${focusRenderKey}` : mk}
            data-chat-message="1"
            data-chat-key={mk}
            data-outline-msg={mi}
            ref={hit ? hitRef : undefined}
            data-search-hit={hit ? "1" : undefined}
            className={`group/msg relative mb-8 max-w-full ${hit ? "rounded-md bg-seg-sel px-2 py-1" : ""}`}
          >
            <div data-chat-answer="1">{renderBlocks(m, mk, false, hit)}</div>
            {messageActions(m, mk, "left", [m], mi === lastAnswerIndex, undefined, mi)}
          </div>
        );
      })}
      {view.enabled && (
        <div ref={view.bottomRef} aria-hidden="true" data-vpad="bottom" style={{ height: view.bottomPad }} />
      )}
      {/* 放在最后：它的隐形锚不能夹在两块占位之间（virtual-window 把中间的都当段量高） */}
      <ChatSelectionBar
        onQuote={
          onQuote &&
          ((message, selected) => {
            const entry = quoteSources.current.get((message as HTMLElement).dataset.chatKey ?? "");
            if (!entry) return false;
            onQuote(makeChatQuote(entry.sources, entry.text, selected));
            return true;
          })
        }
        onAskAside={onAskAside}
      />
    </>
  );
}

/**
 * 本地斜杠命令 / ! 命令及其输出：
 * - 单行简短回执（切换模型、接回提示等）保持轻量一行，不当用户气泡；
 * - 多行结构化输出（/usage、/list-agents、/context、/help）用等宽可折叠卡片展示，列对齐且可一键复制或收起。
 */
function CommandRecordRow({
  blocks,
  hit,
  innerRef,
}: {
  blocks: readonly BlockDto[];
  hit: boolean;
  innerRef?: Ref<HTMLDivElement>;
}) {
  const cmdBlock = blocks.find((b) => b.kind === "command");
  const outputs = blocks.filter((b) => b.kind === "command_output").map((b) => b.text);
  const rawOutput = outputs.join("\n").trimEnd();
  // 只有 command_output 且首行以 / 开头（如 Kimi ACP `/usage\n本月已用 12%`）：拆首行作命令标题
  let commandText = cmdBlock?.text.trim() ?? "";
  let bodyText = rawOutput;
  if (!commandText && rawOutput.includes("\n")) {
    const nl = rawOutput.indexOf("\n");
    const first = rawOutput.slice(0, nl).trim();
    if (first.startsWith("/")) {
      commandText = first;
      bodyText = rawOutput.slice(nl + 1).trimEnd();
    }
  }
  const bodyLines = bodyText ? bodyText.split(/\r?\n/) : [];
  const isMultilineCard = bodyLines.length >= 2 || bodyText.length > 140;
  // 12 行以内默认展开（如 /usage、/list-agents 一眼看到结果），超长输出（如 /help）默认收起
  const [open, setOpen] = useState(() => bodyLines.length <= 12);
  const [copied, setCopied] = useState(false);
  const expanded = hit || open;

  if (!isMultilineCard) {
    return (
      <div
        ref={innerRef}
        data-search-hit={hit ? "1" : undefined}
        className={`mb-3 flex items-start gap-2 ccode-chat-meta text-l4 ${
          hit ? "rounded-md bg-seg-sel px-2 py-1" : ""
        }`}
      >
        <span className="ccode-icon-line">
          <Terminal size={12} strokeWidth={1.8} aria-hidden="true" />
        </span>
        <div className="min-w-0">
          {commandText && (
            <code className="block break-all font-mono text-l3">{commandText}</code>
          )}
          {bodyText && (
            <div className={commandText ? "mt-0.5 font-mono text-micro leading-5 text-l4 whitespace-pre-wrap break-words" : "whitespace-pre-wrap break-words"}>
              {bodyText}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={innerRef}
      data-command-card="1"
      data-search-hit={hit ? "1" : undefined}
      className={`ccode-well mb-3 overflow-hidden rounded-xl border border-hairline/60 shadow-[inset_0_1px_0_rgb(255_255_255/0.035)] ${
        hit ? "ring-1 ring-cta-bd" : ""
      }`}
    >
      <div className="flex items-center gap-1.5 px-3.5 py-1.5">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1.5 py-0.5 text-left text-xs text-l2 hover:text-l1"
        >
          <FoldMark open={expanded} />
          <Terminal size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-cta-pill-text" />
          <code className="min-w-0 truncate font-mono text-xs text-l2">
            {commandText || "命令输出"}
          </code>
          <span className="ml-1 shrink-0 font-mono text-micro tabular-nums text-l4">
            {bodyLines.length} 行
          </span>
        </button>
        <button
          type="button"
          aria-label={copied ? "已复制命令输出" : "复制命令输出"}
          title="复制输出"
          onClick={() => {
            void navigator.clipboard
              .writeText(bodyText)
              .then(() => {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1200);
              })
              .catch(() => {});
          }}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1"
        >
          {copied ? (
            <Check size={12} strokeWidth={2} aria-hidden="true" className="text-ok-text" />
          ) : (
            <Copy size={12} strokeWidth={1.8} aria-hidden="true" />
          )}
        </button>
      </div>
      {expanded && (
        <pre className="ccode-cmd-pre max-h-72 overflow-y-auto overflow-x-hidden border-t border-hairline/45 bg-chat-canvas/70 px-3.5 py-2.5 font-mono text-micro leading-[19px] tabular-nums text-l2 whitespace-pre-wrap [overflow-wrap:anywhere]">
          {bodyText}
        </pre>
      )}
    </div>
  );
}

function isCommandBlock(b: BlockDto): boolean {
  return b.kind === "command" || b.kind === "command_output";
}
