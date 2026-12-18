import { ChevronDown, ChevronRight, History, RotateCcw } from "lucide-react";
import {
  formatTaskHistorySourceLabel,
  type TaskDraftHistoryDto,
  type TaskProposalDto,
} from "../task-draft-ops";
import { TaskDraftSideBySideTable } from "./TaskDraftConflictCompare";

function formatHistoryTime(iso: string): string {
  const trimmed = (iso ?? "").trim();
  if (!trimmed) return "";
  const m = /^(\d{4}-\d{2}-\d{2})[T\s](\d{2}:\d{2}(?::\d{2})?)/.exec(trimmed);
  if (m) return `${m[1]} ${m[2]}`;
  return trimmed;
}

function formatProposalOpLabel(op: TaskProposalDto["op"]): string {
  if (op === "add") return "新增";
  if (op === "replace") return "替换";
  return "删除";
}

function formatProposalStatusLabel(status: TaskProposalDto["status"]): string {
  if (status === "adopted") return "已采用";
  if (status === "ignored") return "已忽略";
  if (status === "withdrawn") return "已撤回";
  return "待处理";
}

/** 最近一次快照差异的轻微高亮条（仅高亮最近一次变化，支持一键撤销） */
export function TaskDraftRecentDiffStrip({
  latestSource,
  addedLines,
  removedLines,
  canUndo,
  undoBusy,
  onUndo,
}: {
  latestSource: string;
  addedLines: readonly string[];
  removedLines: readonly string[];
  canUndo: boolean;
  undoBusy: boolean;
  onUndo: () => void;
}) {
  if (addedLines.length === 0 && removedLines.length === 0) {
    return null;
  }

  return (
    <div
      data-taskbook-recent-change="1"
      className="space-y-1 rounded border border-hairline bg-canvas/80 px-2 py-1.5"
    >
      <div className="flex items-center justify-between gap-2 text-micro text-l3">
        <span>最近一次改动 · {formatTaskHistorySourceLabel(latestSource)}</span>
        {canUndo && (
          <button
            type="button"
            disabled={undoBusy}
            onClick={onUndo}
            className="inline-flex items-center gap-0.5 text-micro text-l2 underline hover:text-l1 disabled:opacity-50"
          >
            <RotateCcw size={10} aria-hidden="true" />
            撤销
          </button>
        )}
      </div>
      <div className="max-h-28 space-y-0.5 overflow-y-auto font-mono text-micro leading-5">
        {addedLines.map((line, i) => (
          <div
            key={`add-${i}`}
            data-taskbook-changed-line="added"
            className="whitespace-pre-wrap break-all rounded-sm border-l-2 border-cta/60 bg-warn-bg/30 px-1.5 py-0.5 text-l1"
          >
            {line}
          </div>
        ))}
        {addedLines.length === 0 &&
          removedLines.map((line, i) => (
            <div
              key={`rm-${i}`}
              data-taskbook-changed-line="removed"
              className="whitespace-pre-wrap break-all rounded-sm border-l-2 border-hairline bg-inset/50 px-1.5 py-0.5 text-l3 line-through"
            >
              {line}
            </div>
          ))}
      </div>
    </div>
  );
}

