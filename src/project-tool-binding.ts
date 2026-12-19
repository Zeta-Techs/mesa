/**
 * 项目按版本选用工具与职责、请求序号防迟到覆盖、增量绑定合并、升级/删除依赖影响预览及部分失败草稿保留（R19 · V19A / V19B）。
 */

import { invoke } from "@tauri-apps/api/core";

export interface ProjectSkillPinDto {
  name: string;
  selectedDigest: string;
  pinnedAt: string;
  hasFrozenSnapshot: boolean;
  stepNames: string[];
  inProjectPool: boolean;
  previousVersion?: { digest: string } | null;
}

export interface ProjectMcpPinDto {
  name: string;
  selectedDigest: string;
  pinnedAt: string;
}

export interface ProjectRolePinDto {
  roleId: string;
  roleName: string;
  selectedDigest: string;
  declaredSteps: string[];
  pinnedAt: string;
}

export interface ActiveTaskToolDecisionDto {
  runId: string;
  taskLabel: string;
  toolKind: string;
  toolName: string;
  frozenDigest: string;
  pendingReload: boolean;
  updatedAt: string;
}

export interface ProjectStepSkillsDto {
  stepName: string;
  skills: string[];
  requiredSkills: string[];
}

export interface ProjectToolBindingsSnapshotDto {
  projectRoot: string;
  projectConfigVersion: string;
  bindingVersion: string;
  poolSkills: string[];
  stepSkills: ProjectStepSkillsDto[];
  skillPins: ProjectSkillPinDto[];
  mcpPins: ProjectMcpPinDto[];
  rolePins: ProjectRolePinDto[];
  activeTaskDecisions: ActiveTaskToolDecisionDto[];
}

export interface ProjectBindingDeltaOpDto {
  kind:
    | "add_step_skill"
    | "remove_step_skill"
    | "set_pool_skill"
    | "pin_tool_version"
    | "restore_previous_skill"
    | "pin_role_version"
    | "unbind_tool";
  stepName?: string | null;
  toolKind?: "skill" | "mcp" | null;
  targetName: string;
  roleName?: string | null;
  enabled?: boolean | null;
  versionDigest?: string | null;
  expectedPriorPresent?: boolean | null;
  expectedPriorDigest?: string | null;
  declaredSteps?: string[] | null;
}

export interface MutateProjectBindingsInputDto {
  projectRoot: string;
  baseProjectVersion?: string | null;
  baseBindingVersion?: string | null;
  ops: ProjectBindingDeltaOpDto[];
}

export interface BindingConflictItemDto {
  scope: string;
  targetName: string;
  expected: string;
  actual: string;
  message: string;
}

export interface MutateProjectBindingsResultDto {
  status: "applied" | "conflict";
  mergedConcurrently: boolean;
  conflicts: BindingConflictItemDto[];
  snapshot: ProjectToolBindingsSnapshotDto;
}

export interface ToolDiffFileInputDto {
  path: string;
  content: string;
}

export interface PreviewToolImpactInputDto {
  toolKind: "skill" | "mcp";
  toolName: string;
  action: "upgrade" | "delete";
  proposedFiles?: ToolDiffFileInputDto[] | null;
  proposedDigest?: string | null;
}

export interface ToolUpgradeFileDiffDto {
  path: string;
  before: string;
  after: string;
  changeKind: "added" | "modified" | "removed" | "unchanged";
}

export interface AffectedActiveRunDto {
  runId: string;
  agent: string;
  taskLabel: string;
  currentFrozenDigest: string | null;
}

export interface AffectedProjectToolImpactDto {
  projectPath: string;
  projectName: string;
  currentPinnedDigest: string | null;
  inProjectPool: boolean;
  affectedSteps: string[];
  affectedSchedules: string[];
  affectedTaskPacks: string[];
  activeRuns: AffectedActiveRunDto[];
}

export interface ToolImpactPreviewDto {
  toolKind: "skill" | "mcp";
  toolName: string;
  action: "upgrade" | "delete";
  oldDigest: string | null;
  newDigest: string | null;
  fileDiffs: ToolUpgradeFileDiffDto[];
  affectedProjects: AffectedProjectToolImpactDto[];
  globalTaskPacks: string[];
  distributedAgents: string[];
  globalMultiVersionSupported: boolean;
  multiVersionImpactNotice: string | null;
  scanComplete: boolean;
  unknownImpactReasons: string[];
}

export interface ApplySelectiveToolActionInputDto {
  toolKind: "skill" | "mcp";
  toolName: string;
  mode: "upgrade" | "unbind";
  selectedProjectPaths: string[];
  targetNewDigest?: string | null;
  proposedFiles?: ToolDiffFileInputDto[] | null;
  syncGlobalCliTargets?: boolean;
  confirmGlobalSingleVersionImpact?: boolean;
}

