import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { RefreshCw, X } from "lucide-react";
import {
  canSendControlledStop,
  describeHostJobBadge,
  HOST_JOBS_CHANGED_EVENT,
  resolveLaunchDir,
  summarizeHostJobContention,
  tokenizeShellCommand,
  type HostJobAttemptDto,
  type ProbeSnapshot,
} from "../host-jobs";
import {
  buildLazyReceiptCard,
  describeRecoveryTicketStatus,
  type RecoveryTicketItem,
  type RecoveryTicketResolveAction,
} from "../workspace-flow";

export interface HostJobsPanelProps {
  projectRoot: string;
  /** 当前聚焦对话若触发额度限制，可一键预约 30 分钟后核实额度 */
  recoveryRun?: { runId: string; agentId: string; profileId: string | null };
  onPrefillPrompt?: (text: string) => void;
  onOpenSignoff?: () => void;
  /** 科研项目收起顶部工作指引后，由右栏「后台任务」一并承载限流恢复票据与额度预约（A04） */
  showRecoveryTickets?: boolean;
}

/**
 * 本机长跑托管面板（T03 自 WorkspaceFlowStrip 外抽）：
 * - 非科研项目继续在顶部工作指引展开区渲染；
 * - 科研项目迁入右栏「后台任务」模块渲染，并可选承载限流恢复票据与 30 分钟后额度核实操作。
 */
