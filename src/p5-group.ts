/**
 * P5 纯逻辑（docs/design-expert-roster.md §17.7–17.8 / §26.4–26.6）：
 * - 流程外专家单路任务与助手的活（`assistant#work`）DTO；
 * - 定时任务成员归属解析（`lit-watch` 默认归检索负责人）；
 * - §26.6 无人值守槽位合规提示（只提示，不拦截）。
 */
import { shortStepName } from "./project-group.ts";

export const ASSISTANT_WORK_SLOT = "assistant#work";

/** `run_own(expert=…)` 登记的专家任务在人点确认前不出分支/副本；§26.4 `assistant#work` 维持自动开工 */
export function isExpertTaskPendingConfirm(
  task: Pick<SpecialistTaskDto, "status" | "ownerSlot" | "goalTaskId" | "launchClaimedAt" | "launchError">,
): boolean {
  return (
    task.status === "active" &&
    task.ownerSlot !== ASSISTANT_WORK_SLOT &&
    !task.goalTaskId &&
    !task.launchClaimedAt &&
    !task.launchError
  );
}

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
  /** 真正干活的那条目标（隔离副本 + 无头运行，做完进待验收） */
  goalTaskId?: string | null;
  launchClaimedAt?: string | null;
  /** 没开起来的原因；有它时卡片给「重试」 */
  launchError?: string | null;
  /** 挂着的目标此刻的状态（后端推导，不落盘） */
  goalStatus?: string | null;
}

/** 单路活拼成派活单（走项目助手「另起目标」同一条路）：流程外专家的做法说明放在最前 */
export function specialistWorkOrder(
  task: Pick<SpecialistTaskDto, "ownerName" | "title" | "instructions" | "deliver">,
  expertInstructions?: string | null,
): {
  target: "goal";
  step: null;
  title: string;
  task: string;
  done: string;
  deliver?: string;
} {
  const role = expertInstructions?.trim();
  const body = role
    ? `你是本项目请来的流程外专家「${task.ownerName}」，按下面的做法和边界做事：\n${role}\n\n这次要做：${task.instructions.trim()}`
    : task.instructions.trim();
  return {
    target: "goal",
    step: null,
    title: `${task.ownerName}：${task.title}`.slice(0, 80),
    task: body,
    done: "交付物写好并自查一遍后停下，等用户验收；不要改动与这件活无关的文件。",
    ...(task.deliver?.trim() ? { deliver: task.deliver.trim() } : {}),
  };
}

/** 卡片上那一行进度（人话） */
export function specialistStatusText(task: SpecialistTaskDto): string {
  if (task.launchError) return `没开起来：${task.launchError}`;
  if (!task.goalTaskId) return task.launchClaimedAt ? "正在开工…" : "等 Mesa 开工";
  const map: Record<string, string> = {
    pending: "记下了，还没开工",
    queued: "排队中",
    running: "在隔离副本里做",
    pending_review: "做完了，点「去验收」看成果",
    completed: "已验收",
    failed: "上次失败，需要处理",
    stopped: "停了，需要处理",
    missing: "目标找不到了（可能删了）",
  };
  return map[task.goalStatus ?? ""] ?? "已开工";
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
