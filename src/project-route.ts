/**
 * 统一项目目的地路由运行时派发器（T19a / R5，对应 docs/design-research-main-chat.md §03、§11 A42/A43、§12 与 Mesa-Next.md §02）：
 * - 调用 `planProjectDestination` 纯函数判定落地目标，再统一协调 `openProjectMain`、右栏模块展开与缺失目录/步骤提示；
 * - 注册收件箱项目跳转钩子，避免 `store.ts` 反向耦合 UI 启动模块。
 */

import { invoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "./hotkeys";
import { samePath } from "./path-utils";
import {
  planProjectDestination,
  type ProjectDestinationPlan,
  type ProjectDestinationRequest,
} from "./project-route-plan";
import { openProjectMain } from "./quick-chat-launch";
import { requestRightPaneModule } from "./right-pane";
import {
  registerInboxProjectNavigator,
  useAppStore,
  type InboxProjectNavRequest,
} from "./store";
import { toast } from "./toast";
import type { ProjectConfigReadDto, ProjectDto, WorkspaceDto } from "./types";
import { requestResearchPaneTab } from "./use-research-checklist";

export type { ProjectDestinationPlan, ProjectDestinationRequest };

/** 执行统一项目跳转；返回落地结果枚举以便调用方或验收测试断言。 */
export async function navigateToProjectDestination(
  req: ProjectDestinationRequest,
): Promise<ProjectDestinationPlan> {
  const rawRoot = (req.projectRoot ?? "").trim();
  let projects: ProjectDto[] = [];
  if (rawRoot) {
    try {
      const listed = await invoke<ProjectDto[] | null>("list_projects");
      projects = Array.isArray(listed) ? listed : [];
    } catch {
      projects = [];
    }
  }

  const matched = rawRoot
    ? (projects.find((p) => samePath(p.path, rawRoot, IS_WINDOWS)) ?? null)
    : null;

  let dirExists = false;
  if (matched) {
    dirExists = await invoke<unknown>("list_dir", {
      path: matched.path,
      showHidden: false,
    })
      .then(() => true)
      .catch(() => false);
  }

  let steps: { name: string; workspaceName?: string }[] = [];
  if (matched && dirExists && (req.focus === "step" || req.focus === "kickoff")) {
    const cfgRead = await invoke<ProjectConfigReadDto | null>("read_project_config", {
      path: matched.path,
    }).catch(() => null);
    steps = cfgRead?.config?.steps ?? [];
  }

  const plan = planProjectDestination({
    ...req,
    project: matched,
    dirExists,
    steps,
    isWindows: IS_WINDOWS,
  });

  const st = useAppStore.getState();

  if (plan.kind === "open_project_list") {
    if (plan.warning) {
      toast(plan.warning, "info");
    }
    st.setPage("workbench");
    return plan;
  }

  if (plan.kind === "missing_project") {
    toast(plan.message, "warning", {
      key: `missing-project:${plan.projectRoot}`,
      actions: [
        {
          label: "去重新定位",
          primary: true,
          onClick: () => {
            const s = useAppStore.getState();
            if (plan.reason === "dir_missing") {
              s.setProjectSettingsReq({ path: plan.projectRoot, tab: "manage", nonce: Date.now() });
            } else {
              s.setAddProjectOpenReq(Date.now());
            }
          },
        },
      ],
    });
    return plan;
  }

  if (plan.kind === "open_manage_page") {
    const token = Date.now();
    if (plan.focusKind === "goal" && plan.taskId) {
      st.setSelectProjectReq(plan.project.path);
      st.setProjectSurfaceReq(plan.surfaceTab);
      st.setTaskReviewReq({ projectRoot: plan.project.path, taskId: plan.taskId });
      st.setPage("workspaces");
      return plan;
    }
    const tab =
      plan.surfaceTab === "agents"
        ? "agents"
        : plan.surfaceTab === "schedules" || plan.focusKind === "schedule"
          ? "schedules"
          : "flow";
    st.setProjectSettingsReq({ path: plan.project.path, tab, nonce: token });
    return plan;
  }

  const token = Date.now();
  if (plan.resolvedStep) {
    st.setProjectFocusReq({
      projectRoot: plan.project.path,
      focus: "step",
      stepIndex: plan.resolvedStep.index,
      token,
    });
    if (plan.carryText) {
      st.setDiscussCarryReq({
        projectRoot: plan.project.path,
        stepName: plan.resolvedStep.name,
        text: plan.carryText,
        token,
      });
    }
    if (plan.triggerKickoff) {
      st.setStepStartReq({
        projectRoot: plan.project.path,
        stepName: plan.resolvedStep.name,
        token,
      });
    }
  }

  const opened = await openProjectMain(plan.project);
  if (opened) {
    if (plan.researchTab) {
      requestResearchPaneTab(plan.researchTab);
    }
    if (plan.rightPaneModule) {
      requestRightPaneModule(plan.rightPaneModule);
    }
    if (plan.previewFile) {
      useAppStore.getState().setPreviewReq(plan.previewFile);
    }
    if (plan.missingTargetNotice) {
      toast(plan.missingTargetNotice, "warning");
    }
  }
  return plan;
}

async function handleInboxProjectNavigation(req: InboxProjectNavRequest): Promise<void> {
  if (req.workspaceId) {
    const wsList = await invoke<WorkspaceDto[] | null>("list_workspaces").catch(() => null);
    const ws = Array.isArray(wsList) ? wsList.find((w) => w.id === req.workspaceId) : null;
    if (!ws) {
      toast("找不到对应的候选工作区（可能已归档或已移除）", "warning");
      return;
    }
    const st = useAppStore.getState();
    st.setWorkspaceReviewRequest({
      worktreePath: ws.worktreePath,
      runId: null,
      requestId: crypto.randomUUID(),
    });
    st.setPage("terminal");
    return;
  }
  await navigateToProjectDestination({
    projectRoot: req.projectRoot ?? null,
    focus: req.focus,
  });
}

registerInboxProjectNavigator((req) => {
  void handleInboxProjectNavigation(req);
});