export default function HostJobsPanel({
  projectRoot,
  recoveryRun,
  onPrefillPrompt,
  onOpenSignoff,
  showRecoveryTickets = false,
}: HostJobsPanelProps) {
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [hostJobs, setHostJobs] = useState<HostJobAttemptDto[]>([]);
  const [launchCmd, setLaunchCmd] = useState("");
  const [launchLabel, setLaunchLabel] = useState("");
  const [launchSubdir, setLaunchSubdir] = useState("");
  const [tickets, setTickets] = useState<RecoveryTicketItem[]>([]);
  const [lastReceipt, setLastReceipt] = useState<ReturnType<typeof buildLazyReceiptCard> | null>(null);

  useEffect(() => {
    setStatusNote(null);
    setLastReceipt(null);
    setLaunchSubdir("");
  }, [projectRoot]);

  const loadHostJobs = useCallback(async () => {
    if (!projectRoot) {
      setHostJobs([]);
      return;
    }
    try {
      const list = await invoke<HostJobAttemptDto[]>("host_job_list", { projectRoot });
      setHostJobs(Array.isArray(list) ? list : []);
    } catch {
      setHostJobs([]);
    }
  }, [projectRoot]);

  const loadTickets = useCallback(async () => {
    if (!showRecoveryTickets || !projectRoot) {
      setTickets([]);
      return;
    }
    try {
      const list = await invoke<RecoveryTicketItem[]>("recovery_ticket_list", { projectRoot });
      setTickets(Array.isArray(list) ? list : []);
    } catch {
      setTickets([]);
    }
  }, [showRecoveryTickets, projectRoot]);

  useEffect(() => {
    void loadHostJobs();
    void loadTickets();
  }, [loadHostJobs, loadTickets]);

  const activeHostJobs = hostJobs.some(
    (job) => job.state === "launching" || job.state === "running" || job.state === "stopping",
  );
  useEffect(() => {
    if (!activeHostJobs) return;
    const timer = window.setInterval(() => void loadHostJobs(), 5_000);
    return () => window.clearInterval(timer);
  }, [activeHostJobs, loadHostJobs]);

  const [ticketNow, setTicketNow] = useState(Date.now);
  useEffect(() => {
    if (!tickets.length) return;
    setTicketNow(Date.now());
    const timer = window.setInterval(() => setTicketNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [tickets.length]);

  const hostJobContention = useMemo(() => summarizeHostJobContention(hostJobs), [hostJobs]);

  const refreshAfterChange = async () => {
    window.dispatchEvent(new CustomEvent(HOST_JOBS_CHANGED_EVENT));
    await loadHostJobs();
  };

  const handleHostJobReconcile = async () => {
    try {
      await invoke<HostJobAttemptDto[]>("host_job_reconcile", { attemptId: null });
      await refreshAfterChange();
      setStatusNote("已完成长作业零 Token 身份与资源锁对账");
    } catch (e) {
      setStatusNote(e instanceof Error ? e.message : String(e));
    }
  };

  const handleHostJobStop = async (attemptId: string) => {
    try {
      await invoke<HostJobAttemptDto>("host_job_stop", { attemptId });
      setStatusNote("已向独立监工发送受控停止信号，等待整棵进程树归零");
      await refreshAfterChange();
    } catch (e) {
      setStatusNote(e instanceof Error ? e.message : String(e));
    }
  };

  const handleHostJobProbe = async (attemptId: string) => {
    try {
      const snap = await invoke<ProbeSnapshot>("host_job_probe", { attemptId });
      setStatusNote(snap?.headline ? `探针实测（0 子进程）：${snap.headline}` : "探针采样完成（0 子进程）");
      await loadHostJobs();
    } catch (e) {
      setStatusNote(e instanceof Error ? e.message : String(e));
    }
  };

  const handleHostJobManualRecheck = async (attemptId: string) => {
    try {
      await invoke<HostJobAttemptDto>("host_job_ack_manual_recheck", { attemptId });
      setStatusNote("重新核对通过：资源锁已释放且原负载已消失，已解除冻结");
      await refreshAfterChange();
    } catch (e) {
      setStatusNote(e instanceof Error ? e.message : String(e));
    }
  };

  const handleHostJobQuickLaunch = async () => {
    try {
      const parts = tokenizeShellCommand(launchCmd);
      if (!projectRoot || parts.length === 0) return;
      const workingDir = resolveLaunchDir(projectRoot, launchSubdir);
      await invoke<HostJobAttemptDto>("host_job_create_attempt", {
        req: {
          projectRoot,
          label: launchLabel.trim() || parts[0],
          command: parts,
          workingDir,
          resourceKeys: [workingDir],
        },
      });
      setLaunchCmd("");
      setLaunchLabel("");
      setLaunchSubdir("");
      setStatusNote("已通过独立监工拉起本机长作业（退出 Mesa 后将继续运行）");
      await refreshAfterChange();
    } catch (e) {
      setStatusNote(e instanceof Error ? e.message : String(e));
    }
  };

  const handleResolveTicket = async (
    ticketId: string,
    action: RecoveryTicketResolveAction,
    backupAgent?: string,
  ) => {
    try {
      const res = await invoke<{
        ticket: RecoveryTicketItem;
        claimedByCaller: boolean;
        hotHandoff?: { prompt: string } | null;
      }>("recovery_ticket_resolve", {
        ticketId,
        action,
        wakeContext: "on_time",
        backupAgent: backupAgent ?? null,
        backupProfileId: null,
      });
      if (res.hotHandoff?.prompt) {
        onPrefillPrompt?.(res.hotHandoff.prompt);
        setStatusNote(
          `已填入热接棒交接草稿（${backupAgent}）：发送后点「确认已接手」结案，取消发送仍保留此恢复票据`,
        );
      } else if (action === "cancel_handoff") {
        setStatusNote("已取消热接棒草稿，恢复票据仍保留可随时继续");
      } else if (action === "confirm_handoff") {
        setStatusNote("已确认热接棒接手，恢复票据已完结");
      } else if (action === "claim") {
        setLastReceipt(
          buildLazyReceiptCard({
            runId: res.ticket.runId,
            title: `${res.ticket.agentId} 恢复票据已核验`,
            summary: res.claimedByCaller ? "已核实当前额度，恢复票据已完结。" : res.ticket.reason,
          }),
        );
        setStatusNote(
          res.claimedByCaller
            ? "额度核实通过，可以回到原对话继续"
            : res.ticket.reason || "已转为人工确认",
        );
      } else {
        setStatusNote("已忽略该恢复票据");
      }
      await loadTickets();
    } catch (e) {
      setStatusNote(e instanceof Error ? e.message : String(e));
    }
  };

  const handleScheduleTicket = async () => {
    if (!projectRoot || !recoveryRun) return;
    try {
      await invoke("recovery_ticket_schedule", {
        runId: recoveryRun.runId,
        generation: 1,
        projectRoot,
        agentId: recoveryRun.agentId,
        profileId: recoveryRun.profileId,
        resumeAtMs: Date.now() + 30 * 60_000,
        handoffOrderPath: null,
        reason: "用户手动预约限流恢复确认",
      });
      setStatusNote("已预约 30 分钟后核实当前对话的额度");
      await loadTickets();
    } catch (e) {
      setStatusNote(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="space-y-1.5 rounded-lg border border-hairline/70 bg-canvas/50 p-2 text-xs">
      {showRecoveryTickets && lastReceipt && (
        <div className="flex items-center justify-between gap-2 rounded-md border border-hairline/70 bg-canvas/70 px-2 py-1 text-micro text-l2">
          <span>
            <strong className="text-l1">{lastReceipt.title}</strong>（0-token 回执）· {lastReceipt.summary}
          </span>
          <div className="flex items-center gap-1.5">
            {lastReceipt.signoffReady && onOpenSignoff && (
              <button type="button" onClick={onOpenSignoff} className="text-cta hover:underline">
                去签字台
              </button>
            )}
            <button type="button" onClick={() => setLastReceipt(null)} className="text-l4 hover:text-l1">
              <X size={11} />
            </button>
          </div>
        </div>
      )}

      {statusNote && (
        <div className="flex items-center justify-between rounded-md bg-l1/[0.04] px-2 py-1 text-micro text-l2">
          <span>{statusNote}</span>
          <button type="button" onClick={() => setStatusNote(null)} className="text-l4 hover:text-l1">
            <X size={12} />
          </button>
        </div>
      )}

      {showRecoveryTickets && (tickets.length > 0 || recoveryRun) && (
        <div className="space-y-1 rounded border border-warn-text/30 bg-warn-text/5 p-2 text-micro">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-l1">限流恢复与额度预约</span>
            {recoveryRun && (
              <button
                type="button"
                onClick={() => void handleScheduleTicket()}
                className="inline-flex items-center gap-1 rounded border border-hairline bg-canvas px-1.5 py-0.5 text-l2 hover:bg-hover hover:text-l1"
              >
                <RefreshCw size={10} aria-hidden="true" />
                30 分钟后核实额度
              </button>
            )}
          </div>
          {tickets.map((t) => (
            <div
              key={t.ticketId}
              className="flex flex-wrap items-center justify-between gap-2 rounded border border-warn-text/25 bg-canvas/70 px-2 py-1"
            >
              <div className="min-w-0">
                <span className="font-medium text-l1">
                  {t.agentId}（代次 {t.generation} · {describeRecoveryTicketStatus(t)}）
                </span>
                <span className="ml-2 text-l3">{t.reason}</span>
                <span className="ml-2 text-l3">
                  {t.resumeAtMs > ticketNow
                    ? "还需约 " + Math.ceil((t.resumeAtMs - ticketNow) / 60_000) + " 分钟"
                    : "已到预约时间"}
                </span>
              </div>
              <div className="flex items-center gap-1">
                {t.status === "draft_prepared" ? (
                  <>
                    <button
                      type="button"
                      onClick={() =>
                        void handleResolveTicket(
                          t.ticketId,
                          "confirm_handoff",
                          t.preparedHandoffAgent ?? undefined,
                        )
                      }
                      className="rounded bg-cta px-2 py-0.5 text-cta-text hover:opacity-90"
                    >
                      确认已接手
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleResolveTicket(t.ticketId, "cancel_handoff")}
                      className="rounded border border-hairline px-2 py-0.5 text-l2 hover:bg-hover"
                    >
                      取消草稿
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void handleResolveTicket(
                          t.ticketId,
                          "hot_handoff",
                          t.preparedHandoffAgent ?? (t.agentId === "codex" ? "claude-code" : "codex"),
                        )
                      }
                      className="rounded border border-hairline px-2 py-0.5 text-l3 hover:bg-hover"
                    >
                      重填草稿
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => void handleResolveTicket(t.ticketId, "claim")}
                      disabled={t.status !== "pending" || t.resumeAtMs > ticketNow}
                      className="rounded bg-cta px-2 py-0.5 text-cta-text hover:opacity-90 disabled:opacity-40"
                    >
                      核实后继续
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void handleResolveTicket(
                          t.ticketId,
                          "hot_handoff",
                          t.agentId === "codex" ? "claude-code" : "codex",
                        )
                      }
                      className="rounded border border-hairline px-2 py-0.5 text-l2 hover:bg-hover"
                    >
                      明示热接棒
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => void handleResolveTicket(t.ticketId, "dismiss")}
                  className="rounded px-1.5 py-0.5 text-l4 hover:bg-hover hover:text-l1"
                >
                  忽略
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 text-micro">
        <div className="flex items-center gap-1.5">
          <span className="font-medium text-l1">本机长跑托管（独立监工 · 退出 Mesa 不中断）</span>
          {hostJobContention && (
            <span className="rounded-full bg-ok-text/15 px-2 py-0.5 text-micro text-ok-text">
              {hostJobContention}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => void handleHostJobReconcile()}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-l3 hover:bg-hover hover:text-l1"
          >
            <RefreshCw size={10} aria-hidden="true" />
            对账刷新
          </button>
        </div>
      </div>

      {hostJobs.length > 0 && (
        <div className="space-y-1">
          {hostJobs.slice(0, 5).map((job) => {
            const badge = describeHostJobBadge(job.state);
            return (
              <div
                key={job.attemptId}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-hairline/60 px-2 py-1 text-micro"
              >
                <div className="min-w-0">
                  <span className="font-medium text-l1">
                    #{job.seq} {job.label}
                  </span>
                  <span
                    className={`ml-1.5 rounded px-1.5 py-0.5 text-micro ${
                      badge.tone === "danger"
                        ? "bg-err-text/15 text-err-text"
                        : badge.tone === "warn"
                          ? "bg-warn-text/15 text-warn-text"
                          : badge.tone === "ok"
                            ? "bg-ok-text/15 text-ok-text"
                            : "bg-l1/[0.06] text-l3"
                    }`}
                  >
                    {badge.label}
                  </span>
                  <span className="ml-2 text-l3">{job.lastProbeSummary || job.reason}</span>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => void handleHostJobProbe(job.attemptId)}
                    className="rounded border border-hairline px-1.5 py-0.5 text-l2 hover:bg-hover"
                  >
                    探针
                  </button>
                  {canSendControlledStop(job) && (
                    <button
                      type="button"
                      onClick={() => void handleHostJobStop(job.attemptId)}
                      className="rounded border border-err-text/40 px-1.5 py-0.5 text-err-text hover:bg-err-text/10"
                    >
                      停止
                    </button>
                  )}
                  {job.freezesDestructive && (
                    <button
                      type="button"
                      onClick={() => void handleHostJobManualRecheck(job.attemptId)}
                      className="rounded bg-warn-text/20 px-1.5 py-0.5 text-warn-text hover:bg-warn-text/30"
                    >
                      我已手动处理，重新核对
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        <input
          type="text"
          value={launchLabel}
          onChange={(e) => setLaunchLabel(e.target.value)}
          placeholder="作业名（如 DFT-VN）"
          className="w-32 rounded border border-hairline bg-canvas px-2 py-0.5 text-micro text-l1"
        />
        <input
          type="text"
          value={launchSubdir}
          onChange={(e) => setLaunchSubdir(e.target.value)}
          placeholder="子目录（可空）"
          title="作业在这个子目录里运行并只占用它；不填则占用整个项目，同一项目不能再启动别的长作业"
          className="w-40 rounded border border-hairline bg-canvas px-2 py-0.5 text-micro text-l1"
        />
        <input
          type="text"
          value={launchCmd}
          onChange={(e) => setLaunchCmd(e.target.value)}
          placeholder="命令行（如 python run_dft.py）"
          className="min-w-44 flex-1 rounded border border-hairline bg-canvas px-2 py-0.5 text-micro text-l1"
        />
        <button
          type="button"
          onClick={() => void handleHostJobQuickLaunch()}
          disabled={!launchCmd.trim()}
          className="rounded bg-cta px-2 py-0.5 text-micro text-cta-text disabled:opacity-40"
        >
          启动托管
        </button>
      </div>
    </div>
  );
}
