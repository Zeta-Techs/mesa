/**
 * 项目顾问与流程外专家纯逻辑（docs/design-expert-roster.md §17.6–17.7 & 附录 A，P4）。
 */

export const MAX_PROJECT_EXPERTS = 6;

export const FORBIDDEN_EXPERT_KEYS = [
  "model",
  "account",
  "profile",
  "tools",
  "allowedTools",
  "disallowedTools",
  "permissionMode",
  "sandbox",
  "hooks",
  "mcpServers",
  "fullAccess",
  "apiKey",
  "token",
  "baseUrl",
] as const;

export interface ExpertDto {
  id: string;
  name: string;
  role: "advisor" | "specialist" | string;
  permission: "discuss" | "work" | string;
  summary: string;
  boundary: string;
  deliver: string;
  scopeDirs: string[];
  instructions: string;
  builtin?: boolean;
  relPath?: string | null;
}

export interface ExpertImportPreviewDto {
  draft: ExpertDto;
  sourceFormat: string;
  strippedFields: string[];
}

/** 专家只分两档（设计稿附录 C 第 79 条：顾问与流程外专家合称「专家」） */
export function expertRoleLabel(role: string): string {
  return role === "specialist" ? "能动手" : "只读";
}

export function expertCanModifyFiles(expert: Pick<ExpertDto, "role" | "permission">): boolean {
  return expert.role === "specialist" && expert.permission === "work";
}

export function canAddMoreExperts(currentCount: number): boolean {
  return currentCount < MAX_PROJECT_EXPERTS;
}

export function expertSlotKey(id: string): string {
  return `expert:${id.trim()}`;
}

export function formatStrippedNotice(stripped: readonly string[]): string | null {
  if (stripped.length === 0) return null;
  return `导入时已自动剥除禁止字段：${stripped.join("、")}（模型与权限请在「成员」页单独绑定）`;
}
