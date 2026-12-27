import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { flowPosition, type FlowPosition } from "../flow-resume";
import { IS_WINDOWS } from "../hotkeys";
import { pathKey, samePath } from "../path-utils";
import { safeListen } from "../safe-listen";
import { useAppStore } from "../store";
import type { AcceptanceLogEntryDto, ProjectConfigReadDto, ProjectDto, WorkspaceDto } from "../types";
import { resolveProjectEntryRoute } from "../workspace-flow";

/** 科研项目对话顶栏的整体进度「4 / 8」：点开右栏概览看整条流程。没有研究步骤时不出现。 */
export default function ResearchProgressButton({ cwd, active = false, onOpen }: {
  cwd: string | null;
  active?: boolean;
  onOpen: () => void;
}) {
  const projectsVersion = useAppStore((s) => s.projectsVersion);
  const humanTasksTick = useAppStore((s) => s.humanTasksTick);
  const projectKinds = useAppStore((s) => s.projectKinds);
  const [archivedTick, setArchivedTick] = useState(0);
  const [position, setPosition] = useState<FlowPosition | null>(null);

  useEffect(() => safeListen("ws-archived", () => setArchivedTick((n) => n + 1)), []);
  useEffect(() => {
    let alive = true;
    if (!cwd) {
      setPosition(null);
      return;
    }
    void (async () => {
      const projects = await invoke<ProjectDto[] | null>("list_projects").catch(() => null);
      const hit = (Array.isArray(projects) ? projects : []).find((p) => samePath(p.path, cwd, IS_WINDOWS));
      const research = hit && projectKinds[pathKey(hit.path, IS_WINDOWS)] !== "chat" && resolveProjectEntryRoute(hit).workKind === "research";
      const read = research
        ? await invoke<ProjectConfigReadDto | null>("read_project_config", { path: hit.path }).catch(() => null)
        : null;
      const steps = read?.config?.steps ?? [];
      if (!hit || steps.length === 0) {
        if (alive) setPosition(null);
        return;
      }
      const [workspaces, log] = await Promise.all([
        invoke<WorkspaceDto[] | null>("list_workspaces").catch(() => null),
        invoke<AcceptanceLogEntryDto[] | null>("read_acceptance_log", { path: hit.path }).catch(() => null),
      ]);
      if (!alive) return;
      setPosition(flowPosition({
        steps,
        settings: read?.config?.settings,
        workspaces: Array.isArray(workspaces) ? workspaces : [],
        acceptanceLog: Array.isArray(log) ? log : [],
        projectRoot: hit.path,
        isWindows: IS_WINDOWS,
      }));
    })();
    return () => {
      alive = false;
    };
  }, [cwd, projectsVersion, humanTasksTick, projectKinds, archivedTick]);

  if (!position) return null;
  const { saved, covered, total } = position;
  const passed = saved + covered;
  const now = position.active[0]?.step.name
    ? `正在做「${position.active[0].step.name}」`
    : position.next ? `接下来「${position.next.step.name}」` : passed === total ? "全部做完" : "没有在做的步骤";
  const label = `整体进度：${total} 步已保存 ${saved} 步${covered > 0 ? `、${covered} 步手上已有材料` : ""}，${now}`;
  const around = 2 * Math.PI * 5;
  return (
    <button
      type="button"
      data-research-progress={`${passed}/${total}`}
      onClick={onOpen}
      aria-pressed={active}
      aria-label={label}
      title={label}
      className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-micro tabular-nums transition-colors ${
        active ? "bg-seg-sel font-medium text-l1" : "text-l2 hover:bg-hover hover:text-l1"
      }`}
    >
      <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className="-rotate-90">
        <circle cx="7" cy="7" r="5" fill="none" strokeWidth="2" className="stroke-hairline" />
        <circle cx="7" cy="7" r="5" fill="none" strokeWidth="2" strokeLinecap="round" className="stroke-ok-text"
          strokeDasharray={`${(around * passed) / total} ${around}`} />
      </svg>
      <span className="ccode-fit-checklist">{passed} / {total}</span>
    </button>
  );
}
