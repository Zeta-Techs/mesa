/**
 * 唯一签字台与右栏科研模块纯逻辑（M1b，2026-12-14）：
 * - R12：保存步骤后回头读取/修改待获取文献清单，一律锚定项目根台账，绝不落进旧隔离副本；
 * - 对象锁定：打开签字台即锁死 `{ dataWsId, dataWsPath, versionId, candidateId }`，绝不随当前聚焦栏漂移；
 * - 单挂载护栏：同一项目同屏只允许一处科研签字宿主处于活动态（防旧项目页与运行页右栏并发冲突）；
 * - 批量返工单 + 侧边问答意见带回 + 收件箱「待你签」识别。
 */
import type { CheckItem } from "./research-checks.ts";
import { normSep, samePath } from "./path-utils.ts";

export interface UncoveredFileDto {
  path: string;
  reason: string;
  sizeBytes?: number | null;
}

export interface NumericFactDto {
  line: number;
  raw: string;
  category: string;
  context: string;
}

export interface NumericChangeDto {
  line: number;
  before: string;
  after: string;
  category: string;
  context: string;
}

export interface FileSciDiffDto {
  path: string;
  citationsAdded: string[];
  citationsRemoved: string[];
  numbersAdded: NumericFactDto[];
  numbersRemoved: NumericFactDto[];
  numbersChanged: NumericChangeDto[];
}

interface AttributedFileDto {
  path: string;
  bucket: "explicit_human" | "main_agent" | "sub_session_candidate" | "mixed_or_unknown";
  uiGroup: "needs_review" | "human_only_gray";
  unknownSourceBadge: boolean;
  reason: string;
}

export interface CandidateReceiptDto {
  schemaVersion: number;
  trustLevel: "mesa_verified" | string;
  candidateId: string;
  identity: {
    candidateId: string;
    kind: string;
    baseCommit?: string;
    headCommit?: string;
    worktreeTreeHash?: string;
    fileHashes: Record<string, string>;
    deliverableHashes: Record<string, string>;
    sharedInputHashes: Record<string, string>;
    uncoveredPaths: UncoveredFileDto[];
    coverageComplete: boolean;
  };
  attribution: {
    snapshotBeforeSend?: boolean;
    dirtyBeforeTurn?: boolean | null;
    externalEditDuringTurn?: boolean | null;
    needsReview: AttributedFileDto[];
    humanOnlyGray: AttributedFileDto[];
  };
  verdict: "all_passed" | "needs_human" | "blocked" | "incomplete_coverage" | string;
  coverageComplete: boolean;
  uncoveredPaths: UncoveredFileDto[];
  items: CheckItem[];
  sciDiffs: FileSciDiffDto[];
  verifiedAt: string;
}

/** 签字台锁定对象：打开即固化，切换聊天焦点栏不得漂移目标 */
export interface SignoffTargetLock {
  readonly projectRoot: string;
  readonly stepName: string;
  readonly dataWsId: string | null;
  readonly dataWsPath: string | null;
  readonly versionId: string;
  readonly candidateId: string | null;
  readonly saved: boolean;
  readonly lockedAt: number;
}

export function createSignoffTargetLock(opts: {
  projectRoot: string;
  stepName: string;
  dataWsId?: string | null;
  dataWsPath?: string | null;
  versionId?: string | null;
  candidateId?: string | null;
  saved?: boolean;
  nowMs?: number;
}): SignoffTargetLock {
  return Object.freeze({
    projectRoot: opts.projectRoot,
    stepName: opts.stepName,
    dataWsId: opts.dataWsId?.trim() || null,
    dataWsPath: opts.dataWsPath?.trim() || null,
    versionId: opts.versionId?.trim() || "head",
    candidateId: opts.candidateId?.trim() || null,
    saved: Boolean(opts.saved),
    lockedAt: opts.nowMs ?? Date.now(),
  });
}

