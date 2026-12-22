/**
 * 项目记忆、规则与研究偏好生命周期纯逻辑（R10：V10A、V10B）。
 *
 * 覆盖：
 * 1. 五类信息边界（当前对话与草稿 / 项目进度 / 项目规则 / 项目记忆 / 个人偏好）；
 * 2. 右栏记忆五段分层（本次带入 → 已确认 → 待确认 → 需复核 → 历史）；
 * 3. 冲突并排决策（仅本轮例外 / 从下轮替换 / 保留原决定）与转为项目规则防双存；
 * 4. 6,000 字截取省略明细、锁定必需规则超预算提前告警、背景关闭全通道边界核验。
 */

import type { KnowledgeForAiDto } from "./types.ts";
import { pathKey } from "./path-utils.ts";

export const TURN_ONLY_RULE_EVENT = "mesa:turn-only-project-rule";

export interface TurnOnlyProjectRule {
  id: string;
  text: string;
}

export function turnOnlyProjectRuleKey(projectPath: string, agentId: string, sessionId: string, isWindows: boolean): string {
  return `mesa-turn-only:${JSON.stringify([pathKey(projectPath, isWindows), agentId, sessionId])}`;
}

export function readTurnOnlyProjectRules(key: string): TurnOnlyProjectRule[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(stored) ? stored.filter((rule) => typeof rule?.id === "string" && typeof rule?.text === "string") : [];
  } catch {
    return [];
  }
}

export function writeTurnOnlyProjectRules(key: string, rules: readonly TurnOnlyProjectRule[]) {
  if (rules.length) localStorage.setItem(key, JSON.stringify(rules));
  else localStorage.removeItem(key);
  window.dispatchEvent(new Event(TURN_ONLY_RULE_EVENT));
}

const sendingTurnOnlyRules = new Set<string>();

export async function sendWithTurnOnlyProjectRules(
  key: string,
  text: string,
  generating: boolean,
  send: (text: string) => Promise<string | null>,
): Promise<string | null> {
  if (sendingTurnOnlyRules.has(key)) return "请等当前请求结束，再发送下一条消息";
  const rules = readTurnOnlyProjectRules(key);
  if (!rules.length) return send(text);
  if (generating) return "请等当前请求结束，再发送带本轮例外的消息";
  sendingTurnOnlyRules.add(key);
  try {
    const error = await send(`【仅本轮项目规则】\n${rules.map((rule) => `- ${rule.text}`).join("\n")}\n\n${text}`);
    if (!error) {
      const sentIds = new Set(rules.map((rule) => rule.id));
      writeTurnOnlyProjectRules(key, readTurnOnlyProjectRules(key).filter((rule) => !sentIds.has(rule.id)));
    }
    return error;
  } finally {
    sendingTurnOnlyRules.delete(key);
  }
}

export const MEMORY_AI_CHAR_CAP = 6000;
export const LOCKED_RULES_WARN_CHAR_CAP = 4500;

export interface MemoryConflictPreviewDto {
  targetKind: "memory" | "rule";
  targetId: string | null;
  existingText: string;
  existingSource: string;
}

export interface MemoryCandidateDto {
  id: string;
  createdAt: string;
  updatedAt: string;
  text: string;
  goalName: string;
  scope: "project" | "turn_only";
  sourceLabel: string;
  sourceVersion?: string | null;
  status: "pending" | "confirmed_memory" | "promoted_rule" | "turn_only" | "dismissed";
  conflict?: MemoryConflictPreviewDto | null;
  affectedArtifacts?: string[];
  affectedArtifactsTruncated?: boolean;
  resolvedReason?: string | null;
}

/** 「需复核」文件只扫最近几次验收、最多列几个；到了上限要说明可能还有 */
export function affectedArtifactsText(paths: readonly string[], truncated?: boolean): string {
  return `${paths.join("、")}${truncated ? "（可能还有未列出的）" : ""}`;
}

