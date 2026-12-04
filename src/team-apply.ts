import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "./store";
import { toast } from "./toast";
import { teamChoiceOf } from "./project-kind";
import { buildBuiltinTeams, buildPackTeam, type ExpertTeamViewModel } from "./expert-teams";
import { addPackToProject } from "./pack-add";
import { importedScriptsNote } from "./task-packs";
import { confirmDialog } from "./components/ConfirmDialog";
import type { SubmissionMode } from "./pipeline-presets";
import type { ProjectConfigReadDto, ProjectDto, TaskPackDto } from "./types";

/** 要请研究流程团进去的项目：带上它已有几步流程（有就先确认替换） */
export type TeamTargetDto = ProjectDto & { stepCount: number };

export async function readTeamTarget(p: ProjectDto): Promise<TeamTargetDto> {
  const read = await invoke<ProjectConfigReadDto>("read_project_config", { path: p.path }).catch(
    () => null,
  );
  return { ...p, stepCount: read?.config.steps.length ?? 0 };
}

/** 能请的研究流程团：内置几套 + 我的团（新建项目弹框的「流程」下拉用；专家团页自己另管我的团的同步） */
export async function listResearchTeams(
  submissionMode: SubmissionMode = "initial",
  submissionRound = 1,
): Promise<ExpertTeamViewModel[]> {
  const packs = await invoke<TaskPackDto[]>("list_task_packs").catch(() => [] as TaskPackDto[]);
  return [...buildBuiltinTeams(submissionMode, submissionRound), ...packs.map(buildPackTeam)];
}

/**
 * 把一个研究流程团请进项目（专家团页「请进已有项目」、侧栏「请专家团进来…」、新建项目弹框选了研究流程团共用）：
 * 对话文件夹先改成科研再套流程；已有流程先确认替换；导入的团带脚本先给人看。返回 false 表示用户取消。
 */
export async function applyTeamToProject(
  team: ExpertTeamViewModel,
  p: TeamTargetDto,
  submissionMode: SubmissionMode,
  submissionRound: number,
  opts: { quiet?: boolean } = {},
): Promise<boolean> {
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
