/** R40 联合验收与副本升级回退的纯逻辑判定，不访问真实项目或系统时间。 */

export type DeliveryEvidenceStatus = "automated_passed" | "pending_user" | "pending_real_environment" | "unverified" | "blocked";

export interface DeliveryEvidence {
  id: string;
  taskId: string;
  version: string;
  environment: string;
  evidence: string;
  conclusion: DeliveryEvidenceStatus;
}

export interface UpgradeRecoveryInput {
  projectId: string;
  oldVersion: string;
  newVersion: string;
  oldLinkAddressable: boolean;
  newLinkAddressable: boolean;
  sourceHash: string;
  restoredHash: string;
  unauthorizedWriteCount: number;
  executionCount: number;
  rollbackAvailable: boolean;
  projectRecoverable: boolean;
  nonResearchPathCovered: boolean;
  researchChainPathCovered: boolean;
}

export interface UpgradeRecoveryResult {
  projectId: string;
  oldProjectRecoverable: boolean;
  newProjectRecoverable: boolean;
  oldLinksAddressable: boolean;
  noDataLoss: boolean;
  noUnauthorizedWrites: boolean;
  noDuplicateExecution: boolean;
  rollbackAvailable: boolean;
  pathsCovered: boolean;
  deliverable: boolean;
  blockers: string[];
}

export interface JointDeliveryReport {
  evidence: DeliveryEvidence[];
  upgrade: UpgradeRecoveryResult;
  verifiedCount: number;
  pendingCount: number;
  blockedCount: number;
  deliverable: boolean;
  conclusion: "可交付" | "不可交付";
}

export function evaluateUpgradeRecovery(input: UpgradeRecoveryInput): UpgradeRecoveryResult {
  const oldProjectRecoverable = Boolean(input.projectId.trim() && input.oldVersion.trim() && input.sourceHash.trim());
  const newProjectRecoverable = Boolean(input.projectId.trim() && input.newVersion.trim() && input.projectRecoverable);
  const oldLinksAddressable = input.oldLinkAddressable && input.newLinkAddressable;
  const noDataLoss = Boolean(input.sourceHash.trim() && input.sourceHash === input.restoredHash);
  const noUnauthorizedWrites = input.unauthorizedWriteCount === 0;
  const noDuplicateExecution = input.executionCount === 1;
  const rollbackAvailable = input.rollbackAvailable;
  const pathsCovered = input.nonResearchPathCovered && input.researchChainPathCovered;
  const blockers: string[] = [];
  if (!oldProjectRecoverable || !newProjectRecoverable) blockers.push("新旧项目不可恢复");
  if (!oldLinksAddressable) blockers.push("旧链接不可寻址");
  if (!noDataLoss) blockers.push("副本校验发现数据丢失或版本不一致");
  if (!noUnauthorizedWrites) blockers.push("发现未授权写入");
  if (!noDuplicateExecution) blockers.push("升级或回退执行次数不是一次");
  if (!rollbackAvailable) blockers.push("没有可验证的回退点");
  if (!pathsCovered) blockers.push("非科研项目或本批完整链路未覆盖");
  return {
    projectId: input.projectId,
    oldProjectRecoverable,
    newProjectRecoverable,
    oldLinksAddressable,
    noDataLoss,
    noUnauthorizedWrites,
    noDuplicateExecution,
    rollbackAvailable,
    pathsCovered,
    deliverable: blockers.length === 0,
    blockers,
  };
}

export function buildJointDeliveryReport(
  evidence: readonly DeliveryEvidence[],
  upgrade: UpgradeRecoveryInput,
): JointDeliveryReport {
  const copiedEvidence = evidence.map((item) => ({ ...item }));
  const upgradeResult = evaluateUpgradeRecovery(upgrade);
  const verifiedCount = copiedEvidence.filter((item) => item.conclusion === "automated_passed").length;
  const pendingCount = copiedEvidence.filter((item) => item.conclusion === "pending_user" || item.conclusion === "pending_real_environment" || item.conclusion === "unverified").length;
  const blockedCount = copiedEvidence.filter((item) => item.conclusion === "blocked").length;
  const deliverable = copiedEvidence.length > 0 && blockedCount === 0 && pendingCount === 0 && verifiedCount === copiedEvidence.length && upgradeResult.deliverable;
  return {
    evidence: copiedEvidence,
    upgrade: upgradeResult,
    verifiedCount,
    pendingCount,
    blockedCount,
    deliverable,
    conclusion: deliverable ? "可交付" : "不可交付",
  };
}
