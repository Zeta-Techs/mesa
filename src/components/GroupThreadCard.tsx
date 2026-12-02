import { ArrowRight, Check, ChevronRight, X } from "lucide-react";
import { absTime, relTime } from "../rel-time";
import {
  formatThreadCost,
  type GroupThreadStepDto,
  type GroupThreadSummaryDto,
} from "../project-group";
import RunCaret from "./RunCaret";
import GroupActionLine, { type GroupActionHandlers } from "./GroupActionLine";

function stepPillClass(status: GroupThreadStepDto["status"]): string {
  switch (status) {
    case "done":
      return "bg-inset text-ok-text";
    case "review":
    case "confirm":
      return "bg-warn-bg text-warn-text";
    case "failed":
      return "bg-err-bg text-err-text";
    case "working":
    case "active":
      return "bg-inset text-l1";
    case "skipped":
    case "stopped":
      return "bg-inset text-l4 line-through";
    default:
      return "bg-inset text-l4";
  }
}

/**
 * 群内线程卡（方案 A：无框 `.ccode-well` 紧凑三行卡）：
 * 1. 标题 + 来源徽章 + 真实花费（合轮标注「含合轮」）+ 时间 + 轻量收起钮；
 * 2. 链路步骤胶囊（用现有 `RunCaret` + 柔和语义色，不造新动画）；
 * 3. 最新一条 Mesa 核对动作行。
 */
export default function GroupThreadCard({
  thread,
  onOpen,
  onDismiss,
  handlers,
}: {
  thread: GroupThreadSummaryDto;
  onOpen: (threadId: string) => void;
  onDismiss?: (threadId: string) => void;
  handlers?: GroupActionHandlers;
}) {
  const costText = formatThreadCost(thread.costUsd, thread.mixedRound);
  const ts = thread.updatedAt ?? thread.createdAt;
  const caretState =
    thread.status === "review"
      ? "confirm"
      : thread.steps.some((s) => s.status === "confirm")
        ? "confirm"
        : thread.steps.some((s) => s.status === "working" || s.status === "active")
          ? "working"
          : null;

  return (
    <article
      data-group-thread-card={thread.id}
      className="group/tcard ccode-well rounded-xl px-3.5 py-3 transition-colors hover:bg-hover/40"
    >
      {/* 第 1 行：状态标 + 标题 + 来源 + 真实花费 + 时间 */}
      <div className="flex items-center gap-2">
        {caretState ? (
          <RunCaret state={caretState} />
        ) : thread.status === "done" ? (
          <Check size={13} strokeWidth={2.2} className="shrink-0 text-ok-text" aria-hidden="true" />
        ) : (
          <span className="size-1.5 shrink-0 rounded-full bg-l4" aria-hidden="true" />
        )}
        <button
          type="button"
          onClick={() => onOpen(thread.id)}
          className="min-w-0 flex-1 truncate text-left text-sm font-medium text-l1 hover:underline"
          title={thread.title}
        >
          {thread.title}
        </button>
        <span className="shrink-0 rounded-md bg-inset px-1.5 py-0.5 text-micro text-l3">
          {thread.sourceLabel}
        </span>
        {costText && (
          <span
            className="shrink-0 font-mono text-micro tabular-nums text-l4"
            title={thread.mixedRound ? "该步骤这一轮合并了多件事，费用为整轮合计" : "按官方价估算"}
          >
            {costText}
          </span>
        )}
        {ts && (
          <span className="shrink-0 text-micro tabular-nums text-l4" title={absTime(ts)}>
            {relTime(ts)}
          </span>
        )}
        {onDismiss && !thread.closed && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onDismiss(thread.id);
            }}
            aria-label={`收起线程「${thread.title}」`}
            title="收起这条线程（不影响已开的轮）"
            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-l4 opacity-0 transition-opacity hover:bg-hover hover:text-l1 group-hover/tcard:opacity-100 focus-visible:opacity-100"
          >
            <X size={12} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          onClick={() => onOpen(thread.id)}
          aria-label={`查看线程「${thread.title}」详情`}
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-l4 hover:bg-hover hover:text-l1"
        >
          <ChevronRight size={13} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>

      {/* 第 2 行：步骤链路胶囊 */}
      {thread.steps.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {thread.steps.map((step, i) => (
            <div key={`${step.stepName}-${i}`} className="inline-flex items-center gap-1">
              {i > 0 && (
                <ArrowRight size={11} strokeWidth={1.8} className="shrink-0 text-l4" aria-hidden="true" />
              )}
              <button
                type="button"
                onClick={() => {
                  if (step.status === "review" && step.workspaceId && handlers?.onOpenReview) {
                    handlers.onOpenReview(step.workspaceId);
                  } else {
                    onOpen(thread.id);
                  }
                }}
                title={
                  step.queueReason
                    ? `${step.stepName} · ${step.statusLabel}（${step.queueReason}）`
                    : `${step.stepName} · ${step.statusLabel}`
                }
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-micro transition-colors hover:brightness-110 ${stepPillClass(step.status)}`}
              >
                {(step.status === "working" || step.status === "active") && (
                  <RunCaret state="working" />
                )}
                {step.status === "confirm" && <RunCaret state="confirm" />}
                <span className="font-medium">{step.shortName}</span>
                <span className="opacity-85">{step.statusLabel}</span>
              </button>
            </div>
          ))}
        </div>
      )}

      {/* 第 3 行：最新一条 Mesa 核对动作行 */}
      {thread.latestAction && (
        <div className="mt-2">
          <GroupActionLine item={thread.latestAction} compact handlers={handlers} />
        </div>
      )}
    </article>
  );
}
