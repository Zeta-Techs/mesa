/**
 * M4 长跑托管（HostJob）前端纯逻辑与协议类型：
 * - 与既有 runs 账本合一，不新建独立「长作业中心」页面；
 * - 统一退出弹窗口径（绝不在退出窗提供高危「停算并退出」键）、状态徽章与受控停机守卫。
 */

export function tokenizeShellCommand(input: string): string[] {
  const tokens: string[] = [];
  let token = "";
  let quote: "'" | '"' | null = null;
  let started = false;
  for (let index = 0; index < input.length; index++) {
    const ch = input[index];
    if (ch === quote) {
      quote = null;
    } else if (!quote && (ch === '"' || ch === "'")) {
      quote = ch;
    } else if (!quote && /\s/.test(ch)) {
      if (started) tokens.push(token);
      token = "";
      started = false;
      continue;
    } else if (ch === "\\" && quote !== "'" && input[index + 1] === quote) {
      token += input[++index];
    } else {
      token += ch;
    }
    started = true;
  }
  if (quote) throw new Error("启动命令中的引号未闭合");
  if (started) tokens.push(token);
  return tokens;
}

/** 长作业工作目录：项目根下的相对子目录（空 = 项目根）；拒绝绝对路径与 `..` 越出项目 */
export function resolveLaunchDir(projectRoot: string, subdir: string): string {
  const rel = subdir.trim().replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (!rel) return projectRoot;
  if (/^([a-zA-Z]:|\/)/.test(rel) || rel.split("/").some((seg) => seg === "..")) {
    throw new Error("工作子目录请填项目内的相对路径，如 runs/dft-01");
  }
  const sep = projectRoot.includes("\\") && !projectRoot.includes("/") ? "\\" : "/";
  return `${projectRoot.replace(/[\\/]+$/, "")}${sep}${rel.split("/").filter(Boolean).join(sep)}`;
}

export type AttemptState =
  | "launching"
  | "running"
  | "stopping"
  | "stop_unconfirmed"
  | "succeeded"
  | "failed"
  | "interrupted"
  | "never_started"
  | "identity_mismatch"
  | "unknown"
  | "archived";

