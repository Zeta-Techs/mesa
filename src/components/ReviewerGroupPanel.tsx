import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { BookOpenCheck, ChevronDown, ChevronRight, FileWarning, RefreshCw } from "lucide-react";
import {
  shouldAutoRunReviewer,
  summarizeFindingPriorities,
  type FigurePermitNoticeDto,
  type ReviewerReadDto,
  type ReviewerReportDto,
} from "../reviewer";
import { toast } from "../toast";
import { ghostActionClass, secondaryActionClass } from "./PageFrame";
import SubmissionReviewPanel from "./SubmissionReviewPanel";

/**
 * 评审页「审稿人意见组 + K12 转载许可提前提醒」（docs/design-expert-roster.md §9 / K12，P3）：
 * - 审稿人只读看工作区（绝不改文件、不打分、不判通过、不替用户保存）；
 * - writing / final 步骤在开启「自动审」且尚未对当前提交审过时自动跑一次；其余步骤手动点「请审稿人看一遍」；
 * - 检测到直接引原图时同步提示 K12 尽早申请转载许可。
 */
export default function ReviewerGroupPanel({
  projectRoot,
  stepName,
  stepKey,
  stepKind,
  worktreePath,
  commitSha,
  changedFiles,
  submissionWorkspaceId,
  ownerRunning = false,
  onPrefillRule,
}: {
  projectRoot: string;
  stepName: string;
  stepKey: string;
  stepKind: string;
  worktreePath: string;
  commitSha: string;
  changedFiles: string[];
  submissionWorkspaceId?: string;
  /** 这一步的负责人还在这个工作区里跑：不自动审、手动审先提醒（它写文件会让只读校验误报） */
  ownerRunning?: boolean;
  onPrefillRule?: (text: string) => void;
}) {
  const [info, setInfo] = useState<ReviewerReadDto | null>(null);
  const [permits, setPermits] = useState<FigurePermitNoticeDto[]>([]);
  const [running, setRunning] = useState(false);
  const [streamStep, setStreamStep] = useState<string | null>(null);
  const [streamText, setStreamText] = useState<string>("");

  const [open, setOpen] = useState(true);
  const autoRanKeyRef = useRef<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [rev, k12] = await Promise.all([
        invoke<ReviewerReadDto>("reviewer_read", {
          projectRoot,
          stepKey,
          commitSha: commitSha || null,
        }),
        invoke<FigurePermitNoticeDto[]>("reviewer_scan_figure_permits", {
          projectRoot,
          worktreePath,
        }).catch(() => [] as FigurePermitNoticeDto[]),
      ]);
      setInfo(rev);
      setPermits(k12);
    } catch {
      setInfo(null);
    }
  }, [projectRoot, stepKey, commitSha, worktreePath]);

  useEffect(() => {
    void load();
  }, [load]);

  const runReview = useCallback(
    async (force: boolean) => {
      if (running || !worktreePath) return;
      if (ownerRunning) {
        toast("这一步的负责人还在这个工作区里跑，等它停下再请审稿人看", "info");
        return;
      }
      setRunning(true);
      setStreamStep(null);
      setStreamText("");
      const streamId =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `rev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const unlisten = await listen<{ text?: string; step?: string }>(
        `reviewer-stream-${streamId}`,
        (event) => {
          const p = event.payload;
          if (p?.step) setStreamStep(p.step);
          if (typeof p?.text === "string") setStreamText(p.text);
        },
      ).catch(() => null);
      try {
        const rep = await invoke<ReviewerReportDto>("reviewer_run", {
          projectRoot,
          stepName,
          stepKey,
          worktreePath,
          commitSha: commitSha || "working-tree",
          changedFiles,
          force,
          streamId,
        });
        setInfo((prev) =>
          prev ? { ...prev, report: rep } : null,
        );
        if (rep.skippedReason) {
          toast(rep.skippedReason, "info");
        }
      } catch (reason) {
        toast(`审稿人审阅失败：${String(reason)}`, "error");
      } finally {
        unlisten?.();
        setRunning(false);
        setStreamStep(null);
        setStreamText("");
      }
    },
    [changedFiles, commitSha, ownerRunning, projectRoot, running, stepKey, stepName, worktreePath],
  );

  // §9：writing / final 步骤首次进入评审页时按设置自动看一遍（同提交 SHA 只触发一次）
  useEffect(() => {
    if (!info || running || submissionWorkspaceId) return;
    const key = `${stepKey}@${commitSha}`;
    if (autoRanKeyRef.current === key) return;
    if (
      shouldAutoRunReviewer({
        stepKind,
        autoReviewEnabled: info.autoReviewEnabled,
        eligibleAgent: info.eligibleAgent,
        hasCachedReport: Boolean(info.report && info.report.commitSha === commitSha),
        commitSha,
        ownerRunning,
      })
    ) {
      autoRanKeyRef.current = key;
      void runReview(false);
    }
  }, [commitSha, info, ownerRunning, runReview, running, stepKey, stepKind, submissionWorkspaceId]);

  async function toggleAuto(enabled: boolean) {
    try {
      const saved = await invoke<boolean>("reviewer_set_auto", {
        projectRoot,
        enabled,
      });
      setInfo((prev) => (prev ? { ...prev, autoReviewEnabled: saved } : prev));
    } catch (reason) {
      toast(`保存审稿人设置失败：${String(reason)}`, "error");
    }
  }

  const report = info?.report ?? null;
  const prio = report ? summarizeFindingPriorities(report.findings) : null;

  return (
    <div className="space-y-2">
      {submissionWorkspaceId && <SubmissionReviewPanel projectRoot={projectRoot} worktreePath={worktreePath} workspaceId={submissionWorkspaceId}
        stepName={stepName} revisionToken={commitSha} ownerRunning={ownerRunning} />}
      {/* K12 转载许可提前提醒 */}
      {permits.length > 0 && (
        <section
          aria-label="原图转载许可提前提醒"
          className="rounded-xl border border-warn-text/30 px-3.5 py-2.5 text-xs"
        >
          <div className="flex items-center gap-1.5 font-medium text-warn-text">
            <FileWarning size={14} strokeWidth={1.8} aria-hidden="true" />
            <span>转载许可提前提醒 · 发现 {permits.length} 处直接引原图</span>
          </div>
          <p className="mt-0.5 text-micro text-l3">
            期刊版权转载许可审批周期通常较长，建议现在就开始向原出版商申请，避免定稿投稿前卡壳。
          </p>
          <ul className="mt-1.5 space-y-1 text-micro text-l2">
            {permits.slice(0, 5).map((p) => (
              <li key={`${p.file}:${p.line}`} className="truncate font-mono">
                {p.file}:{p.line} — {p.excerpt}
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* §9 审稿人意见组 */}
      {info && (
        <section
          aria-label="审稿人只读审阅意见"
          className="rounded-xl border border-hairline px-3.5 py-2.5 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpen((v) => !v)}
              className="inline-flex items-center gap-1.5 font-medium text-l1 hover:text-cta"
            >
              {open ? (
                <ChevronDown size={13} strokeWidth={1.8} aria-hidden="true" />
              ) : (
                <ChevronRight size={13} strokeWidth={1.8} aria-hidden="true" />
              )}
              <BookOpenCheck size={14} strokeWidth={1.8} className="text-cta" aria-hidden="true" />
              <span>
                {report
                  ? report.skippedReason
                    ? "审稿人本轮未出场"
                    : `审稿人看过 ${report.findings.length} 处（待你判断）`
                  : "审稿人（只读）"}
              </span>
              {report?.modelLabel && !report.skippedReason && (
                <span className="font-normal text-micro text-l4">· {report.modelLabel}</span>
              )}
              {prio && prio.totalTagged > 0 && (
                <span className="inline-flex items-center gap-1 font-normal text-micro">
                  {prio.p0 > 0 && (
                    <span className="rounded bg-err-text/15 px-1.5 py-0.5 text-err-text">P0 {prio.p0}</span>
                  )}
                  {prio.p1 > 0 && (
                    <span className="rounded bg-warn-text/15 px-1.5 py-0.5 text-warn-text">P1 {prio.p1}</span>
                  )}
                  {prio.p2 > 0 && (
                    <span className="rounded bg-inset px-1.5 py-0.5 text-l3">P2 {prio.p2}</span>
                  )}
                </span>
              )}
            </button>

            <div className="flex items-center gap-2">
              {(stepKind === "writing" || stepKind === "final") && (
                <label className="inline-flex cursor-pointer items-center gap-1 text-micro text-l3">
                  <input
                    type="checkbox"
                    checked={info.autoReviewEnabled}
                    onChange={(e) => void toggleAuto(e.target.checked)}
                    className="accent-cta"
                  />
                  <span>初稿/定稿自动审</span>
                </label>
              )}
              <button
                type="button"
                disabled={running || !info.eligibleAgent}
                onClick={() => void runReview(Boolean(report))}
                className={`${secondaryActionClass} !h-7 inline-flex items-center gap-1 !px-2.5 !text-micro disabled:opacity-50`}
              >
                <RefreshCw
                  size={12}
                  strokeWidth={1.8}
                  className={running ? "animate-spin" : ""}
                  aria-hidden="true"
                />
                <span>
                  {running ? "审稿人只读查看中…" : report ? "重新看一遍" : "请审稿人看一遍"}
                </span>
              </button>
            </div>
          </div>

          {!info.eligibleAgent && info.unavailableReason && (
            <p className="mt-1.5 text-micro text-l3">{info.unavailableReason}</p>
          )}
          {info.eligibleAgent && (info.sameAsDefaultAgent || info.seesImages === false) && (
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-micro text-warn-text">
              {info.sameAsDefaultAgent && (
                <span>提示：审稿人与项目默认用同家模型，建议在「成员」页换一家异构模型避开同源盲区</span>
              )}
              {info.seesImages === false && (
                <span>当前审稿模型不支持看图，图表细节需配合视觉模型复核</span>
              )}
            </div>
          )}

          {running && (streamStep || streamText) && (
            <div className="mt-2 space-y-1.5 border-t border-hairline pt-2 text-micro text-l2">
              {streamStep && <p className="text-l3">正在{streamStep}…</p>}
              {streamText && (
                <p className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded-lg bg-inset/60 px-2.5 py-1.5 leading-relaxed text-l2">
                  {streamText}
                </p>
              )}
            </div>
          )}

          {open && report && (
            <div className="mt-2 space-y-1.5 border-t border-hairline pt-2">
              {report.skippedReason ? (
                <p className="text-micro text-l3">{report.skippedReason}</p>
              ) : report.findings.length === 0 ? (
                <p className="text-micro text-l3">
                  审稿人已只读检查完本轮文件（校验工作区字节未改动），未列出额外阻塞项；最终仍由你决定是否保存。
                </p>
              ) : (
                <ul className="space-y-1.5">
                  {report.findings.map((f, idx) => (
                    <li
                      key={`${idx}-${f.location ?? ""}`}
                      className="flex items-start justify-between gap-2 rounded-lg border border-hairline px-2.5 py-1.5"
                    >
                      <div className="min-w-0 flex-1">
                        {f.priority && (
                          <span
                            className={`mr-1.5 inline-block rounded px-1 py-0.5 font-mono text-micro font-medium ${
                              f.priority === "P0"
                                ? "bg-err-text/15 text-err-text"
                                : f.priority === "P1"
                                  ? "bg-warn-text/15 text-warn-text"
                                  : "bg-inset text-l3"
                            }`}
                          >
                            {f.priority}
                          </span>
                        )}
                        {f.location && (
                          <span className="mr-1.5 font-mono text-micro text-l3">
                            [{f.location}]
                          </span>
                        )}
                        <span className="text-l1">{f.note}</span>
                      </div>
                      {onPrefillRule && (
                        <button
                          type="button"
                          onClick={() => onPrefillRule(f.note)}
                          className={`${ghostActionClass} !h-6 shrink-0 !px-1.5 !text-micro`}
                        >
                          记成口径
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <p className="text-micro text-l4">
                只读参考，不计入自动核验、不替你保存。
                {typeof report.costUsd === "number" ? ` 本次花费 \$${report.costUsd.toFixed(4)}。` : ""}
              </p>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
