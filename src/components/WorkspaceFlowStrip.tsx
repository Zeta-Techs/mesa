import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowRight, Bell, CheckCircle2, FileText, RefreshCw, Sparkles, X } from "lucide-react";
import {
  buildGuidanceCard,
  buildLazyReceiptCard,
  decideSessionContinuity,
  formatHandoffBrief,
  resolveProjectEntryRoute,
  type RecoveryTicketItem,
} from "../workspace-flow";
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
import { IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import type { ProjectDto } from "../types";

interface WorkspaceFlowStripProps {
  cwd: string | null;
  turnCount: number;
  recoveryRun?: { runId: string; agentId: string; profileId: string | null };
  /** 当前聚焦对话的 Agent 与是否能跑任意 Shell（只讨论 / 只读对话为 false）；隔离体检按它判档 */
  focusedAgent?: { agentId: string; shellEnabled: boolean } | null;
  onOpenSignoff: () => void;
  onOpenDesk: () => void;
  onPrefillPrompt: (text: string) => void;
}

/**
 * 运行页顶部极轻「唯一工作空间导航与限流恢复条」（M2a-2 / M2a-3）：
 * - 平时折叠为一行极轻提示胶囊，绝不抢占对话主区；
 * - 展示首开引导动作、智能续聊/新开建议与受控限流恢复票据（支持人工确认继续、明示热接棒或忽略）。
 */
export default function WorkspaceFlowStrip({
  cwd,
  turnCount,
  recoveryRun,
  focusedAgent,
  onOpenSignoff,
  onOpenDesk,
  onPrefillPrompt,
}: WorkspaceFlowStripProps) {
  const [expanded, setExpanded] = useState(false);
  const [tickets, setTickets] = useState<RecoveryTicketItem[]>([]);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [lastReceipt, setLastReceipt] = useState<ReturnType<typeof buildLazyReceiptCard> | null>(null);
  const [project, setProject] = useState<ProjectDto | null>(null);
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

  useEffect(() => {
    let alive = true;
    if (!cwd) {
      setProject(null);
      return;
    }
    void invoke<ProjectDto[]>("list_projects")
      .then((list) => {
        if (!alive) return;
        setProject(list.find((p) => samePath(p.path, cwd, IS_WINDOWS)) ?? null);
      })
      .catch(() => {
        if (alive) setProject(null);
      });
    return () => {
      alive = false;
    };
  }, [cwd]);

  const projectRoot = project?.path ?? "";
  // 换项目时清掉上一个项目的提示、隔离判定、清理清单与回执，免得把别的项目状态带过来
  useEffect(() => {
    setStatusNote(null);
    setIsolation(null);
    setCleanupPlan(null);
    setLastReceipt(null);
    setLaunchSubdir("");
  }, [projectRoot]);
  const route = useMemo(() => (project ? resolveProjectEntryRoute(project) : null), [project]);
  const guidance = useMemo(() => (project ? buildGuidanceCard(project, 0) : null), [project]);
  const continuity = useMemo(
    () =>
      decideSessionContinuity({
        turnCount,
        stageChanged: false,
        hasHandoffPacket: false,
      }),
    [turnCount],
  );

  const loadTickets = useCallback(async () => {
    if (!projectRoot) {
      setTickets([]);
      return;
    }
    try {
      const list = await invoke<RecoveryTicketItem[]>("recovery_ticket_list", {
        projectRoot,
      });
      setTickets(list);
    } catch {
      setTickets([]);
    }
  }, [projectRoot]);

  const loadHostJobs = useCallback(async () => {
    if (!projectRoot) {
      setHostJobs([]);
      return;
    }
    try {
      const list = await invoke<HostJobAttemptDto[]>("host_job_list", { projectRoot });
      setHostJobs(list);
    } catch {
      setHostJobs([]);
    }
  }, [projectRoot]);

  useEffect(() => {
    void loadTickets();
    void loadHostJobs();
  }, [loadTickets, loadHostJobs]);

  const activeHostJobs = hostJobs.some((job) =>
    job.state === "launching" || job.state === "running" || job.state === "stopping"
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
      setStatusNote(snap.headline ? `探针实测（0 子进程）：${snap.headline}` : "探针采样完成（0 子进程）");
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



  const loadSshNodes = useCallback(async () => {
    try {
      const list = await invoke<SshNodeConfig[]>("ssh_node_list");
      setSshNodes(list);
    } catch {
      setSshNodes([]);
    }
  }, []);

  useEffect(() => {
    void loadSshNodes();
  }, [loadSshNodes]);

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
      setSshNodes(next);
      setStatusNote(`已保存静态 SSH 节点「${node.alias}」（源配置摘要已锁定防篡改）`);
    } catch (e) {
      setStatusNote(e instanceof Error ? e.message : String(e));
    }
  };

  const handleRemoveSshNode = async (nodeId: string) => {
    try {
      const next = await invoke<SshNodeConfig[]>("ssh_node_remove", { nodeId });
      setSshNodes(next);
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
      setCliDrift(items);
      const warnCount = items.filter((i) => i.status !== "ok").length;
      setStatusNote(`CLI 路径漂移只读诊断完成：共查 ${items.length} 项，提示 ${warnCount} 项`);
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
          // 只锁作业所在目录：不相交的子目录可并行，父子目录仍由后端登记时判冲突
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
    action: "claim" | "dismiss" | "hot_handoff",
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
        onPrefillPrompt(res.hotHandoff.prompt);
        setStatusNote(`已生成热接棒交接句并填入输入框（${backupAgent}）`);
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

  if (!project || !guidance || !route) return null;

  return (
    <div className="border-b border-hairline/70 bg-rail/30 px-3 py-1.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles size={13} className="shrink-0 text-cta" aria-hidden="true" />
          <span className="truncate font-medium text-l2">
            {project.name} · {route.workKind === "coding" ? "编程工作空间" : route.workKind === "office" ? "目标工作空间" : "科研主对话工作空间"}
          </span>
          {continuity.recommend === "new_session" && (
            <button
              type="button"
              onClick={() =>
                onPrefillPrompt(
                  formatHandoffBrief({
                    target: "下一阶段",
                    goal: "承接当前已落盘进展并推进下一阶段",
                  }),
                )
              }
              className="rounded-full bg-amber-500/15 px-2 py-0.5 text-micro text-amber-600 hover:bg-amber-500/25 dark:text-amber-400"
              title={continuity.reason}
            >
              {continuity.title}
            </button>
          )}
          {tickets.length > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-cta-pill px-2 py-0.5 text-micro text-cta-pill-text">
              <Bell size={11} aria-hidden="true" />
              限流恢复票据 {tickets.length}
            </span>
          )}
          {hostJobContention && (
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-micro text-emerald-700 hover:bg-emerald-500/25 dark:text-emerald-300"
              title="脱离 Mesa 存活的独立长跑计算状态"
            >
              {hostJobContention}
            </button>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {route.workKind === "research" && (
            <button
              type="button"
              onClick={onOpenSignoff}
              className="inline-flex items-center gap-1 rounded-md border border-hairline px-2 py-0.5 text-micro text-l2 hover:bg-hover hover:text-l1"
            >
              <CheckCircle2 size={12} aria-hidden="true" />
              科研签字台
            </button>
          )}
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1"
          >
            {expanded ? "收起引导" : "工作指引"}
          </button>
        </div>
      </div>

      {lastReceipt && (
        <div className="mt-1 flex items-center justify-between gap-2 rounded-md border border-hairline/70 bg-canvas/70 px-2 py-1 text-micro text-l2">
          <span>
            <strong className="text-l1">{lastReceipt.title}</strong>（0-token 回执）· {lastReceipt.summary}
          </span>
          <div className="flex items-center gap-1.5">
            {lastReceipt.signoffReady && (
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
        <div className="mt-1 flex items-center justify-between rounded-md bg-l1/[0.04] px-2 py-1 text-micro text-l2">
          <span>{statusNote}</span>
          <button type="button" onClick={() => setStatusNote(null)} className="text-l4 hover:text-l1">
            <X size={12} />
          </button>
        </div>
      )}

      {tickets.length > 0 && (
        <div className="mt-1.5 space-y-1">
          {tickets.map((t) => (
            <div
              key={t.ticketId}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-2.5 py-1.5 text-micro"
            >
              <div className="min-w-0">
                <span className="font-medium text-l1">
                  {t.agentId}（代次 {t.generation} · {t.status === "downgraded_manual" ? "需人工确认" : "待恢复"}）
                </span>
                <span className="ml-2 text-l3">{t.reason}</span>
                <span className="ml-2 text-l3">
                  {t.resumeAtMs > ticketNow ? "还需约 " + Math.ceil((t.resumeAtMs - ticketNow) / 60_000) + " 分钟" : "已到预约时间"}
                </span>
              </div>
              <div className="flex items-center gap-1">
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

      {expanded && (
        <div className="mt-2 space-y-2 border-t border-hairline/60 pt-2">
          <p className="text-micro text-l3">{guidance.headline}</p>
          <div className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-4">
            {guidance.actions.map((act) => (
              <button
                key={act.id}
                type="button"
                onClick={() => {
                  if (act.id === "open_signoff") onOpenSignoff();
                  else if (act.id === "open_desk") onOpenDesk();
                  else if (act.id === "discuss_task") {
                    onPrefillPrompt("我们先一起讨论并确认当前课题/步骤的任务书目标、边界与交付清单。");
                  } else if (act.id === "import_zotero") {
                    onPrefillPrompt("我准备导入 Zotero 已有文献题录，请先检查项目根 papers/ 台账状态并指导下一步。");
                  }
                }}
                className="flex flex-col items-start gap-0.5 rounded-lg border border-hairline/80 bg-canvas/60 px-2.5 py-1.5 text-left transition-colors hover:border-cta/50 hover:bg-hover"
              >
                <span className="inline-flex items-center gap-1 font-medium text-l1">
                  <FileText size={11} className="text-cta" aria-hidden="true" />
                  {act.label}
                  <ArrowRight size={10} className="text-l4" aria-hidden="true" />
                </span>
                <span className="text-micro text-l4">{act.hint}</span>
              </button>
            ))}
          </div>
          <div className="space-y-1.5 rounded-lg border border-hairline/70 bg-canvas/50 p-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-micro">
              <span className="font-medium text-l1">本机长跑托管（独立监工 · 退出 Mesa 不中断）</span>
              <div className="flex items-center gap-1.5">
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
            <p className="text-micro text-l3">当前支持静态导入、10 秒只读体检与 CLI 路径诊断。远端长作业托管将在 Linux 实机联调后开放。</p>
            {sshNodes.length > 0 && (
              <div className="space-y-1 border-t border-hairline/50 pt-1.5 text-micro">
                <div className="text-l3">已绑静态 SSH 节点（摘要防篡改 · 10 秒只读体检）</div>
                {sshNodes.map((n) => (
                  <div key={n.nodeId} className="flex flex-wrap items-center justify-between gap-2 rounded border border-hairline/60 px-2 py-0.5">
                    <span className="text-l2">
                      <strong className="text-l1">{n.alias}</strong> ({n.user ? `${n.user}@` : ""}{n.hostName}:{n.port})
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
                    <span className="text-l2">{n.alias} → {n.hostName}:{n.port}</span>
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
                    <span key={d.binary} className={d.status === "ok" ? "text-l3" : "text-amber-600 dark:text-amber-400"}>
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
                    <div className="flex items-center justify-between text-micro text-l4">
            <span>{continuity.reason}</span>
            {recoveryRun && <button
              type="button"
              onClick={() => void handleScheduleTicket()}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-l3 hover:bg-hover hover:text-l1"
            >
              <RefreshCw size={10} aria-hidden="true" />
              30 分钟后核实额度
            </button>}
          </div>
        </div>
      )}
    </div>
  );
}
