import type { RoleModels } from "./types";
import { explicitClaudeRoles, normalizeRoleModels } from "./role-models.ts";

/**
 * 连接弹层「<Agent> 怎么用这些模型」一块的规格（connection_form.rs，经 agent_capabilities 下发）。
 * 每家有哪些角色、能不能改显示名、说明怎么写都由后端给，这里只管照着画和照着存；
 * 后端用测试把规格和实际注入 / 写盘锁在一起。
 */
export interface ConnectionFormDto {
  roles: RoleFieldDto[];
  /** Claude Code 的别名槽；非空 = 画映射表 */
  aliasSlots: string[];
  displayNames: { hint: string | null; reach: FormReach } | null;
  apiBackend: { defaultLabel: string; options: string[]; hint: string; reach: FormReach } | null;
  note: string | null;
}

export interface RoleFieldDto {
  key: "small" | "subagent";
  label: string;
  hint: string;
  reach: FormReach;
}

/** both = 在 Mesa 里启动和设为全局都生效；global = 只在设为全局后生效 */
export type FormReach = "both" | "global";

/** 只在一条路上生效的要说清楚；两条路都生效的不用说 */
export function reachNote(reach: FormReach): string | null {
  return reach === "global" ? "只在设为全局后生效，在 Mesa 里启动带不上。" : null;
}

// 规格是写死在后端的，取过一次就记住：再开弹层时直接画，不会先空一下再冒出来
const known = new Map<string, ConnectionFormDto>();

export function rememberConnectionForms(items: { agent: string; connectionForm: ConnectionFormDto }[]): void {
  for (const it of items) known.set(it.agent, it.connectionForm);
}

export function knownConnectionForm(agent: string): ConnectionFormDto | null {
  return known.get(agent) ?? null;
}

/**
 * 保存前：去掉名单里已经没有的，再去掉这家规格里没有的（添加连接时换过 Agent，上一家的分工不能跟着存）。
 * 规格还没取到时不猜，只做前一步。`explicit`：Claude 旧绑定在这里按名单顺序算成显式映射，指向不变（官方账号不转）
 */
export function roleModelsForSave(
  form: ConnectionFormDto | null,
  roles: RoleModels | undefined,
  models: string[],
  explicit: boolean,
): RoleModels {
  const mapped = Boolean(form?.aliasSlots.length);
  const out = normalizeRoleModels(mapped && explicit ? explicitClaudeRoles(models, roles) : roles, models);
  if (!form) return out;
  const kept: RoleModels = {};
  for (const { key } of form.roles) kept[key] = out[key];
  if (mapped && out.slots) kept.slots = out.slots;
  if (form.displayNames && out.displayNames) kept.displayNames = out.displayNames;
  return kept;
}
