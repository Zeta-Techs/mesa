/**
 * 编程项目里开一条分支对话的共用入口（编程页「开工作树」、开工单派出去、进展卡「接着做 / 看改动」都走这里，口径一份）：
 * 用项目偏好的连接（成员页「项目助手 / 编程」那一格，没定按上次问 AI 记的），连接已停用或删了时只预填、不自动拉起。
 * 另有一份几秒内复用的仓库概况读取：同一段对话里几张开工单卡片、回音巡视、编程页同时要时只跑一次 git。
 */
import { invoke } from "@tauri-apps/api/core";
import { selectHiddenProfiles, useAppStore } from "./store";
import { loadAskAiRemembered } from "./ask-ai";
import { codingTerminalLaunch } from "./kickoff-launch";
import { projectAgentPrefs } from "./project-agents";
import { loadProjectContextPack } from "./project-context-load";
import { toast } from "./toast";
import type { CodingOverviewDto, ProjectDto } from "./types";

const recent = new Map<string, { at: number; promise: Promise<CodingOverviewDto> }>();

/** 读编程仓库概况（coding_overview）；maxAgeMs 内同一个仓库复用上一次的结果（含还在路上的那次），读失败不缓存 */
export function readCodingOverview(repoPath: string, maxAgeMs = 4000): Promise<CodingOverviewDto> {
  const hit = recent.get(repoPath);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.promise;
  const promise = invoke<CodingOverviewDto>("coding_overview", { repoPath });
  recent.set(repoPath, { at: Date.now(), promise });
  promise.catch(() => {
    if (recent.get(repoPath)?.promise === promise) recent.delete(repoPath);
  });
  return promise;
}

/** C2a（拍板②推荐形态）：解析出的连接已停用或已删时降为预填不自动拉起——停用想规避的问题（过期密钥、旧供应商计费）
 *  不该在无交互的路径上复现。选择权留在启动栏（「本次用 X」事实回执由启动栏自持） */
export function gateCodingAutoStart<T extends { profileId: string; autoStart: boolean }>(launch: T | null): T | null {
  if (!launch || !launch.autoStart) return launch;
  const state = useAppStore.getState();
  const hidden = selectHiddenProfiles(state);
  if (state.profiles.some((p) => p.id === launch.profileId && !hidden.includes(p.id))) return launch;
  toast("原配置已停用或失效：已预填启动栏，选好连接再启动。", "warning");
  return { ...launch, autoStart: false };
}

/** 这个项目开编程对话用哪条连接（已过停用闸） */
export function codingLaunchFor(project: ProjectDto | null) {
  const prefs = projectAgentPrefs(project);
  return gateCodingAutoStart(
    codingTerminalLaunch(
      useAppStore.getState().profiles,
      loadAskAiRemembered(),
      prefs.preferredAgent,
      prefs.preferredProfile,
      prefs.preferredModel,
    ),
  );
}

/**
 * 在一棵工作树里开（或接回已开着的）那段编程对话，切到对话页：
 * - goal 给了：新开的分支，带「目标」版项目背景，首句 = 背景 + 分隔线 + firstMessage（没给就是「先读 TASK.md 再动手」）；
 * - goal 没给：进已有的树，带对话版项目背景。
 * 同一棵树复用同一个标签（reuseKey lane:路径），已开着就切过去，不重开。
 */
export async function openCodingLane(input: {
  project: ProjectDto | null;
  repoPath: string;
  worktreePath: string;
  title: string;
  goal?: string;
  firstMessage?: string;
  primary?: boolean;
  /** 可选指定专家专属连接（例如 `expert:<id>` 绑定）；未传时沿用项目默认编程连接 */
  goalLaunch?: { profileId: string; model?: string | null } | null;
  /** true = 留在项目群后台拉起并行分支对话，不强行跳走 */
  background?: boolean;
}): Promise<void> {
  let launch = codingLaunchFor(input.project);
  if (input.goalLaunch?.profileId) {
    const prof = useAppStore.getState().profiles.find((p) => p.id === input.goalLaunch?.profileId);
    if (prof) {
      launch = gateCodingAutoStart({
        agentId: prof.agent,
        profileId: prof.id,
        model: input.goalLaunch.model || prof.models?.[0] || "",
        autoStart: true,
      });
    }
  }
  const pack = await loadProjectContextPack({
    name: input.project?.name ?? input.title,
    path: input.repoPath,
    workMode: "coding",
    ...(input.goal ? { goal: input.goal, kind: "goal" as const } : { kind: "session" as const }),
  });
  const initialPrompt = input.goal ? `${pack}\n\n----\n\n${input.firstMessage?.trim() || "先读 TASK.md 再动手"}` : pack;
  const state = useAppStore.getState();
  state.setPendingTerminal({
    cwd: input.worktreePath,
    extraEnv: {},
    title: input.title,
    reuseKey: input.primary ? `primary:${input.worktreePath}` : `lane:${input.worktreePath}`,
    ...(launch ?? {}),
    ...(input.background ? { background: true } : {}),
    initialPrompt,
  });
  if (!input.background) state.setPage("terminal");
}

/** 看这棵树的改动：切到它那段对话，右栏开 Git（与编程页「看改动」同一处） */
export function openLaneChanges(worktreePath: string, title: string): void {
  const state = useAppStore.getState();
  state.setPendingTerminal({ cwd: worktreePath, extraEnv: {}, title, reuseKey: `lane:${worktreePath}`, rightTab: "git" });
  state.setPage("terminal");
}