/** 用最新核验产出的权威候选指纹更新锁定对象（仅绑定同一项目与步骤，绝不改写 dataWs / projectRoot） */
export function bindCandidateToLock(
  lock: SignoffTargetLock,
  candidateId: string,
  versionId?: string | null,
): SignoffTargetLock {
  return Object.freeze({
    ...lock,
    candidateId: candidateId.trim() || lock.candidateId,
    versionId: versionId?.trim() || lock.versionId,
  });
}

/** R12 核心规则：判断步骤是否已保存进项目（含 runStatus=done、工作区已合并或已归档） */
export function isStepSavedToRoot(opts: {
  saved?: boolean;
  runStatus?: string | null;
  workspaceStatus?: string | null;
  mergedAt?: string | null;
}): boolean {
  if (opts.saved) return true;
  if (opts.runStatus === "done") return true;
  if (opts.mergedAt && opts.mergedAt.trim().length > 0) return true;
  if (opts.workspaceStatus && opts.workspaceStatus !== "active") return true;
  return false;
}

/**
 * 步骤采纳展示四态（T05，验收 A09）：
 * - 与 `isStepSavedToRoot`（写根护栏）严格分离：`status = "archived"` 且 `mergedAt` 为空时，
 *   写根仍回落项目根（不往已归档旧副本里写），但展示态必须明确标为「归档未采纳」，绝不当成已完成。
 */
export type StepAdoptionDisplayState =
  | "adopted"
  | "active_worktree"
  | "archived_unadopted"
  | "not_started";

export function deriveStepAdoptionDisplay(opts: {
  seedComplete?: boolean;
  runStatus?: string | null;
  workspaceStatus?: string | null;
  mergedAt?: string | null;
}): StepAdoptionDisplayState {
  if (opts.seedComplete || opts.runStatus === "done") return "adopted";
  if (opts.mergedAt && opts.mergedAt.trim().length > 0) return "adopted";
  if (opts.workspaceStatus === "active") return "active_worktree";
  if (opts.workspaceStatus) return "archived_unadopted";
  return "not_started";
}

export function stepAdoptionDisplayLabel(state: StepAdoptionDisplayState): string {
  switch (state) {
    case "adopted":
      return "已采纳";
    case "active_worktree":
      return "独立副本进行中";
    case "archived_unadopted":
      return "归档未采纳";
    case "not_started":
      return "未开始";
  }
}

/**
 * R12 台账唯一写根目录：
 * - 步骤已保存 / 已合并 / 工作区已归档 / 无独立工作副本 → 恒返回 `projectRoot`（项目根台账）；
 * - 仅未保存且仍活跃的隔离副本才写入 `dataWsPath`。
 */
export function resolveLedgerWriteRoot(opts: {
  projectRoot: string;
  dataWsPath?: string | null;
  saved?: boolean;
  runStatus?: string | null;
  workspaceStatus?: string | null;
  mergedAt?: string | null;
}): string {
  if (isStepSavedToRoot(opts)) return opts.projectRoot;
  const wt = opts.dataWsPath?.trim();
  return wt || opts.projectRoot;
}

/** R12 台账读源顺序：已保存/已合并步骤只读 `[projectRoot]`，不再把旧隔离副本排在前面 */
export function resolveLedgerReadRoots(opts: {
  projectRoot: string;
  dataWsPath?: string | null;
  saved?: boolean;
  runStatus?: string | null;
  workspaceStatus?: string | null;
  mergedAt?: string | null;
  isWindows?: boolean;
}): string[] {
  const writeRoot = resolveLedgerWriteRoot(opts);
  if (samePath(writeRoot, opts.projectRoot, opts.isWindows ?? false)) {
    return [opts.projectRoot];
  }
  return [writeRoot, opts.projectRoot];
}

// ===== 同屏单挂载互锁（保证旧项目页与运行页右栏不同时挂出两套科研写者） =====

const activeResearchHosts = new Map<string, string>();

