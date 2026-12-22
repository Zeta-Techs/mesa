/** 成员设置用：每一步最近一次运行实际用的是哪家、哪条连接（只读运行记录）。 */
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { lastRunLine } from "./effective-config";
import { IS_WINDOWS } from "./hotkeys";
import { samePath } from "./path-utils";
import type { ProjectStepDto, RunDto, WorkspaceDto } from "./types";

export function useLastRunLines(
  projectPath: string | null,
  profiles: readonly { id: string; agent: string; name: string }[],
): (stepName: string, steps: readonly Pick<ProjectStepDto, "name" | "workspaceName">[] | null) => string | null {
  const [data, setData] = useState<{ runs: RunDto[]; workspaces: WorkspaceDto[] } | null>(null);
  useEffect(() => {
    let alive = true;
    setData(null);
    if (!projectPath) return;
    void Promise.all([
      invoke<RunDto[]>("run_list", { projectRoot: projectPath }),
      invoke<WorkspaceDto[]>("list_workspaces"),
    ])
      .then(([runs, workspaces]) => {
        if (alive) setData({ runs: runs ?? [], workspaces: (workspaces ?? []).filter((w) => samePath(w.repoPath, projectPath, IS_WINDOWS)) });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [projectPath]);
  return (stepName, steps) => {
    const workspaceName = steps?.find((s) => s.name === stepName)?.workspaceName;
    if (!data || !workspaceName) return null;
    const trees = data.workspaces.filter((w) => w.name === workspaceName).map((w) => w.worktreePath);
    return lastRunLine(data.runs, trees, profiles, (a, b) => samePath(a, b, IS_WINDOWS)) ?? (data.runs.length >= 500 ? null : "没有运行记录"); // 后端最多给 500 条，满了就不下「没有」的结论
  };
}
