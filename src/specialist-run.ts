/**
 * 流程外专家单路活 / 助手的活（P5 §17.7、§26.4）真正开工：认领 → 拼派活单 → 走项目助手「另起目标」同一条路
 * （隔离副本 + 后台无头运行，这家做不了无头时退回终端），做完进待验收、你验收才写回。
 * 连接按成员页那一格的绑定（`expert:<id>` / `assistant#work`），没绑跟项目默认。
 * 认领在后端持锁判定，两个窗口或两次刷新只会开一份；没开起来记下原因，卡片上给「重试」。
 */
import { invoke } from "@tauri-apps/api/core";
import { dispatchWorkOrder } from "./assistant-dispatch";
import { specialistWorkOrder, type SpecialistTaskDto } from "./p5-group";
import type { ProjectDto } from "./types";

export async function launchSpecialistTask(input: {
  task: SpecialistTaskDto;
  projectPath: string;
  project: ProjectDto | null;
  retry?: boolean;
}): Promise<string | null> {
  const { task, projectPath, project } = input;
  const claimed = await invoke<SpecialistTaskDto | null>("specialist_task_claim_launch", {
    projectRoot: projectPath,
    taskId: task.id,
    retry: input.retry ?? false,
  });
  if (!claimed) return null;
  try {
    const binding = await invoke<{ profile: string; model?: string | null } | null>(
      "get_project_agent_binding",
      { projectRoot: projectPath, slot: claimed.ownerSlot },
    ).catch(() => null);
    let expertInstructions: string | null = null;
    if (claimed.ownerSlot.startsWith("expert:")) {
      const id = claimed.ownerSlot.slice("expert:".length);
      const experts = await invoke<{ id: string; instructions: string }[]>("experts_list", {
        projectRoot: projectPath,
      });
      const expert = experts.find((e) => e.id === id);
      if (!expert) throw new Error("这位专家已被移出项目");
      expertInstructions = expert.instructions;
    }
    const result = await dispatchWorkOrder({
      order: specialistWorkOrder(claimed, expertInstructions),
      projectPath,
      project,
      confirm: null,
      goalLaunch: binding?.profile ? { profileId: binding.profile, model: binding.model ?? null } : null,
      background: true,
    });
    const recordedTarget =
      result.taskId ?? (result.mode === "branch" && result.worktreePath ? `branch:${result.worktreePath}` : null);
    await invoke("specialist_task_record_launch", {
      projectRoot: projectPath,
      taskId: claimed.id,
      goalTaskId: recordedTarget,
      error: recordedTarget ? null : "目标没记下来",
    });
    return result.note;
  } catch (reason) {
    const message = String(reason).replace(/^Error:\s*/, "");
    // 目标已记下、只是没开起来（dispatchAsGoal 的人话里带「已记下」）：仍报错，人去项目里点「开始」或这里重试
    await invoke("specialist_task_record_launch", {
      projectRoot: projectPath,
      taskId: claimed.id,
      goalTaskId: null,
      error: message,
    }).catch(() => {});
    throw new Error(message);
  }
}

/** 停掉一路：挂着的目标还在后台无头跑就先停进程（分支工作树由用户在终端停下），再把这一路记成停了 */
export async function stopSpecialistTask(task: SpecialistTaskDto, projectPath: string): Promise<void> {
  if (task.goalTaskId && !task.goalTaskId.startsWith("branch:")) {
    const runs = await invoke<{ id: string; taskId: string; runtime: string; closedAt: string | null }[]>(
      "run_list",
      { projectRoot: projectPath },
    ).catch(() => []);
    for (const run of runs) {
      if (run.taskId === task.goalTaskId && run.runtime === "headless" && !run.closedAt) {
        await invoke("run_cancel", { id: run.id });
      }
    }
  }
  await invoke("specialist_task_resolve", { projectRoot: projectPath, taskId: task.id, status: "stopped" });
}
