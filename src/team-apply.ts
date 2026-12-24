import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "./store";
import { toast } from "./toast";
import { teamChoiceOf } from "./project-kind";
import {
  buildBuiltinTeams,
  buildPackTeam,
  buildRoleTeams,
  type ExpertTeamViewModel,
} from "./expert-teams";
import {
  buildFlowTemplateComparison,
  buildSelectableTeamRoleSeats,
  executeSaveRolesToProject,
  type FlowTemplateComparison,
} from "./expert-team-actions";
import type { ExpertDto } from "./experts";
import { openProjectMain } from "./quick-chat-launch";
import { mergePackAndLegacyDeskPresets } from "./space-layout";
import { addPackToProject } from "./pack-add";
import { saveOnboarding } from "./research-onboarding";
import { importedScriptsNote } from "./task-packs";
import { confirmDialog } from "./components/ConfirmDialog";
import type { SubmissionMode } from "./pipeline-presets";
import type { ProjectDto, TaskPackDto } from "./types";

/** 要请专家团进去的项目：带上它已有几步流程（有就先确认替换） */
export type TeamTargetDto = ProjectDto & { stepCount: number };

/** 能请的全部专家团：科研流程团 + 项目岗位团 + 我的团（新建项目弹框使用） */
export async function listSelectableTeams(
  submissionMode: SubmissionMode = "initial",
  submissionRound = 1,
): Promise<ExpertTeamViewModel[]> {
  const packs = await invoke<TaskPackDto[]>("list_task_packs").catch(() => [] as TaskPackDto[]);
  return [
    ...buildBuiltinTeams(submissionMode, submissionRound),
    ...buildRoleTeams(),
    ...packs.map(buildPackTeam),
  ];
}

export async function openPackDesk(pack: TaskPackDto, project?: ProjectDto | string): Promise<void> {
  const [preset] = mergePackAndLegacyDeskPresets([pack]);
  if (!preset) throw new Error("协作桌至少需要两栏");
  if (project && !(await openProjectMain(project))) return;
  const st = useAppStore.getState();
  const cwd = typeof project === "string" ? project : project?.path ?? "~";
  st.setDeskPresetReq({ preset, cwd });
  st.setPage("terminal");
}

/**
 * 把一个科研流程团或岗位并行项目专家团请进项目（专家团页、侧栏「请专家团进来…」、新建项目弹框共用）：
 * - 岗位并行团（source = "role"）：按需切换 coding/office（研发团确保初始化 git），把岗位 Bot 写入 .ccode/experts/（不覆盖已有同名自定义修改）；
 * - 科研流程团（builtin / pack）：普通项目先切为科研再套流程；已有流程先确认替换。
 * 返回 false 表示用户取消。
 */
