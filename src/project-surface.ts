/** 项目页页签：旧项目群重壳退休后，所有项目统一为「工作面 / 文件 / 定时任务 / 成员」，
 *  主工作空间迁至运行页主对话 + 右栏唯一签字台；旧 localStorage 里的 "group" 自动平滑归一化到 "tasks"。 */
export type ProjectSurfaceTab =
  | "tasks"
  | "schedules"
  | "files"
  | "agents";

export const DEFAULT_PROJECT_SURFACE_TAB: ProjectSurfaceTab = "tasks";

export function projectTaskLabel(workMode?: string | null): string {
  if (workMode === "coding") return "编程";
  if (workMode === "office") return "目标";
  return "高级流程";
}

export const PROJECT_AGENTS_LABEL = "任务偏好";

export function defaultProjectSurfaceTab(
  _workMode?: string | null,
  _hasSteps?: boolean,
): ProjectSurfaceTab {
  return DEFAULT_PROJECT_SURFACE_TAB;
}

export function projectSurfaceTabsForMode(
  workMode?: string | null,
  _hasSteps?: boolean,
): ProjectSurfaceTab[] {
  const normalized = (workMode ?? "").trim().toLowerCase();
  if (normalized === "research") {
    // T19b：科研项目日常文件统一归入主对话右栏「文件」与宽屏预览，项目管理页仅保留「高级流程 / 定时任务 / 任务偏好」
    return ["tasks", "schedules", "agents"];
  }
  return ["tasks", "files", "schedules", "agents"];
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
