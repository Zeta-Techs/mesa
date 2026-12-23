/**
 * 科研主对话自动跟进、事件幂等派生、断线对账与 `〔Mesa 状态〕` 抬头拆分纯逻辑
 * （T11，对应 docs/design-research-main-chat.md §07、§09 T11、§11 A24/A25）：
 * - 所有回执仅由本地事实派生（运行记录、标签运行态、help-wanted 人工请求、工作区健康度与交付物），零模型调用；
 * - 进度变化只更新任务块头部，仅在「需要你决定」或「阶段结束（完成 / 待审阅 / 失败或已停止 / 冲突 / 状态未知）」时生成幂等回执；
 * - 断线或重启后严格按凭据对账：有退出码或明确停止/失败记录的标「已停止 / 失败」并给出依据；无凭据且无存活进程的标「状态未知 · 可核对」；
 * - `〔Mesa 状态〕` 增量文字由 Rust 命令生成并脱敏，本模块仅做原样拼接与时间线折叠拆分，绝不在前端自拼回执文本发给模型。
 */

import {
  MESA_STATE_HEAD,
  composeMesaStatePrompt,
  splitMesaStatePrompt,
  stripMesaStatePrompt,
  type MesaStatePrompt,
} from "./chat-relay.ts";
import { helpNotDismissed, helpUnanswered } from "./help-requests.ts";
import { pathKey, pathWithin, samePath } from "./path-utils.ts";
import {
  cwdBasename,
  workspaceAgentBusy,
  type RunOverviewInput,
} from "./run-overview.ts";
import type {
  HelpRequestDto,
  ProjectStepDto,
  RunDto,
  SessionMetaDto,
  WorkspaceDto,
  WorkspaceHealthDto,
} from "./types.ts";

export {
  MESA_STATE_HEAD,
  composeMesaStatePrompt,
  splitMesaStatePrompt,
  stripMesaStatePrompt,
  type MesaStatePrompt,
};

/** 本机事件到达后合并去抖窗口（ms），远低于 §07「2 秒内反映到可见界面」目标 */
export const FOLLOWUP_EVENT_DEBOUNCE_MS = 250;

/** 缺少事件来源且存在活跃任务时的有限后台复核周期（ms）；无活跃任务或隐藏时立即停止 */
export const FOLLOWUP_ACTIVE_RECHECK_MS = 15_000;

export type MainChatReceiptKind =
  | "awaiting_answer"
  | "completed"
  | "review_ready"
  | "failed"
  | "conflict"
  | "unknown_status"
  | "adopted"
  | "adopt_partial"
  | "adopt_failed"
  | "action_executed";

export type MainChatReceiptSourceKind =
  | "task_block"
  | "checklist"
  | "workspace"
  | "help"
  | "action_card";

export interface MainChatReceiptInputDto {
  idempotencyKey: string;
  kind: MainChatReceiptKind;
  taskLabel: string;
  workspaceName?: string | null;
  worktreePath?: string | null;
  runId?: string | null;
  sourceKind: MainChatReceiptSourceKind;
  sourceRef?: string | null;
  title: string;
  summary: string;
  occurredAt?: string | null;
}

export interface MainChatReceiptDto {
  seq: number;
  idempotencyKey: string;
  kind: MainChatReceiptKind;
  taskLabel: string;
  workspaceName: string | null;
  worktreePath: string | null;
  runId: string | null;
  sourceKind: MainChatReceiptSourceKind;
  sourceRef: string | null;
  title: string;
  summary: string;
  occurredAt: string;
  notifiedAt: string | null;
}

/** 保存成功后不用再处理的旧回执；等你回答、状态未知的仍要你看，不收 */
const SETTLED_BY_SAVE: ReadonlySet<MainChatReceiptKind> = new Set([
  "completed",
  "review_ready",
  "failed",
  "conflict",
  "adopted",
  "adopt_partial",
  "adopt_failed",
]);

export interface FoldedMainChatReceipt {
  entry: MainChatReceiptDto;
  /** 同一工作区里排在这次保存之前、已经了结的回执，按先后排列 */
  earlier: MainChatReceiptDto[];
}

