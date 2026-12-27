import { invoke } from "@tauri-apps/api/core";
import { samePath } from "./path-utils";
import type { ReviewEntryInventory, ReviewEntryTask, ReviewStage } from "./review-entry-routing";
import type { AcceptanceLogEntryDto, ProjectConfigDto, ProjectConfigReadDto, RunDto, TaskDto, WorkspaceDto } from "./types";

const STAGES_BY_WORKSPACE = new Map<string, ReviewStage>([
  ["lit-search", "screening"],
  ["lit-notes", "reading"],
  ["outline", "outline"],
  ["draft", "draft"],
  ["polish", "final"],
  ["final", "final"],
]);

const STAGE_ARTIFACTS = [
  "TASK.md", "outline.md", "references.bib",
  "papers/included.json", "papers/included.md", "papers/screening.md",
  "notes/index.json", "notes/skim.md", "notes/angles.md", "notes/handoff.md", "notes/extraction.md",
  "manuscript/outline.md", "manuscript/draft.md", "manuscript/review-final.md", "manuscript/paper-final.md", "manuscript/thesis-final.md",
];

interface DirectoryRow {
  path: string;
  name: string;
  isDir: boolean;
}

export async function readReviewEntryProject(
  root: string,
  isWindows: boolean,
  readConfig?: ProjectConfigDto,
): Promise<ReviewEntryInventory & {
  otherTasks: ReviewEntryTask[];
  /** 开过工的步骤工作区（在做或已保存） */
  startedWorkspaces: string[];
  projectWorkspaces: WorkspaceDto[];
}> {
  const list = async (path: string) => {
    const entries = await invoke<DirectoryRow[]>("list_dir", { path, root, showHidden: false });
    return Array.isArray(entries) ? entries : [];
  };
  const [top, tasks, runs, workspaces, config, exactArtifacts, acceptances] = await Promise.all([
    list(root),
    invoke<TaskDto[]>("task_list", { projectRoot: root }),
    invoke<RunDto[]>("run_list", { projectRoot: root }),
    invoke<WorkspaceDto[]>("list_workspaces"),
    readConfig ?? invoke<ProjectConfigReadDto>("read_project_config", { path: root }).then((read) => read.config),
    invoke<{ path: string }[]>("existing_files", { cwd: root, paths: STAGE_ARTIFACTS }),
    invoke<AcceptanceLogEntryDto[]>("read_acceptance_log", { path: root }),
  ]);
  const subdirs = top.filter((row) => row.isDir && ["notes", "papers", "manuscript"].includes(row.name.toLowerCase()));
  const ccode = top.find((row) => row.isDir && row.name === ".ccode");
  const drafts = ccode
    ? (await list(ccode.path)).find((row) => row.isDir && row.name === "drafts")
    : undefined;
  const chapters = await Promise.all([
    ...subdirs.map(async (dir) => (await list(dir.path)).filter((row) => !row.isDir)
      .map((row) => `${dir.name}/${row.name}`)),
    drafts
      ? list(drafts.path).then((rows) => rows.filter((row) => !row.isDir).map((row) => `.ccode/drafts/${row.name}`))
      : [],
  ]);
  const files = [...new Set([
    ...top.filter((row) => !row.isDir).map((row) => row.name),
    ...chapters.flat(),
    ...(Array.isArray(exactArtifacts) ? exactArtifacts.map((file) => file.path) : []),
  ])]
    .sort((a, b) => a.localeCompare(b, "zh-Hans-CN"));
  const projectRuns = Array.isArray(runs) ? runs : [];
  const activeRuns = new Set(projectRuns.filter((run) => ["created", "starting", "running"].includes(run.status))
    .map((run) => run.taskId));
  const projectTasks = Array.isArray(tasks) ? tasks : [];
  const activeTasks: ReviewEntryTask[] = [];
  const otherTasks: ReviewEntryTask[] = [];
  const represented = new Set<string>();
  const projectWorkspaces = (Array.isArray(workspaces) ? workspaces : [])
    .filter((ws) => samePath(ws.repoPath, root, isWindows));
  const activeWorkspaces = projectWorkspaces.filter((ws) => ws.status !== "archived" && !ws.mergedAt);
  const savedStages = projectWorkspaces.flatMap((ws) => (ws.mergedAt ? (STAGES_BY_WORKSPACE.get(ws.name) ?? []) : []));
  const activeWorkspaceNames = new Set(activeWorkspaces.map((workspace) => workspace.name));
  const scopedWorkspaces = activeWorkspaces.filter((ws) => ws.worktreePath && STAGES_BY_WORKSPACE.has(ws.name));
  const workspaceFilesByName = new Map(
    (await Promise.all(scopedWorkspaces.map(async (ws) => {
      const found = await invoke<{ path: string; abs: string }[]>("existing_files", { cwd: ws.worktreePath, paths: STAGE_ARTIFACTS });
      if (!Array.isArray(found) || found.length === 0) return null;
      return [ws.name, Object.fromEntries(found.map((file) => [file.path, file.abs]))] as const;
    }))).filter((entry): entry is readonly [string, Record<string, string>] => entry !== null),
  );
  const steps = config.steps ?? [];
  for (const task of projectTasks) {
    const step = task.kind === "pipeline_step"
      ? steps.find((item) => item.workspaceName === task.taskRef || item.name === task.name)
      : undefined;
    const entry = { id: task.id, name: task.name, stepName: step?.name, stage: STAGES_BY_WORKSPACE.get(step?.workspaceName ?? ""), workspaceFiles: workspaceFilesByName.get(step?.workspaceName ?? "") };
    if (step) represented.add(step.workspaceName);
    if (activeRuns.has(task.id) || task.status === "running" || task.pendingApplyRunId || (step && activeWorkspaceNames.has(step.workspaceName))) {
      activeTasks.push(entry);
    } else {
      otherTasks.push(entry);
    }
  }
  for (const step of steps) {
    if (!represented.has(step.workspaceName)) {
      const workspaceFiles = workspaceFilesByName.get(step.workspaceName);
      const destination = activeWorkspaceNames.has(step.workspaceName) ? activeTasks : otherTasks;
      destination.push({ id: step.workspaceName, name: step.name, stepName: step.name, stage: STAGES_BY_WORKSPACE.get(step.workspaceName), workspaceFiles });
    }
  }
  const acceptedFiles = Array.isArray(acceptances) ? acceptances.flatMap((entry) => entry.paths) : [];
  const startedWorkspaces = [...activeWorkspaces, ...projectWorkspaces.filter((ws) => ws.mergedAt)].map((ws) => ws.name);
  return { files, activeTasks, otherTasks, acceptedFiles, savedStages, startedWorkspaces, projectWorkspaces };
}
