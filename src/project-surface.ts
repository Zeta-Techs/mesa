/** 项目页页签。「对话」2026-10-23 撤掉（侧栏挂对话第一期）：项目的对话挂在侧栏项目树下面，
 *  项目页只管课题本身；2026-12-02 P1a：有流程步骤的科研项目固定为「项目群 / 文件 / 定时任务 / 成员」，
 *  撤除旧「科研任务」页签（点步骤或负责人直达私聊 + 工位右栏）；无流程科研 / 编程 / 工作项目保持原顺序与默认「任务」页签。 */
export type ProjectSurfaceTab =
  | "group"
  | "tasks"
  | "schedules"
  | "files"
  | "agents";

export const DEFAULT_PROJECT_SURFACE_TAB: ProjectSurfaceTab = "tasks";

export function projectTaskLabel(workMode: string | null | undefined): string {
  if (workMode === "coding") return "编程任务";
  if (workMode === "office") return "工作任务";
  return "科研任务";
}

export function hasProjectGroupTab(
  workMode: string | null | undefined,
  hasSteps?: boolean,
): boolean {
  return Boolean(hasSteps) && (workMode ?? "research") === "research";
}

export function projectAgentsLabel(
  workMode: string | null | undefined,
  hasSteps?: boolean,
): string {
  return hasProjectGroupTab(workMode, hasSteps) ? "成员" : "Agent 分工";
}

export function defaultProjectSurfaceTab(
  workMode?: string | null,
  hasSteps?: boolean,
): ProjectSurfaceTab {
  return hasProjectGroupTab(workMode, hasSteps) ? "group" : DEFAULT_PROJECT_SURFACE_TAB;
}

export function projectSurfaceTabsForMode(
  workMode: string | null | undefined,
  hasSteps?: boolean,
): ProjectSurfaceTab[] {
  if (hasProjectGroupTab(workMode, hasSteps)) {
    return ["group", "files", "schedules", "agents"];
  }
  return ["tasks", "schedules", "files", "agents"];
}

export function normalizeProjectSurfaceTab(
  value: string | null | undefined,
  workMode?: string | null,
  hasSteps?: boolean,
): ProjectSurfaceTab {
  const tabs = projectSurfaceTabsForMode(workMode, hasSteps);
  if (value && tabs.includes(value as ProjectSurfaceTab)) {
    return value as ProjectSurfaceTab;
  }
  return defaultProjectSurfaceTab(workMode, hasSteps);
}

export function projectSurfaceStorageKey(projectPath: string): string {
  return `ccode.projectSurface.${projectPath}`;
}

export function readProjectSurfaceTab(
  projectPath: string,
  storage?: Pick<Storage, "getItem">,
  workMode?: string | null,
  hasSteps?: boolean,
): ProjectSurfaceTab {
  try {
    return normalizeProjectSurfaceTab(
      (storage ?? window.localStorage).getItem(projectSurfaceStorageKey(projectPath)),
      workMode,
      hasSteps,
    );
  } catch {
    return defaultProjectSurfaceTab(workMode, hasSteps);
  }
}