function hostKey(projectRoot: string): string {
  return normSep(projectRoot.trim()).replace(/\/+$/, "").toLowerCase();
}

export function acquireResearchPaneMount(projectRoot: string, hostId: string): {
  granted: boolean;
  owner: string;
} {
  const k = hostKey(projectRoot);
  if (!k) return { granted: true, owner: hostId };
  const cur = activeResearchHosts.get(k);
  if (!cur || cur === hostId) {
    activeResearchHosts.set(k, hostId);
    return { granted: true, owner: hostId };
  }
  return { granted: false, owner: cur };
}

export function releaseResearchPaneMount(projectRoot: string, hostId: string): void {
  const k = hostKey(projectRoot);
  if (activeResearchHosts.get(k) === hostId) {
    activeResearchHosts.delete(k);
  }
}

// ===== 批量返工单 + 侧边问答意见带回 =====

export function formatAsideCarryToSignoff(opts: {
  question: string;
  answer: string;
  stepName?: string | null;
}): string {
  const q = opts.question.trim().replace(/\s+/g, " ").slice(0, 80);
  const a = opts.answer.trim().replace(/\s+/g, " ").slice(0, 220);
  const head = opts.stepName?.trim() ? `【侧边复核 · ${opts.stepName.trim()}】` : "【侧边复核】";
  if (!q) return `${head} ${a}`.trim();
  return `${head} 针对「${q}」：${a}`;
}

export function buildBatchReworkOrder(opts: {
  lock: SignoffTargetLock;
  selectedChecks: readonly CheckItem[];
  manualNote?: string;
  asideNotes?: readonly string[];
}): string {
  const lines: string[] = [
    `请针对「${opts.lock.stepName}」（锁定候选 ${opts.lock.candidateId?.slice(0, 8) ?? opts.lock.versionId}）逐条返工修改：`,
  ];
  for (const item of opts.selectedChecks) {
    const loc = item.target?.file
      ? item.target.line
        ? `（${item.target.file}:${item.target.line}）`
        : `（${item.target.file}）`
      : "";
    lines.push(`- [${item.status === "blocked" ? "拦下" : "待确认"}] ${item.title}${loc}`);
  }
  for (const note of opts.asideNotes ?? []) {
    const t = note.trim();
    if (t) lines.push(`- ${t}`);
  }
  const extra = opts.manualNote?.trim();
  if (extra) {
    lines.push("", `补充意见：${extra}`);
  }
  if (lines.length === 1) return "";
  lines.push("", "改完后请保持其余已确认内容不变，待 Mesa 重新核验并签字。");
  return lines.join("\n");
}

/** 收件箱「待你签」条目识别（覆盖显式 signoff: 与可合并/待核验候选项） */
export function isSignoffInboxItem(item: { key: string }): boolean {
  return (
    item.key.startsWith("signoff:") ||
    item.key.startsWith("ready:") ||
    item.key.startsWith("artifacts:")
  );
}

export function signoffInboxCount(items: readonly { key: string }[]): number {
  let n = 0;
  for (const item of items) {
    if (isSignoffInboxItem(item)) n += 1;
  }
  return n;
}

const asideCarryStore: string[] = [];
const asideCarryListeners = new Set<() => void>();

export function pushAsideCarryNote(note: string): void {
  const clean = note.trim();
  if (!clean) return;
  asideCarryStore.push(clean);
  for (const fn of asideCarryListeners) fn();
}

export function listAsideCarryNotes(): readonly string[] {
  return [...asideCarryStore];
}

export function removeAsideCarryNote(index: number): void {
  if (index < 0 || index >= asideCarryStore.length) return;
  asideCarryStore.splice(index, 1);
  for (const fn of asideCarryListeners) fn();
}

export function subscribeAsideCarryNotes(listener: () => void): () => void {
  asideCarryListeners.add(listener);
  return () => {
    asideCarryListeners.delete(listener);
  };
}