export async function applyTeamToProject(
  team: ExpertTeamViewModel,
  p: TeamTargetDto,
  submissionMode: SubmissionMode,
  submissionRound: number,
  opts: { quiet?: boolean } = {},
): Promise<boolean> {
  if (!p?.path?.trim()) return false;
  if (team.deskPaneCount && team.pack) {
    await openPackDesk(team.pack, p);
    return true;
  }
  if (team.source === "role") {
    const targetMode = team.workMode === "coding" ? "coding" : "office";
    if (targetMode === "coding") {
      const isRepo = await invoke<boolean>("git_is_repo", { path: p.path }).catch(() => false);
      if (!isRepo) {
        const ok = await confirmDialog(
          `把「${p.name}」初始化为 Git 仓库？\n\n「软件研发」模板要靠 Git 给每位开发和测试专家各开一个独立分支。`,
          { confirmText: "初始化 git 并请入" },
        );
        if (!ok) return false;
        await invoke("ensure_git_repo", { path: p.path, workMode: "coding" });
      }
    }
    if (teamChoiceOf(p.workMode) !== targetMode) {
      await invoke("set_work_mode", { projectRoot: p.path, mode: targetMode });
    }
    const existing = await invoke<ExpertDto[]>("experts_list", {
      projectRoot: p.path,
    }).catch(() => [] as ExpertDto[]);
    const seatKeys = buildSelectableTeamRoleSeats(team).map((s) => s.seatKey);
    const saveRes = await executeSaveRolesToProject({
      team,
      projects: [p],
      targetProjectPath: p.path,
      selectedSeatKeys: seatKeys,
      existingExperts: existing,
      saveOne: async (draft) => {
        await invoke("experts_save", {
          projectRoot: p.path,
          draft,
          replace: false,
        });
      },
    });
    useAppStore.getState().bumpProjectsVersion();
    if (!opts.quiet) {
      if (saveRes.failedSeatKeys.length > 0) {
        toast(
          `「${team.name}」已请入 ${saveRes.savedCount} 位，另有 ${saveRes.failedSeatKeys.length} 位未完成（可在任务偏好页或岗位保存弹层仅重试未完成项）`,
          "warning",
        );
      } else {
        toast(`已把「${team.name}」请进「${p.name}」`, "success");
      }
    }
    return saveRes.failedSeatKeys.length === 0;
  }

  if (
    p.stepCount > 0 &&
    !(await confirmDialog(
      `「${p.name}」已有 ${p.stepCount} 步研究流程。换成「${team.name}」会替换步骤表，但课题主题、资料登记与已有工作区文件都原样保留。继续？`,
      { danger: true, confirmText: "替换流程" },
    ))
  ) {
    return false;
  }
  const scriptsNote = team.source === "pack" && team.pack ? importedScriptsNote(team.pack) : null;
  if (scriptsNote && !(await confirmDialog(scriptsNote, { confirmText: "看过了，继续" }))) {
    return false;
  }
  const comparison = buildFlowTemplateComparison({
    team,
    projects: [p],
    targetProject: p,
    currentConfig: null,
  });
  return executeConfirmedFlowTemplateChange({
    team,
    targetProject: p,
    comparison,
    submissionMode,
    submissionRound,
    scriptsReviewed: Boolean(scriptsNote),
    quiet: opts.quiet,
  });
}

/**
 * 经独立模板比较弹层确认后执行研究流程变更（R22 · V22B）：
 * - 不支持、空项目或导入脚本未勾选复核时一律返回 false，零新任务、零隐式 set_work_mode、零成员堆积。
 */
export async function executeConfirmedFlowTemplateChange(input: {
  team: ExpertTeamViewModel;
  targetProject: (Pick<ProjectDto, "path" | "name" | "workMode"> & { id?: string | null }) | null;
  comparison: FlowTemplateComparison;
  submissionMode: SubmissionMode;
  submissionRound: number;
  scriptsReviewed: boolean;
  quiet?: boolean;
}): Promise<boolean> {
  if (!input.comparison.supported || !input.targetProject?.path?.trim()) {
    return false;
  }
  if (input.comparison.scriptsReviewNotice && !input.scriptsReviewed) {
    return false;
  }
  const p = input.targetProject;
  if (teamChoiceOf(p.workMode) === "chat") {
    await invoke("set_work_mode", { projectRoot: p.path, mode: "research" });
  }
  if (input.team.source === "pack" && input.team.pack) {
    await addPackToProject({
      projectPath: p.path,
      pack: input.team.pack,
      values: Object.fromEntries(input.team.pack.params.map((x) => [x.key, x.value])),
      withTrigger: false,
      scriptsReviewed: input.scriptsReviewed,
    });
  } else {
    await invoke("apply_pipeline_template", {
      projectRoot: p.path,
      steps: input.team.steps,
      projectSettings: input.team.projectSettings,
      strategy: "replace",
      topic: null,
      submissionMode:
        input.team.builtin?.id === "submission-rebuttal" ? input.submissionMode : null,
      submissionRound:
        input.team.builtin?.id === "submission-rebuttal" ? input.submissionRound : null,
    });
  }
  // 进主对话后接着填设定或讨论第一步，不让人对着空输入框找下一步；已有进展的项目由 restoreOnboarding 跳过
  const first = input.team.source === "pack" ? input.team.pack?.steps[0] : input.team.steps[0];
  saveOnboarding(p, first, input.team.name, input.team.builtin ? "settings" : "discussion");
  useAppStore.getState().bumpProjectsVersion();
  if (!input.quiet) {
    toast(`已将「${p.name}」的研究流程更新为「${input.team.name}」`, "success");
  }
  return true;
}
