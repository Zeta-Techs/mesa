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
import { openProjectMain } from "./quick-chat-launch";
import { mergePackAndLegacyDeskPresets } from "./space-layout";
import { addPackToProject } from "./pack-add";
import { importedScriptsNote } from "./task-packs";
import { confirmDialog } from "./components/ConfirmDialog";
import type { SubmissionMode } from "./pipeline-presets";
import type { ProjectConfigReadDto, ProjectDto, TaskPackDto } from "./types";

/** 要请专家团进去的项目：带上它已有几步流程（有就先确认替换） */
export type TeamTargetDto = ProjectDto & { stepCount: number };

export async function readTeamTarget(p: ProjectDto): Promise<TeamTargetDto> {
  const read = await invoke<ProjectConfigReadDto>("read_project_config", { path: p.path }).catch(
    () => null,
  );
  return { ...p, stepCount: read?.config.steps.length ?? 0 };
}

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
          `把「${p.name}」初始化为 Git 仓库？\n\n软件研发专家团要靠 Git 为每位开发/测试专家拉出独立分支并行工作。`,
          { confirmText: "初始化 git 并请入" },
        );
        if (!ok) return false;
        await invoke("ensure_git_repo", { path: p.path, workMode: "coding" });
      }
    }
    if (teamChoiceOf(p.workMode) !== targetMode) {
      await invoke("set_work_mode", { projectRoot: p.path, mode: targetMode });
    }
    const existing = await invoke<{ id: string }[]>("experts_list", {
      projectRoot: p.path,
    }).catch(() => [] as { id: string }[]);
    const existingIds = new Set(existing.map((e) => e.id));
    for (const exp of team.roleExperts ?? []) {
      if (existingIds.has(exp.id)) continue;
      try {
        await invoke("experts_save", {
          projectRoot: p.path,
          draft: exp,
          replace: false,
        });
      } catch (reason) {
        // 达到每项目 6 位上限或单条冲突时不阻断已成功落盘的成员
        if (String(reason).includes("上限")) break;
      }
    }
    useAppStore.getState().bumpProjectsVersion();
    if (!opts.quiet) toast(`已把「${team.name}」请进「${p.name}」`, "success");
    return true;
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
  if (teamChoiceOf(p.workMode) === "chat") {
    await invoke("set_work_mode", { projectRoot: p.path, mode: "research" });
  }
  if (team.source === "pack" && team.pack) {
    await addPackToProject({
      projectPath: p.path,
      pack: team.pack,
      values: Object.fromEntries(team.pack.params.map((x) => [x.key, x.value])),
      withTrigger: false,
      scriptsReviewed: Boolean(scriptsNote),
    });
  } else {
    await invoke("apply_pipeline_template", {
      projectRoot: p.path,
      steps: team.steps,
      projectSettings: team.projectSettings,
      strategy: "replace",
      topic: null,
      submissionMode: team.builtin?.id === "submission-rebuttal" ? submissionMode : null,
      submissionRound: team.builtin?.id === "submission-rebuttal" ? submissionRound : null,
    });
  }
  useAppStore.getState().bumpProjectsVersion();
  if (!opts.quiet) toast(`已把「${team.name}」请进「${p.name}」`, "success");
  return true;
}
