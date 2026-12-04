import { useState } from "react";
import { Check, ChevronDown, ChevronRight, GitBranch, Loader2, Minus, X } from "lucide-react";
import type { ChannelLiveTool } from "../chat-channel";
import { buildLiveTimeline, liveDiffLines, liveOutputTailLines, type LiveToolNode } from "../live-turn";
import { toolActivities } from "../tool-activity";
import { IS_WINDOWS } from "../hotkeys";
import type { ChatMessageDto } from "../types";

function StatusIcon({ status }: { status: ChannelLiveTool["status"] }) {
  if (status === "running") {
    return <Loader2 size={12} strokeWidth={2} aria-hidden="true" className="shrink-0 animate-spin text-cta-pill-text" />;
  }
  if (status === "completed") {
    return <Check size={12} strokeWidth={2} aria-hidden="true" className="shrink-0 text-l4" />;
  }
  if (status === "failed") {
    return <X size={12} strokeWidth={2} aria-hidden="true" className="shrink-0 text-err-text" />;
  }
  return <Minus size={12} strokeWidth={2} aria-hidden="true" className="shrink-0 text-l4" />;
}

function LiveToolRow({
  node,
  cwd,
  nested = false,
}: {
  node: LiveToolNode;
  cwd: string | null | undefined;
  nested?: boolean;
}) {
  const { tool, children } = node;
  const act = toolActivities(tool.name, tool.input, cwd ?? null, IS_WINDOWS)[0] ?? {
    verb: "调用",
    target: tool.name,
    dir: null,
  };
  const hasOutput = Boolean(tool.outputTail?.trim());
  const hasDiff = Boolean(tool.diff);
  const hasDetail = hasOutput || hasDiff;
  // 失败工具或带有实时差异的工具默认收起但可一键展开；正在跑的命令若有流式输出也支持展开观看
  const [open, setOpen] = useState(tool.status === "failed" && hasOutput);
  const [subOpen, setSubOpen] = useState(true);
  const activeChildren = children.filter((c) => c.status === "running").length;

  const statusText =
    tool.status === "failed" ? "失败" : tool.status === "cancelled" ? "已中断" : null;

  return (
    <div
      data-live-tool={tool.callId}
      data-live-tool-status={tool.status}
      className={nested ? "pl-4" : ""}
    >
      <div
        className={`flex min-w-0 items-center gap-2 rounded-lg px-1.5 py-1 text-xs transition-colors ${
          hasDetail ? "hover:bg-hover/45" : ""
        }`}
      >
        <StatusIcon status={tool.status} />
        <button
          type="button"
          disabled={!hasDetail}
          onClick={() => hasDetail && setOpen((v) => !v)}
          className={`flex min-w-0 flex-1 items-baseline gap-1.5 text-left ${
            hasDetail ? "cursor-pointer hover:text-l1" : "cursor-default"
          }`}
        >
          <span className={`shrink-0 ${tool.status === "running" ? "text-cta-pill-text" : "text-l3"}`}>{act.verb}</span>
          <span className={`min-w-0 truncate ${tool.status === "running" ? "font-medium text-l1" : "text-l2"}`}>
            {act.target}
          </span>
          {act.dir && <span className="min-w-0 truncate text-micro text-l4">{act.dir}</span>}
          {hasDiff && (
            <span className="shrink-0 rounded-md border border-hairline bg-canvas px-1.5 py-px text-micro text-l3">
              差异
            </span>
          )}
          {hasOutput && !hasDiff && tool.status === "running" && (
            <span className="shrink-0 rounded-full border border-cta/25 bg-cta/10 px-1.5 py-px text-micro text-cta-pill-text">
              实时输出
            </span>
          )}
          {statusText && (
            <span
              className={`shrink-0 text-micro ${
                tool.status === "failed" ? "text-err-text" : "text-caution-text"
              }`}
            >
              {statusText}
            </span>
          )}
          {hasDetail && (
            <span className="ml-auto shrink-0 text-l4">
              {open ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
            </span>
          )}
        </button>
      </div>

      {open && hasDetail && (
        <div
          data-live-tool-detail={tool.callId}
          className="mb-1.5 ml-5 mt-1 rounded-lg border border-hairline bg-canvas px-2.5 py-2 font-mono text-micro leading-[18px]"
        >
          {tool.diff && (
            <div className="mb-1.5">
              <div className="mb-1 truncate text-l3">{tool.diff.path}</div>
              <div className="max-h-56 overflow-auto">
                {liveDiffLines(tool.diff).map((line, i) => (
                  <div
                    key={i}
                    className={`whitespace-pre-wrap break-all px-1 ${
                      line.op === "+"
                        ? "bg-diff-add-bg text-ok-text"
                        : line.op === "-"
                          ? "bg-diff-del-bg text-err-text"
                          : line.op === "~"
                            ? "text-l4"
                            : "text-l3"
                    }`}
                  >
                    <span className="mr-1.5 select-none opacity-70">{line.op === "~" ? "…" : line.op}</span>
                    {line.text}
                  </div>
                ))}
              </div>
            </div>
          )}
          {hasOutput && (() => {
            const tail = liveOutputTailLines(tool.outputTail ?? "");
            return (
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all text-l3">
                {tail.omitted > 0 ? `… 已省略前 ${tail.omitted} 行\n` : ""}
                {tail.text}
              </pre>
            );
          })()}
        </div>
      )}

      {children.length > 0 && (
        <div
          data-live-subagent={tool.callId}
          className="ml-4 mt-0.5 border-l border-hairline pl-2.5"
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
            <div className="space-y-0.5">
              {children.map((child) => (
                <LiveToolRow key={child.callId} node={{ tool: child, children: [] }} cwd={cwd} nested />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 原生活跃回合实时工具时间线（Topic 3 / P1-A）：
 * 紧贴事件流直接渲染当前回合正在执行 / 刚结束的工具步骤、实时输出尾段、ACP 行内 diff 与子 Agent 折叠进展，
 * 消除等待会话文件 700ms 轮询落盘的观感卡顿；已落盘的旧步骤自动去重让位给 ConversationView。
 */
export default function LiveTurnTimeline({
  tools,
  persistedIds,
  cwd,
}: {
  tools: readonly ChannelLiveTool[];
  persistedIds: ReadonlySet<string>;
  cwd?: string | null;
}) {
  const model = buildLiveTimeline(tools, persistedIds);
  const [collapsed, setCollapsed] = useState(false);

  if (model.totalCount === 0) return null;

  return (
    <div
      data-live-turn-timeline="1"
      className="ccode-well relative my-2 overflow-hidden rounded-xl border border-hairline shadow-[inset_0_1px_0_rgb(255_255_255/0.035)]"
    >
      {model.runningCount > 0 && (
        <div
          aria-hidden="true"
          className="h-px bg-gradient-to-r from-cta/45 via-cta/15 to-transparent"
        />
      )}
      <button
        type="button"
        onClick={() => setCollapsed((v) => !v)}
        className="flex w-full items-center gap-2 px-3.5 py-2 text-left text-micro font-medium text-l3 transition-colors hover:bg-hover/40 hover:text-l1"
      >
        {collapsed ? <ChevronRight size={12} aria-hidden="true" className="shrink-0 text-l4" /> : <ChevronDown size={12} aria-hidden="true" className="shrink-0 text-l4" />}
        <span>实时步骤 · {model.totalCount} 项</span>
        {model.runningCount > 0 && (
          <span className="rounded-full border border-cta/30 bg-cta/12 px-1.5 py-px font-mono text-micro tabular-nums text-cta-pill-text">
            {model.runningCount} 进行中
          </span>
        )}
        {model.failedCount > 0 && (
          <span className="rounded-full border border-err-text/25 bg-err/40 px-1.5 py-px font-mono text-micro tabular-nums text-err-text">
            {model.failedCount} 失败
          </span>
        )}
      </button>
      {!collapsed && (
        <div className="space-y-0.5 border-t border-hairline/70 px-2.5 py-1.5">
          {model.items.map((node) => (
            <LiveToolRow key={node.tool.callId} node={node} cwd={cwd} />
          ))}
          {model.orphanSubAgents.map((group) => (
            <div
              key={group.parentId}
              data-live-subagent={group.parentId}
              className="mt-1 border-l border-hairline pl-2.5"
            >
              <div className="flex items-center gap-1 py-0.5 text-micro text-l4">
                <GitBranch size={11} aria-hidden="true" />
                <span>子代理进展 · {group.children.length} 步</span>
              </div>
              {group.children.map((child) => (
                <LiveToolRow key={child.callId} node={{ tool: child, children: [] }} cwd={cwd} nested />
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export type { ChatMessageDto };
