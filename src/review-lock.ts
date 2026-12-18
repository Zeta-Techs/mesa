/**
 * 统一审阅锁与漂移比对纯逻辑（T12，验收 A26、A27）：
 * - 右栏签字台（`RightPaneResearchSignoff`）与全屏/原窗审阅页（`WorkspaceReviewView`）共用同一套 `SignoffTargetLock` 与纯函数；
 * - 审阅打开一刻即固化 `{ projectRoot, stepName, dataWsId, dataWsPath, runId, candidateId, headCommit, deliveryToken, deliverableHashes, versionNumber }`；
 * - 切会话、调换栏位、在审阅内查看其他文件均不改写已锁对象；
 * - 后台探测到新提交、非 Git 成果指纹变化或候选标识不一致时，仅产出显式漂移原因与「需重新核验」，绝不静默切换。
 */

export interface DeliverableHashSource {
  path: string;
  sha256?: string | null;
  disposition?: string | null;
}

/** 审阅与签字台共用锁定对象：打开即深度冻结，切换聊天焦点栏或审阅内切文件绝不漂移 */
export interface SignoffTargetLock {
  readonly projectRoot: string;
  readonly stepName: string;
  readonly dataWsId: string | null;
  readonly dataWsPath: string | null;
  readonly runId: string | null;
  readonly versionId: string;
  readonly headCommit: string | null;
  readonly candidateId: string | null;
  readonly deliveryToken: string | null;
  readonly deliverableHashes: Readonly<Record<string, string>>;
  readonly versionNumber: number;
  readonly saved: boolean;
  readonly lockedAt: number;
}

export interface CreateSignoffTargetLockOptions {
  projectRoot: string;
  stepName: string;
  dataWsId?: string | null;
  dataWsPath?: string | null;
  runId?: string | null;
  versionId?: string | null;
  headCommit?: string | null;
  candidateId?: string | null;
  deliveryToken?: string | null;
  deliverableHashes?: Readonly<Record<string, string>> | null;
  versionNumber?: number | null;
  saved?: boolean;
  nowMs?: number;
}

export interface BindCandidateLockExtras {
  headCommit?: string | null;
  deliveryToken?: string | null;
  deliverableHashes?: Readonly<Record<string, string>> | null;
  versionNumber?: number | null;
  runId?: string | null;
}

function normRelPath(raw: string): string {
  return raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function clampVersionNumber(n: number | null | undefined, fallback = 1): number {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 1) {
    return Math.max(1, Math.trunc(fallback));
  }
  return Math.max(1, Math.trunc(n));
}

function freezeHashMap(
  raw: Readonly<Record<string, string>> | null | undefined,
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  if (raw) {
    for (const key of Object.keys(raw).sort()) {
      const norm = normRelPath(key);
      const val = (raw[key] ?? "").trim();
      if (norm && val) out[norm] = val;
    }
  }
  return Object.freeze(out);
}

/**
 * 从冻结产物清单与权威核验收据提取统一的非 Git 产物指纹表：
 * - 权威收据 `identity.deliverableHashes` 含全部可读产物的 SHA-256，优先采用；
 * - 冻结清单 `files[].sha256` 补充尚未跑收据时的 `copy` / `skipped` 指纹；
 * - `conflict` / `protected` 等无 `sha256` 的条目记为 `"__unhashed__"` 占位以便发现新增/删除文件，但不与真实 SHA-256 误判不等。
 */
export function extractDeliverableHashes(
  files?: readonly DeliverableHashSource[] | null,
  receiptDeliverableHashes?: Readonly<Record<string, string>> | null,
): Readonly<Record<string, string>> {
  const merged: Record<string, string> = {};
  for (const f of files ?? []) {
    const p = normRelPath(f.path);
    if (!p) continue;
    const sha = f.sha256?.trim();
    merged[p] = sha && sha.length > 0 ? sha : "__unhashed__";
  }
  if (receiptDeliverableHashes) {
    for (const [k, v] of Object.entries(receiptDeliverableHashes)) {
      const p = normRelPath(k);
      const sha = (v ?? "").trim();
      if (p && sha) merged[p] = sha;
    }
  }
  return freezeHashMap(merged);
}

export function createSignoffTargetLock(opts: CreateSignoffTargetLockOptions): SignoffTargetLock {
  const head = opts.headCommit?.trim() || null;
  const ver = opts.versionId?.trim() || head || "head";
  return Object.freeze({
    projectRoot: opts.projectRoot,
    stepName: opts.stepName,
    dataWsId: opts.dataWsId?.trim() || null,
    dataWsPath: opts.dataWsPath?.trim() || null,
    runId: opts.runId?.trim() || null,
    versionId: ver,
    headCommit: head,
    candidateId: opts.candidateId?.trim() || null,
    deliveryToken: opts.deliveryToken?.trim() || null,
    deliverableHashes: freezeHashMap(opts.deliverableHashes),
    versionNumber: clampVersionNumber(opts.versionNumber, 1),
    saved: Boolean(opts.saved),
    lockedAt: opts.nowMs ?? Date.now(),
  });
}

/**
 * 用最新核验产出的权威候选指纹更新锁定对象：
 * - 严守同一 `projectRoot / stepName / dataWsId / dataWsPath`，绝不跨工作区偷换目标；
 * - 同步更新本次核验确认的 `candidateId`、`headCommit`（及 `versionId`）、`deliveryToken`、`deliverableHashes` 与 `versionNumber`。
 */
