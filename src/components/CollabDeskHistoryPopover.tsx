import { useEffect, useState } from "react";
import { AlertTriangle, ArrowRight, CheckCircle2, Clock, FileDiff, PauseCircle, X, XCircle } from "lucide-react";
import {
  DESK_BUDGET_USD_PRESETS,
  DESK_ROUND_CAP_PRESETS,
  formatDeskBudgetLabel,
  formatDeskCapLabel,
  formatDeskElapsed,
  type DeskHistoryEntry,
  type DeskHistoryStatus,
} from "../collab-desk";
import {
  fetchSessionsCostSummary,
  formatCostAccountingBreakdown,
  type CostAccountingSummaryDto,
} from "../cost-accounting";

function statusMeta(status: DeskHistoryStatus): { label: string; cls: string } {
  switch (status) {
    case "completed":
      return { label: "已回传", cls: "border-done/40 bg-done/12 text-done" };
    case "dispatched":
      return { label: "已送达", cls: "border-cta/40 bg-cta/12 text-cta" };
    case "question":
      return { label: "中途提问", cls: "border-cta/40 bg-cta/12 text-cta" };
    case "rejected":
      return { label: "已拒收", cls: "border-warn-bd/60 bg-warn-bg/50 text-warn-text" };
    case "paused":
      return { label: "已暂停", cls: "border-hairline bg-inset text-l3" };
    case "timeout":
      return { label: "等待超时", cls: "border-warn-bd/60 bg-warn-bg/50 text-warn-text" };
    case "error":
      return { label: "失败", cls: "border-err-bd/60 bg-err-bg/40 text-err-text" };
  }
}

/**
 * 多栏协作桌「本桌往来记录」浮层：
 * 点击顶栏 `N/20 次`（或 50 / 不限）胶囊展开，按轮次集中回看所有跨栏指令、耗时、目标真实回复摘要与 Git 改动文件，
 * 点击任意一条可立即将焦点切到对应目标栏位。
 */