export interface ProjectToolActionReceiptDto {
  projectPath: string;
  projectName: string;
  outcome: "upgraded" | "unbound" | "untouched_preserved" | "conflict" | "failed";
  selectedDigestAfter: string | null;
  pendingReloadRunIds: string[];
  message: string;
}

export interface ApplySelectiveToolActionResultDto {
  mode: "upgrade" | "unbind";
  toolKind: "skill" | "mcp";
  toolName: string;
  partialFailure: boolean;
  receipts: ProjectToolActionReceiptDto[];
}

/**
 * 请求序号门控（V19B）：当用户连续切换项目或先后修改绑定时，迟到的旧异步请求返回 false，
 * 严禁覆盖用户最新选择或后发草稿。
 */
export interface BindingRequestGate {
  issue: () => number;
  isCurrent: (seq: number) => boolean;
}

export function createBindingRequestGate(): BindingRequestGate {
  let latestSeq = 0;
  return {
    issue() {
      latestSeq += 1;
      return latestSeq;
    },
    isCurrent(seq: number) {
      return seq === latestSeq;
    },
  };
}

/**
 * 部分失败或冲突时保留未完成项目选择草稿（V19B）：
 * 成功升级/解绑的项目从待办勾选移除，失败或冲突的项目完整保留在勾选集合中以便直接重试。
 */
export function retainUnfinishedProjectSelection(
  previousSelected: readonly string[],
  receipts: readonly ProjectToolActionReceiptDto[],
): string[] {
  const succeeded = new Set(
    receipts
      .filter((r) => r.outcome === "upgraded" || r.outcome === "unbound")
      .map((r) => r.projectPath),
  );
  return previousSelected.filter((p) => !succeeded.has(p));
}

export interface ToolUpgradePreviewSummary {
  changedFilesCount: number;
  totalAffectedSteps: number;
  totalAffectedSchedules: number;
  totalActiveRuns: number;
  requiresSingleVersionWarning: boolean;
  shortOldDigest: string;
  shortNewDigest: string;
}

export function summarizeToolUpgradePreview(
  preview: ToolImpactPreviewDto,
  selectedProjectPaths: readonly string[],
): ToolUpgradePreviewSummary {
  const selectedSet = new Set(selectedProjectPaths);
  const unselectedCount = preview.affectedProjects.filter(
    (p) => !selectedSet.has(p.projectPath),
  ).length;
  return {
    changedFilesCount: preview.fileDiffs.filter((f) => f.changeKind !== "unchanged")
      .length,
    totalAffectedSteps: preview.affectedProjects.reduce(
      (acc, p) => acc + p.affectedSteps.length,
      0,
    ),
    totalAffectedSchedules: preview.affectedProjects.reduce(
      (acc, p) => acc + p.affectedSchedules.length,
      0,
    ),
    totalActiveRuns: preview.affectedProjects.reduce(
      (acc, p) => acc + p.activeRuns.length,
      0,
    ),
    requiresSingleVersionWarning:
      !preview.globalMultiVersionSupported &&
      (unselectedCount > 0 || preview.distributedAgents.length > 0),
    shortOldDigest: preview.oldDigest ? preview.oldDigest.slice(0, 10) : "未锁定",
    shortNewDigest: preview.newDigest ? preview.newDigest.slice(0, 10) : "最新库版",
  };
}

export async function inspectProjectToolBindings(
  projectRoot: string,
): Promise<ProjectToolBindingsSnapshotDto> {
  return invoke<ProjectToolBindingsSnapshotDto>("inspect_project_tool_bindings", {
    projectRoot,
  });
}

export async function mutateProjectToolBindings(
  input: MutateProjectBindingsInputDto,
): Promise<MutateProjectBindingsResultDto> {
  return invoke<MutateProjectBindingsResultDto>("mutate_project_tool_bindings", {
    input,
  });
}

export async function previewToolUpgradeOrDeleteImpact(
  input: PreviewToolImpactInputDto,
): Promise<ToolImpactPreviewDto> {
  return invoke<ToolImpactPreviewDto>("preview_tool_upgrade_or_delete_impact", {
    input,
  });
}

export async function applySelectiveToolUpgradeOrUnbind(
  input: ApplySelectiveToolActionInputDto,
): Promise<ApplySelectiveToolActionResultDto> {
  return invoke<ApplySelectiveToolActionResultDto>(
    "apply_selective_tool_upgrade_or_unbind",
    { input },
  );
}
