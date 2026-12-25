import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowRight, Bell, FileText, RefreshCw, Sparkles, X } from "lucide-react";
import {
  buildGuidanceCard,
  buildLazyReceiptCard,
  decideSessionContinuity,
  describeRecoveryTicketStatus,
  formatHandoffBrief,
  resolveProjectEntryRoute,
  type RecoveryTicketItem,
  type RecoveryTicketResolveAction,
} from "../workspace-flow";
import { shouldRenderWorkspaceFlowBanner } from "../first-use-discovery";
import {
  HOST_JOBS_CHANGED_EVENT,
  needsWriterIsolationReminder,
  summarizeHostJobContention,
  WRITER_ISOLATION_REMINDER,
  type HostJobAttemptDto,
  type WriterIsolationAssessment,
} from "../host-jobs";
import { IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import { deriveResearchTopAlert } from "../research-checklist";
import { useAppStore } from "../store";
import type { ProjectDto } from "../types";
import HostJobsPanel from "./HostJobsPanel";

interface WorkspaceFlowStripProps {
  cwd: string | null;
  turnCount: number;
  recoveryRun?: { runId: string; agentId: string; profileId: string | null };
  /** 当前聚焦对话的 Agent 与是否能跑任意 Shell（只讨论 / 只读对话为 false）；隔离提示按它判档 */
  focusedAgent?: { agentId: string; shellEnabled: boolean } | null;
  onOpenSignoff: () => void;
  onOpenDesk: () => void;
  onOpenTasks?: () => void;
  onPrefillPrompt: (text: string) => void;
}

/**
 * 运行页顶部工作空间导航与恢复提示条（M2a-2 / T03）：
 * - 编程与日常目标项目：保留原有折叠式「工作指引」、续聊建议、限流恢复票据及展开区的 `HostJobsPanel`；
 * - 科研项目（T03，A04）：常态完全收起不渲染，仅在存在限流恢复票据、长作业运行/异常时展示一条单行提示（当前对话可能改到计算正在用的文件时一并写明），点击直达右栏「后台任务」。
 */
export default function WorkspaceFlowStrip({
  cwd,
  turnCount,
  recoveryRun,
  focusedAgent,
  onOpenSignoff,
  onOpenDesk,
  onOpenTasks,
  onPrefillPrompt,
}: WorkspaceFlowStripProps) {
  const [expanded, setExpanded] = useState(false);
  const [tickets, setTickets] = useState<RecoveryTicketItem[]>([]);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [lastReceipt, setLastReceipt] = useState<ReturnType<typeof buildLazyReceiptCard> | null>(null);
  const [project, setProject] = useState<ProjectDto | null>(null);
  const [hostJobs, setHostJobs] = useState<HostJobAttemptDto[]>([]);
  const [isolation, setIsolation] = useState<WriterIsolationAssessment | null>(null);
  const projectsVersion = useAppStore((s) => s.projectsVersion);

  useEffect(() => {
    let alive = true;
    if (!cwd) {
      setProject(null);
      return;
    }
    void invoke<ProjectDto[]>("list_projects")
      .then((list) => {
        if (!alive) return;
        const safe = Array.isArray(list) ? list : [];
        setProject(safe.find((p) => samePath(p.path, cwd, IS_WINDOWS)) ?? null);
      })
      .catch(() => {
        if (alive) setProject(null);
      });
    return () => {
      alive = false;
    };
  }, [cwd, projectsVersion]);

  const projectRoot = project?.path ?? "";
  useEffect(() => {
    setStatusNote(null);
    setIsolation(null);
    setLastReceipt(null);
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
      setTickets(Array.isArray(list) ? list : []);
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
      setHostJobs(Array.isArray(list) ? list : []);
    } catch {
      setHostJobs([]);
    }
  }, [projectRoot]);

  useEffect(() => {
    void loadTickets();
    void loadHostJobs();
  }, [loadTickets, loadHostJobs]);

  useEffect(() => {
    const onChanged = () => void loadHostJobs();
    window.addEventListener(HOST_JOBS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(HOST_JOBS_CHANGED_EVENT, onChanged);
  }, [loadHostJobs]);

  const activeHostJobs = hostJobs.some(
    (job) => job.state === "launching" || job.state === "running" || job.state === "stopping",
  );
  useEffect(() => {
    if (!activeHostJobs) return;
    const timer = window.setInterval(() => void loadHostJobs(), 5_000);
    return () => window.clearInterval(timer);
  }, [activeHostJobs, loadHostJobs]);

  // 按作业状态而不是条数重判：跑完后条数不变，提示也要跟着消失
  const hostJobStates = hostJobs.map((job) => `${job.attemptId}:${job.state}`).join("|");
  useEffect(() => {
    let alive = true;
    if (!hostJobStates || !projectRoot || !focusedAgent?.agentId) {
      setIsolation(null);
      return;
    }
    void invoke<WriterIsolationAssessment | null>("host_job_check_writer_isolation", {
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
    })
      .then((res) => {
        if (alive) setIsolation(res ?? null);
      })
      .catch(() => {
        if (alive) setIsolation(null);
      });
    return () => {
      alive = false;
    };
  }, [projectRoot, focusedAgent?.agentId, focusedAgent?.shellEnabled, hostJobStates]);

  const [ticketNow, setTicketNow] = useState(Date.now);
  useEffect(() => {
    if (!tickets.length) return;
    setTicketNow(Date.now());
    const timer = window.setInterval(() => setTicketNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [tickets.length]);

  const hostJobContention = useMemo(() => summarizeHostJobContention(hostJobs), [hostJobs]);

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
        onPrefillPrompt(res.hotHandoff.prompt);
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

  if (!project || !guidance || !route) return null;

  if (route.workKind === "research") {
    const topAlert = deriveResearchTopAlert({
      tickets,
      hasQuotaLimitRun: Boolean(recoveryRun),
      hostJobs,
      isolation,
    });
    if (!topAlert) return null;
    return (
      <div className="border-b border-hairline/70 bg-warn-text/[0.06] px-3 py-1 text-micro">
        <button
          type="button"
          onClick={() => (onOpenTasks ?? onOpenSignoff)()}
          className="flex w-full items-center justify-between gap-2 text-left text-l2 hover:text-l1"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
            <Bell size={12} className="shrink-0 text-warn-text" aria-hidden="true" />
            <span className="truncate">{topAlert.text}</span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 font-medium text-cta">
            {topAlert.actionLabel}
            <ArrowRight size={11} aria-hidden="true" />
          </span>
        </button>
      </div>
    );
  }

  if (
    !shouldRenderWorkspaceFlowBanner({
      workKind: route.workKind === "coding" ? "coding" : "general",
      turnCount,
      ticketCount: tickets.length,
      hasRecoveryRun: Boolean(recoveryRun),
      hasHostJobContention: Boolean(hostJobContention),
      hasLastReceipt: Boolean(lastReceipt),
      recommendNewSession: continuity.recommend === "new_session",
    })
  ) {
    return null;
  }

  return (
    <div className="border-b border-hairline/70 bg-rail/30 px-3 py-1.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles size={13} className="shrink-0 text-cta" aria-hidden="true" />
          <span className="truncate font-medium text-l2">
            {project.name} · {route.workKind === "coding" ? "编程工作空间" : "目标工作空间"}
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
              className="rounded-full bg-warn-text/15 px-2 py-0.5 text-micro text-warn-text hover:bg-warn-text/25"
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
              className="inline-flex items-center gap-1 rounded-full bg-ok-text/15 px-2 py-0.5 text-micro text-ok-text hover:bg-ok-text/25"
              title="脱离 Mesa 存活的独立长跑计算状态"
            >
              {hostJobContention}
            </button>
          )}
          {needsWriterIsolationReminder(isolation) && (
            <span className="truncate rounded-full bg-warn-text/15 px-2 py-0.5 text-micro text-warn-text">
              {WRITER_ISOLATION_REMINDER}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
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
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warn-text/30 bg-warn-text/5 px-2.5 py-1.5 text-micro"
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
          <HostJobsPanel projectRoot={projectRoot} />
          <div className="flex items-center justify-between text-micro text-l4">
            <span>{continuity.reason}</span>
            {recoveryRun && (
              <button
                type="button"
                onClick={() => void handleScheduleTicket()}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-l3 hover:bg-hover hover:text-l1"
              >
                <RefreshCw size={10} aria-hidden="true" />
                30 分钟后核实额度
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
