import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  Check,
  ChevronDown,
  Circle,
  Copy,
  FileCheck2,
  Loader2,
  Maximize2,
  MessageSquare,
  Terminal,
  X,
} from "lucide-react";
import {
  cleanRunReplyBody,
  formatRunPreviewSnippet,
  ownerDmHowLabel,
  type OwnerDmEntryDto,
  type OwnerDmRunSegmentDto,
  type RunCardDedupeMeta,
} from "../owner-dm";
import { QuestionBubble } from "./GroupCoordinatorCards";
import {
  approvalChoices,
  approvalChoiceTitle,
  approvalReceipt,
  approvalTitle,
  channelContextUsage,
  channelLivePlan,
  channelOutcome,
  channelTurnOpen,
  displayCommand,
  isQuestionApproval,
  type ApprovalChoice,
  type ChannelLiveTool,
  type ChatChannelSnapshot,
} from "../chat-channel";
import { AGENTS } from "../types";
import { IS_WINDOWS } from "../hotkeys";
import { toolActivities } from "../tool-activity";
import { toast } from "../toast";
import ChatMarkdown from "./ChatMarkdown";
import { MesaStatusLead } from "./MesaMark";
import {
  compactPrimaryActionClass,
  ghostActionClass,
  secondaryActionClass,
} from "./PageFrame";