export interface MemoryLifecycleEntryLike {
  meta: {
    id: string;
    createdAt: string;
    goalName: string;
    sourceVersion?: string | null;
    state: string;
    replaces?: string | null;
    reason: string;
  };
  text: string;
  stalePaths: string[];
}

export interface MemoryLifecycleDocLike {
  revision: string;
  legacyText: string;
  entries: MemoryLifecycleEntryLike[];
  projectId?: string | null;
  projectRoot?: string;
  candidates?: MemoryCandidateDto[];
  historyBackupsCount?: number;
  affectedArtifacts?: string[];
  affectedArtifactsTruncated?: boolean;
}

/** 最近一次保存时用的还是旧规则的成果；now 为空 = 那条规则已撤回 */
export interface OutdatedRuleSave {
  paths: string[];
  decidedAt: string;
  versionId: string;
  changes: { before: string; now: string | null }[];
}

export interface MemoryCandidateResolutionResultDto {
  document: MemoryLifecycleDocLike;
  candidate: MemoryCandidateDto;
  turnOnlyText: string | null;
  updatedRules: string[] | null;
  affectedArtifacts: string[];
  affectedArtifactsTruncated?: boolean;
}

export const FIVE_CONTEXT_INFO_KINDS = [
  {
    id: "draft",
    label: "当前对话与草稿",
    scope: "归属当前会话与收件人，暂存后不夹带到无关消息",
  },
  {
    id: "progress",
    label: "项目进度",
    scope: "由真实任务、工作区、文件与验收记录实时计算，不以模型口头声称为准",
  },
  {
    id: "rules",
    label: "项目规则",
    scope: "项目设置维护的长期硬边界（.ccode/project.toml），同一字段不在记忆里重复存两份",
  },
  {
    id: "memory",
    label: "项目记忆",
    scope: "经你确认的研究决定与筛选口径（带来源与版本），仅同项目允许附带且来源未变时带入",
  },
  {
    id: "profile",
    label: "个人偏好",
    scope: "设置「研究档案」里单独确认的跨项目习惯，不夹带私密课题结论与未发表数据",
  },
] as const;

export const CONTEXT_DELIVERY_BOUNDARIES = [
  {
    source: "mesa_auto",
    label: "Mesa 自动附带",
    detail: "受「新对话附带项目背景」与「研究档案 · 附给 AI」开关控制；关闭后不再自动注入。",
  },
  {
    source: "user_explicit",
    label: "用户主动引用",
    detail: "你在输入框显式 @ 文件、粘贴选区、附带文献或开工任务书，不受自动背景关闭影响。",
  },
  {
    source: "cli_native_repo",
    label: "CLI 自行读取目录规则",
    detail: "项目目录下的 AGENTS.md、CLAUDE.md 等文件由各家 CLI 按自身机制直接读取，Mesa 不暗中改写或拦截。",
  },
] as const;

export function shortMemoryRevision(revision: string | null | undefined): string {
  const trimmed = (revision ?? "").trim();
  if (!trimmed) return "未建档";
  return `v-${trimmed.slice(0, 8)}`;
}

