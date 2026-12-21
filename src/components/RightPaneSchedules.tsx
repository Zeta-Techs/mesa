import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Clock3, RefreshCw } from "lucide-react";
import { IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import { safeListen } from "../safe-listen";
import { nextRunLabel, parseLocalSlot, schedulesForProject } from "../schedule-tasks";
import { useAppStore } from "../store";
import type { ProjectDto, ScheduleDto } from "../types";
import { quietActionClass } from "./PageFrame";
import ProjectSchedulesView from "./ProjectSchedulesView";

const scheduleRefreshListeners = new Set<() => void>();

/** 通知右栏与概览浮层重新拉取定时任务摘要。 */
export function notifyProjectSchedulesChanged(): void {
  for (const fn of scheduleRefreshListeners) fn();
}

/** 从项目已开启的定时任务里选出最近一次计划运行的简短文案（如「下次 今天 09:00」）。 */
export function pickNextProjectScheduleLabel(
  schedules: readonly ScheduleDto[],
  now: Date = new Date(),
): string | null {
  let best: { ts: number; sched: ScheduleDto } | null = null;
  for (const s of schedules) {
    if (!s.enabled || !s.nextRunAt) continue;
    const d = parseLocalSlot(s.nextRunAt);
    if (!d) continue;
    const ts = d.getTime();
    if (!best || ts < best.ts) {
      best = { ts, sched: s };
    }
  }
  return best ? nextRunLabel(best.sched, now) : null;
}

export interface ProjectSchedulesSummary {
  schedules: ScheduleDto[];
  totalCount: number;
  activeCount: number;
  nextLabel: string | null;
}

/** 订阅当前项目的定时任务列表与轻量摘要，供主对话概览浮层与右栏菜单共用。 */
export function useProjectSchedulesSummary(
  projectRoot: string | null,
): ProjectSchedulesSummary {
  const projectsVersion = useAppStore((s) => s.projectsVersion);
  const [schedules, setSchedules] = useState<ScheduleDto[]>([]);

  const reload = useCallback(() => {
    if (!projectRoot) {
      setSchedules([]);
      return;
    }
    let stale = false;
    void invoke<ScheduleDto[] | null>("list_schedules")
      .then((list) => {
        if (stale) return;
        const arr = Array.isArray(list) ? list : [];
        setSchedules(schedulesForProject(arr, projectRoot, IS_WINDOWS));
      })
      .catch(() => {
        if (!stale) setSchedules([]);
      });
    return () => {
      stale = true;
    };
  }, [projectRoot]);

  useEffect(() => {
    const cancel = reload();
    return () => {
      cancel?.();
    };
  }, [reload, projectsVersion]);

  useEffect(() => {
    if (!projectRoot) return;
    const onManual = () => {
      void reload();
    };
    scheduleRefreshListeners.add(onManual);
    const unsub = safeListen<{ projectRoot?: string }>("scheduler-run-done", (e) => {
      if (!e.payload?.projectRoot || samePath(e.payload.projectRoot, projectRoot, IS_WINDOWS)) {
        void reload();
      }
    });
    return () => {
      scheduleRefreshListeners.delete(onManual);
      unsub();
    };
  }, [projectRoot, reload]);

  return useMemo(() => {
    const activeCount = schedules.filter((s) => s.enabled).length;
    return {
      schedules,
      totalCount: schedules.length,
      activeCount,
      nextLabel: pickNextProjectScheduleLabel(schedules),
    };
  }, [schedules]);
}

/** 右栏「定时任务」完整详情面板：直接在对话侧边启停、运行、新建与管理项目定时任务及文献雷达。 */
export default function RightPaneSchedules({
  projectRoot,
  active,
}: {
  projectRoot: string | null;
  active: boolean;
}) {
  const projectsVersion = useAppStore((s) => s.projectsVersion);
  const [project, setProject] = useState<ProjectDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const loadProject = useCallback(async () => {
    if (!projectRoot) {
      setProject(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const list = await invoke<ProjectDto[] | null>("list_projects");
      const matched = Array.isArray(list)
        ? (list.find((p) => samePath(p.path, projectRoot, IS_WINDOWS)) ?? null)
        : null;
      setProject(matched);
    } catch (reason) {
      setProject(null);
      setError(String(reason));
    } finally {
      setLoading(false);
    }
  }, [projectRoot]);

  useEffect(() => {
    if (!active) return;
    void loadProject();
  }, [active, loadProject, projectsVersion]);

  if (!projectRoot) {
    return (
      <div
        data-testid="right-pane-schedules"
        className="flex min-h-0 flex-1 flex-col items-center justify-center bg-canvas px-6 text-center text-xs text-l3"
      >
        <Clock3 size={20} strokeWidth={1.6} className="mb-2 text-l4" aria-hidden="true" />
        <p>打开任一项目后，可在此查看与管理该项目的定时任务。</p>
      </div>
    );
  }

  return (
    <div
      data-testid="right-pane-schedules"
      className="flex min-h-0 flex-1 flex-col bg-canvas text-xs"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <Clock3 size={14} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
          <span className="truncate font-medium text-l1">
            {project ? `${project.name} · 定时任务` : "定时任务"}
          </span>
        </div>
        <button
          type="button"
          onClick={() => {
            setRefreshTick((n) => n + 1);
            notifyProjectSchedulesChanged();
            void loadProject();
          }}
          title="刷新定时任务"
          aria-label="刷新定时任务"
          className={quietActionClass}
        >
          <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto p-3.5">
        {error && (
          <div className="mb-3 rounded-md bg-err-bg/35 px-2.5 py-1.5 text-err-text">{error}</div>
        )}
        {loading && !project ? (
          <p className="py-6 text-center text-l4">正在读取项目定时任务…</p>
        ) : !project ? (
          <div className="py-6 text-center text-l3">
            当前目录尚未登记为项目，请在侧栏添加项目后再配置定时任务。
          </div>
        ) : (
          <ProjectSchedulesView
            key={`${project.id}-${refreshTick}`}
            project={project}
            chatOnly={(project.workMode ?? "").trim().toLowerCase() === "chat"}
            onError={(msg) => setError(msg)}
            onSchedulesChanged={notifyProjectSchedulesChanged}
          />
        )}
      </div>
    </div>
  );
}
