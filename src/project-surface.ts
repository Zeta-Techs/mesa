/** 项目页页签。「对话」2026-10-23 撤掉（侧栏挂对话第一期）：项目的对话挂在侧栏项目树下面，
 *  项目页只管课题本身；2026-12-02 P1a：有流程步骤的科研项目固定为「项目群 / 文件 / 定时任务 / 成员」。
 *  2026-12-03 三种团同名同序（design-team-project-shell.md §4.3）：所有团项目都是「工作面 / 文件 / 定时任务 / 成员」，
 *  第一个页签名同侧栏入口行（项目群 / 编程 / 目标，见 project-kind.ts PROJECT_ENTRY），「Agent 分工」统一叫「成员」；
 *  页签 id 不变，记住的页签照常打开。 */
export type ProjectSurfaceTab =
  | "group"
  | "tasks"
  | "schedules"
  | "files"
  | "agents";

export const DEFAULT_PROJECT_SURFACE_TAB: ProjectSurfaceTab = "tasks";

/** 「tasks」页签的名字 = 侧栏入口行：编程团「编程」，办公团与记过目标的无流程科研「目标」 */
export function projectTaskLabel(workMode: string | null | undefined): string {
  return workMode === "coding" ? "编程" : "目标";
}

export function hasProjectGroupTab(
  workMode: string | null | undefined,
  hasSteps?: boolean,
): boolean {
  return Boolean(hasSteps) && (workMode ?? "research") === "research";
}

export const PROJECT_AGENTS_LABEL = "成员";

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
