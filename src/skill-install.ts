import { invoke } from "@tauri-apps/api/core";
import type { SkillDto } from "./types";

/**
 * 技能导入预检、来源/分发形态细分与单目标精确修复逻辑（R16 · V16A / V16B）：
 * - 导入前只读预览说明、脚本清单、依赖就绪状态与冲突，全程 0 脚本执行；
 * - 区分内置种子、自建、外部导入、原生发现收编、优化另存、项目选用及各目标 Agent 链接/副本/断链/用户自建同名目录；
 * - 单副本修复仅重写选定目标 Agent，未选定副本校验值分毫不变；同名自建目录永不覆盖。
 */

export interface SkillScriptPreviewDto {
  relPath: string;
  sizeBytes: number;
  language: string;
}

export interface SkillDependencyStatusDto {
  kind: string;
  label: string;
  ready: boolean;
  detail: string;
}

export type SkillImportConflictKind = "none" | "same_content" | "library_conflict";

export interface SkillImportCandidatePreviewDto {
  name: string;
  description: string;
  mdPreview: string;
  inputs: string[];
  outputs: string[];
  mentionsMcp: boolean;
  scripts: SkillScriptPreviewDto[];
  dependencies: SkillDependencyStatusDto[];
  conflictKind: SkillImportConflictKind;
  existingId: string | null;
  existingSource: string | null;
  hasPendingOptimize: boolean;
  unmanagedAgentConflicts: string[];
}

export interface SkillImportPreviewDto {
  sourceKind: "dir" | "zip" | string;
  sourcePath: string;
  candidates: SkillImportCandidatePreviewDto[];
  scriptsExecuted: number;
}

export interface SkillProjectSelectionDto {
  projectPath: string;
  projectName: string;
  selectionScope: "pool" | "step" | string;
  stepNames: string[];
}

export type SkillAgentDistributionState =
  | "not_distributed"
  | "symlink_ok"
  | "broken_symlink"
  | "copy_ok"
  | "copy_drifted"
  | "missing_target"
  | "unmanaged_user_dir";

export interface SkillAgentTargetStatusDto {
  agent: string;
  enabledInStore: boolean;
  distributionState: SkillAgentDistributionState;
  stateLabel: string;
  manifestDigest: string | null;
  needsRepair: boolean;
  targetPath: string;
  detail: string;
}

export interface SkillTargetInspectionReportDto {
  id: string;
  name: string;
  originKind: "builtin" | "self_created" | "imported" | "native_discovered" | "derived_optimized" | string;
  originLabel: string;
  derivedFrom: string[];
  libraryDigest: string | null;
  scripts: SkillScriptPreviewDto[];
  dependencies: SkillDependencyStatusDto[];
  targets: SkillAgentTargetStatusDto[];
  selectedProjects: SkillProjectSelectionDto[];
}

export type SkillTargetReceiptOutcome =
  | "distributed"
  | "repaired"
  | "revoked"
  | "noop"
  | "blocked_unmanaged"
  | "blocked_conflict"
  | "failed";

export interface SkillTargetReceiptDto {
  agent: string;
  action: "distribute" | "repair" | "revoke" | string;
  outcome: SkillTargetReceiptOutcome;
  mode: string | null;
  beforeDigest: string | null;
  afterDigest: string | null;
  message: string;
}

export async function previewSkillImport(
  sourceKind: "dir" | "zip",
  path: string,
): Promise<SkillImportPreviewDto> {
  return invoke<SkillImportPreviewDto>("preview_skill_import", { sourceKind, path });
}

export async function inspectSkillTargets(
  id: string,
): Promise<SkillTargetInspectionReportDto> {
  return invoke<SkillTargetInspectionReportDto>("inspect_skill_targets", { id });
}

export async function distributeOrRepairSkillTargets(input: {
  id: string;
  agents: string[];
  action: "distribute" | "repair" | "revoke";
  forceRepairDrifted?: boolean;
}): Promise<SkillTargetReceiptDto[]> {
  return invoke<SkillTargetReceiptDto[]>("distribute_or_repair_skill_targets", {
    id: input.id,
    agents: input.agents,
    action: input.action,
    forceRepairDrifted: Boolean(input.forceRepairDrifted),
  });
}

export interface ImportPreviewSafetySummary {
  candidateCount: number;
  totalScripts: number;
  missingDependencies: string[];
  conflictNames: string[];
  unmanagedTargets: { skillName: string; agents: string[] }[];
  zeroScriptsExecuted: boolean;
}

