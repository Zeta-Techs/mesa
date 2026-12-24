import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  CheckCircle2,
  CircleDashed,
  ChevronDown,
  ChevronRight,
  Loader2,
  MinusCircle,
  RefreshCw,
  Terminal as TerminalIcon,
  XCircle,
} from "lucide-react";
import { AGENTS, type PortInfoDto, type ProjectDto, type RunDto } from "../types";
import { IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import { useAppStore } from "../store";
import { resolveProjectEntryRoute } from "../workspace-flow";
import HostJobsPanel from "./HostJobsPanel";
import {
  previewUrlForPort,
  sortPreviewPorts,
  type SessionBackgroundTaskItem,
  type SessionSubagentItem,
  type SessionWorkStatus,
} from "../right-pane";
import { confirmDialog } from "./ConfirmDialog";
import { InlineNotice } from "./PageFrame";
import SubagentTranscript from "./SubagentTranscript";
import {
  canShowBackgroundEmptyState,
  formatLastSuccessTime,
  summarizeBackgroundTasksError,
  type SourceQuerySnapshot,
} from "../background-tasks-state";

export type RightPaneTaskFilter = "all" | "subagents" | "tasks" | "ports";

export interface RightPaneTasksFocus {
  filter?: RightPaneTaskFilter;
  itemId?: string;
  seq: number;
}

function WorkStatusGlyph({ status, unknown }: { status: SessionWorkStatus; unknown?: boolean }) {
  if (unknown) {
    return <CircleDashed size={13} strokeWidth={1.8} className="shrink-0 text-l4" aria-hidden="true" />;
  }
  if (status === "running") {
    return <Loader2 size={13} strokeWidth={2} className="shrink-0 animate-spin text-cta-pill-text" aria-hidden="true" />;
  }
  if (status === "failed") {
    return <XCircle size={13} strokeWidth={1.8} className="shrink-0 text-err-text" aria-hidden="true" />;
  }
  if (status === "cancelled") {
    return <MinusCircle size={13} strokeWidth={1.8} className="shrink-0 text-l4" aria-hidden="true" />;
  }
  return <CheckCircle2 size={13} strokeWidth={1.8} className="shrink-0 text-l4" aria-hidden="true" />;
}

/** 子 Agent 的过程单独存着、能按那次调用找到的家（后端 sessions/subagent.rs 同一份名单） */
const SUBAGENT_RECORD_AGENTS = new Set(["claude-code", "codex", "opencode", "grok"]);

/** 放到后台之后这家没报过结局时的说明 */
const UNKNOWN_HINT = "已放到后台。这家 CLI 没有把它的状态告诉 Mesa，跑没跑完请到终端里看";

function statusBadgeText({ status, unknown }: { status: SessionWorkStatus; unknown?: boolean }): string {
  if (unknown) return "状态未知";
  if (status === "running") return "运行中";
  if (status === "failed") return "失败";
  if (status === "cancelled") return "已停止";
  return "已完成";
}

/**
 * 后台任务与本地端口面板（按需从 `+` 菜单或概览打开，不再藏死在设置诊断区和项目页）：
 * - 子 Agent：当前对话派出的子 Agent 清单、状态、子步骤计数与可展开结果；
 * - 对话后台任务：当前对话内放进后台运行的命令与监控任务（看状态与输出；CLI 支持时可单独停止）；
 * - 本地监听端口：当前项目监听端口（一键进「本地预览」或停止进程）；
 * - 无头后台运行：Mesa 无头后台 Run（定时雷达、项目助手、后台任务，可一键停止）。
 */
export default function RightPaneTasks({
  subagents = [],
  sessionTasks = [],
  tabId = null,
  session = null,
  runs,
  ports,
  runsState = null,
  portsState = null,
  loading,
  error,
  focusRequest = null,
  cwd = null,
  focusedAgent = null,
  recoveryRun,
  onPrefillPrompt,
  onOpenSignoff,
  onRefresh,
  onOpenPreviewUrl,
}: {
  subagents?: readonly SessionSubagentItem[];
  sessionTasks?: readonly SessionBackgroundTaskItem[];
  /** 这段对话的标签：单独停一个任务时要 */
  tabId?: string | null;
  /** 这段对话的会话文件：展开子 Agent 时读它自己的记录 */
  session?: { agent: string; file: string } | null;
  runs: readonly RunDto[];
  ports: readonly PortInfoDto[];
  runsState?: SourceQuerySnapshot<RunDto> | null;
  portsState?: SourceQuerySnapshot<PortInfoDto> | null;
  loading: boolean;
  error: string | null;
  focusRequest?: RightPaneTasksFocus | null;
  cwd?: string | null;
  focusedAgent?: { agentId: string; shellEnabled: boolean } | null;
  recoveryRun?: { runId: string; agentId: string; profileId: string | null };
  onPrefillPrompt?: (text: string) => void;
  onOpenSignoff?: () => void;
  onRefresh: () => void;
  onOpenPreviewUrl: (url: string) => void;
}) {
  const [filter, setFilter] = useState<RightPaneTaskFilter>("all");
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const [researchProject, setResearchProject] = useState<ProjectDto | null>(null);
  const projectsVersion = useAppStore((s) => s.projectsVersion);

  useEffect(() => {
    let alive = true;
    if (!cwd) {
      setResearchProject(null);
      return;
    }
    void invoke<ProjectDto[]>("list_projects")
      .then((list) => {
        if (!alive) return;
        const safe = Array.isArray(list) ? list : [];
        const hit = safe.find((p) => samePath(p.path, cwd, IS_WINDOWS)) ?? null;
        setResearchProject(
          hit && resolveProjectEntryRoute(hit).workKind === "research" ? hit : null,
        );
      })
      .catch(() => {
        if (alive) setResearchProject(null);
      });
    return () => {
      alive = false;
    };
  }, [cwd, projectsVersion]);

  useEffect(() => {
    if (!focusRequest) return;
    if (focusRequest.filter) setFilter(focusRequest.filter);
    if (focusRequest.itemId) {
      setExpandedIds((prev) => ({ ...prev, [focusRequest.itemId!]: true }));
    }
  }, [focusRequest]);

  const sortedPorts = sortPreviewPorts(ports);
  const taskTotal = sessionTasks.length + runs.length;
  const allTotal = subagents.length + taskTotal + sortedPorts.length;

  const showSubagents = filter === "all" || filter === "subagents";
  const showTasks = filter === "all" || filter === "tasks";
  const showPorts = filter === "all" || filter === "ports";

  const visibleSubagents = showSubagents ? subagents : [];
  const visibleSessionTasks = showTasks ? sessionTasks : [];
  const visibleRuns = showTasks ? runs : [];
  const visiblePorts = showPorts ? sortedPorts : [];

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const agentLabel = (id: string) => AGENTS.find((a) => a.id === id)?.label ?? id;

  async function stopRun(run: RunDto) {
    setBusyId(`run:${run.id}`);
    setActionErr(null);
    try {
      await invoke("run_cancel", { id: run.id });
      onRefresh();
    } catch (reason) {
      setActionErr(String(reason));
    } finally {
      setBusyId(null);
    }
  }

  /** 停掉对话里的一个后台任务或子 Agent；状态由通道快照推回来 */
  async function stopSessionTask(taskId: string) {
    setBusyId(`task:${taskId}`);
    setActionErr(null);
    try {
      await invoke("chat_channel_stop_task", { tabId, taskId });
    } catch (reason) {
      setActionErr(String(reason));
    } finally {
      setBusyId(null);
    }
  }

  function stopSessionTaskButton(item: { stopId?: string; title: string }) {
    if (!item.stopId || !tabId) return null;
    const stopping = busyId === `task:${item.stopId}`;
    return (
      <button
        type="button"
        disabled={stopping}
        aria-label={`停止「${item.title}」`}
        onClick={() => void stopSessionTask(item.stopId!)}
        className="mr-1 inline-flex h-6 shrink-0 items-center rounded-md px-2 text-micro text-l3 transition-colors hover:bg-hover hover:text-err-text disabled:opacity-45"
      >
        {stopping ? "停止中…" : "停止"}
      </button>
    );
  }

  async function killPort(port: PortInfoDto) {
    if (
      port.ownerKind === "other" &&
      !(await confirmDialog(
        `结束「${port.process || "未知进程"}」？\n\n它不是 Mesa 启动的（端口 ${port.port}），结束可能影响别的应用。`,
        { danger: true },
      ))
    ) {
      return;
    }
    setBusyId(`port:${port.pid}`);
    setActionErr(null);
    try {
      await invoke("kill_port_process", { pid: port.pid });
      onRefresh();
    } catch (reason) {
      setActionErr(String(reason));
    } finally {
      setBusyId(null);
    }
  }

  const filterTabs: Array<[RightPaneTaskFilter, string]> = [
    ["all", `全部${allTotal > 0 ? ` (${allTotal})` : ""}`],
    ...(subagents.length > 0 || filter === "subagents"
      ? ([["subagents", `子 Agent${subagents.length > 0 ? ` (${subagents.length})` : ""}`]] as Array<
          [RightPaneTaskFilter, string]
        >)
      : []),
    ["tasks", `任务${taskTotal > 0 ? ` (${taskTotal})` : ""}`],
    ["ports", `端口${sortedPorts.length > 0 ? ` (${sortedPorts.length})` : ""}`],
  ];

  const showHostJobsSection = Boolean(researchProject && showTasks);

  const hasVisibleItems =
    showHostJobsSection ||
    visibleSubagents.length > 0 ||
    visibleSessionTasks.length > 0 ||
    visiblePorts.length > 0 ||
    visibleRuns.length > 0;
  const scopedQueryError =
    runsState && portsState
      ? summarizeBackgroundTasksError(runsState, portsState, filter)
      : error;
  const displayError = actionErr ?? scopedQueryError;
  const showEmpty = canShowBackgroundEmptyState({
    filter,
    hasVisibleItems,
    loading,
    runs: runsState,
    ports: portsState,
    fallbackError: displayError,
  });
  const portsStaleLabel =
    portsState?.error && portsState.lastSuccessAt
      ? `上次成功 ${formatLastSuccessTime(portsState.lastSuccessAt)} · 已过期`
      : null;
  const runsStaleLabel =
    runsState?.error && runsState.lastSuccessAt
      ? `上次成功 ${formatLastSuccessTime(runsState.lastSuccessAt)} · 已过期`
      : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-canvas">
      {/* 单一 34px 筛选顶条 */}
      <div className="flex h-8.5 shrink-0 items-center gap-2 border-b border-hairline bg-rail2 px-2.5">
        <div className="flex min-w-0 items-center rounded-md bg-inset p-0.5 text-micro" role="tablist">
          {filterTabs.map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={filter === id}
              onClick={() => setFilter(id)}
              className={`h-5.5 shrink-0 whitespace-nowrap rounded-sm px-2 transition-colors ${
                filter === id ? "bg-seg-sel font-medium text-l1" : "text-l3 hover:text-l1"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={onRefresh}
          disabled={loading}
          title="刷新后台任务与端口"
          aria-label="刷新后台任务与端口"
          className="ml-auto flex size-6 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-40"
        >
          <RefreshCw size={12.5} strokeWidth={1.8} className={loading ? "animate-spin" : undefined} aria-hidden="true" />
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto px-3 py-3">
        {displayError && (
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <InlineNotice tone="err">{displayError}</InlineNotice>
            </div>
            <button
              type="button"
              onClick={onRefresh}
              disabled={loading}
              className="mt-0.5 inline-flex h-7 shrink-0 items-center rounded-md border border-hairline bg-inset px-2.5 text-micro font-medium text-l2 transition-colors hover:border-field hover:bg-raised hover:text-l1 disabled:opacity-45"
            >
              重试
            </button>
          </div>
        )}

        {showHostJobsSection && researchProject && (
          <HostJobsPanel
            projectRoot={researchProject.path}
            focusedAgent={focusedAgent}
            recoveryRun={recoveryRun}
            onPrefillPrompt={onPrefillPrompt}
            onOpenSignoff={onOpenSignoff}
            showRecoveryTickets
          />
        )}

        {showEmpty && (
          <div className="m-auto max-w-[16rem] py-8 text-center">
            <p className="text-xs text-l3">当前没有运行中的子 Agent、后台任务或本地端口</p>
            <p className="mt-1 text-micro text-l4">悬停顶部「后台任务」标签点 × 即可随时关掉</p>
          </div>
        )}

        {visibleSubagents.length > 0 && (
          <div>
            <div className="mb-1.5 flex items-center justify-between px-1 text-micro text-l4">
              <span>子 Agent</span>
              <span className="tabular-nums">{visibleSubagents.length}</span>
            </div>
            <div className="ccode-well flex flex-col gap-0.5 rounded-xl border border-hairline p-1">
              {visibleSubagents.map((item) => {
                const open = Boolean(expandedIds[item.id]);
                const canRead = session !== null && SUBAGENT_RECORD_AGENTS.has(session.agent);
                const hasExpandable = Boolean(item.output) || canRead;
                return (
                  <div key={item.id} className="rounded-lg transition-colors hover:bg-hover/60">
                    <div className="flex items-center">
                      <button
                        type="button"
                        disabled={!hasExpandable}
                        onClick={() => hasExpandable && toggleExpand(item.id)}
                        className={`flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left ${
                          hasExpandable ? "cursor-pointer" : "cursor-default"
                        }`}
                      >
                        <WorkStatusGlyph status={item.status} unknown={item.unknown} />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs text-l1" title={item.title}>
                            {item.title}
                          </div>
                          {(item.detail || item.childStepCount > 0 || item.status !== "completed" || item.unknown) && (
                            <div className="flex items-center gap-1.5 truncate text-micro text-l4">
                              <span title={item.unknown ? UNKNOWN_HINT : undefined}>{statusBadgeText(item)}</span>
                              {item.detail && <span>· {item.detail}</span>}
                              {item.childStepCount > 0 && (
                                <span className="tabular-nums">· {item.childStepCount} 步</span>
                              )}
                            </div>
                          )}
                        </div>
                        {hasExpandable && (
                          <span className="shrink-0 text-l4">
                            {open ? (
                              <ChevronDown size={12} aria-hidden="true" />
                            ) : (
                              <ChevronRight size={12} aria-hidden="true" />
                            )}
                          </span>
                        )}
                      </button>
                      {stopSessionTaskButton(item)}
                    </div>
                    {open && canRead && (
                      <div className="mx-2 mb-2">
                        <SubagentTranscript
                          agent={session.agent}
                          filePath={session.file}
                          callId={item.id}
                          running={item.status === "running"}
                          cwd={cwd}
                        />
                      </div>
                    )}
                    {open && item.output && (
                      <pre className="mx-2 mb-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border border-hairline bg-inset/70 px-2.5 py-2 font-mono text-micro leading-relaxed text-l2">
                        {item.output}
                      </pre>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {visibleSessionTasks.length > 0 && (
          <div>
            <div className="mb-1.5 flex items-center justify-between px-1 text-micro text-l4">
              <span>对话后台任务</span>
              <span className="tabular-nums">{visibleSessionTasks.length}</span>
            </div>
            <div className="ccode-well flex flex-col gap-0.5 rounded-xl border border-hairline p-1">
              {visibleSessionTasks.map((task) => {
                const open = Boolean(expandedIds[task.id]);
                const hasExpandable = Boolean(task.output || task.detail);
                return (
                  <div key={task.id} className="rounded-lg transition-colors hover:bg-hover/60">
                    <div className="flex items-center">
                      <button
                        type="button"
                        disabled={!hasExpandable}
                        onClick={() => hasExpandable && toggleExpand(task.id)}
                        className={`flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left ${
                          hasExpandable ? "cursor-pointer" : "cursor-default"
                        }`}
                      >
                        <TerminalIcon
                          size={13}
                          strokeWidth={1.8}
                          className={`shrink-0 ${
                            task.status === "running"
                              ? "text-cta-pill-text"
                              : task.status === "failed"
                                ? "text-err-text"
                                : "text-l4"
                          }`}
                          aria-hidden="true"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs text-l1" title={task.title}>
                            {task.title}
                          </div>
                          <div className="flex items-center gap-1.5 truncate text-micro text-l4">
                            <span
                              className={
                                task.status === "running"
                                  ? "text-cta-pill-text"
                                  : task.status === "failed"
                                    ? "text-err-text"
                                    : undefined
                              }
                              title={task.unknown ? UNKNOWN_HINT : undefined}
                            >
                              {statusBadgeText(task)}
                            </span>
                            {task.detail && <span className="truncate font-mono">· {task.detail}</span>}
                          </div>
                        </div>
                        {hasExpandable && (
                          <span className="shrink-0 text-l4">
                            {open ? (
                              <ChevronDown size={12} aria-hidden="true" />
                            ) : (
                              <ChevronRight size={12} aria-hidden="true" />
                            )}
                          </span>
                        )}
                      </button>
                      {stopSessionTaskButton(task)}
                    </div>
                    {open && (task.detail || task.output) && (
                      <div className="mx-2 mb-2 space-y-1.5">
                        {task.detail && (
                          <div className="rounded-md border border-hairline bg-inset/50 px-2 py-1 font-mono text-micro text-l3 break-all">
                            {task.detail}
                          </div>
                        )}
                        {task.output && (
                          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border border-hairline bg-inset/70 px-2.5 py-2 font-mono text-micro leading-relaxed text-l2">
                            {task.output}
                          </pre>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {visiblePorts.length > 0 && (
          <div>
            <div className="mb-1.5 flex items-center justify-between px-1 text-micro text-l4">
              <span>本地监听端口{portsStaleLabel ? `（${portsStaleLabel}）` : ""}</span>
              <span className="tabular-nums">{visiblePorts.length}</span>
            </div>
            <div className="ccode-well flex flex-col gap-0.5 rounded-xl border border-hairline p-1">
              {visiblePorts.map((port) => {
                const stopping = busyId === `port:${port.pid}`;
                return (
                  <div
                    key={`${port.pid}-${port.port}`}
                    className="flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-hover"
                  >
                    <span
                      className={`size-1.5 shrink-0 rounded-full ${
                        port.ownerKind === "other" ? "bg-l4" : "bg-ok-text"
                      }`}
                      aria-hidden="true"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 truncate text-xs text-l1">
                        <span className="font-mono font-medium tabular-nums">:{port.port}</span>
                        <span className="truncate text-l2">{port.process || "本地服务"}</span>
                      </div>
                      <div className="truncate text-micro text-l4">
                        {port.ownerLabel} · PID {port.pid}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => onOpenPreviewUrl(previewUrlForPort(port.port))}
                      className="inline-flex h-6 shrink-0 items-center rounded-md border border-hairline bg-inset px-2 text-micro text-l2 transition-colors hover:border-field hover:bg-raised hover:text-l1"
                    >
                      去预览
                    </button>
                    <button
                      type="button"
                      disabled={stopping}
                      onClick={() => void killPort(port)}
                      className="inline-flex h-6 shrink-0 items-center rounded-md px-2 text-micro text-l3 transition-colors hover:bg-hover hover:text-err-text disabled:opacity-45"
                    >
                      {stopping ? "停止中…" : "停止"}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {visibleRuns.length > 0 && (
          <div>
            <div className="mb-1.5 flex items-center justify-between px-1 text-micro text-l4">
              <span>无头后台运行{runsStaleLabel ? `（${runsStaleLabel}）` : ""}</span>
              <span className="tabular-nums">{visibleRuns.length}</span>
            </div>
            <div className="ccode-well flex flex-col gap-0.5 rounded-xl border border-hairline p-1">
              {visibleRuns.map((run) => {
                const stopping = busyId === `run:${run.id}`;
                return (
                  <div
                    key={run.id}
                    className="flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-hover"
                  >
                    <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-cta" aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs text-l1">
                        {run.taskRef || run.projectRoot || "AI 后台任务"}
                      </div>
                      <div className="truncate text-micro text-l4">
                        {agentLabel(run.agent)} · {run.status}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={stopping}
                      onClick={() => void stopRun(run)}
                      className="inline-flex h-6 shrink-0 items-center rounded-md px-2 text-micro text-l3 transition-colors hover:bg-hover hover:text-err-text disabled:opacity-45"
                    >
                      {stopping ? "停止中…" : "停止"}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
