/**
 * 项目分「对话文件夹」与「团项目」（design-expert-roster 附录 B，2026-12-03 用户定）：
 * - chat：没请专家团，像普通客户端的项目，只装对话、没有项目页、不出项目助手；
 * - pipeline：研究流程团（科研 + 有步骤），入口「项目群」；
 * - coding：编程团（原编程项目页），入口「编程」；
 * - goals：办公团（原办公项目页）；没套流程但记过目标的科研项目也按它显示（同一份目标数据），入口「目标」。
 * 老项目只在显示时按现有数据现算，不改注册数据、不写盘。
 */

import type { ProjectSurfaceTab } from "./project-surface.ts";

export type ProjectKind = "chat" | "pipeline" | "coding" | "goals";

/** 档案卡里写着 `work_mode = "chat"`（normalizeWorkMode 会把它归成科研，判对话文件夹要看原值） */
export function isChatWorkMode(raw: string | null | undefined): boolean {
  return raw?.trim() === "chat";
}

export function projectKind(input: {
  workMode: string | null | undefined;
  stepCount: number;
  /** 没归档的已登记目标条数；只有没步骤的科研项目才用得到 */
  goalCount: number;
}): ProjectKind {
  const mode = input.workMode?.trim() ?? "";
  if (mode === "chat") return "chat";
  if (mode === "coding") return "coding";
  if (mode === "office") return "goals";
  // 科研（含缺省与未知值）：有步骤是研究流程团；没步骤时记过目标按办公团显示，否则就是对话文件夹
  if (input.stepCount > 0) return "pipeline";
  return input.goalCount > 0 ? "goals" : "chat";
}

/** 不用查目标就能定下来的（编程、办公、对话文件夹、有步骤的科研）；返回 null 表示还要数目标 */
export function projectKindWithoutGoals(input: {
  workMode: string | null | undefined;
  stepCount: number;
}): ProjectKind | null {
  const mode = input.workMode?.trim() ?? "";
  if (mode === "chat" || mode === "coding" || mode === "office" || input.stepCount > 0) {
    return projectKind({ ...input, goalCount: 0 });
  }
  return null;
}

/** 团项目在侧栏的第一行入口：点名字只开合，进项目页走这一行 */
export const PROJECT_ENTRY: Record<Exclude<ProjectKind, "chat">, { label: string; surface: ProjectSurfaceTab }> = {
  pipeline: { label: "项目群", surface: "group" },
  coding: { label: "编程", surface: "tasks" },
  goals: { label: "目标", surface: "tasks" },
};

/** 新建项目与项目设置里的「项目类型」选项（work_mode 原值；2026-12-06 默认普通项目、按需请专家团，不再主动推编程/工作模式） */
export type TeamChoice = "chat" | "research" | "coding" | "office";

export const TEAM_CHOICE_LABEL: Record<TeamChoice, string> = {
  chat: "普通项目",
  research: "专家团",
  coding: "代码项目",
  office: "日常工作",
};

export function teamChoiceOf(raw: string | null | undefined): TeamChoice {
  const mode = raw?.trim() ?? "";
  if (mode === "chat" || mode === "coding" || mode === "office") return mode;
  return "research";
}

/**
 * 添加文件夹时这个文件夹原本是哪个团、能不能改（替 lockWorkModeFromConfig 认出 `chat`）：
 * 档案卡写着编程 / 办公 / 有步骤或明确不套流程的科研 → 照旧锁定；写着 chat 或还没定 → 按对话文件夹，不锁。
 */
export function lockTeamFromConfig(input: {
  existingMode?: TeamChoice | null;
  fileMode?: string | null;
  stepCount?: number;
  pipelineOptOut?: boolean;
}): { mode: TeamChoice; locked: boolean } {
  if (input.existingMode) return { mode: input.existingMode, locked: true };
  const raw = input.fileMode?.trim() ?? "";
  if (raw === "chat") return { mode: "chat", locked: false };
  if (raw === "coding" || raw === "office") return { mode: raw, locked: true };
  if ((input.stepCount ?? 0) > 0 || input.pipelineOptOut) return { mode: "research", locked: true };
  return { mode: "chat", locked: false };
}