/** 按《Mesa-Next》§04 顺序将记忆拆分为：本次带入、已确认、待确认、需复核、历史。 */
export function partitionMemoryLifecycle(
  doc: MemoryLifecycleDocLike | null | undefined,
  forAi: KnowledgeForAiDto | null | undefined,
): {
  includedNow: MemoryLifecycleEntryLike[];
  confirmedFresh: MemoryLifecycleEntryLike[];
  pendingCandidates: MemoryCandidateDto[];
  needsReviewStale: MemoryLifecycleEntryLike[];
  historyEntries: MemoryLifecycleEntryLike[];
} {
  if (!doc) {
    return {
      includedNow: [],
      confirmedFresh: [],
      pendingCandidates: [],
      needsReviewStale: [],
      historyEntries: [],
    };
  }
  const omittedSet = new Set(forAi?.omittedIds ?? []);
  const active = doc.entries.filter((e) => e.meta.state === "active");
  const confirmedFresh = active.filter((e) => e.stalePaths.length === 0);
  const includedNow = confirmedFresh.filter((e) => !omittedSet.has(e.meta.id));
  const needsReviewStale = active.filter((e) => e.stalePaths.length > 0);
  const pendingCandidates = (doc.candidates ?? []).filter((c) => c.status === "pending");
  const historyEntries = doc.entries.filter((e) => e.meta.state !== "active");
  return {
    includedNow,
    confirmedFresh,
    pendingCandidates,
    needsReviewStale,
    historyEntries,
  };
}

/** 6,000 字截取时明确列出被省略的具体条目摘要（不只报一个数字）。 */
export function formatOmittedEntriesDetail(
  doc: MemoryLifecycleDocLike | null | undefined,
  forAi: KnowledgeForAiDto | null | undefined,
): string[] {
  if (!forAi || forAi.omitted <= 0) return [];
  if (forAi.omittedItems && forAi.omittedItems.length > 0) {
    return forAi.omittedItems.map((item) =>
      item.goalName && item.goalName !== "人工维护"
        ? `［${item.goalName}］${item.preview}`
        : item.preview,
    );
  }
  if (!doc || !forAi.omittedIds?.length) return [];
  const omittedSet = new Set(forAi.omittedIds);
  return doc.entries
    .filter((e) => omittedSet.has(e.meta.id))
    .map((e) => {
      const flat = e.text.replace(/\s+/g, " ").trim();
      const preview = flat.length > 48 ? `${flat.slice(0, 48)}…` : flat;
      return e.meta.goalName && e.meta.goalName !== "人工维护"
        ? `［${e.meta.goalName}］${preview}`
        : preview;
    });
}

/** 检查锁定必需项目规则是否接近或超出单次注入预算，提前给出明确提示。 */
export function evaluateLockedRulesBudget(
  settings: readonly string[] | null | undefined,
  budgetChars = LOCKED_RULES_WARN_CHAR_CAP,
): {
  totalChars: number;
  overBudget: boolean;
  warning: string | null;
} {
  const clean = (settings ?? []).map((s) => s.trim()).filter(Boolean);
  const totalChars = clean.reduce((sum, line) => sum + line.length + 2, 0);
  if (totalChars <= budgetChars) {
    return { totalChars, overBudget: false, warning: null };
  }
  return {
    totalChars,
    overBudget: true,
    warning: `当前锁定的项目规则共 ${totalChars} 字，已超出单次建议预算（${budgetChars} 字），可能挤压长期知识与对话上下文，请精简或拆分为按需引用的规范文档。`,
  };
}

export type SessionChannelKind =
  | "normal_session"
  | "main_chat"
  | "aside_chat"
  | "relay_handoff"
  | "independent_review"
  | "project_assistant"
  | "scheduled_goal";

/**
 * 核验「关闭新对话自动附带项目背景（off）」时六类通道的实际附带行为：
 * - 对话类六通道（普通新会话、主对话、侧聊、接力、独立会审、项目助手自动头部）均不自动附带项目记忆；
 * - 显式开工目标 / 定时步骤任务书走目标合同（goal pack），与会话背景开关严格分离。
 */
export function channelAutoAttachesProjectMemory(
  channel: SessionChannelKind,
  sessionInjectionMode: "auto" | "custom" | "off",
): boolean {
  if (channel === "scheduled_goal") {
    return true;
  }
  if (sessionInjectionMode === "off") {
    return false;
  }
  if (channel === "aside_chat" || channel === "independent_review") {
    // 侧聊与独立会审默认仅携带用户显式选中的摘录与材料，不偷带未选中的背景记忆
    return false;
  }
  return true;
}