export default function CollabDeskHistoryPopover({
  entries,
  maxRounds,
  budgetUsd = null,
  costUsd = null,
  costSummary = null,
  sessionPairs,
  onChangeMaxRounds,
  onChangeBudgetUsd,
  onFocusPane,
  onClose,
}: {
  entries: readonly DeskHistoryEntry[];
  maxRounds: number;
  budgetUsd?: number | null;
  costUsd?: number | null;
  costSummary?: CostAccountingSummaryDto | null;
  sessionPairs?: readonly [string, string][];
  onChangeMaxRounds?: (nextCap: number) => void;
  onChangeBudgetUsd?: (nextUsd: number | null) => void;
  onFocusPane: (tabId: string) => void;
  onClose: () => void;
}) {
  const [fetchedSummary, setFetchedSummary] = useState<CostAccountingSummaryDto | null>(null);

  useEffect(() => {
    if (costSummary || !sessionPairs || sessionPairs.length === 0) {
      setFetchedSummary(null);
      return;
    }
    let stale = false;
    void fetchSessionsCostSummary(sessionPairs)
      .then((res) => {
        if (!stale) setFetchedSummary(res);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [costSummary, sessionPairs]);

  const effectiveSummary = costSummary ?? fetchedSummary;
  const breakdown = effectiveSummary
    ? formatCostAccountingBreakdown(effectiveSummary, { budgetUsd })
    : null;

  return (
    <div
      data-desk-history-popover="1"
      role="dialog"
      aria-label="本桌跨栏往来记录"
      className="ccode-float-surface absolute right-0 top-full z-50 mt-1.5 w-[26rem] max-w-[92vw] overflow-hidden rounded-xl border border-field shadow-xl"
    >
      <div className="flex items-center justify-between border-b border-hairline bg-strip/80 px-3 py-2">
        <div className="flex items-center gap-1.5">
          <Clock size={12.5} strokeWidth={1.8} aria-hidden="true" className="text-cta" />
          <span className="text-xs font-medium text-l1">跨栏往来记录</span>
          <span className="rounded-full bg-inset px-1.5 py-0.5 text-micro tabular-nums text-l4">
            {entries.length} 条
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭往来记录"
          className="inline-flex size-5 items-center justify-center rounded text-l4 hover:bg-hover hover:text-l1"
        >
          <X size={12} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>

      {onChangeMaxRounds && (
        <div className="flex items-center justify-between gap-2 border-b border-hairline/70 bg-inset/35 px-3 py-1.5 text-micro">
          <span className="text-l3" title="防止 AI 之间自动互发消息停不下来，可随时放宽或设为不限">
            AI 跨栏互发上限
          </span>
          <div className="inline-flex items-center gap-1">
            {DESK_ROUND_CAP_PRESETS.map((cap) => {
              const active = maxRounds === cap;
              return (
                <button
                  key={cap}
                  type="button"
                  data-desk-cap-opt={cap}
                  onClick={() => onChangeMaxRounds(cap)}
                  className={`rounded border px-2 py-0.5 transition-colors ${
                    active
                      ? "border-cta/50 bg-cta/12 font-medium text-cta"
                      : "border-hairline bg-canvas text-l3 hover:text-l1"
                  }`}
                >
                  {formatDeskCapLabel(cap)}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {onChangeBudgetUsd && (
        <div className="space-y-1 border-b border-hairline/70 bg-inset/35 px-3 py-1.5 text-micro">
          <div className="flex items-center justify-between gap-2">
            <span className="text-l3" title="本桌各栏按量 API 累计花费达到上限或存在未计价模型时自动拦住新派活（官方订阅按额度窗口单独保护）">
              单桌花费护栏
              {costUsd != null && costUsd > 0 ? (
                <span className="ml-1 font-mono text-l2">
                  （已花 {effectiveSummary?.costPartial ? "≥ " : ""}${costUsd.toFixed(2)}）
                </span>
              ) : effectiveSummary?.pricingCompleteness === "all_unknown" ? (
                <span className="ml-1 text-warn-text">（价格未知）</span>
              ) : null}
            </span>
            <div className="inline-flex items-center gap-1">
              {DESK_BUDGET_USD_PRESETS.map((preset) => {
                const normCur = budgetUsd && budgetUsd > 0 ? budgetUsd : 0;
                const active = normCur === preset;
                return (
                  <button
                    key={preset}
                    type="button"
                    data-desk-budget-opt={preset}
                    onClick={() => onChangeBudgetUsd(preset > 0 ? preset : null)}
                    className={`rounded border px-2 py-0.5 transition-colors ${
                      active
                        ? "border-cta/50 bg-cta/12 font-medium text-cta"
                        : "border-hairline bg-canvas text-l3 hover:text-l1"
                    }`}
                  >
                    {formatDeskBudgetLabel(preset)}
                  </button>
                );
              })}
            </div>
          </div>
          {breakdown && (
            <div data-desk-cost-breakdown="1" className="space-y-0.5 pt-0.5 text-l3">
              <div>{breakdown.apiLabel}</div>
              {breakdown.officialLabel && <div>{breakdown.officialLabel}</div>}
              {breakdown.unknownWarning && (
                <div
                  data-desk-unpriced-warning="1"
                  className="flex items-center gap-1 text-warn-text"
                >
                  <AlertTriangle size={11} className="shrink-0" aria-hidden="true" />
                  <span>{breakdown.unknownWarning}</span>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {entries.length === 0 ? (
        <div className="px-4 py-6 text-center text-xs text-l4">
          本桌还没有跨栏往来记录。让带皇冠的指挥栏跟同伴商量方案或派活后，每一轮的指令、回复和真实改动都会自动记在这里。
        </div>
      ) : (
        <div className="max-h-96 divide-y divide-hairline/70 overflow-y-auto">
          {[...entries].reverse().map((item) => {
            const st = statusMeta(item.status);
            return (
              <div key={item.deliveryId} className="space-y-1.5 px-3 py-2.5 text-xs">
                <div className="flex items-center gap-1.5">
                  <span className="rounded bg-inset px-1.5 py-0.5 font-mono text-micro tabular-nums text-l3">
                    #{item.roundNumber}
                  </span>
                  <span className="font-medium text-l1">{item.fromAlias}</span>
                  <ArrowRight size={11} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l4" />
                  <button
                    type="button"
                    onClick={() => {
                      onFocusPane(item.targetTabId);
                      onClose();
                    }}
                    className="font-medium text-cta hover:underline"
                    title={`点击聚焦到「${item.targetAlias}」栏`}
                  >
                    {item.targetAlias}
                  </button>
                  <span
                    className={`ml-auto inline-flex items-center gap-0.5 rounded-full border px-1.5 py-0.5 text-micro ${st.cls}`}
                  >
                    {item.status === "completed" ? (
                      <CheckCircle2 size={10} strokeWidth={2} aria-hidden="true" />
                    ) : item.status === "paused" ? (
                      <PauseCircle size={10} strokeWidth={2} aria-hidden="true" />
                    ) : item.status === "rejected" || item.status === "error" || item.status === "timeout" ? (
                      <XCircle size={10} strokeWidth={2} aria-hidden="true" />
                    ) : null}
                    <span>{st.label}</span>
                  </span>
                  {item.elapsedMs > 0 && (
                    <span className="text-micro tabular-nums text-l4">
                      {formatDeskElapsed(item.elapsedMs)}
                    </span>
                  )}
                </div>

                {item.messagePreview && (
                  <p className="line-clamp-2 rounded-md bg-inset/60 px-2 py-1 text-micro leading-relaxed text-l2">
                    <span className="text-l4">指令：</span>
                    {item.messagePreview}
                  </p>
                )}

                {item.verdictHeader && (
                  <p
                    className={`rounded-md px-2 py-1 font-mono text-micro ${
                      item.verdictStatus === "passed"
                        ? "bg-done/10 text-done"
                        : item.verdictStatus === "failed"
                          ? "bg-err-bg/40 text-err-text"
                          : "bg-inset/60 text-l3"
                    }`}
                  >
                    {item.verdictHeader}
                  </p>
                )}

                {item.replyPreview && (
                  <p className="line-clamp-3 text-micro leading-relaxed text-l3">
                    <span className="text-l4">回传：</span>
                    {item.replyPreview}
                  </p>
                )}

                {item.error && (
                  <p className="text-micro text-warn-text">{item.error}</p>
                )}

                {item.changedFiles && (
                  <div className="rounded-md border border-hairline/80 bg-canvas/80 px-2 py-1">
                    <div className="mb-0.5 flex items-center gap-1 text-micro text-l4">
                      <FileDiff size={10.5} strokeWidth={1.8} aria-hidden="true" />
                      <span>对方目录真实改动</span>
                    </div>
                    <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all font-mono text-micro leading-snug text-l2">
                      {item.changedFiles}
                    </pre>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
