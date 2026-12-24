import { useState } from "react";
import { ChevronDown, ChevronRight, GitBranch } from "lucide-react";
import type { ChannelLiveTool } from "../chat-channel";
import {
  buildLiveTimeline,
  liveDiffLines,
  liveOutputTailLines,
  type LiveTimelineModel,
  type LiveToolNode,
} from "../live-turn";
import { activityFile, toolActivities } from "../tool-activity";
import { isExploreKind } from "../conversation-tools";
import { normalizeChatProcess, processOpenByDefault } from "../chat-process";
import { useAppStore } from "../store";
import { activityCaretMotion } from "../chat-status";
import { IS_WINDOWS } from "../hotkeys";
import type { ChatMessageDto } from "../types";
import { ACTIVITY_ICON, DiffView, OutputView } from "./ConversationView";
import { MesaStatusMark } from "./MesaMark";

const ROW_TEXT = "ccode-chat-meta";
const MONO_TEXT = "font-mono ccode-chat-code";
const ICON_SIZE = 15;

function LiveToolRow({
  node,
  cwd,
  nested = false,
  leadCallId = null,
  awaiting = false,
  expandedCallIds,
  onToggleCallId,
  onOpenFile,
}: {
  node: LiveToolNode;
  cwd: string | null | undefined;
  nested?: boolean;
  leadCallId?: string | null;
  awaiting?: boolean;
  expandedCallIds?: ReadonlySet<string>;
  onToggleCallId?: (callId: string) => void;
  onOpenFile?: (file: { path: string; root: string; line: number | null }) => void;
}) {
  const { tool, children } = node;
  const act = toolActivities(tool.name, tool.input, cwd ?? null, IS_WINDOWS)[0] ?? {
    kind: "other" as const,
    verb: "调用",
    target: tool.name,
    dir: null,
    note: null,
    added: null,
    removed: null,
    command: null,
    path: null,
    input: tool.input,
    diff: null,
  };
  const hasOutput = Boolean(tool.outputTail?.trim());
  const hasDiff = Boolean(tool.diff);
  const hasDetail = hasOutput || hasDiff;
  // 失败带输出默认展开；其余跟随跨落盘共享的 expandedCallIds，无共享回调时退回本地态
  // 过程详细程度选了「详尽」时，有结果的行也默认开着；与落盘后的 ConversationView 同口径，查阅类不铺内容
  const openAll = useAppStore((s) => processOpenByDefault(normalizeChatProcess(s.settings?.chatProcess), "detail"));
  const autoOpen =
    (tool.status === "failed" && hasOutput) ||
    (openAll && hasDetail && !isExploreKind(act.kind) && tool.status !== "running");
  const [localOpen, setLocalOpen] = useState(autoOpen);
  const [dismissedAutoFail, setDismissedAutoFail] = useState(false);
  const [subOpen, setSubOpen] = useState(true);
  const open = expandedCallIds
    ? expandedCallIds.has(tool.callId) || (autoOpen && !dismissedAutoFail)
    : localOpen;

  const toggleOpen = () => {
    if (!hasDetail) return;
    if (expandedCallIds && onToggleCallId) {
      if (open && !expandedCallIds.has(tool.callId)) {
        setDismissedAutoFail(true);
        return;
      }
      setDismissedAutoFail(false);
      onToggleCallId(tool.callId);
      return;
    }
    setLocalOpen((v) => !v);
  };

  const activeChildren = children.filter((c) => c.status === "running").length;
  const isRunning = tool.status === "running" || activeChildren > 0;
  const activeLead = !nested && isRunning && leadCallId === tool.callId;
  const shimmer = isRunning && !awaiting && !activeLead;
  const Icon = ACTIVITY_ICON[act.kind] ?? ACTIVITY_ICON.other;
  const mono = act.kind === "run" && !act.note;
  const targetCls = `min-w-0 truncate text-l1 ${mono ? MONO_TEXT : ""} ${activeLead && mono ? "ccode-status-cmd" : ""}`;
  const statusText =
    tool.status === "failed" ? "失败" : tool.status === "cancelled" ? "已中断" : null;
  const file = onOpenFile ? activityFile(act, cwd ?? null, IS_WINDOWS) : null;

  const lead = activeLead ? (
    <MesaStatusMark motion={awaiting ? "steady" : activityCaretMotion(act.kind)} />
  ) : (
    <Icon size={ICON_SIZE} strokeWidth={1.7} aria-hidden="true" className="shrink-0 text-l4" />
  );

  const verbEl = <span className="shrink-0 text-l3">{act.verb}</span>;
  const tail = (
    <>
      {act.dir && <span className="min-w-0 shrink truncate text-l4">{act.dir}</span>}
      {act.note && (
        <span className={`min-w-0 shrink-[2] truncate text-l4 ${act.kind === "run" ? MONO_TEXT : ""}`}>
          {act.note}
        </span>
      )}
      {(act.added ?? 0) > 0 && <span className="shrink-0 tabular-nums text-add">+{act.added}</span>}
      {(act.removed ?? 0) > 0 && <span className="shrink-0 tabular-nums text-del">−{act.removed}</span>}
      {hasDiff && !act.added && !act.removed && (
        <span className="shrink-0 text-micro text-l4">差异</span>
      )}
      {hasOutput && !hasDiff && tool.status === "running" && (
        <span className="shrink-0 text-micro text-cta-pill-text">实时输出</span>
      )}
      {statusText && (
        <span className={`shrink-0 ${tool.status === "failed" ? "text-err-text" : "text-warn-text"}`}>
          {statusText}
        </span>
      )}
      {isRunning && awaiting && <span className="shrink-0 font-medium text-cta-pill-text">等你决定</span>}
    </>
  );

  const head = (
    <>
      {verbEl}
      {act.target && <span className={targetCls}>{act.target}</span>}
    </>
  );
  const line = (
    <>
      {lead}
      {shimmer ? <span className="ccode-shimmer flex min-w-0 items-center gap-2">{head}</span> : head}
      {tail}
    </>
  );
  const rowCls = `flex min-w-0 items-center gap-2 min-h-8 py-0.5 ${ROW_TEXT}`;

  return (
    <div
      data-live-tool={tool.callId}
      data-live-tool-status={tool.status}
      className={nested ? "pl-4" : ""}
    >
      {hasDetail ? (
        file && onOpenFile && act.target ? (
          <div className={`${rowCls} -mx-1.5 w-[calc(100%+0.75rem)] rounded-md px-1.5 hover:bg-hover`}>
            <button
              type="button"
              aria-expanded={open}
              onClick={toggleOpen}
              className="flex shrink-0 items-center gap-2 text-left"
            >
              {lead}
              {shimmer ? <span className="ccode-shimmer">{verbEl}</span> : verbEl}
            </button>
            <button
              type="button"
              title={`在右侧预览打开 ${file.path}`}
              onClick={() => onOpenFile(file)}
              className={`${targetCls} shrink rounded-sm text-left underline decoration-dotted decoration-1 underline-offset-[0.22em] decoration-current/55 hover:decoration-solid hover:decoration-current ${shimmer ? "ccode-shimmer" : ""}`}
            >
              {act.target}
            </button>
            <button
              type="button"
              tabIndex={-1}
              aria-hidden="true"
              onClick={toggleOpen}
              className="flex min-h-7 min-w-0 flex-1 items-center gap-2 self-stretch text-left"
            >
              {tail}
            </button>
          </div>
        ) : (
          <button
            type="button"
            aria-expanded={open}
            onClick={toggleOpen}
            className={`${rowCls} -mx-1.5 w-[calc(100%+0.75rem)] rounded-md px-1.5 text-left hover:bg-hover`}
          >
            {line}
          </button>
        )
      ) : (
        <div className={rowCls}>{line}</div>
      )}

      {open && hasDetail && (
        <div data-live-tool-detail={tool.callId} className="mb-2 mt-1 pl-6">
          {tool.diff && (
            <div className={hasOutput ? "mb-1.5" : ""}>
              <DiffView lines={liveDiffLines(tool.diff)} />
              {tool.diff.path && (
                <div className="mt-1 truncate text-micro text-l4">{tool.diff.path}</div>
              )}
            </div>
          )}
          {hasOutput && (() => {
            const tailLines = liveOutputTailLines(tool.outputTail ?? "");
            const text = tailLines.omitted > 0 ? `… 已省略前 ${tailLines.omitted} 行\n${tailLines.text}` : tailLines.text;
            return <OutputView command={act.command} text={text} />;
          })()}
        </div>
      )}

      {children.length > 0 && (
        <div
          data-live-subagent={tool.callId}
          className="ml-5 mt-0.5 border-l border-hairline pl-2.5"
        >
          <button
            type="button"
            onClick={() => setSubOpen((v) => !v)}
            className="flex items-center gap-1 py-0.5 text-micro text-l4 hover:text-l2"
          >
            {subOpen ? <ChevronDown size={11} aria-hidden="true" /> : <ChevronRight size={11} aria-hidden="true" />}
            <GitBranch size={11} aria-hidden="true" />
            <span>
              子任务进展 · {children.length} 步
              {activeChildren > 0 ? `（${activeChildren} 进行中）` : ""}
            </span>
          </button>
          {subOpen && (
            <div>
              {children.map((child) => (
                <LiveToolRow
                  key={child.callId}
                  node={{ tool: child, children: [] }}
                  cwd={cwd}
                  nested
                  awaiting={awaiting}
                  expandedCallIds={expandedCallIds}
                  onToggleCallId={onToggleCallId}
                  onOpenFile={onOpenFile}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 原生活跃回合实时工具时间线（2026-12-11 视觉统一）：
 * 去掉独立圆角卡片框与旋转小圈，采用与 ConversationView 完全一致的极简平铺过程行与 M▁ 五态光标领衔，
 * 消除工具从实时通道落盘移交时的「换皮搬家」感；保留实时输出尾段、ACP 行内 diff、子 Agent 进展与跨落盘展开继承。
 */
export default function LiveTurnTimeline({
  tools,
  persistedIds,
  model: precomputedModel,
  cwd,
  leadCallId = null,
  awaiting = false,
  expandedCallIds,
  onToggleCallId,
  onOpenFile,
}: {
  tools: readonly ChannelLiveTool[];
  persistedIds: ReadonlySet<string>;
  /** 调用方已算好的模型，避免同一帧重复建树 */
  model?: LiveTimelineModel;
  cwd?: string | null;
  leadCallId?: string | null;
  awaiting?: boolean;
  expandedCallIds?: ReadonlySet<string>;
  onToggleCallId?: (callId: string) => void;
  onOpenFile?: (file: { path: string; root: string; line: number | null }) => void;
}) {
  const model = precomputedModel ?? buildLiveTimeline(tools, persistedIds);
  if (model.totalCount === 0) return null;

  return (
    <div data-live-turn-timeline="1" className="my-0.5">
      {model.items.map((node) => (
        <LiveToolRow
          key={node.tool.callId}
          node={node}
          cwd={cwd}
          leadCallId={leadCallId}
          awaiting={awaiting}
          expandedCallIds={expandedCallIds}
          onToggleCallId={onToggleCallId}
          onOpenFile={onOpenFile}
        />
      ))}
      {model.orphanSubAgents.map((group) => (
        <div
          key={group.parentId}
          data-live-subagent={group.parentId}
          className="ml-5 mt-0.5 border-l border-hairline pl-2.5"
        >
          <div className="flex items-center gap-1 py-0.5 text-micro text-l4">
            <GitBranch size={11} aria-hidden="true" />
            <span>子代理进展 · {group.children.length} 步</span>
          </div>
          {group.children.map((child) => (
            <LiveToolRow
              key={child.callId}
              node={{ tool: child, children: [] }}
              cwd={cwd}
              nested
              awaiting={awaiting}
              expandedCallIds={expandedCallIds}
              onToggleCallId={onToggleCallId}
              onOpenFile={onOpenFile}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

export type { ChatMessageDto };
