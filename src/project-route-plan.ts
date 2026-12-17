/**
 * 统一项目目的地路由纯函数规划器（T19a / R5，与 DOM / Tauri / Store 解耦，供 node --test 直接单测）：
 * - 科研项目（`workMode === "research"`）与普通对话目录的日常跳转全部收敛到主对话（`open_main_chat`）+ 对应右栏模块；
 * - 编程项目（`workMode === "coding"`）与日常目标项目（`workMode === "office"`）保留独立工作面与定时/目标入口；
 * - 显式项目管理（`focus === "manage"` / `"agents"`）打开项目管理与高级流程/任务级偏好页；
 * - 历史项目未登记或目录已被移动/删除/离线时返回 `missing_project` 并说明原因，绝不静默新建同名空白项目。
 */

import type { ProjectSurfaceTab } from "./project-surface.ts";
import type { RightPaneModule } from "./right-pane.ts";
import type { ProjectDto } from "./types.ts";
import { resolveProjectEntryRoute } from "./workspace-flow.ts";

export type ProjectDestinationFocus =
  | "main"
  | "overview"
  | "checklist"
  | "signoff"
  | "step"
  | "kickoff"
  | "files"
  | "schedules"
  | "agents"
  | "goal"
  | "manage";

export interface ProjectDestinationRequest {
  projectRoot?: string | null;
  focus?: ProjectDestinationFocus;
  stepName?: string | null;
  stepIndex?: number | null;
  filePath?: string | null;
  fileLine?: number | null;
  carryText?: string | null;
  taskId?: string | null;
  surfaceTab?: ProjectSurfaceTab;
}

export interface PlanProjectDestinationInput extends ProjectDestinationRequest {
  project: ProjectDto | null;
  dirExists: boolean;
  steps?: readonly { name: string; workspaceName?: string }[];
  isWindows?: boolean;
}

export type ProjectDestinationPlan =
  | {
      kind: "open_project_list";
      warning: string | null;
    }
  | {
      kind: "missing_project";
      reason: "unregistered" | "dir_missing";
      projectRoot: string;
      message: string;
    }
  | {
      kind: "open_manage_page";
      project: ProjectDto;
      surfaceTab: ProjectSurfaceTab;
      focusKind: "schedule" | "lit" | "step" | "goal" | null;
      stepIndex: number | null;
      taskId: string | null;
    }
  | {
      kind: "open_main_chat";
      project: ProjectDto;
      rightPaneModule: RightPaneModule | null;
      researchTab: "tasks" | "signoff" | null;
      resolvedStep: { index: number; name: string } | null;
      triggerKickoff: boolean;
      carryText: string | null;
      previewFile: { path: string; name: string; root: string; line?: number } | null;
      missingTargetNotice: string | null;
    };

function basenameOfPath(rawPath: string): string {
  const clean = rawPath.replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || rawPath;
}

