import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { RefreshCw } from "lucide-react";
import { AGENTS, type PortInfoDto, type RunDto } from "../types";
import { sortPreviewPorts, previewUrlForPort } from "../right-pane";
import { confirmDialog } from "./ConfirmDialog";
import { InlineNotice } from "./PageFrame";

type TaskFilter = "all" | "runs" | "ports";

/**
 * 后台任务与本地端口面板（按需从 `+` 菜单或概览打开，不再藏死在设置诊断区和项目页）：
 * - 上段：当前项目监听端口（一键进「本地预览」或停止进程）；
 * - 下段：无头后台 Run（定时雷达、项目助手、后台任务，可一键停止）。
 */
export default function RightPaneTasks({
  runs,
  ports,
  loading,
  error,
  onRefresh,
  onOpenPreviewUrl,
}: {
  runs: readonly RunDto[];
  ports: readonly PortInfoDto[];
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onOpenPreviewUrl: (url: string) => void;
}) {
  const [filter, setFilter] = useState<TaskFilter>("all");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);

  const sortedPorts = sortPreviewPorts(ports);
  const showPorts = filter === "all" || filter === "ports";
  const showRuns = filter === "all" || filter === "runs";
  const visiblePorts = showPorts ? sortedPorts : [];
  const visibleRuns = showRuns ? runs : [];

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

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-canvas">
      {/* 单一 34px 筛选顶条 */}
      <div className="flex h-8.5 shrink-0 items-center gap-2 border-b border-hairline bg-rail2 px-2.5">
        <div className="flex items-center rounded-md bg-inset p-0.5 text-micro" role="tablist">
          {(
            [
              ["all", `全部${runs.length + sortedPorts.length > 0 ? ` (${runs.length + sortedPorts.length})` : ""}`],
              ["runs", `后台运行${runs.length > 0 ? ` (${runs.length})` : ""}`],
              ["ports", `本地端口${sortedPorts.length > 0 ? ` (${sortedPorts.length})` : ""}`],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={filter === id}
              onClick={() => setFilter(id)}
              className={`h-5.5 rounded-sm px-2 transition-colors ${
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
          className="ml-auto flex size-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-40"
        >
          <RefreshCw size={12.5} strokeWidth={1.8} className={loading ? "animate-spin" : undefined} aria-hidden="true" />
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto px-3 py-3">
        {(error || actionErr) && <InlineNotice tone="err">{actionErr ?? error}</InlineNotice>}

        {visiblePorts.length === 0 && visibleRuns.length === 0 && !error && (
          <div className="m-auto max-w-[16rem] py-8 text-center">
            <p className="text-xs text-l3">当前没有运行中的后台任务或本地端口</p>
            <p className="mt-1 text-micro text-l4">悬停顶部「后台任务」标签点 × 即可随时关掉</p>
          </div>
        )}

        {visiblePorts.length > 0 && (
          <div>
            <div className="mb-1.5 flex items-center justify-between px-1 text-micro text-l4">
              <span>本地监听端口</span>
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
              <span>无头后台运行</span>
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
                    <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-mesa-amber" aria-hidden="true" />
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
