/**
 * P5 纯逻辑（docs/design-expert-roster.md §17.7–17.8 / §26.4–26.6）：
 * - 流程外专家单路任务与助手的活（`assistant#work`）DTO；
 * - 定时任务成员归属解析（`lit-watch` 默认归检索负责人）；
 * - §26.6 无人值守槽位合规提示（只提示，不拦截）。
 */
import { shortStepName } from "./project-group.ts";

export const ASSISTANT_WORK_SLOT = "assistant#work";

export interface SpecialistTaskDto {
  id: string;
  at: string;
  ownerSlot: string;
  ownerName: string;
  title: string;
  instructions: string;
  deliver?: string | null;
  status: "active" | "done" | "stopped" | string;
  resolvedAt?: string | null;
}

export interface GroupScheduleThreadDto {
  scheduleId: string;
  scheduleName: string;
  skill: string;
  assigneeName: string;
  assigneeAvatar: string;
  lastRunAt: string;
  newEntries?: number | null;
  summary: string;
}

/** 与 Rust `subscription_quota::is_coding_plan_url` 同口径识别编程套餐 URL */
export function isCodingPlanUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const lower = url.toLowerCase();
  return (
    lower.includes("/api/coding") ||
    lower.includes("api.kimi.com/coding") ||
    lower.includes("coding.dashscope") ||
    lower.includes("coding-plan") ||
    lower.includes("minimaxi.com/anthropic")
  );
}

/**
 * §26.6 无人值守槽位合规提示（定时职责、自动待办轮、助手动手 `assistant#work`）：
 * - 官方订阅登录 / 编程套餐连接返回非阻断提示文案；
 * - 标准按量计费 API Key 返回 null。
 */
export function unattendedComplianceNotice(
  profile:
    | { accountType?: string | null; baseUrl?: string | null }
    | null
    | undefined,
): string | null {
  if (!profile) return null;
  if (profile.accountType === "official") {
    return "这一格会在你不在时自动跑。订阅账号按条款面向个人正常使用，跑得多时建议换成按量计费的标准 API Key 连接。";
  }
  if (isCodingPlanUrl(profile.baseUrl)) {
    return "这一格会在你不在时自动跑。编程套餐的密钥按条款只许在指定工具里交互使用，建议换成按量计费的标准 API Key 连接。";
  }
  return null;
}

export interface ScheduleAssigneeInfo {
  stepName: string;
  shortName: string;
  avatar: string;
}

export function resolveScheduleAssignee(
  schedule: { skill: string; linkedStep?: string | null },
  steps: readonly { name: string; workspaceName?: string; skills?: readonly string[] }[],
): ScheduleAssigneeInfo | null {
  const linked = schedule.linkedStep?.trim();
  const cleanLinked = linked?.startsWith("step:") ? linked.slice(5) : linked;
  let matched = cleanLinked
    ? steps.find(
        (s) =>
          s.name === cleanLinked ||
          s.workspaceName === cleanLinked ||
          shortStepName(s.name) === cleanLinked,
      )
    : undefined;
  if (!matched && schedule.skill === "lit-watch") {
    matched = steps.find(
      (s) => s.skills?.includes("lit-search") || s.workspaceName === "lit-search",
    );
  }
  if (!matched && schedule.skill) {
    matched = steps.find((s) => s.skills?.includes(schedule.skill));
  }
  if (!matched) return null;
  const shortName = shortStepName(matched.name);
  return {
    stepName: matched.name,
    shortName,
    avatar: shortName.slice(0, 1) || "步",
  };
}
