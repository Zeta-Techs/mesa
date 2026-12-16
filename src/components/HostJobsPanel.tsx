import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { RefreshCw, X } from "lucide-react";
import {
  canSendControlledStop,
  describeHostJobBadge,
  describeIsolationTierBadge,
  describePreflightBadge,
  formatBytesCompact,
  resolveLaunchDir,
  summarizeHostJobContention,
  tokenizeShellCommand,
  type CleanupPlan,
  type CleanupReceipt,
  type CliDriftItem,
  type HostJobAttemptDto,
  type ProbeSnapshot,
  type SshImportPreviewDto,
  type SshNodeConfig,
  type SshPreflightReport,
  type WriterIsolationAssessment,
} from "../host-jobs";
import {
  buildLazyReceiptCard,
  describeRecoveryTicketStatus,
  type RecoveryTicketItem,
  type RecoveryTicketResolveAction,
} from "../workspace-flow";

export interface HostJobsPanelProps {
  projectRoot: string;
  /** 当前聚焦对话的 Agent 与是否能跑任意 Shell（只讨论 / 只读对话为 false）；隔离体检按它判档 */
  focusedAgent?: { agentId: string; shellEnabled: boolean } | null;
  /** 当前聚焦对话若触发额度限制，可一键预约 30 分钟后核实额度 */
  recoveryRun?: { runId: string; agentId: string; profileId: string | null };
  onPrefillPrompt?: (text: string) => void;
  onOpenSignoff?: () => void;
  /** 科研项目收起顶部工作指引后，由右栏「后台任务」一并承载限流恢复票据与额度预约（A04） */
  showRecoveryTickets?: boolean;
}

/**
 * 本机长跑托管、隔离体检、暂存清理、静态 SSH 节点体检与 CLI 路径漂移自检面板（T03 自 WorkspaceFlowStrip 外抽）：
 * - 非科研项目继续在顶部工作指引展开区渲染；
 * - 科研项目迁入右栏「后台任务」模块渲染，并可选承载限流恢复票据与 30 分钟后额度核实操作。
 */