export function bindCandidateToLock(
  lock: SignoffTargetLock,
  candidateId: string,
  versionId?: string | null,
  extras?: BindCandidateLockExtras,
): SignoffTargetLock {
  const nextHead =
    extras?.headCommit !== undefined
      ? extras.headCommit?.trim() || null
      : versionId && /^[0-9a-f]{40}$/i.test(versionId.trim())
        ? versionId.trim()
        : lock.headCommit;
  const nextCand = candidateId.trim() || lock.candidateId;
  const candChanged = Boolean(lock.candidateId && nextCand && lock.candidateId !== nextCand);
  const defaultNextVer = candChanged ? lock.versionNumber + 1 : lock.versionNumber;
  return Object.freeze({
    ...lock,
    candidateId: nextCand,
    versionId: versionId?.trim() || nextHead || lock.versionId,
    headCommit: nextHead,
    runId: extras?.runId !== undefined ? extras.runId?.trim() || null : lock.runId,
    deliveryToken:
      extras?.deliveryToken !== undefined
        ? extras.deliveryToken?.trim() || null
        : lock.deliveryToken,
    deliverableHashes:
      extras?.deliverableHashes !== undefined
        ? freezeHashMap(extras.deliverableHashes)
        : lock.deliverableHashes,
    versionNumber:
      extras?.versionNumber != null
        ? clampVersionNumber(extras.versionNumber, defaultNextVer)
        : defaultNextVer,
  });
}

/** 标题区审阅标识：「正在审阅 · <步骤名> v<n>」 */
export function formatReviewingHeaderTitle(stepName: string, versionNumber?: number | null): string {
  const cleanName = stepName.trim() || "当前步骤";
  const v = clampVersionNumber(versionNumber, 1);
  return `正在审阅 · ${cleanName} v${v}`;
}

export type ReviewDriftKind =
  | "none"
  | "head_changed"
  | "worktree_dirty"
  | "deliverable_changed"
  | "candidate_changed";

export interface LiveReviewStateProbe {
  headCommit?: string | null;
  uncommitted?: boolean | null;
  deliverableHashes?: Readonly<Record<string, string>> | null;
  candidateId?: string | null;
  latestVerifiedCandidateId?: string | null;
  hasReceiptForLive?: boolean | null;
}

export interface ReviewLockComparison {
  drifted: boolean;
  kind: ReviewDriftKind;
  /** 面向用户横幅展示的具体原因，如「工作区有新提交」「非 Git 成果已变化」「候选身份已变化」 */
  reason: string;
  needsReverify: boolean;
}

function compareDeliverableMaps(
  locked: Readonly<Record<string, string>>,
  live: Readonly<Record<string, string>>,
): string | null {
  const lockedKeys = Object.keys(locked);
  const liveKeys = Object.keys(live);
  const allKeys = new Set([...lockedKeys, ...liveKeys]);
  for (const k of allKeys) {
    const a = locked[k];
    const b = live[k];
    if (a === undefined) return `新增非 Git 成果 ${k}`;
    if (b === undefined || b === "missing") return `非 Git 成果 ${k} 已移除`;
    if (a !== "__unhashed__" && b !== "__unhashed__" && a !== b) {
      return `非 Git 成果 ${k} 内容已变化`;
    }
  }
  return null;
}

/**
 * 对比已锁审阅对象与后台实时探测结果（A26、A27）：
 * 1. 工作树新提交（`headCommit` 变化）或核验后新增未提交改动；
 * 2. 非 Git 派生产物增删或内容指纹变化；
 * 3. 实时候选 id 或最新权威核验候选 id 与锁内 `candidateId` 不一致。
 */
export function compareReviewLock(
  lock: SignoffTargetLock | null,
  live: LiveReviewStateProbe | null | undefined,
): ReviewLockComparison {
  if (!lock || !live) {
    return { drifted: false, kind: "none", reason: "", needsReverify: false };
  }

  const liveHead = live.headCommit?.trim() || null;
  if (lock.headCommit && liveHead && liveHead !== lock.headCommit) {
    return {
      drifted: true,
      kind: "head_changed",
      reason: "工作区有新提交",
      needsReverify: true,
    };
  }

  if (lock.candidateId && live.uncommitted === true) {
    return {
      drifted: true,
      kind: "worktree_dirty",
      reason: "工作区有未提交改动",
      needsReverify: true,
    };
  }

  if (live.deliverableHashes) {
    const delivDiff = compareDeliverableMaps(lock.deliverableHashes, live.deliverableHashes);
    if (delivDiff) {
      return {
        drifted: true,
        kind: "deliverable_changed",
        reason: delivDiff,
        needsReverify: true,
      };
    }
  }

  const liveCand = live.candidateId?.trim() || null;
  if (lock.candidateId && liveCand && liveCand !== lock.candidateId) {
    return {
      drifted: true,
      kind: "candidate_changed",
      reason: "候选身份已变化",
      needsReverify: true,
    };
  }

  const latestVerified = live.latestVerifiedCandidateId?.trim() || null;
  if (lock.candidateId && latestVerified && latestVerified !== lock.candidateId) {
    return {
      drifted: true,
      kind: "candidate_changed",
      reason: "已有更新的核验候选版本",
      needsReverify: true,
    };
  }

  if (lock.candidateId && live.hasReceiptForLive === false) {
    return {
      drifted: true,
      kind: "candidate_changed",
      reason: "当前候选缺少有效核验收据",
      needsReverify: true,
    };
  }

  return { drifted: false, kind: "none", reason: "", needsReverify: false };
}
