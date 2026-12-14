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
  formatBytesCompact,
  summarizeHostJobContention,
  type CleanupPlan,
  type CleanupReceipt,
  type HostJobAttemptDto,
  type ProbeSnapshot,
  type WriterIsolationAssessment,
} from "../host-jobs";
import { IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import type { ProjectDto } from "../types";

interface WorkspaceFlowStripProps {
  cwd: string | null;
  turnCount: number;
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
  const [isolation, setIsolation] = useState<WriterIsolationAssessment | null>(null);
  const [cleanupPlan, setCleanupPlan] = useState<CleanupPlan | null>(null);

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

  const hostJobContention = useMemo(() => summarizeHostJobContention(hostJobs), [hostJobs]);

  const handleHostJobReconcile = async () => {
    try {
      await invoke<HostJobAttemptDto[]>("host_job_reconcile", { attemptId: null });
      await loadHostJobs();
      setStatusNote("已完成长作业零 Token 身份与资源锁对账");
    } catch (e) {
      setStatusNote(String(e));
    }
  };

  const handleHostJobStop = async (attemptId: string) => {
    try {
      await invoke<HostJobAttemptDto>("host_job_stop", { attemptId });
      setStatusNote("已向独立监工发送受控停止信号，等待整棵进程树归零");
      await loadHostJobs();
    } catch (e) {
      setStatusNote(String(e));
    }
  };

  const handleHostJobProbe = async (attemptId: string) => {
    try {
      const snap = await invoke<ProbeSnapshot>("host_job_probe", { attemptId });
      setStatusNote(snap.headline ? `探针实测（0 子进程）：${snap.headline}` : "探针采样完成（0 子进程）");
      await loadHostJobs();
    } catch (e) {
      setStatusNote(String(e));
    }
  };

  const handleHostJobManualRecheck = async (attemptId: string) => {
    try {
      await invoke<HostJobAttemptDto>("host_job_ack_manual_recheck", { attemptId });
      setStatusNote("重新核对通过：资源锁已释放且原负载已消失，已解除冻结");
      await loadHostJobs();
    } catch (e) {
      setStatusNote(String(e));
    }
  };


  const handleCheckIsolation = async () => {
    if (!projectRoot) return;
    try {
      const res = await invoke<WriterIsolationAssessment>("host_job_check_writer_isolation", {
        req: {
          projectRoot,
          agentId: "claude-code",
          hasVerifiedOsSandbox: !IS_WINDOWS,
          sandboxExcludesActiveDirs: !IS_WINDOWS,
          shellEnabled: true,
          humanOverride: false,
          verifyCmd: null,
          humanApprovedVerify: false,
        },
      });
      setIsolation(res);
      setStatusNote(res.warning);
    } catch (e) {
      setStatusNote(String(e));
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
      setStatusNote(String(e));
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
      setStatusNote(String(e));
    }
  };

  const handleHostJobQuickLaunch = async () => {
    const parts = launchCmd.trim().split(/\s+/).filter(Boolean);
    if (!projectRoot || parts.length === 0) return;
    try {
      await invoke<HostJobAttemptDto>("host_job_create_attempt", {
        req: {
          projectRoot,
          label: launchLabel.trim() || parts[0],
          command: parts,
          workingDir: projectRoot,
          resourceKeys: [projectRoot],
        },
      });
      setLaunchCmd("");
      setLaunchLabel("");
      setStatusNote("已通过独立监工拉起本机长作业（退出 Mesa 后将继续运行）");
      await loadHostJobs();
    } catch (e) {
      setStatusNote(String(e));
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
            summary: res.claimedByCaller ? "已核实状态并领取恢复票据，零额外消耗。" : res.ticket.reason,
          }),
        );
        setStatusNote(
          res.claimedByCaller
            ? "已核实状态并领取恢复票据，可继续执行"
            : res.ticket.reason || "已转为人工确认",
        );
      } else {
        setStatusNote("已忽略该恢复票据");
      }
      await loadTickets();
    } catch (e) {
      setStatusNote(String(e));
    }
  };

  const handleScheduleDemoTicket = async () => {
    if (!projectRoot) return;
    try {
      await invoke("recovery_ticket_schedule", {
        runId: `manual-${Date.now()}`,
        generation: 1,
        projectRoot,
        agentId: "codex",
        profileId: null,
        resumeAtMs: Date.now() + 30 * 60_000,
        handoffOrderPath: null,
        reason: "用户手动预约限流恢复确认",
      });
      setStatusNote("已登记受控限流恢复票据（到期需准点且余量就绪才允许继续）");
      await loadTickets();
    } catch (e) {
      setStatusNote(String(e));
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
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => void handleResolveTicket(t.ticketId, "claim")}
                  className="rounded bg-cta px-2 py-0.5 text-cta-text hover:opacity-90"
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
                          className={`ml-1.5 rounded px-1.5 py-0.5 text-[10px] ${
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
            <button
              type="button"
              onClick={() => void handleScheduleDemoTicket()}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-l3 hover:bg-hover hover:text-l1"
            >
              <RefreshCw size={10} aria-hidden="true" />
              预约限流恢复提醒
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