/** 纯函数规划项目跳转归宿，供单测确定性校验各模式、旧深链与缺失目录/步骤保护。 */
export function planProjectDestination(input: PlanProjectDestinationInput): ProjectDestinationPlan {
  const rawRoot = (input.projectRoot ?? "").trim();
  const focus: ProjectDestinationFocus = input.focus ?? "main";

  if (!rawRoot) {
    return {
      kind: "open_project_list",
      warning: focus === "manage" ? null : "未找到对应的项目路径，已打开项目管理列表供你选择。",
    };
  }

  if (!input.project) {
    return {
      kind: "missing_project",
      reason: "unregistered",
      projectRoot: rawRoot,
      message: `找不到历史项目「${basenameOfPath(rawRoot)}」（可能已从列表中移除），未自动新建同名项目；请在项目管理中添加已有文件夹重新关联。`,
    };
  }

  if (!input.dirExists) {
    return {
      kind: "missing_project",
      reason: "dir_missing",
      projectRoot: input.project.path,
      message: `找不到项目目录「${input.project.path}」（文件夹可能已被移动、重命名或磁盘未挂载），未自动新建同名项目；请前往项目管理重新定位。`,
    };
  }

  const project = input.project;
  const rawMode = (project.workMode ?? "").trim().toLowerCase();
  const workKind = resolveProjectEntryRoute(project).workKind;
  const isChatMode = rawMode === "chat";
  const isResearchLike = workKind === "research" || isChatMode;

  if (focus === "manage" || focus === "agents") {
    return {
      kind: "open_manage_page",
      project,
      surfaceTab: focus === "agents" ? "agents" : (input.surfaceTab ?? "tasks"),
      focusKind: null,
      stepIndex: null,
      taskId: null,
    };
  }

  if (focus === "goal" && !isResearchLike) {
    return {
      kind: "open_manage_page",
      project,
      surfaceTab: "tasks",
      focusKind: "goal",
      stepIndex: null,
      taskId: input.taskId?.trim() || null,
    };
  }

  if (focus === "schedules" && !isResearchLike) {
    return {
      kind: "open_manage_page",
      project,
      surfaceTab: "schedules",
      focusKind: "schedule",
      stepIndex: null,
      taskId: null,
    };
  }

  const steps = input.steps ?? [];
  let resolvedStep: { index: number; name: string } | null = null;
  let missingTargetNotice: string | null = null;

  if (focus === "step" || focus === "kickoff") {
    const wantedName = (input.stepName ?? "").trim();
    const wantedIdx =
      typeof input.stepIndex === "number" && Number.isFinite(input.stepIndex) && input.stepIndex >= 0
        ? Math.floor(input.stepIndex)
        : -1;

    if (wantedName) {
      const idxByName = steps.findIndex((s) => s.name === wantedName || s.workspaceName === wantedName);
      if (idxByName >= 0) {
        resolvedStep = { index: idxByName, name: steps[idxByName]!.name };
      }
    }
    if (!resolvedStep && wantedIdx >= 0 && wantedIdx < steps.length) {
      resolvedStep = { index: wantedIdx, name: steps[wantedIdx]!.name };
    }

    if (!resolvedStep && (wantedName || wantedIdx >= 0)) {
      const targetDesc = wantedName ? `步骤「${wantedName}」` : `第 ${wantedIdx + 1} 步`;
      missingTargetNotice = `项目「${project.name}」中已找不到${targetDesc}（可能已在流程中调整或删除），已为你打开主对话与项目概览。`;
      return {
        kind: "open_main_chat",
        project,
        rightPaneModule: "overview",
        researchTab: null,
        resolvedStep: null,
        triggerKickoff: false,
        carryText: null,
        previewFile: null,
        missingTargetNotice,
      };
    }
  }

  if (focus === "files") {
    const filePath = (input.filePath ?? "").trim();
    return {
      kind: "open_main_chat",
      project,
      rightPaneModule: "files",
      researchTab: null,
      resolvedStep: null,
      triggerKickoff: false,
      carryText: null,
      previewFile: filePath
        ? {
            path: filePath,
            name: basenameOfPath(filePath),
            root: project.path,
            line: typeof input.fileLine === "number" && input.fileLine > 0 ? input.fileLine : undefined,
          }
        : null,
      missingTargetNotice: null,
    };
  }

  let rightPaneModule: RightPaneModule | null = null;
  let researchTab: "tasks" | "signoff" | null = null;

  switch (focus) {
    case "overview":
    case "schedules":
    case "goal":
      rightPaneModule = "overview";
      break;
    case "checklist":
      rightPaneModule = "research";
      researchTab = "tasks";
      break;
    case "signoff":
      rightPaneModule = "research";
      researchTab = "signoff";
      break;
    case "step":
    case "kickoff":
      rightPaneModule = "research";
      researchTab = "tasks";
      break;
    case "main":
    default:
      rightPaneModule = null;
      break;
  }

  return {
    kind: "open_main_chat",
    project,
    rightPaneModule,
    researchTab,
    resolvedStep,
    triggerKickoff: focus === "kickoff" && Boolean(resolvedStep),
    carryText: input.carryText?.trim() ? input.carryText : null,
    previewFile: null,
    missingTargetNotice,
  };
}
