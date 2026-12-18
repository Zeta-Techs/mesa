/**
 * 科研项目主对话（`project-main:`）换模型「带着项目进展接续」纯逻辑与契约类型（T14b，验收 A31）。
 *
 * 与后端 `src-tauri/src/main_chat_handoff.rs` 镜像 8 类交接分类与默认勾选规则：
 * - 第 1–7 类默认勾选，第 8 类「未确认推测」单独成组、默认不勾选并标「不会写进长期知识」；
 * - 前端只维护勾选的稳定条目 `id`，调用 `relay_prepare` 时只传 `{ projectRoot, includeIds }`，绝不传交接正文；
 * - 非科研项目或普通聊天不展示预览面板，`buildRelayPrepareInvokeArgs` 不附带 `projectHandoff` 字段，与原有接力参数逐键一致。
 */

import type { RelayTarget } from "./chat-relay.ts";
import { isProjectMainKeyFor } from "./quick-chat.ts";
import { normalizeWorkMode } from "./work-mode.ts";

export type MainChatHandoffCategory =
  | "confirmed_goals"
  | "current_tasks"
  | "resources"
  | "open_issues"
  | "forbidden_scope"
  | "related_sessions"
  | "prior_dialogue"
  | "unconfirmed_hypotheses";

export const HYPOTHESIS_BADGE_TEXT = "不会写进长期知识";

export interface HandoffCategorySpec {
  id: MainChatHandoffCategory;
  order: number;
  label: string;
  defaultChecked: boolean;
  note?: string;
}

export const HANDOFF_CATEGORY_SPECS: readonly HandoffCategorySpec[] = [
  { id: "confirmed_goals", order: 1, label: "已确认的项目目标与限定条件", defaultChecked: true },
  { id: "current_tasks", order: 2, label: "当前任务与正式版本", defaultChecked: true },
  { id: "resources", order: 3, label: "可引用资料", defaultChecked: true },
  { id: "open_issues", order: 4, label: "未解决问题", defaultChecked: true },
  { id: "forbidden_scope", order: 5, label: "禁止范围", defaultChecked: true },
  { id: "related_sessions", order: 6, label: "相关会话链接", defaultChecked: true },
  { id: "prior_dialogue", order: 7, label: "上段对话摘要", defaultChecked: true },
  {
    id: "unconfirmed_hypotheses",
    order: 8,
    label: "未确认推测",
    defaultChecked: false,
    note: "不会写进长期知识",
  },
];

export interface MainChatHandoffItemDto {
  id: string;
  category: MainChatHandoffCategory | string;
  categoryLabel: string;
  title: string;
  summary: string;
  sourceNote?: string | null;
  defaultChecked: boolean;
  badge?: string | null;
}

export interface ProjectHandoffRequestDto {
  projectRoot: string;
  includeIds: string[];
}

export interface RelaySourceDto {
  agent: string;
  sessionId: string;
  filePath: string;
  cwd: string;
  title: string | null;
}

export interface HandoffCategoryGroup {
  spec: HandoffCategorySpec;
  items: MainChatHandoffItemDto[];
}

/** 判断当前会话是否为科研项目的主对话（`project-main:` + 科研工作模式） */
export function isResearchMainChatForHandoff(input: {
  cwd?: string | null;
  reuseKey?: string | null;
  workMode?: string | null;
  hasRegisteredProject: boolean;
  isWindows?: boolean;
}): boolean {
  const root = input.cwd?.trim() ?? "";
  const key = input.reuseKey?.trim() ?? "";
  if (!root || !key || !key.startsWith("project-main:")) return false;
  if (!input.hasRegisteredProject) return false;
  if (!isProjectMainKeyFor(key, root, input.isWindows ?? false)) return false;
  return normalizeWorkMode(input.workMode) === "research";
}

/** 计算初始默认勾选的条目 ID 集合：第 1–7 类按 defaultChecked（默认 true），第 8 类「未确认推测」强制默认不勾选 */
export function computeDefaultHandoffCheckedIds(items: readonly MainChatHandoffItemDto[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (item.category === "unconfirmed_hypotheses") continue;
    if (item.defaultChecked) {
      out.push(item.id);
    }
  }
  return out;
}

/** 按 1–8 固定分类顺序整理条目（包含有条目的分类，并始终保留第 8 类「未确认推测」分组以明示边界） */
export function groupHandoffItemsByCategory(
  items: readonly MainChatHandoffItemDto[],
): HandoffCategoryGroup[] {
  const groups: HandoffCategoryGroup[] = [];
  for (const spec of HANDOFF_CATEGORY_SPECS) {
    const matched = items.filter((i) => i.category === spec.id);
    if (matched.length > 0 || spec.id === "unconfirmed_hypotheses") {
      groups.push({ spec, items: matched });
    }
  }
  return groups;
}

/** 切换单条勾选态 */
export function toggleHandoffItemId(checkedIds: readonly string[], itemId: string): string[] {
  const set = new Set(checkedIds);
  if (set.has(itemId)) set.delete(itemId);
  else set.add(itemId);
  return Array.from(set);
}

/** 批量设置某一分类下所有条目的勾选态 */
export function setCategoryHandoffCheckedIds(
  checkedIds: readonly string[],
  categoryItems: readonly MainChatHandoffItemDto[],
  checked: boolean,
): string[] {
  const set = new Set(checkedIds);
  for (const item of categoryItems) {
    if (checked) set.add(item.id);
    else set.delete(item.id);
  }
  return Array.from(set);
}

/** 生成传给后端的勾选 ID 请求载荷（保持条目原始枚举顺序，只传稳定 ID） */
export function buildSelectedHandoffRequest(
  projectRoot: string,
  items: readonly MainChatHandoffItemDto[],
  checkedIds: readonly string[],
): ProjectHandoffRequestDto {
  const checkedSet = new Set(checkedIds);
  const includeIds = items.filter((item) => checkedSet.has(item.id)).map((item) => item.id);
  return {
    projectRoot,
    includeIds,
  };
}

/**
 * 统一构造 `invoke("relay_prepare", ...)` 参数：
 * - 科研主对话接续传入 `projectHandoff` 时，附带 `{ projectRoot, includeIds }`；
 * - 非科研项目或普通聊天（`projectHandoff` 为空）时，严格不带 `projectHandoff` 键，与既有接力参数完全一致。
 */
export function buildRelayPrepareInvokeArgs(input: {
  source: RelaySourceDto;
  target: RelayTarget;
  hasWords: boolean;
  projectHandoff?: ProjectHandoffRequestDto | null;
}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    source: input.source,
    targetAgent: input.target.agentId,
    resumeSession: input.target.mode === "resume" ? input.target.resumeSession : null,
    withWords: input.hasWords,
    allowSameAgent: input.target.agentId === input.source.agent,
  };
  if (input.projectHandoff) {
    base.projectHandoff = {
      projectRoot: input.projectHandoff.projectRoot,
      includeIds: [...input.projectHandoff.includeIds],
    };
  }
  return base;
}