export interface HostJobAttemptDto {
  attemptId: string;
  runId: string;
  seq: number;
  nonce: string;
  specDigest: string;
  projectRoot: string;
  label: string;
  state: AttemptState;
  targetKind: string;
  targetNodeId: string | null;
  attemptDir: string;
  resourceKeys: string[];
  supervisorPid: number | null;
  workloadPid: number | null;
  exitCode: number | null;
  reason: string;
  lastProbeSummary: string | null;
  freezesDestructive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface QuitHostJobSummaryDto {
  continuingCount: number;
  unknownCount: number;
  stopUnconfirmedCount: number;
  launchingCount: number;
  summaryLine: string;
}

export interface ProbeSample {
  kind: string;
  ok: boolean;
  summary: string;
  value: unknown;
}

export interface ProbeSnapshot {
  timestampMs: number;
  samples: ProbeSample[];
  spawnedChildren: number;
  headline: string;
}

export interface QuitDialogPlan {
  shouldPrompt: boolean;
  message: string;
  confirmText: string;
  danger: boolean;
}

/**
 * 统一退出弹窗文案（前端确认框与 Rust 原生兜底保持一致口径）：
 * - 明确区分「退出后将继续运行的后台计算」与「退出后会停止的对话/定时任务」；
 * - 绝不提供「停止计算并退出」高危按钮。
 */
export function formatQuitDialogPlan(
  interactiveAgents: number,
  backgroundCaptures: number,
  hostJob: QuitHostJobSummaryDto | null | undefined,
): QuitDialogPlan {
  const continuing = hostJob?.continuingCount ?? 0;
  const uncertain = (hostJob?.unknownCount ?? 0) + (hostJob?.stopUnconfirmedCount ?? 0);
  const stoppable = interactiveAgents + backgroundCaptures;

  if (stoppable <= 0 && continuing <= 0 && uncertain <= 0) {
    return {
      shouldPrompt: false,
      message: "",
      confirmText: "退出",
      danger: false,
    };
  }

  const lines: string[] = [];
  if (continuing > 0) {
    lines.push(`${continuing} 个后台计算将继续运行（由独立监工与防休眠托住）`);
  }
  if (uncertain > 0) {
    lines.push(`${uncertain} 个后台计算状态待确认`);
  }
  const stopParts: string[] = [];
  if (interactiveAgents > 0) stopParts.push(`${interactiveAgents} 段对话的 AI`);
  if (backgroundCaptures > 0) stopParts.push(`${backgroundCaptures} 个定时/无头任务`);
  if (stopParts.length > 0) {
    lines.push(`${stopParts.join("与")}将停止`);
  }

  const note =
    continuing > 0 || uncertain > 0
      ? "\n\n如需停止某个后台计算，请在取消后前往运行页对应作业卡片单独点击停止。"
      : "";

  return {
    shouldPrompt: true,
    message: `退出 Mesa 后，${lines.join("，")}。确认退出？${note}`,
    confirmText: continuing > 0 ? "退出 Mesa（长作业继续）" : "退出",
    danger: stoppable > 0,
  };
}

export function describeHostJobBadge(state: AttemptState): {
  label: string;
  tone: "ok" | "warn" | "danger" | "muted";
} {
  switch (state) {
    case "launching":
      return { label: "启动中", tone: "warn" };
    case "running":
      return { label: "后台运行中", tone: "ok" };
    case "stopping":
      return { label: "正在停机归零", tone: "warn" };
    case "stop_unconfirmed":
      return { label: "停止未确认（已冻结）", tone: "danger" };
    case "identity_mismatch":
      return { label: "身份不匹配（已冻结）", tone: "danger" };
    case "unknown":
      return { label: "状态待确认（已冻结）", tone: "danger" };
    case "succeeded":
      return { label: "已完成", tone: "ok" };
    case "failed":
      return { label: "异常退出", tone: "danger" };
    case "interrupted":
      return { label: "已中断", tone: "muted" };
    case "never_started":
      return { label: "未启动", tone: "muted" };
    case "archived":
      return { label: "已归档", tone: "muted" };
  }
}

export function canSendControlledStop(attempt: HostJobAttemptDto): boolean {
  if (attempt.freezesDestructive) return false;
  return attempt.state === "running" || attempt.state === "launching";
}

/**
 * 顶部状态栏轻量资源拥挤提醒（仅在存在活跃或待确认长作业时聚合为一行）
 */
export function summarizeHostJobContention(attempts: HostJobAttemptDto[]): string | null {
  const active = attempts.filter(
    (a) => a.state === "running" || a.state === "launching" || a.state === "stopping",
  );
  const frozen = attempts.filter((a) => a.freezesDestructive);
  if (active.length === 0 && frozen.length === 0) return null;
  const parts: string[] = [];
  if (active.length > 0) parts.push(`长作业运行 ${active.length}`);
  if (frozen.length > 0) parts.push(`待人工核对 ${frozen.length}`);
  return parts.join(" · ");
}

export type WriterIsolationTier =
  | "verified_os_sandbox"
  | "mesa_proxy_write_only"
  | "unsandboxed_shell";

export interface WriterIsolationAssessment {
  tier: WriterIsolationTier;
  hardIsolated: boolean;
  activeComputeCount: number;
  concurrentDispatchAllowed: boolean;
  effectiveMode: string;
  verifyAllowed: boolean;
  verifyBlockReason: string | null;
  warning: string;
  activeAttemptDirs: string[];
}

export interface CleanupPlanItem {
  relPath: string;
  absPath: string;
  category: string;
  sizeBytes: number;
  mtimeNanos: string;
  fileIdentity: { volumeId: number; fileIndex: number; nlink: number };
}

export interface CleanupProtectedItem {
  relPath: string;
  absPath: string;
  reason: string;
}

export interface CleanupPlan {
  attemptId: string;
  attemptDir: string;
  planDigest: string;
  totalReclaimBytes: number;
  candidates: CleanupPlanItem[];
  protected: CleanupProtectedItem[];
  createdAt: string;
}

export interface CleanupReceipt {
  attemptId: string;
  planDigest: string;
  executedAt: string;
  deletedFiles: string[];
  skippedFiles: CleanupProtectedItem[];
  reclaimedBytes: number;
  originalReceiptAnnotation: string;
}

export function describeIsolationTierBadge(tier: WriterIsolationTier): {
  label: string;
  tone: "ok" | "warn" | "danger";
} {
  switch (tier) {
    case "verified_os_sandbox":
      return { label: "OS 沙箱硬隔离", tone: "ok" };
    case "mesa_proxy_write_only":
      return { label: "Mesa 代理安全写入", tone: "warn" };
    case "unsandboxed_shell":
      return { label: "无沙箱（降级保护）", tone: "danger" };
  }
}

export function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export interface SshNodeConfig {
  nodeId: string;
  alias: string;
  hostName: string;
  user: string;
  port: number;
  identityFile: string | null;
  proxyJumps: string[];
  remoteOs: string;
  remoteWorkRoot: string | null;
  remoteLockDir: string | null;
  pythonPath: string | null;
  sourceConfigPath: string | null;
  sourceConfigSha256: string | null;
}

export interface SshImportPreviewDto {
  configPath: string;
  configSha256: string;
  nodes: SshNodeConfig[];
  rejected: { alias: string; reason: string }[];
}

export type PreflightStatus = "pass" | "warn" | "block" | "unknown";

export interface SshPreflightReport {
  rawFacts: Record<string, string>;
  nodeId: string;
  overall: PreflightStatus;
  remoteOs: string;
  slurmDetected: boolean;
  slurmWarning: string | null;
  items: { key: string; status: PreflightStatus; detail: string }[];
  checkedAt: string;
  elapsedMs: number;
}

export interface CliDriftItem {
  binary: string;
  status: string;
  resolvedPath: string | null;
  candidates: string[];
  note: string;
}

export function describePreflightBadge(status: PreflightStatus): {
  label: string;
  tone: "ok" | "warn" | "danger" | "muted";
} {
  switch (status) {
    case "pass":
      return { label: "体检通过", tone: "ok" };
    case "warn":
      return { label: "带警告通过", tone: "warn" };
    case "block":
      return { label: "阻塞不可用", tone: "danger" };
    case "unknown":
      return { label: "状态未知", tone: "muted" };
  }
}