/** 同一工作区保存成功后，把它之前的回执收进最近一次「已保存」；保存之后新来的照常单列 */
export function foldSettledReceipts(
  receipts: readonly MainChatReceiptDto[],
  isWindows = false,
): FoldedMainChatReceipt[] {
  const lastSaved = new Map<string, number>();
  const keyOf = (r: MainChatReceiptDto) => (r.worktreePath ? pathKey(r.worktreePath, isWindows) : "");
  for (const r of receipts) {
    const key = keyOf(r);
    if (r.kind === "adopted" && key) lastSaved.set(key, Math.max(lastSaved.get(key) ?? 0, r.seq));
  }
  const settledBy = (r: MainChatReceiptDto): number | null => {
    const saved = lastSaved.get(keyOf(r));
    return saved !== undefined && r.seq < saved && SETTLED_BY_SAVE.has(r.kind) ? saved : null;
  };
  return receipts
    .filter((r) => settledBy(r) === null)
    .map((entry) => ({
      entry,
      earlier: entry.kind === "adopted" ? receipts.filter((r) => settledBy(r) === entry.seq) : [],
    }));
}

export interface MainChatReceiptListDto {
  entries: MainChatReceiptDto[];
  latestSeq: number;
  unnotifiedCount: number;
  hasMore: boolean;
}

export interface MainChatStateDeltaDto {
  text: string;
  count: number;
  throughSeq: number;
  notifiedSeqs: number[];
}

// ===== 〔Mesa 状态〕附带门控（拼接与拆分复用 chat-relay.ts 同源实现） =====

/** 判定本次主对话发言是否允许向后端请求并附带 `〔Mesa 状态〕` 增量 */
export function shouldAttachMesaStateDelta(input: {
  isResearchMainChat: boolean;
  text: string;
}): boolean {
  if (!input.isResearchMainChat) return false;
  const trimmed = input.text.trim();
  if (!trimmed) return false;
  // 斜杠命令（如 /compact、/clear、/model）直接交 CLI 解析，不得前置状态段破坏命令识别
  if (trimmed.startsWith("/")) return false;
  return true;
}

// ===== 幂等键与断线对账纯逻辑 =====

const UNVERIFIED_CRASH_REASON_RE =
  /异常退出.*未能正常收尾|状态未知|未找到退出凭据|unverified/i;

export function buildReceiptIdempotencyKey(input: {
  projectRoot: string;
  taskKey: string;
  kind: MainChatReceiptKind;
  sourceVersion: string;
  isWindows?: boolean;
}): string {
  const proj = pathKey(input.projectRoot, input.isWindows ?? false);
  return `${proj}::${input.taskKey}::${input.kind}::${input.sourceVersion}`;
}

export function isMainChatRunRecord(
  run: Pick<RunDto, "reuseKey" | "taskKind" | "isolationPath">,
  projectRoot: string,
  isWindows = false,
): boolean {
  if (run.reuseKey && run.reuseKey.startsWith("project-main:")) return true;
  if (
    run.taskKind === "chat" &&
    samePath(run.isolationPath, projectRoot, isWindows)
  ) {
    return true;
  }
  return false;
}

export type DisconnectedReconcileOutcome =
  | {
      outcome: "stopped";
      basis: string;
    }
  | {
      outcome: "failed";
      basis: string;
    }
  | {
      outcome: "unknown";
      basis: string;
    };