/** 右栏任务书下方的「提议修改」（原文与建议左右对照、采用/忽略/撤回）与「改动历史」（可展开、可连续 CAS 撤销）区块 */
export function TaskDraftProposalsHistoryPanel({
  proposals,
  proposalsError,
  proposalBusyId,
  historySnap,
  historyOpen,
  undoBusy,
  onToggleHistory,
  onRetryProposals,
  onResolveProposal,
  onUndo,
}: {
  proposals: readonly TaskProposalDto[];
  proposalsError: string | null;
  proposalBusyId: string | null;
  historySnap: TaskDraftHistoryDto | null;
  historyOpen: boolean;
  undoBusy: boolean;
  onToggleHistory: () => void;
  onRetryProposals: () => void;
  onResolveProposal: (id: string, action: "adopt" | "ignore" | "withdraw") => void;
  onUndo: () => void;
}) {
  const pendingProposalCount = proposals.filter(
    (p) => p.status === "pending" || p.status === "withdrawn",
  ).length;

  return (
    <>
      {(proposalsError !== null || proposals.length > 0) && (
        <div
          data-taskbook-proposals="1"
          className="space-y-1.5 rounded border border-hairline bg-canvas p-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-micro font-medium text-l1">
              提议修改
              {proposals.length > 0 && (
                <span className="ml-1 text-l3">
                  （待处理 {pendingProposalCount} / 共 {proposals.length} 条）
                </span>
              )}
            </span>
          </div>

          {proposalsError ? (
            <div
              role="alert"
              data-taskbook-proposals-error="1"
              className="flex flex-wrap items-center justify-between gap-2 rounded border border-err-border bg-err-bg/35 px-2 py-1.5 text-micro text-err-text"
            >
              <span className="min-w-0 flex-1 break-words">{proposalsError}</span>
              <button
                type="button"
                onClick={onRetryProposals}
                className="shrink-0 rounded border border-err-border px-1.5 py-0.5 text-micro hover:bg-err-bg/50"
              >
                重试
              </button>
            </div>
          ) : (
            <div className="space-y-2">
              {proposals.map((prop) => {
                const busy = proposalBusyId === prop.id;
                return (
                  <div
                    key={prop.id}
                    data-proposal-id={prop.id}
                    data-proposal-status={prop.status}
                    className="space-y-1.5 rounded border border-hairline bg-inset/25 p-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5 text-micro">
                      <div className="flex min-w-0 flex-wrap items-center gap-1">
                        <span className="rounded bg-inset px-1.5 py-0.5 font-mono text-l2">
                          ## {prop.section}
                        </span>
                        <span className="rounded bg-inset px-1.5 py-0.5 text-l3">
                          {formatProposalOpLabel(prop.op)}
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 ${
                            prop.status === "adopted"
                              ? "bg-cta/15 text-l1"
                              : prop.status === "ignored"
                                ? "bg-inset text-l4"
                                : "bg-warn-bg/35 text-warn-text"
                          }`}
                        >
                          {formatProposalStatusLabel(prop.status)}
                        </span>
                      </div>

                      <div className="flex items-center gap-1">
                        {(prop.status === "pending" || prop.status === "withdrawn") && (
                          <>
                            <button
                              type="button"
                              data-proposal-action="adopt"
                              disabled={busy || undoBusy}
                              onClick={() => onResolveProposal(prop.id, "adopt")}
                              className="rounded border border-cta-bd bg-cta px-2 py-0.5 text-micro font-medium text-cta-fg hover:bg-cta-hover disabled:opacity-50"
                            >
                              {busy ? "处理中…" : "采用"}
                            </button>
                            <button
                              type="button"
                              data-proposal-action="ignore"
                              disabled={busy || undoBusy}
                              onClick={() => onResolveProposal(prop.id, "ignore")}
                              className="rounded border border-field bg-canvas px-2 py-0.5 text-micro text-l2 hover:bg-hover hover:text-l1 disabled:opacity-50"
                            >
                              忽略
                            </button>
                          </>
                        )}
                        {prop.status === "adopted" && (
                          <button
                            type="button"
                            data-proposal-action="withdraw"
                            disabled={busy || undoBusy}
                            onClick={() => onResolveProposal(prop.id, "withdraw")}
                            className="rounded border border-field bg-canvas px-2 py-0.5 text-micro text-l2 hover:bg-hover hover:text-l1 disabled:opacity-50"
                          >
                            {busy ? "撤回中…" : "撤回"}
                          </button>
                        )}
                        {prop.status === "ignored" && (
                          <button
                            type="button"
                            data-proposal-action="adopt"
                            disabled={busy || undoBusy}
                            onClick={() => onResolveProposal(prop.id, "adopt")}
                            className="rounded border border-field bg-canvas px-2 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1 disabled:opacity-50"
                          >
                            采用
                          </button>
                        )}
                      </div>
                    </div>

                    <p className="text-micro text-l2">理由：{prop.reason}</p>

                    <TaskDraftSideBySideTable
                      leftText={prop.before ?? ""}
                      rightText={prop.after ?? ""}
                      leftTitle="原文"
                      rightTitle="建议"
                      rightMissingLabel={prop.op === "remove" ? "删除此行" : null}
                      maxHeightClass="max-h-36"
                    />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {historySnap && historySnap.entries.length > 0 && (
        <div
          data-taskbook-history="1"
          className="rounded border border-hairline bg-canvas px-2 py-1.5"
        >
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              data-taskbook-history-toggle="1"
              onClick={onToggleHistory}
              className="inline-flex items-center gap-1 text-micro font-medium text-l2 hover:text-l1"
            >
              {historyOpen ? (
                <ChevronDown size={11} aria-hidden="true" />
              ) : (
                <ChevronRight size={11} aria-hidden="true" />
              )}
              <History size={11} className="text-l3" aria-hidden="true" />
              <span>改动历史（{historySnap.entries.length}）</span>
            </button>

            {historySnap.canUndo && (
              <button
                type="button"
                data-taskbook-undo="1"
                disabled={undoBusy || Boolean(proposalBusyId)}
                onClick={onUndo}
                className="inline-flex items-center gap-1 rounded border border-field bg-canvas px-1.5 py-0.5 text-micro text-l2 hover:bg-hover hover:text-l1 disabled:opacity-50"
              >
                <RotateCcw size={10} aria-hidden="true" />
                {undoBusy ? "撤销中…" : "撤销"}
              </button>
            )}
          </div>

          {historyOpen && (
            <div
              data-taskbook-history-list="1"
              className="mt-1.5 max-h-48 space-y-1 overflow-y-auto border-t border-hairline pt-1.5"
            >
              {historySnap.entries.map((entry, idx) => (
                <div
                  key={entry.id}
                  data-history-entry-id={entry.id}
                  data-history-source={entry.source}
                  className="rounded bg-inset/30 px-2 py-1 text-micro"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex items-center gap-1.5">
                      <span className="font-medium text-l1">
                        {formatTaskHistorySourceLabel(entry.source)}
                      </span>
                      <span className="tabular-nums text-l4">
                        {formatHistoryTime(entry.createdAt)}
                      </span>
                    </div>
                    {idx === 0 && historySnap.canUndo && (
                      <button
                        type="button"
                        disabled={undoBusy || Boolean(proposalBusyId)}
                        onClick={onUndo}
                        className="text-micro text-l2 underline hover:text-l1 disabled:opacity-50"
                      >
                        撤销到此条之前
                      </button>
                    )}
                  </div>
                  {entry.proposalReason && (
                    <p className="mt-0.5 text-micro text-l3">
                      提议理由：{entry.proposalReason}
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );
}
