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

  useEffect(() => {
    void loadTickets();
  }, [loadTickets]);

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