export interface OwnerLiveRunCardProps {
  tabId: string | null;
  memberShortName: string;
  memberState: string;
  helpOpen: number;
  agentId?: string | null;
  model?: string | null;
  workRoot: string;
  blocker?: { kind: string; text: string } | null;
  stopping: boolean;
  onTrustAccept?: () => void;
  onOpenHelp?: () => void;
  onOpenFullChat: () => void;
  onStop: () => void;
  onTurnFinished?: () => void;
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

function summarizeLiveTool(
  name: string,
  input: string,
  workRoot: string,
): { verb: string; target: string } {
  const acts = toolActivities(name, input, workRoot, IS_WINDOWS);
  const first = acts[0];
  if (first) {
    const target = first.target || first.command || "";
    const extra = acts.length > 1 ? ` 等 ${acts.length} 项` : "";
    return { verb: first.verb, target: `${target}${extra}`.trim() };
  }
  return { verb: "调用", target: name };
}

/**
 * 负责人私聊内嵌的实时干活流卡：直接订阅后台标签页的结构化实时通道（chat-channel-<tabId>），
 * 在私聊原地展示当前工具进展、计划清单、流式输出与「等你批准」操作按钮，无需跳去全屏终端。
 */
export default function OwnerLiveRunCard({
  tabId,
  memberShortName,
  memberState,
  helpOpen,
  agentId,
  model,
  workRoot,
  blocker,
  stopping,
  onTrustAccept,
  onOpenHelp,
  onOpenFullChat,
  onStop,
  onTurnFinished,
}: OwnerLiveRunCardProps) {
  const [snap, setSnap] = useState<ChatChannelSnapshot | null>(null);
  const [replyBusy, setReplyBusy] = useState(false);
  const [replyReceipt, setReplyReceipt] = useState<{
    requestId: string;
    text: string;
  } | null>(null);
  const [showAllTools, setShowAllTools] = useState(false);

  const sawOpenTurnRef = useRef(false);
  const finishedSeqRef = useRef<number | null>(null);
  const onTurnFinishedRef = useRef(onTurnFinished);
  onTurnFinishedRef.current = onTurnFinished;

  useEffect(() => {
    setSnap(null);
    setReplyReceipt(null);
    setShowAllTools(false);
    sawOpenTurnRef.current = false;
    finishedSeqRef.current = null;
    if (!tabId) return;

    let alive = true;
    const handleSnapshot = (next: ChatChannelSnapshot | null) => {
      if (!alive) return;
      setSnap(next);
      if (channelTurnOpen(next)) {
        sawOpenTurnRef.current = true;
      } else if (
        sawOpenTurnRef.current &&
        next?.turn &&
        (next.turn.status === "completed" ||
          next.turn.status === "failed" ||
          next.turn.status === "cancelled") &&
        finishedSeqRef.current !== next.turn.seq
      ) {
        finishedSeqRef.current = next.turn.seq;
        onTurnFinishedRef.current?.();
      }
    };

    void invoke<ChatChannelSnapshot | null>("chat_channel_snapshot", { tabId })
      .then(handleSnapshot)
      .catch(() => {});

    const unlistenPromise = listen<ChatChannelSnapshot | null>(
      `chat-channel-${tabId}`,
      (ev) => handleSnapshot(ev.payload ?? null),
    );

    return () => {
      alive = false;
      void unlistenPromise.then((fn) => fn());
    };
  }, [tabId]);

  const effectiveAgentId = agentId ?? snap?.agent ?? null;
  const agentLabel =
    AGENTS.find((a) => a.id === effectiveAgentId)?.label ??
    effectiveAgentId ??
    memberShortName;

  const approval = snap?.connection === "disconnected" ? null : (snap?.approval ?? null);
  const choices = useMemo(
    () => (approval ? approvalChoices(approval, effectiveAgentId) : []),
    [approval, effectiveAgentId],
  );
  const canReplyInline = Boolean(
    tabId && approval?.replyable && approval.requestId && choices.length > 0,
  );
  const needsConfirm = Boolean(
    memberState === "confirm" || blocker || approval,
  );
  const needsTerminalConfirm = Boolean(
    needsConfirm && !canReplyInline && blocker?.kind !== "trust",
  );

  // 合并结构化工具时间线与单条活动（兼容非原生实时通道）
  const toolItems = useMemo(() => {
    if (snap?.liveTools && snap.liveTools.length > 0) {
      return snap.liveTools.map((t: ChannelLiveTool) => ({
        id: t.callId,
        name: t.name,
        input: t.input,
        status: t.status,
        outputTail: t.outputTail ?? null,
      }));
    }
    const acts =
      snap?.activities && snap.activities.length > 0
        ? snap.activities
        : snap?.activity
          ? [snap.activity]
          : [];
    return acts.map((a, i) => ({
      id: `act-${a.startedAt}-${i}`,
      name: a.name,
      input: a.input,
      status: "running" as const,
      outputTail: null,
    }));
  }, [snap?.liveTools, snap?.activities, snap?.activity]);

  const runningTool = useMemo(
    () => [...toolItems].reverse().find((t) => t.status === "running") ?? null,
    [toolItems],
  );
  const visibleTools = showAllTools ? toolItems : toolItems.slice(-4);
  const hiddenToolCount = Math.max(0, toolItems.length - visibleTools.length);

  const planEntries = useMemo(() => channelLivePlan(snap), [snap]);
  const planDoneCount = useMemo(
    () => planEntries.filter((p) => p.status === "completed").length,
    [planEntries],
  );
  const usage = useMemo(() => channelContextUsage(snap), [snap]);
  const outcome = useMemo(() => channelOutcome(snap), [snap]);

  const liveText = snap?.liveText?.trim() ?? "";
  const thinkingText = (snap?.thinkingLive ?? snap?.thinking ?? "").trim();

  const statusMeta = useMemo((): {
    text: string;
    motion: "read" | "write" | "thinking";
    sweep: boolean;
  } => {
    if (approval) {
      return {
        text: approvalTitle(approval, memberShortName),
        motion: "read",
        sweep: false,
      };
    }
    if (memberState === "confirm" || blocker) {
      return {
        text: `${memberShortName} 正在等你确认`,
        motion: "read",
        sweep: false,
      };
    }
    if (snap?.statusLine?.trim()) {
      return {
        text: `${memberShortName} · ${snap.statusLine.trim()}`,
        motion: "read",
        sweep: true,
      };
    }
    if (runningTool) {
      const sum = summarizeLiveTool(runningTool.name, runningTool.input, workRoot);
      const brief = sum.target ? `${sum.verb} ${sum.target}` : sum.verb;
      return {
        text: `${memberShortName} 正在${brief}`,
        motion: "read",
        sweep: true,
      };
    }
    if (liveText) {
      return {
        text: `${memberShortName} 正在输出…`,
        motion: "write",
        sweep: true,
      };
    }
    if (thinkingText) {
      return {
        text: `${memberShortName} 正在思考…`,
        motion: "thinking",
        sweep: true,
      };
    }
    return {
      text: `${memberShortName} 正在后台干活…`,
      motion: "write",
      sweep: true,
    };
  }, [
    approval,
    blocker,
    liveText,
    memberShortName,
    memberState,
    runningTool,
    snap?.statusLine,
    thinkingText,
    workRoot,
  ]);

  async function handleApprovalClick(choice: ApprovalChoice) {
    if (!tabId || !approval?.requestId || replyBusy) return;
    setReplyBusy(true);
    try {
      await invoke("chat_channel_reply", {
        tabId,
        requestId: approval.requestId,
        decision: choice.choiceId ?? choice.decision,
        answers: null,
        message: null,
      });
      setReplyReceipt({
        requestId: approval.requestId,
        text:
          choice.receipt ??
          approvalReceipt(choice.decision, approval.alwaysLabel),
      });
    } catch (reason) {
      toast(`审批指令没能送到：${String(reason)}，可以点「完整对话」去处理`, "error");
    } finally {
      setReplyBusy(false);
    }
  }

  const activeReceipt =
    approval?.requestId && replyReceipt?.requestId === approval.requestId
      ? replyReceipt.text
      : null;

  const hasLiveDetail = Boolean(
    planEntries.length > 0 ||
      toolItems.length > 0 ||
      liveText ||
      thinkingText ||
      approval ||
      blocker?.text ||
      outcome,
  );

  return (
    <section
      aria-label="当前运行状态"
      data-testid="owner-live-run-card"
      className={`ccode-well rounded-xl border px-3.5 py-3 text-xs ${
        needsConfirm ? "border-warn-text/35" : "border-cta-bd/30"
      }`}
    >
      {/* 顶栏：实时状态 + Agent/用量标签 + 快捷动作 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <div className="min-w-0 truncate">
            <MesaStatusLead
              text={statusMeta.text}
              motion={statusMeta.motion}
              sweep={statusMeta.sweep}
            />
          </div>
          {effectiveAgentId && (
            <span className="shrink-0 rounded bg-inset px-1.5 py-px text-micro text-l4">
              {agentLabel}
              {model ? ` · ${model}` : ""}
            </span>
          )}
          {usage && (
            <span
              className="shrink-0 rounded bg-inset px-1.5 py-px text-micro text-l4"
              title="本轮实时上下文占用"
            >
              {formatCompactTokens(usage.used)}
              {usage.window ? ` / ${formatCompactTokens(usage.window)}` : ""}
            </span>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {blocker?.kind === "trust" && onTrustAccept && (
            <button
              type="button"
              onClick={onTrustAccept}
              className={`${compactPrimaryActionClass} !h-6 !px-2 !text-micro`}
            >
              信任并继续
            </button>
          )}
          {helpOpen > 0 && onOpenHelp && (
            <button
              type="button"
              onClick={onOpenHelp}
              className={`${compactPrimaryActionClass} !h-6 !px-2 !text-micro`}
            >
              去回答（{helpOpen}）
            </button>
          )}
          <button
            type="button"
            onClick={onOpenFullChat}
            className={
              needsTerminalConfirm
                ? `${compactPrimaryActionClass} !h-6 !px-2 !text-micro`
                : `${secondaryActionClass} !h-6 !px-2 !text-micro`
            }
          >
            <Maximize2 size={11} strokeWidth={1.8} aria-hidden="true" />
            <span>{needsTerminalConfirm ? "去完整对话处理" : "在完整对话页打开"}</span>
          </button>
          <button
            type="button"
            disabled={stopping}
            onClick={onStop}
            className={`${ghostActionClass} !h-6 !px-2 !text-micro text-err-text hover:text-err-text`}
          >
            {stopping ? "正在停下…" : "停下"}
          </button>
        </div>
      </div>

      {/* 原地审批 / 等你决定区块 */}
      {approval && (
        <div
          data-testid="owner-live-approval"
          className="mt-2.5 rounded-lg border border-warn-text/30 bg-inset/70 px-3 py-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-warn-text">
              {approvalTitle(approval, agentLabel)}
            </span>
            {approval.path && (
              <span className="truncate font-mono text-micro text-l3">
                {approval.path}
              </span>
            )}
          </div>
          {approval.command && (
            <pre className="mt-1.5 max-h-24 overflow-auto rounded-md bg-canvas/80 px-2.5 py-1.5 font-mono text-micro leading-5 text-l1">
              {displayCommand(approval.command)}
            </pre>
          )}
          {approval.detail && !approval.command && (
            <p className="mt-1.5 whitespace-pre-wrap text-micro leading-5 text-l2">
              {approval.detail}
            </p>
          )}
          {approval.plan && (
            <div className="mt-2 max-h-44 overflow-y-auto rounded-md border border-hairline bg-canvas/80 px-2.5 py-2 text-xs text-l1">
              <ChatMarkdown text={approval.plan} cwd={workRoot} />
            </div>
          )}

          {activeReceipt ? (
            <p className="mt-2 text-micro text-l3">{activeReceipt}</p>
          ) : canReplyInline ? (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {choices.map((c) => (
                <button
                  key={c.choiceId ?? `${c.decision}-${c.label}`}
                  type="button"
                  disabled={replyBusy}
                  title={
                    c.title ??
                    approvalChoiceTitle(c.decision, false, approval.alwaysLabel)
                  }
                  onClick={() => void handleApprovalClick(c)}
                  className={
                    c.primary
                      ? `${compactPrimaryActionClass} !h-7 !px-2.5 !text-micro`
                      : c.decision === "deny"
                        ? `${ghostActionClass} !h-7 !px-2.5 !text-micro text-err-text hover:text-err-text`
                        : `${secondaryActionClass} !h-7 !px-2.5 !text-micro`
                  }
                >
                  {c.label}
                </button>
              ))}
            </div>
          ) : (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-micro text-l3">
              <span>
                {isQuestionApproval(approval)
                  ? "这是一个交互式提问表单，点右侧按钮到完整对话页作答。"
                  : "这项确认需要在完整对话页的终端菜单里选择。"}
              </span>
              <button
                type="button"
                onClick={onOpenFullChat}
                className={`${compactPrimaryActionClass} !h-6 !px-2 !text-micro`}
              >
                去完整对话页答复
              </button>
            </div>
          )}
        </div>
      )}

      {/* 兼容旧 blocker 提示（如目录信任或等待确认） */}
      {!approval && blocker?.text && (
        <p className="mt-2 leading-5 text-warn-text">{blocker.text}</p>
      )}

      {/* 实时计划清单 */}
      {planEntries.length > 0 && (
        <div className="mt-2.5 rounded-lg bg-inset/50 px-2.5 py-2">
          <div className="mb-1 flex items-center justify-between text-micro text-l4">
            <span>执行计划</span>
            <span>
              {planDoneCount}/{planEntries.length}
            </span>
          </div>
          <ul className="flex flex-col gap-1">
            {planEntries.slice(0, 6).map((p, idx) => (
              <li
                key={`${idx}-${p.text}`}
                className="flex items-start gap-1.5 text-micro leading-5 text-l2"
              >
                {p.status === "completed" ? (
                  <Check
                    size={12}
                    strokeWidth={2}
                    className="mt-1 shrink-0 text-ok-text"
                    aria-hidden="true"
                  />
                ) : p.status === "in_progress" ? (
                  <Loader2
                    size={12}
                    strokeWidth={2}
                    className="mt-1 shrink-0 animate-spin text-cta"
                    aria-hidden="true"
                  />
                ) : (
                  <Circle
                    size={10}
                    strokeWidth={1.8}
                    className="mt-1.5 shrink-0 text-l4"
                    aria-hidden="true"
                  />
                )}
                <span
                  className={
                    p.status === "completed" ? "text-l4 line-through" : "text-l2"
                  }
                >
                  {p.text}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* 实时工具调用时间线 */}
      {toolItems.length > 0 && (
        <div className="mt-2.5 flex flex-col gap-1">
          {hiddenToolCount > 0 && (
            <button
              type="button"
              onClick={() => setShowAllTools((v) => !v)}
              className="inline-flex w-fit items-center gap-1 text-micro text-l4 hover:text-l2"
            >
              <ChevronDown
                size={11}
                className={showAllTools ? "rotate-180 transition-transform" : "transition-transform"}
                aria-hidden="true"
              />
              <span>
                {showAllTools
                  ? "收起更早的操作"
                  : `展开更早的 ${hiddenToolCount} 项操作`}
              </span>
            </button>
          )}
          {visibleTools.map((t) => {
            const sum = summarizeLiveTool(t.name, t.input, workRoot);
            return (
              <div
                key={t.id}
                className="flex flex-col gap-0.5 rounded-md bg-inset/40 px-2 py-1 text-micro"
              >
                <div className="flex items-center gap-1.5 min-w-0">
                  {t.status === "running" ? (
                    <Loader2
                      size={11}
                      strokeWidth={2}
                      className="shrink-0 animate-spin text-cta"
                      aria-hidden="true"
                    />
                  ) : t.status === "failed" || t.status === "cancelled" ? (
                    <X
                      size={11}
                      strokeWidth={2}
                      className="shrink-0 text-err-text"
                      aria-hidden="true"
                    />
                  ) : (
                    <Check
                      size={11}
                      strokeWidth={2}
                      className="shrink-0 text-l4"
                      aria-hidden="true"
                    />
                  )}
                  <span className="shrink-0 font-medium text-l2">{sum.verb}</span>
                  {sum.target && (
                    <span className="min-w-0 truncate font-mono text-l3">
                      {sum.target}
                    </span>
                  )}
                </div>
                {t.status === "running" && t.outputTail?.trim() && (
                  <p className="truncate pl-4 font-mono text-micro text-l4">
                    <Terminal
                      size={10}
                      className="mr-1 inline-block align-middle"
                      aria-hidden="true"
                    />
                    {t.outputTail.trim().split("\n").pop()}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* 实时思考摘要（正文未出来前） */}
      {!liveText && thinkingText && (
        <p className="mt-2.5 line-clamp-3 whitespace-pre-wrap rounded-lg bg-inset/40 px-2.5 py-1.5 text-micro leading-5 text-l3">
          {thinkingText}
        </p>
      )}

      {/* 实时流式正文输出 */}
      {liveText && (
        <div
          data-testid="owner-live-text"
          className="mt-2.5 max-h-72 overflow-y-auto border-t border-hairline/60 pt-2.5 text-sm text-l1"
        >
          <ChatMarkdown text={liveText} cwd={workRoot} />
        </div>
      )}

      {/* 异常/中断结果提示 */}
      {outcome && (
        <p className="mt-2 text-micro text-warn-text">{outcome}</p>
      )}

      {/* 尚未吐出实时细节时的轻量说明 */}
      {!hasLiveDetail && (
        <p className="mt-1.5 text-micro leading-5 text-l3">
          你可以留在私聊里原地看进度，也可以继续发消息（下方默认「排到下一轮」，也可切「插一句」或「只问不派」）；做完后会在这里出现交差卡。
        </p>
      )}
    </section>
  );
}

function formatRunClock(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** 负责人私聊时间线：已完成单轮真实干活记录卡 */
export function OwnerRunSegmentCard({
  run,
  dedup,
  expanded,
  workRoot,
  hasMatchedSession,
  onToggleExpand,
  onOpenSession,
}: {
  run: OwnerDmRunSegmentDto;
  dedup?: RunCardDedupeMeta;
  expanded: boolean;
  workRoot: string;
  hasMatchedSession: boolean;
  onToggleExpand: () => void;
  onOpenSession: () => void;
}) {
  const showCost = !dedup?.hideDuplicateCost && run.costUsd != null && run.costUsd > 0;
  const previewText =
    run.lastReplySnippet && !dedup?.hideDuplicateSnippet
      ? formatRunPreviewSnippet(run.lastReplySnippet)
      : "";
  const expandedMarkdown =
    run.lastReplySnippet && !dedup?.hideDuplicateSnippet
      ? cleanRunReplyBody(run.lastReplySnippet)
      : "";
  return (
    <div className="ccode-well rounded-xl px-3.5 py-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <span className="font-medium text-l1">{run.roundLabel}</span>
          <span className="text-micro text-l4">{run.agentLabel}</span>
          {showCost && (
            <span
              className="text-micro tabular-nums text-l4"
              title={run.resumedSession ? "本会话累计费用" : undefined}
            >
              ${run.costUsd!.toFixed(2)}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 text-micro text-l4">
          <span>{formatRunClock(run.createdAt)}</span>
          {hasMatchedSession && (
            <button
              type="button"
              onClick={onOpenSession}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-l3 transition-colors hover:bg-hover hover:text-l1"
              title="打开这一轮的完整对话"
            >
              <MessageSquare size={11} strokeWidth={1.8} aria-hidden="true" />
              <span>打开对话</span>
            </button>
          )}
          {previewText && (
            <button
              type="button"
              onClick={onToggleExpand}
              className="inline-flex items-center gap-0.5 text-l3 hover:text-l1"
            >
              <ChevronDown
                size={12}
                className={`transition-transform ${expanded ? "rotate-180" : ""}`}
                aria-hidden="true"
              />
              <span>{expanded ? "收起结尾" : "看结尾回答"}</span>
            </button>
          )}
        </div>
      </div>
      {dedup?.hideDuplicateSnippet ? (
        <p className="mt-1.5 text-micro leading-5 text-l4">
          沿用同一会话，本轮结尾与累计费用已汇总到「{dedup.continuedInRoundLabel}」。
        </p>
      ) : previewText ? (
        expanded ? (
          <div className="mt-2 border-t border-hairline/50 pt-2 text-xs text-l2">
            <ChatMarkdown text={expandedMarkdown} cwd={workRoot} />
          </div>
        ) : (
          <p className="mt-1.5 line-clamp-3 whitespace-pre-line leading-5 text-l2">{previewText}</p>
        )
      ) : null}
    </div>
  );
}

/** 负责人私聊时间线：只读问答 / 被拉进来旁听问答条目（复用聊天层 QuestionBubble） */
export function OwnerQaEntryCard({
  entry,
  outlineIndex,
  memberAvatar,
  memberShortName,
  workRoot,
  hasWorkspace,
  canWriteDraft,
  savingDraft,
  onEditResend,
  onWriteToDraft,
}: {
  entry: OwnerDmEntryDto;
  outlineIndex?: number;
  memberAvatar: string;
  memberShortName: string;
  workRoot: string;
  hasWorkspace: boolean;
  canWriteDraft: boolean;
  savingDraft: boolean;
  onEditResend: (text: string) => void;
  onWriteToDraft: (text: string) => Promise<void> | void;
}) {
  const [copied, setCopied] = useState(false);
  const [editingDraft, setEditingDraft] = useState(false);
  const [draftEditText, setDraftEditText] = useState(entry.text);
  const howTag = ownerDmHowLabel(entry.how);
  const isAdvisor = entry.kind === "advisor";

  return (
    <div data-outline-msg={outlineIndex} className="flex scroll-mt-4 flex-col gap-4">
      {entry.question && (
        <QuestionBubble text={entry.question} at={entry.at} onEditResend={onEditResend} />
      )}
      <div data-chat-message="1" className="group/msg relative">
        <div className="mb-1.5 flex flex-wrap items-center gap-2 text-micro text-l4">
          <span
            className="flex size-5 shrink-0 items-center justify-center rounded-full border border-field bg-inset text-micro font-medium text-l1"
            aria-hidden="true"
          >
            {entry.actorAvatar ?? memberAvatar}
          </span>
          <span className="text-xs font-medium text-l2">{entry.actorName}</span>
          {isAdvisor && <span className="rounded bg-inset px-1.5 py-0 text-l3">被拉进来 · 只读</span>}
          {howTag && <span className="rounded bg-inset px-1.5 py-0 text-l4">{howTag}</span>}
          {entry.modelLabel && <span>{entry.modelLabel}</span>}
          <span className="ml-auto">{formatRunClock(entry.at)}</span>
        </div>
        <div className="text-sm text-l1">
          <ChatMarkdown text={entry.text} cwd={workRoot} />
        </div>
        <div
          data-copy-skip=""
          className={`mt-1 -ml-1.5 flex flex-wrap items-center gap-1 transition-opacity ${
            !hasWorkspace && !isAdvisor
              ? "opacity-85 hover:opacity-100"
              : "opacity-0 group-hover/msg:opacity-100 focus-within:opacity-100"
          }`}
        >
          <button
            type="button"
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
            aria-label={copied ? "已复制" : "复制回答"}
            title="复制回答的 Markdown 原文"
            onClick={() => {
              void navigator.clipboard
                ?.writeText(entry.text)
                .then(() => {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1200);
                })
                .catch(() => {});
            }}
          >
            {copied ? (
              <Check size={13} strokeWidth={2} aria-hidden="true" />
            ) : (
              <Copy size={13} strokeWidth={1.8} aria-hidden="true" />
            )}
          </button>
          {canWriteDraft && (
            <button
              type="button"
              onClick={() => {
                if (editingDraft) {
                  setEditingDraft(false);
                } else {
                  setDraftEditText(entry.text);
                  setEditingDraft(true);
                }
              }}
              className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
              title="把这段商量内容（可先编辑删改）写入本步任务书草稿"
            >
              <FileCheck2 size={12} strokeWidth={1.8} aria-hidden="true" />
              <span>写入任务书草稿</span>
            </button>
          )}
        </div>
        {editingDraft && (
          <div className="mt-2 rounded-xl border border-hairline bg-inset/40 p-2.5 text-xs">
            <p className="text-micro font-medium text-l2">
              编辑后写入「{memberShortName}」任务书草稿（## 商定方案）
            </p>
            <textarea
              aria-label="编辑要写入任务书草稿的内容"
              value={draftEditText}
              onChange={(ev) => setDraftEditText(ev.target.value)}
              rows={5}
              className="mt-1.5 w-full resize-y rounded-lg border border-field bg-canvas px-2.5 py-1.5 font-mono text-micro leading-5 text-l1 outline-none focus:border-cta"
            />
            <div className="mt-2 flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setEditingDraft(false)}
                className="inline-flex h-6 items-center rounded-md px-2 text-micro text-l3 hover:bg-hover hover:text-l1"
              >
                取消
              </button>
              <button
                type="button"
                disabled={savingDraft || !draftEditText.trim()}
                onClick={() => {
                  void Promise.resolve(onWriteToDraft(draftEditText)).then(() => {
                    setEditingDraft(false);
                  });
                }}
                className={`${compactPrimaryActionClass} !h-6 !px-2.5 !text-micro`}
              >
                {savingDraft ? "写入中…" : "确认写入草稿"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