export function summarizeImportPreviewSafety(
  preview: SkillImportPreviewDto,
): ImportPreviewSafetySummary {
  let totalScripts = 0;
  const missingDepSet = new Set<string>();
  const conflictNames: string[] = [];
  const unmanagedTargets: { skillName: string; agents: string[] }[] = [];

  for (const c of preview.candidates) {
    totalScripts += c.scripts.length;
    for (const d of c.dependencies) {
      if (!d.ready) missingDepSet.add(`${c.name}: ${d.label}`);
    }
    if (c.conflictKind === "library_conflict") {
      conflictNames.push(c.name);
    }
    if (c.unmanagedAgentConflicts.length > 0) {
      unmanagedTargets.push({ skillName: c.name, agents: [...c.unmanagedAgentConflicts] });
    }
  }

  return {
    candidateCount: preview.candidates.length,
    totalScripts,
    missingDependencies: [...missingDepSet],
    conflictNames,
    unmanagedTargets,
    zeroScriptsExecuted: preview.scriptsExecuted === 0,
  };
}

export function summarizeTargetReceipts(receipts: readonly SkillTargetReceiptDto[]): {
  okAgents: string[];
  blockedAgents: string[];
  failedAgents: string[];
  headline: string;
} {
  const okAgents: string[] = [];
  const blockedAgents: string[] = [];
  const failedAgents: string[] = [];

  for (const r of receipts) {
    if (r.outcome === "distributed" || r.outcome === "repaired" || r.outcome === "revoked" || r.outcome === "noop") {
      okAgents.push(r.agent);
    } else if (r.outcome === "blocked_unmanaged" || r.outcome === "blocked_conflict") {
      blockedAgents.push(r.agent);
    } else {
      failedAgents.push(r.agent);
    }
  }

  const parts: string[] = [];
  if (okAgents.length > 0) parts.push(`已完成 ${okAgents.length} 项（${okAgents.join("、")}）`);
  if (blockedAgents.length > 0) parts.push(`已保护跳过 ${blockedAgents.length} 项（${blockedAgents.join("、")}）`);
  if (failedAgents.length > 0) parts.push(`失败 ${failedAgents.length} 项（${failedAgents.join("、")}）`);

  return {
    okAgents,
    blockedAgents,
    failedAgents,
    headline: parts.join("；") || "无目标变更",
  };
}

/** 就地把库里的技能装给一家 Agent（上手向导「装上内置技能」、开工弹层「确认开始」共用）：
 *  没启用的走 apply_skill 打开，已启用但复制件过期的仅修复目标 Agent 一份副本（不触碰其他 Agent 副本！）；
 *  库里没有的装不了，交给调用方提示去技能页。写的是该 Agent 的技能目录，只在人点按钮后调用。 */
export interface SkillInstallPlan {
  enable: SkillDto[];
  resync: SkillDto[];
  /** 库里找不到（没导入或删掉了），这里装不了 */
  missing: string[];
}

/** names 为 null = 全部内置技能（source=builtin）；规格没声明这家技能目录的（apps 无此键）不算 */
export function planSkillInstall(
  skills: SkillDto[],
  names: string[] | null,
  agent: string,
): SkillInstallPlan {
  const plan: SkillInstallPlan = { enable: [], resync: [], missing: [] };
  const wanted = names ?? skills.filter((s) => s.source === "builtin").map((s) => s.name);
  for (const name of wanted) {
    const skill = skills.find((s) => s.name === name);
    if (!skill || !(agent in skill.apps)) {
      plan.missing.push(name);
    } else if (!skill.apps[agent]) {
      plan.enable.push(skill);
    } else if ((skill.staleCopies ?? []).includes(agent)) {
      plan.resync.push(skill);
    }
  }
  return plan;
}

export function planIsEmpty(plan: SkillInstallPlan): boolean {
  return plan.enable.length === 0 && plan.resync.length === 0;
}

/** 逐个执行；修复漂移副本时严格只修复指定 `agent`（R16 · V16A：绝不覆盖其他 Agent 的副本） */
export async function runSkillInstall(plan: SkillInstallPlan, agent: string): Promise<void> {
  for (const skill of plan.enable) {
    await invoke("apply_skill", { id: skill.id, agent, enabled: true });
  }
  for (const skill of plan.resync) {
    const receipts = await distributeOrRepairSkillTargets({
      id: skill.id,
      agents: [agent],
      action: "repair",
      forceRepairDrifted: true,
    });
    const failed = receipts.find(
      (r) => r.outcome === "failed" || r.outcome === "blocked_unmanaged",
    );
    if (failed) {
      throw new Error(failed.message);
    }
  }
}

/** 开工时启用本步缺的技能；库里没有的返回名单，由调用方决定拦不拦。 */
export async function enableStepSkills(names: string[], agent: string): Promise<string[]> {
  if (names.length === 0) return [];
  const plan = planSkillInstall(await invoke<SkillDto[]>("list_skills"), names, agent);
  await runSkillInstall(plan, agent);
  return plan.missing;
}