function formatFollowupTimestamp(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${month} 月 ${day} 日 ${hh}:${mm}`;
}

function formatRunCredentialBasis(run: RunDto): string | null {
  const cleanReason = run.closeReason?.trim() ?? "";
  const hasVerifiedReason =
    cleanReason.length > 0 && !UNVERIFIED_CRASH_REASON_RE.test(cleanReason);
  const hasExitCode = run.exitCode !== null && run.exitCode !== undefined;

  if (!hasVerifiedReason && !hasExitCode) {
    return null;
  }
  const parts: string[] = [];
  if (hasVerifiedReason) parts.push(cleanReason);
  if (hasExitCode) parts.push(`退出码 ${run.exitCode}`);
  if (run.closedAt) {
    const ts = formatFollowupTimestamp(run.closedAt);
    if (ts) parts.push(ts);
  }
  return parts.join(" · ");
}

/**
 * 断线或重启后对无存活进程的任务执行凭据对账（A25）：
 * - 有明确退出码或停止/失败记录 → 返回 `stopped` 或 `failed` 及可验证依据；
 * - 无退出凭据（例如进程已不在而 Run 仍挂着 running、或上次崩溃兜底无退出码、或仅有孤立历史会话无收尾记录）→ 返回 `unknown`（「状态未知 · 可核对」）。
 */
export function reconcileDisconnectedTaskState(input: {
  latestRun: RunDto | null;
  hasHistoricalSession?: boolean;
  hasWorkspaceTaskMd?: boolean;
}): DisconnectedReconcileOutcome | null {
  const { latestRun, hasHistoricalSession = false, hasWorkspaceTaskMd = false } = input;

  if (latestRun) {
    const openStatus =
      !latestRun.closedAt &&
      (latestRun.status === "created" ||
        latestRun.status === "starting" ||
        latestRun.status === "running");
    if (openStatus) {
      return {
        outcome: "unknown",
        basis: "未检测到运行中进程，且运行记录尚未写入退出凭据",
      };
    }

    if (latestRun.status === "stopped") {
      const basis = formatRunCredentialBasis(latestRun);
      if (basis) {
        return { outcome: "stopped", basis };
      }
      return {
        outcome: "unknown",
        basis: "运行已中断，未记录退出码或停止原因",
      };
    }

    if (latestRun.status === "failed") {
      const basis = formatRunCredentialBasis(latestRun);
      if (basis) {
        return { outcome: "failed", basis };
      }
      return {
        outcome: "unknown",
        basis: latestRun.closeReason?.trim()
          ? `${latestRun.closeReason.trim()}（缺少退出码凭据，需核对现场成果）`
          : "未检测到运行中进程，且缺少退出码或失败凭据",
      };
    }

    return null;
  }

  // 无 Run 记录时：仅当确实跑过会话（或已写入执行版 TASK.md 且存在会话痕迹）才进入未知待核对；
  // 刚建好工作区但尚未写完任务书的场景交由 T09 恢复路径处理，不在此误报。
  if (hasHistoricalSession && hasWorkspaceTaskMd !== false) {
    return {
      outcome: "unknown",
      basis: "存在历史执行会话但未找到运行收尾凭据，且当前无存活进程",
    };
  }
  return null;
}

// ===== 主对话跟进快照与事件派生纯函数 =====

export type FollowupWsHealthInput = Pick<
  WorkspaceHealthDto,
  "conflict" | "conflictFiles" | "staleBase" | "readyToMerge" | "ahead" | "uncommitted"
> & {
  ledgerPending?: boolean;
};

export interface MainChatFollowupSnapshot {
  projectRoot: string;
  steps: readonly Pick<ProjectStepDto, "name" | "workspaceName">[];
  workspaces: readonly WorkspaceDto[];
  healthByWsId: Readonly<Record<string, FollowupWsHealthInput | undefined>>;
  deliverableTokensByWsId?: Readonly<Record<string, string | undefined>>;
  artifactReadyWsIds?: ReadonlySet<string>;
  runs: readonly RunDto[];
  liveInputs: readonly RunOverviewInput[];
  sessions: readonly SessionMetaDto[];
  helpRequests: readonly HelpRequestDto[];
  helpDismissed?: Readonly<Record<string, string>>;
  /** 对无前端标签的未关闭 `local_cli` Run 探测 `pty_id_for_run` 的结果：`false` 代表确认无存活 PTY */
  ptyAliveByRunId?: Readonly<Record<string, boolean | undefined>>;
  /** 工作区内是否存在执行版 `TASK.md`（`false` 表示属于 T09 未写完任务书恢复范围） */
  hasTaskMdByWsId?: Readonly<Record<string, boolean | undefined>>;
  /** 本次会话中曾观察到处于未合并/活跃运行中的工作区 id 集合（用于识别新合并保存事件而不刷历史旧步） */
  observedUnmergedWsIds?: ReadonlySet<string>;
  /** 台账中已入账的回执条目（当 T13 已写入显式 `adopted` / `adopt_partial` 回执时不再重复派生旧 `completed` 保存卡） */
  existingReceipts?: readonly Pick<MainChatReceiptDto, "kind" | "workspaceName" | "worktreePath">[];
  isWindows?: boolean;
  nowIso?: string;
}

export interface DerivedTaskFollowupState {
  taskKey: string;
  taskLabel: string;
  workspaceId: string | null;
  workspaceName: string | null;
  worktreePath: string | null;
  runId: string | null;
  active: boolean;
  headlineStatus:
    | "running"
    | "awaiting_answer"
    | "conflict"
    | "review_ready"
    | "completed"
    | "stopped"
    | "failed"
    | "unknown_status"
    | "idle";
  basis: string | null;
}

export interface DerivedMainChatFollowupResult {
  /** 当前项目是否存在正在运行的后台任务（决定是否开启 15 秒有限复核） */
  hasActiveTask: boolean;
  /** 本次快照派生出的应入账回执候选列表（带稳定 `idempotencyKey`） */
  events: MainChatReceiptInputDto[];
  /** 各任务当前实时派生状态（供卡片/核对结果同步消费） */
  taskStates: DerivedTaskFollowupState[];
}

function isOpenRunStatus(status: RunDto["status"]): boolean {
  return status === "created" || status === "starting" || status === "running";
}

function isOpenRunStillAlive(
  run: RunDto | null,
  hasLiveTab: boolean,
  ptyAliveByRunId?: Readonly<Record<string, boolean | undefined>>,
): boolean {
  if (!run || run.closedAt || !isOpenRunStatus(run.status)) return false;
  if (hasLiveTab) return true;
  const probed = ptyAliveByRunId?.[run.id];
  if (probed === false) return false;
  if (probed === true) return true;
  // 无头运行没有 PTY，未收尾前视为后台仍在运行；local_cli 若尚未探测到 false 暂按存活处理以避免瞬时抖动误报
  return true;
}

export function deriveMainChatFollowupEvents(
  snapshot: MainChatFollowupSnapshot,
): DerivedMainChatFollowupResult {
  const isWindows = snapshot.isWindows ?? false;
  const nowIso = snapshot.nowIso ?? new Date().toISOString();
  const projectWorkspaces = snapshot.workspaces.filter((w) =>
    samePath(w.repoPath, snapshot.projectRoot, isWindows),
  );
  const projectRuns = snapshot.runs.filter(
    (r) =>
      !r.internal &&
      !isMainChatRunRecord(r, snapshot.projectRoot, isWindows) &&
      ((r.projectRoot && samePath(r.projectRoot, snapshot.projectRoot, isWindows)) ||
        projectWorkspaces.some((w) => samePath(w.worktreePath, r.isolationPath, isWindows))),
  );

  const events: MainChatReceiptInputDto[] = [];
  const taskStates: DerivedTaskFollowupState[] = [];
  const workspacesWithHelp = new Set<string>();

  // 1. 人工请求（.ccode/help-wanted.md）：每条未答问题按 `help:<item.id>` 产生唯一回执
  const activeHelps = helpNotDismissed(
    snapshot.helpRequests,
    snapshot.helpDismissed ?? {},
  ).filter(
    (req) =>
      samePath(req.repoPath, snapshot.projectRoot, isWindows) ||
      samePath(req.root, snapshot.projectRoot, isWindows) ||
      projectWorkspaces.some((w) => samePath(w.worktreePath, req.root, isWindows)),
  );

  for (const req of activeHelps) {
    const matchedWs =
      projectWorkspaces.find(
        (w) =>
          (req.workspaceId && w.id === req.workspaceId) ||
          samePath(w.worktreePath, req.root, isWindows) ||
          (req.workspaceName && w.name === req.workspaceName),
      ) ?? null;
    if (matchedWs) {
      workspacesWithHelp.add(matchedWs.id);
    }
    const matchedStep = matchedWs
      ? snapshot.steps.find((s) => s.workspaceName === matchedWs.name)
      : req.workspaceName
        ? snapshot.steps.find((s) => s.workspaceName === req.workspaceName)
        : null;
    const taskLabel =
      matchedStep?.name ||
      matchedWs?.name ||
      req.workspaceName ||
      req.repoName ||
      "当前项目";
    const taskKey = matchedWs ? `ws:${matchedWs.name}` : "project-root";
    const openItems = helpUnanswered(req.items);
    for (const item of openItems) {
      events.push({
        idempotencyKey: buildReceiptIdempotencyKey({
          projectRoot: snapshot.projectRoot,
          taskKey,
          kind: "awaiting_answer",
          sourceVersion: `help:${item.id}`,
          isWindows,
        }),
        kind: "awaiting_answer",
        taskLabel,
        workspaceName: matchedWs?.name ?? req.workspaceName ?? null,
        worktreePath: matchedWs?.worktreePath ?? null,
        runId: null,
        sourceKind: "help",
        sourceRef: req.root,
        title: `「${taskLabel}」有人工问题等你回答`,
        summary: item.question.trim(),
        occurredAt: nowIso,
      });
    }
  }

  let hasActiveTask = false;
  const coveredRunIds = new Set<string>();

  // 2. 步骤工作区状态派生与阶段回执
  for (const ws of projectWorkspaces) {
    if (ws.status === "archived") continue;

    const step = snapshot.steps.find((s) => s.workspaceName === ws.name);
    const taskLabel = step?.name || ws.name;
    const taskKey = `ws:${ws.name}`;
    const wsReuseKey = `ws:${ws.worktreePath}`;

    const wsRuns = projectRuns
      .filter(
        (r) =>
          samePath(r.isolationPath, ws.worktreePath, isWindows) ||
          r.reuseKey === wsReuseKey,
      )
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    for (const r of wsRuns) coveredRunIds.add(r.id);
    const headRun = wsRuns[0] ?? null;

    const matchingLiveTabs = snapshot.liveInputs.filter(
      (inp) =>
        !inp.preview &&
        inp.running &&
        !inp.shell &&
        (inp.reuseKey === wsReuseKey ||
          (inp.cwd && pathWithin(inp.cwd, ws.worktreePath, isWindows))),
    );
    const liveTab = matchingLiveTabs[0] ?? null;
    const agentBusy = workspaceAgentBusy(ws.worktreePath, [...snapshot.liveInputs], isWindows);
    const hasLiveExternalSession = snapshot.sessions.some(
      (s) =>
        !s.internal &&
        s.live &&
        s.workspace === ws.name &&
        samePath(s.projectPath, snapshot.projectRoot, isWindows),
    );
    const openRunAlive = isOpenRunStillAlive(
      headRun,
      Boolean(liveTab),
      snapshot.ptyAliveByRunId,
    );
    const isRunningNow = Boolean(liveTab) || hasLiveExternalSession || openRunAlive;

    if (isRunningNow) {
      hasActiveTask = true;
      // 终端内等待审批/确认且尚无同工作区 help-wanted 条目时，派生一张等你处理回执
      if (liveTab?.attention === "confirm" && !workspacesWithHelp.has(ws.id)) {
        const confirmVer = `confirm:${liveTab.runId ?? liveTab.tabId}:${liveTab.blocker?.kind ?? "prompt"}`;
        events.push({
          idempotencyKey: buildReceiptIdempotencyKey({
            projectRoot: snapshot.projectRoot,
            taskKey,
            kind: "awaiting_answer",
            sourceVersion: confirmVer,
            isWindows,
          }),
          kind: "awaiting_answer",
          taskLabel,
          workspaceName: ws.name,
          worktreePath: ws.worktreePath,
          runId: liveTab.runId ?? headRun?.id ?? null,
          sourceKind: "task_block",
          sourceRef: ws.worktreePath,
          title: `「${taskLabel}」等待你在对话中确认`,
          summary: liveTab.blocker?.text?.trim() || "执行暂停等待权限或选项确认",
          occurredAt: nowIso,
        });
      }
      taskStates.push({
        taskKey,
        taskLabel,
        workspaceId: ws.id,
        workspaceName: ws.name,
        worktreePath: ws.worktreePath,
        runId: liveTab?.runId ?? headRun?.id ?? null,
        active: true,
        headlineStatus:
          workspacesWithHelp.has(ws.id) || liveTab?.attention === "confirm"
            ? "awaiting_answer"
            : "running",
        basis: null,
      });
      continue;
    }

    // 已合并工作区：仅在本次跟进周期内由未合并态新转入已合并、且无显式 T13 `adopted` / `adopt_partial` 回执或待补账标记时补发一张完成回执
    if (ws.mergedAt) {
      const wsHealth = snapshot.healthByWsId[ws.id];
      const hasExplicitAdoptionReceipt = (snapshot.existingReceipts ?? []).some(
        (r) =>
          (r.kind === "adopted" || r.kind === "adopt_partial") &&
          ((r.workspaceName && r.workspaceName === ws.name) ||
            (r.worktreePath && samePath(r.worktreePath, ws.worktreePath, isWindows))),
      );
      if (
        snapshot.observedUnmergedWsIds?.has(ws.id) &&
        !hasExplicitAdoptionReceipt &&
        !wsHealth?.ledgerPending
      ) {
        events.push({
          idempotencyKey: buildReceiptIdempotencyKey({
            projectRoot: snapshot.projectRoot,
            taskKey,
            kind: "completed",
            sourceVersion: `merged:${ws.mergedAt}`,
            isWindows,
          }),
          kind: "completed",
          taskLabel,
          workspaceName: ws.name,
          worktreePath: ws.worktreePath,
          runId: headRun?.id ?? null,
          sourceKind: "checklist",
          sourceRef: "tasks",
          title: `「${taskLabel}」成果已保存进项目`,
          summary: "本轮结果已合并登记为正式版本",
          occurredAt: ws.mergedAt || nowIso,
        });
      }
      taskStates.push({
        taskKey,
        taskLabel,
        workspaceId: ws.id,
        workspaceName: ws.name,
        worktreePath: ws.worktreePath,
        runId: headRun?.id ?? null,
        active: false,
        headlineStatus: wsHealth?.ledgerPending ? "review_ready" : "completed",
        basis: wsHealth?.ledgerPending
          ? "文件已进入项目，验收记录待补记"
          : `已于 ${formatFollowupTimestamp(ws.mergedAt) || ws.mergedAt} 保存`,
      });
      continue;
    }

    const health = snapshot.healthByWsId[ws.id];
    const deliverableToken = snapshot.deliverableTokensByWsId?.[ws.id];
    const hasArtifactReady = snapshot.artifactReadyWsIds?.has(ws.id) ?? false;

    // 2a. 合并冲突（无活跃写者时）
    if (health?.conflict && !agentBusy) {
      const files = [...(health.conflictFiles ?? [])].sort();
      const conflictVer = `${files.join(",") || "conflict"}${health.staleBase ? ":stale" : ""}`;
      events.push({
        idempotencyKey: buildReceiptIdempotencyKey({
          projectRoot: snapshot.projectRoot,
          taskKey,
          kind: "conflict",
          sourceVersion: conflictVer,
          isWindows,
        }),
        kind: "conflict",
        taskLabel,
        workspaceName: ws.name,
        worktreePath: ws.worktreePath,
        runId: headRun?.id ?? null,
        sourceKind: "workspace",
        sourceRef: ws.worktreePath,
        title: health.staleBase
          ? `「${taskLabel}」基准已更新，需重新同步`
          : `「${taskLabel}」存在合并冲突`,
        summary:
          files.length > 0
            ? `冲突文件：${files.slice(0, 3).join("、")}${files.length > 3 ? ` 等 ${files.length} 个` : ""}`
            : "工作区与主分支存在冲突，请先处理冲突后再审阅",
        occurredAt: headRun?.closedAt || nowIso,
      });
      taskStates.push({
        taskKey,
        taskLabel,
        workspaceId: ws.id,
        workspaceName: ws.name,
        worktreePath: ws.worktreePath,
        runId: headRun?.id ?? null,
        active: false,
        headlineStatus: "conflict",
        basis: files.length > 0 ? `冲突文件 ${files.length} 个` : "存在分支合并冲突",
      });
      continue;
    }

    // 2b. 有可审阅候选成果（或带候选成果完成）—— 合并为单张 `review_ready` 回执，杜绝一次结束连弹两张卡
    const reviewEligible =
      !agentBusy &&
      !health?.conflict &&
      (Boolean(health?.readyToMerge) || Boolean(deliverableToken) || hasArtifactReady);
    if (reviewEligible) {
      const revVer = deliverableToken
        ? `deliv:${deliverableToken}`
        : headRun?.closedAt
          ? `run:${headRun.id}:${headRun.closedAt}`
          : `ws:${ws.id}:ahead=${health?.ahead ?? 0}`;
      const runJustCompleted = headRun?.status === "completed";
      events.push({
        idempotencyKey: buildReceiptIdempotencyKey({
          projectRoot: snapshot.projectRoot,
          taskKey,
          kind: "review_ready",
          sourceVersion: revVer,
          isWindows,
        }),
        kind: "review_ready",
        taskLabel,
        workspaceName: ws.name,
        worktreePath: ws.worktreePath,
        runId: headRun?.id ?? null,
        sourceKind: "checklist",
        sourceRef: ws.worktreePath,
        title: runJustCompleted
          ? `「${taskLabel}」执行完成 · 待审阅`
          : `「${taskLabel}」有候选成果待审阅`,
        summary: "本轮执行已结束并生成可审阅成果，确认采纳后写入项目正式版本",
        occurredAt: headRun?.closedAt || nowIso,
      });
      taskStates.push({
        taskKey,
        taskLabel,
        workspaceId: ws.id,
        workspaceName: ws.name,
        worktreePath: ws.worktreePath,
        runId: headRun?.id ?? null,
        active: false,
        headlineStatus: "review_ready",
        basis: "工作区已有待审阅候选变更",
      });
      continue;
    }

    // 2c. Run 明确正常完成（无 git 待合并提交的场景，如纯台账核查或后台作业完成）
    if (headRun?.status === "completed") {
      const compVer = `run:${headRun.id}:${headRun.closedAt ?? "done"}`;
      events.push({
        idempotencyKey: buildReceiptIdempotencyKey({
          projectRoot: snapshot.projectRoot,
          taskKey,
          kind: "completed",
          sourceVersion: compVer,
          isWindows,
        }),
        kind: "completed",
        taskLabel,
        workspaceName: ws.name,
        worktreePath: ws.worktreePath,
        runId: headRun.id,
        sourceKind: "task_block",
        sourceRef: ws.worktreePath,
        title: `「${taskLabel}」已完成`,
        summary: headRun.closedAt
          ? `运行已于 ${formatFollowupTimestamp(headRun.closedAt) || headRun.closedAt} 正常完成`
          : "本轮运行已正常完成",
        occurredAt: headRun.closedAt || nowIso,
      });
      taskStates.push({
        taskKey,
        taskLabel,
        workspaceId: ws.id,
        workspaceName: ws.name,
        worktreePath: ws.worktreePath,
        runId: headRun.id,
        active: false,
        headlineStatus: "completed",
        basis: "运行记录状态为已完成",
      });
      continue;
    }

    // 2d. 断线 / 停止 / 失败 / 状态未知对账（T09 未写完任务书的空工作区显式跳过）
    const hasTaskMd = snapshot.hasTaskMdByWsId?.[ws.id];
    if (hasTaskMd === false && !headRun) {
      continue;
    }
    const hasHistoricalSession = snapshot.sessions.some(
      (s) =>
        !s.internal &&
        s.workspace === ws.name &&
        samePath(s.projectPath, snapshot.projectRoot, isWindows),
    );
    const reconciled = reconcileDisconnectedTaskState({
      latestRun: headRun,
      hasHistoricalSession,
      hasWorkspaceTaskMd: hasTaskMd,
    });

    if (reconciled) {
      if (reconciled.outcome === "stopped" || reconciled.outcome === "failed") {
        const stopLabel = reconciled.outcome === "stopped" ? "已停止" : "失败";
        const failVer = headRun
          ? `run:${headRun.id}:${headRun.status}:${headRun.closedAt ?? ""}:${headRun.exitCode ?? ""}`
          : `ws:${ws.id}:${reconciled.outcome}`;
        events.push({
          idempotencyKey: buildReceiptIdempotencyKey({
            projectRoot: snapshot.projectRoot,
            taskKey,
            kind: "failed",
            sourceVersion: failVer,
            isWindows,
          }),
          kind: "failed",
          taskLabel,
          workspaceName: ws.name,
          worktreePath: ws.worktreePath,
          runId: headRun?.id ?? null,
          sourceKind: "task_block",
          sourceRef: ws.worktreePath,
          title: `「${taskLabel}」${stopLabel}`,
          summary: `依据：${reconciled.basis}`,
          occurredAt: headRun?.closedAt || nowIso,
        });
        taskStates.push({
          taskKey,
          taskLabel,
          workspaceId: ws.id,
          workspaceName: ws.name,
          worktreePath: ws.worktreePath,
          runId: headRun?.id ?? null,
          active: false,
          headlineStatus: reconciled.outcome,
          basis: reconciled.basis,
        });
      } else {
        const unkVer = headRun
          ? `run:${headRun.id}:${headRun.closedAt ?? headRun.status}`
          : `ws:${ws.id}:unknown`;
        events.push({
          idempotencyKey: buildReceiptIdempotencyKey({
            projectRoot: snapshot.projectRoot,
            taskKey,
            kind: "unknown_status",
            sourceVersion: unkVer,
            isWindows,
          }),
          kind: "unknown_status",
          taskLabel,
          workspaceName: ws.name,
          worktreePath: ws.worktreePath,
          runId: headRun?.id ?? null,
          sourceKind: "task_block",
          sourceRef: ws.worktreePath,
          title: `「${taskLabel}」状态未知 · 可核对`,
          summary: `${reconciled.basis}；可点击「核对」重新读取工作区健康度、会话尾部与运行记录`,
          occurredAt: headRun?.closedAt || nowIso,
        });
        taskStates.push({
          taskKey,
          taskLabel,
          workspaceId: ws.id,
          workspaceName: ws.name,
          worktreePath: ws.worktreePath,
          runId: headRun?.id ?? null,
          active: false,
          headlineStatus: "unknown_status",
          basis: reconciled.basis,
        });
      }
      continue;
    }

    taskStates.push({
      taskKey,
      taskLabel,
      workspaceId: ws.id,
      workspaceName: ws.name,
      worktreePath: ws.worktreePath,
      runId: headRun?.id ?? null,
      active: false,
      headlineStatus: "idle",
      basis: null,
    });
  }

  // 3. 未绑定到上述活跃步骤工作区的独立项目后台任务 Run（如单项后台任务或普通目标 Run）
  const standaloneGroups = new Map<string, RunDto[]>();
  for (const r of projectRuns) {
    if (coveredRunIds.has(r.id)) continue;
    const groupKey = r.taskId
      ? `task:${r.taskId}`
      : `runpath:${pathKey(r.isolationPath, isWindows) || r.id}`;
    const bucket = standaloneGroups.get(groupKey);
    if (bucket) bucket.push(r);
    else standaloneGroups.set(groupKey, [r]);
  }

  for (const [taskKey, group] of standaloneGroups) {
    group.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    const headRun = group[0]!;
    const taskLabel =
      headRun.taskRef?.trim() ||
      cwdBasename(headRun.isolationPath) ||
      "后台任务";
    const liveTab =
      snapshot.liveInputs.find(
        (inp) =>
          !inp.preview &&
          inp.running &&
          !inp.shell &&
          (inp.runId === headRun.id ||
            (headRun.reuseKey && inp.reuseKey === headRun.reuseKey) ||
            (inp.cwd && samePath(inp.cwd, headRun.isolationPath, isWindows))),
      ) ?? null;
    const openRunAlive = isOpenRunStillAlive(
      headRun,
      Boolean(liveTab),
      snapshot.ptyAliveByRunId,
    );

    if (liveTab || openRunAlive) {
      hasActiveTask = true;
      taskStates.push({
        taskKey,
        taskLabel,
        workspaceId: null,
        workspaceName: null,
        worktreePath: headRun.isolationPath,
        runId: headRun.id,
        active: true,
        headlineStatus: "running",
        basis: null,
      });
      continue;
    }

    if (headRun.status === "completed") {
      events.push({
        idempotencyKey: buildReceiptIdempotencyKey({
          projectRoot: snapshot.projectRoot,
          taskKey,
          kind: "completed",
          sourceVersion: `run:${headRun.id}:${headRun.closedAt ?? "done"}`,
          isWindows,
        }),
        kind: "completed",
        taskLabel,
        workspaceName: null,
        worktreePath: headRun.isolationPath,
        runId: headRun.id,
        sourceKind: "workspace",
        sourceRef: headRun.isolationPath,
        title: `「${taskLabel}」已完成`,
        summary: headRun.closedAt
          ? `运行已于 ${formatFollowupTimestamp(headRun.closedAt) || headRun.closedAt} 正常完成`
          : "本轮后台任务已正常完成",
        occurredAt: headRun.closedAt || nowIso,
      });
      continue;
    }

    const reconciled = reconcileDisconnectedTaskState({ latestRun: headRun });
    if (!reconciled) continue;
    if (reconciled.outcome === "stopped" || reconciled.outcome === "failed") {
      const stopLabel = reconciled.outcome === "stopped" ? "已停止" : "失败";
      events.push({
        idempotencyKey: buildReceiptIdempotencyKey({
          projectRoot: snapshot.projectRoot,
          taskKey,
          kind: "failed",
          sourceVersion: `run:${headRun.id}:${headRun.status}:${headRun.closedAt ?? ""}:${headRun.exitCode ?? ""}`,
          isWindows,
        }),
        kind: "failed",
        taskLabel,
        workspaceName: null,
        worktreePath: headRun.isolationPath,
        runId: headRun.id,
        sourceKind: "workspace",
        sourceRef: headRun.isolationPath,
        title: `「${taskLabel}」${stopLabel}`,
        summary: `依据：${reconciled.basis}`,
        occurredAt: headRun.closedAt || nowIso,
      });
    } else {
      events.push({
        idempotencyKey: buildReceiptIdempotencyKey({
          projectRoot: snapshot.projectRoot,
          taskKey,
          kind: "unknown_status",
          sourceVersion: `run:${headRun.id}:${headRun.closedAt ?? headRun.status}`,
          isWindows,
        }),
        kind: "unknown_status",
        taskLabel,
        workspaceName: null,
        worktreePath: headRun.isolationPath,
        runId: headRun.id,
        sourceKind: "workspace",
        sourceRef: headRun.isolationPath,
        title: `「${taskLabel}」状态未知 · 可核对`,
        summary: `${reconciled.basis}；可点击「核对」重新读取运行与会话状态`,
        occurredAt: headRun.closedAt || nowIso,
      });
    }
  }

  return {
    hasActiveTask,
    events,
    taskStates,
  };
}