export default function HostJobsPanel({
  projectRoot,
  focusedAgent,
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
  const [isolation, setIsolation] = useState<WriterIsolationAssessment | null>(null);
  const [cleanupPlan, setCleanupPlan] = useState<CleanupPlan | null>(null);
  const [sshNodes, setSshNodes] = useState<SshNodeConfig[]>([]);
  const [sshPreview, setSshPreview] = useState<SshImportPreviewDto | null>(null);
  const [preflight, setPreflight] = useState<SshPreflightReport | null>(null);
  const [cliDrift, setCliDrift] = useState<CliDriftItem[] | null>(null);
  const [tickets, setTickets] = useState<RecoveryTicketItem[]>([]);
  const [lastReceipt, setLastReceipt] = useState<ReturnType<typeof buildLazyReceiptCard> | null>(null);

  useEffect(() => {
    setStatusNote(null);
    setIsolation(null);
    setCleanupPlan(null);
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

  const loadSshNodes = useCallback(async () => {
    try {
      const list = await invoke<SshNodeConfig[]>("ssh_node_list");
      setSshNodes(Array.isArray(list) ? list : []);
    } catch {
      setSshNodes([]);
    }
  }, []);

  useEffect(() => {
    void loadHostJobs();
    void loadTickets();
  }, [loadHostJobs, loadTickets]);

  useEffect(() => {
    void loadSshNodes();
  }, [loadSshNodes]);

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

  const handleHostJobReconcile = async () => {
    try {
      await invoke<HostJobAttemptDto[]>("host_job_reconcile", { attemptId: null });
      await loadHostJobs();
      setStatusNote("已完成长作业零 Token 身份与资源锁对账");
    } catch (e) {
      setStatusNote(e instanceof Error ? e.message : String(e));
    }
  };

  const handleHostJobStop = async (attemptId: string) => {
    try {
      await invoke<HostJobAttemptDto>("host_job_stop", { attemptId });
      setStatusNote("已向独立监工发送受控停止信号，等待整棵进程树归零");
      await loadHostJobs();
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
      await loadHostJobs();
    } catch (e) {
      setStatusNote(e instanceof Error ? e.message : String(e));
    }
  };

  const handleImportSshPreview = async () => {
    try {
      const preview = await invoke<SshImportPreviewDto>("ssh_node_import_preview", {
        configPath: null,
      });
      setSshPreview(preview);
      setStatusNote(
        `静态解析 ~/.ssh/config 完成：安全可用 ${preview.nodes.length} 个，已拦截高危/不规范 ${preview.rejected.length} 个`,
      );
    } catch (e) {
      setStatusNote(e instanceof Error ? e.message : String(e));
    }
  };

  const handleSaveSshNode = async (node: SshNodeConfig) => {
    try {
      const next = await invoke<SshNodeConfig[]>("ssh_node_save", { node });
      setSshNodes(Array.isArray(next) ? next : []);
      setStatusNote(`已保存静态 SSH 节点「${node.alias}」（源配置摘要已锁定防篡改）`);
    } catch (e) {
      setStatusNote(e instanceof Error ? e.message : String(e));
    }
  };

  const handleRemoveSshNode = async (nodeId: string) => {
    try {
      const next = await invoke<SshNodeConfig[]>("ssh_node_remove", { nodeId });
      setSshNodes(Array.isArray(next) ? next : []);
      setStatusNote("已移除 SSH 节点");
    } catch (e) {
      setStatusNote(e instanceof Error ? e.message : String(e));
    }
  };

  const handleSshPreflight = async (nodeId: string) => {
    try {
      const report = await invoke<SshPreflightReport>("ssh_node_preflight", {
        nodeId,
        requiredBins: [],
        minFreeGb: null,
      });
      setPreflight(report);
      const b = describePreflightBadge(report.overall);
      setStatusNote(
        `SSH 10 秒只读体检（${b.label} · ${report.elapsedMs}ms）${report.slurmWarning ? ` · ${report.slurmWarning}` : ""}`,
      );
    } catch (e) {
      setStatusNote(e instanceof Error ? e.message : String(e));
    }
  };

  const handleDiagnoseCliDrift = async () => {
    try {
      const items = await invoke<CliDriftItem[]>("host_job_diagnose_cli_drift");
      const safeItems = Array.isArray(items) ? items : [];
      setCliDrift(safeItems);
      const warnCount = safeItems.filter((i) => i.status !== "ok").length;
      setStatusNote(`CLI 路径漂移只读诊断完成：共查 ${safeItems.length} 项，提示 ${warnCount} 项`);
    } catch (e) {
      setStatusNote(e instanceof Error ? e.message : String(e));
    }
  };

  const handleCheckIsolation = async () => {
    if (!projectRoot) return;
    if (!focusedAgent?.agentId) {
      setStatusNote("先在主对话里选中一段对话，再检查它的边算边写隔离");
      return;
    }
    try {
      const res = await invoke<WriterIsolationAssessment>("host_job_check_writer_isolation", {
        req: {
          projectRoot,
          agentId: focusedAgent.agentId,
          hasVerifiedOsSandbox: false,
          sandboxExcludesActiveDirs: false,
          shellEnabled: focusedAgent.shellEnabled,
          humanOverride: false,
          verifyCmd: null,
          humanApprovedVerify: false,
        },
      });
      setIsolation(res);
      setStatusNote(res.warning);
    } catch (e) {
      setStatusNote(e instanceof Error ? e.message : String(e));
    }
  };

  const handlePlanCleanup = async (attemptId: string) => {
    try {
      const plan = await invoke<CleanupPlan>("host_job_plan_cleanup", { attemptId });
      setCleanupPlan(plan);
      setStatusNote(
        `已生成精确清理清单（可释放 ${formatBytesCompact(plan.totalReclaimBytes)}，豁免 ${plan.protected.length} 项），零预先移动，等待你确认`,
      );
    } catch (e) {
      setStatusNote(e instanceof Error ? e.message : String(e));
    }
  };

  const handleExecuteCleanup = async () => {
    if (!cleanupPlan) return;
    try {
      const [receipt] = await invoke<[CleanupReceipt, unknown]>("host_job_execute_cleanup", {
        plan: cleanupPlan,
        confirmedDigest: cleanupPlan.planDigest,
      });
      setStatusNote(
        `精确清理完成：已直删 ${receipt.deletedFiles.length} 个已登记暂存文件（释放 ${formatBytesCompact(receipt.reclaimedBytes)}），原收据未覆盖`,
      );
      setCleanupPlan(null);
      await loadHostJobs();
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
      await loadHostJobs();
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
        <div className="space-y-1 rounded border border-amber-500/30 bg-amber-500/5 p-2 text-micro">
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
              className="flex flex-wrap items-center justify-between gap-2 rounded border border-amber-500/25 bg-canvas/70 px-2 py-1"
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
            <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-micro text-emerald-700 dark:text-emerald-300">
              {hostJobContention}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => void handleCheckIsolation()}
            className="rounded border border-hairline px-1.5 py-0.5 text-l3 hover:bg-hover hover:text-l1"
          >
            边算边写隔离体检
          </button>
          <button
            type="button"
            onClick={() => void handleImportSshPreview()}
            className="rounded border border-hairline px-1.5 py-0.5 text-l3 hover:bg-hover hover:text-l1"
          >
            导入 SSH 节点
          </button>
          <button
            type="button"
            onClick={() => void handleDiagnoseCliDrift()}
            className="rounded border border-hairline px-1.5 py-0.5 text-l3 hover:bg-hover hover:text-l1"
          >
            CLI 路径自检
          </button>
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
                        ? "bg-red-500/15 text-red-600 dark:text-red-400"
                        : badge.tone === "warn"
                          ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                          : badge.tone === "ok"
                            ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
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
                      className="rounded border border-red-500/40 px-1.5 py-0.5 text-red-600 hover:bg-red-500/10 dark:text-red-400"
                    >
                      停止
                    </button>
                  )}
                  {job.freezesDestructive && (
                    <button
                      type="button"
                      onClick={() => void handleHostJobManualRecheck(job.attemptId)}
                      className="rounded bg-amber-500/20 px-1.5 py-0.5 text-amber-800 hover:bg-amber-500/30 dark:text-amber-200"
                    >
                      我已手动处理，重新核对
                    </button>
                  )}
                  {!job.freezesDestructive && !canSendControlledStop(job) && (
                    <button
                      type="button"
                      onClick={() => void handlePlanCleanup(job.attemptId)}
                      className="rounded border border-hairline px-1.5 py-0.5 text-l3 hover:bg-hover hover:text-l1"
                    >
                      清理暂存
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {isolation && (
        <div className="rounded border border-hairline/70 bg-rail/30 px-2 py-1 text-micro text-l2">
          <span className="font-medium text-l1">
            {describeIsolationTierBadge(isolation.tier).label}
          </span>
          <span className="ml-2">{isolation.warning}</span>
        </div>
      )}

      {cleanupPlan && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-amber-500/35 bg-amber-500/5 px-2 py-1 text-micro">
          <span className="text-l2">
            暂存清理计划：待直删 {cleanupPlan.candidates.length} 项（
            {formatBytesCompact(cleanupPlan.totalReclaimBytes)}），免疫/跳过 {cleanupPlan.protected.length} 项
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void handleExecuteCleanup()}
              className="rounded bg-cta px-2 py-0.5 text-cta-text"
            >
              确认精确清理
            </button>
            <button
              type="button"
              onClick={() => setCleanupPlan(null)}
              className="rounded px-1.5 py-0.5 text-l3 hover:bg-hover"
            >
              取消
            </button>
          </div>
        </div>
      )}

      <p className="text-micro text-l3">
        当前支持静态导入、10 秒只读体检与 CLI 路径诊断。远端长作业托管将在 Linux 实机联调后开放。
      </p>

      {sshNodes.length > 0 && (
        <div className="space-y-1 border-t border-hairline/50 pt-1.5 text-micro">
          <div className="text-l3">已绑静态 SSH 节点（摘要防篡改 · 10 秒只读体检）</div>
          {sshNodes.map((n) => (
            <div
              key={n.nodeId}
              className="flex flex-wrap items-center justify-between gap-2 rounded border border-hairline/60 px-2 py-0.5"
            >
              <span className="text-l2">
                <strong className="text-l1">{n.alias}</strong> ({n.user ? `${n.user}@` : ""}
                {n.hostName}:{n.port})
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => void handleSshPreflight(n.nodeId)}
                  className="rounded border border-hairline px-1.5 py-0.5 text-l2 hover:bg-hover"
                >
                  10秒体检
                </button>
                <button
                  type="button"
                  onClick={() => void handleRemoveSshNode(n.nodeId)}
                  className="rounded px-1.5 py-0.5 text-l4 hover:bg-hover hover:text-l1"
                >
                  移除
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {sshPreview && (
        <div className="space-y-1 rounded border border-hairline/70 bg-rail/25 p-1.5 text-micro">
          <div className="flex items-center justify-between">
            <span className="font-medium text-l1">
              静态解析预览（可用 {sshPreview.nodes.length} · 拦截 {sshPreview.rejected.length}）
            </span>
            <button type="button" onClick={() => setSshPreview(null)} className="text-l4 hover:text-l1">
              关闭
            </button>
          </div>
          {sshPreview.nodes.map((n) => (
            <div key={n.nodeId} className="flex items-center justify-between gap-2">
              <span className="text-l2">
                {n.alias} → {n.hostName}:{n.port}
              </span>
              <button
                type="button"
                onClick={() => void handleSaveSshNode(n)}
                className="rounded bg-cta px-1.5 py-0.5 text-cta-text"
              >
                绑定节点
              </button>
            </div>
          ))}
        </div>
      )}

      {preflight && (
        <div className="rounded border border-hairline/70 bg-rail/25 px-2 py-1 text-micro text-l2">
          <strong className="text-l1">{describePreflightBadge(preflight.overall).label}</strong>
          {" · "}
          {preflight.items.map((it) => it.detail).join("；")}
        </div>
      )}

      {cliDrift && (
        <div className="rounded border border-hairline/70 bg-rail/25 px-2 py-1 text-micro text-l2">
          <div className="flex items-center justify-between">
            <strong className="text-l1">CLI 路径漂移只读诊断</strong>
            <button type="button" onClick={() => setCliDrift(null)} className="text-l4 hover:text-l1">
              关闭
            </button>
          </div>
          <div className="mt-0.5 flex flex-wrap gap-2">
            {cliDrift.map((d) => (
              <span
                key={d.binary}
                className={d.status === "ok" ? "text-l3" : "text-amber-600 dark:text-amber-400"}
              >
                {d.binary}: {d.status}
              </span>
            ))}
          </div>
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
