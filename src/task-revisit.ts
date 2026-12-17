/**
 * 科研主对话「就地执行 / 新对话执行」推荐、任务块状态派生与四态回访继续纯逻辑
 * （T10，对应 docs/design-research-main-chat.md §05、§07、§09 T10，验收 A22、A23）：
 * - S07 推荐纯函数 `recommendStepExecutionPlacement`：批量读/检索文献、长计算与实验运行、独立评审/盲审推荐「新对话执行」，其余推荐「在这里做」；
 * - 任务块状态派生 `deriveInlineTaskStatus`：仅从现有运行标签、Run 记录与工作区健康度派生真实阶段，绝不编造百分比；
 * - 回访与继续纯判定 `decideTaskRevisit`：严格按 ① 同一执行仍活跃（只聚焦/展开，绝不起第二写者）→ ② 已关闭可恢复（接回原会话）→ ③ 已归档 / ④ 会话不可恢复（先给原因依据，确认后带 `relay_brief` 交接单另开）顺序判定。
 */
import { invoke } from "@tauri-apps/api/core";
import { composeRelayPrompt } from "./chat-relay.ts";
import { IS_WINDOWS } from "./hotkeys.ts";
import { pathKey, pathWithin, samePath } from "./path-utils.ts";
import { buildWorkspaceTerminalRequest, workspaceReuseKey } from "./pipeline-start.ts";
import { stepSlotKey, taskBindingLaunch } from "./project-agents.ts";
import type { RunOverviewInput } from "./run-overview.ts";
import type { SkillProvides } from "./skill-slots.ts";
import { CONTINUE_STEP_PROMPT } from "./step-decisions.ts";
import { stepKind } from "./step-kind.ts";
import { useAppStore } from "./store.ts";
import {
  AGENTS,
  type ProjectStepDto,
  type RunDto,
  type SessionMetaDto,
  type WorkspaceDto,
  type WorkspaceHealthDto,
} from "./types.ts";

interface HandoffBriefResult {
  filePath: string;
  summary: string;
}
import { notifyProjectChecklistChanged } from "./use-research-checklist.ts";
import { continueRoute } from "./workspace-resume.ts";

export type StepExecutionPlacement = "inline_here" | "new_chat";

export interface StepPlacementRecommendation {
  recommended: StepExecutionPlacement;
  /** 被推荐为 `new_chat` 时的具体理由，或 `new_chat` 作为备选项时的说明 */
  newChatReason: string;
  /** 「在这里做」的安全与展示说明（§05：执行前写明在独立工作区运行，结果回到这里） */
  inlineDescription: string;
}

const INLINE_PLACEMENT_DESCRIPTION =
  "在独立工作区运行，结果回到这里；原时间线内直接展开进展与补充要求";

/**
 * 按 §05「什么时刻才建议换会话」第 3、4 条判定步骤推荐的执行展示方式（纯函数）：
 * - 批量检索/读文献、长计算/实验运行、独立评审/盲审、跨阶段整稿生成 → 推荐 `new_chat` 并给出具体理由；
 * - 其余步骤（如综述大纲、实验设计、数据清洗、图表分析、单步改稿/润色等）→ 推荐 `inline_here`（「在这里做」）。
 */
export function recommendStepExecutionPlacement(
  step: Pick<ProjectStepDto, "name" | "workspaceName" | "skills" | "expectedArtifacts">,
  provides: SkillProvides = {},
): StepPlacementRecommendation {
  const kind = stepKind(step, provides);
  const tag = `${step.workspaceName ?? ""} ${step.name ?? ""} ${(step.skills ?? []).join(" ")}`;

  if (/独立评审|盲审|同行评议|模拟审稿|独立核验|blind[-_ ]?review|independent[-_ ]?review|peer[-_ ]?review/i.test(tag)) {
    return {
      recommended: "new_chat",
      newChatReason: "独立评审需要与主对话隔离上下文，建议单独开一段对话",
      inlineDescription: INLINE_PLACEMENT_DESCRIPTION,
    };
  }
  if (kind === "search" || /检索|筛选|批量.*文献|lit-search|literature\s+search/i.test(tag)) {
    return {
      recommended: "new_chat",
      newChatReason: "检索会产生较多中间记录，建议单独开一段对话",
      inlineDescription: INLINE_PLACEMENT_DESCRIPTION,
    };
  }
  if (kind === "notes" || /精读|批量读|逐篇笔记|lit-notes/i.test(tag)) {
    return {
      recommended: "new_chat",
      newChatReason: "精读文献会展开较长原文与逐篇笔记，建议单独开一段对话",
      inlineDescription: INLINE_PLACEMENT_DESCRIPTION,
    };
  }
  if (
    kind === "experiment" ||
    /长计算|耗时计算|实验运行|批量计算|仿真|训练|experiment|simulation|benchmark/i.test(tag)
  ) {
    return {
      recommended: "new_chat",
      newChatReason: "长计算与实验运行耗时较长且输出量大，建议单独开一段对话",
      inlineDescription: INLINE_PLACEMENT_DESCRIPTION,
    };
  }
  if (/跨阶段出稿|整篇成稿/i.test(tag)) {
    return {
      recommended: "new_chat",
      newChatReason: "跨阶段出稿篇幅较长且需要干净上下文，建议单独开一段对话",
      inlineDescription: INLINE_PLACEMENT_DESCRIPTION,
    };
  }

  let fallbackNewChatReason = "单独打开任务标签跟进，主对话只保留轻量状态提示";
  if (kind === "outline" || kind === "writing" || kind === "final") {
    fallbackNewChatReason = "撰写与核对稿件也可单独开一段对话以保持独立上下文";
  } else if (kind === "clean" || kind === "analysis") {
    fallbackNewChatReason = "数据处理与脚本输出较多时也可单独开一段对话查看";
  }
  return {
    recommended: "inline_here",
    newChatReason: fallbackNewChatReason,
    inlineDescription: INLINE_PLACEMENT_DESCRIPTION,
  };
}

// ===== 任务块真实状态派生（§07「任务状态与交互」，不编造百分比） =====

export type InlineTaskStatusKind =
  | "preparing"
  | "running"
  | "awaiting"
  | "review"
  | "saved"
  | "failed"
  | "stopped"
  | "unknown"
  | "ended";

export interface InlineTaskDisplayStatus {
  kind: InlineTaskStatusKind;
  label: string;
  /** 是否存在正在运行的执行写者 */
  active: boolean;
  /** 停止 / 失败 / 状态未知时的可验证凭据依据 */
  basis?: string | null;
}

const UNVERIFIED_INLINE_CRASH_RE =
  /异常退出.*未能正常收尾|状态未知|未找到退出凭据|unverified/i;

function inlineRunVerifiedBasis(run: RunDto): string | null {
  const reason = run.closeReason?.trim() ?? "";
  const hasVerifiedReason = reason.length > 0 && !UNVERIFIED_INLINE_CRASH_RE.test(reason);
  const hasExitCode = run.exitCode !== null && run.exitCode !== undefined;
  if (!hasVerifiedReason && !hasExitCode) return null;
  const parts: string[] = [];
  if (hasVerifiedReason) parts.push(reason);
  if (hasExitCode) parts.push(`退出码 ${run.exitCode}`);
  return parts.join(" · ");
}

export function deriveInlineTaskStatus(input: {
  worktreePath: string;
  reuseKey?: string | null;
  liveInputs: readonly RunOverviewInput[];
  latestRun?: RunDto | null;
  workspace?: WorkspaceDto | null;
  health?: Pick<WorkspaceHealthDto, "readyToMerge" | "conflict"> | null;
  /** 无前端标签时对未收尾 `local_cli` Run 探测 `pty_id_for_run` 的结果：`false` 表示进程已不在 */
  ptyAlive?: boolean | null;
  isWindows?: boolean;
}): InlineTaskDisplayStatus {
  const isWindows = input.isWindows ?? false;
  const matchingTabs = input.liveInputs.filter(
    (r) =>
      !r.preview &&
      ((input.reuseKey && r.reuseKey === input.reuseKey) ||
        (r.cwd && pathWithin(r.cwd, input.worktreePath, isWindows))),
  );
  const liveAgentTab = matchingTabs.find((r) => r.running && !r.shell) ?? null;

  if (liveAgentTab) {
    if (liveAgentTab.attention === "confirm") {
      return { kind: "awaiting", label: "等你处理", active: true };
    }
    return { kind: "running", label: "进行中", active: true };
  }

  const run = input.latestRun ?? null;
  if (
    run &&
    !run.closedAt &&
    (run.status === "created" || run.status === "starting" || run.status === "running")
  ) {
    if (input.ptyAlive === false) {
      return {
        kind: "unknown",
        label: "状态未知 · 可核对",
        active: false,
        basis: "未检测到运行中进程，且运行记录尚未写入退出凭据",
      };
    }
    if (run.status === "created" || run.status === "starting") {
      return { kind: "preparing", label: "准备中", active: true };
    }
    return { kind: "running", label: "进行中", active: true };
  }

  if (input.workspace?.mergedAt) {
    return { kind: "saved", label: "已保存", active: false };
  }
  if (input.health?.readyToMerge && !input.health.conflict) {
    return { kind: "review", label: "待审阅", active: false };
  }
  if (run) {
    if (run.status === "failed") {
      const basis = inlineRunVerifiedBasis(run);
      if (!basis) {
        return {
          kind: "unknown",
          label: "状态未知 · 可核对",
          active: false,
          basis: run.closeReason?.trim() || "缺少退出码或失败凭据",
        };
      }
      return { kind: "failed", label: "失败", active: false, basis };
    }
    if (run.status === "stopped") {
      const basis = inlineRunVerifiedBasis(run);
      if (!basis) {
        return {
          kind: "unknown",
          label: "状态未知 · 可核对",
          active: false,
          basis: "运行已中断，未记录退出码或停止原因",
        };
      }
      return { kind: "stopped", label: "已停止", active: false, basis };
    }
    if (run.status === "completed" || run.closedAt) {
      return { kind: "ended", label: "执行结束", active: false };
    }
  }
  if (input.workspace?.status === "archived") {
    return { kind: "stopped", label: "已归档", active: false };
  }
  return { kind: "preparing", label: "准备中", active: false };
}

// ===== 四态回访与继续判定纯函数（A23） =====

export function formatRevisitTimestamp(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${month} 月 ${day} 日 ${hh}:${mm}`;
}

function agentDisplayName(agentId: string | null | undefined): string {
  if (!agentId) return "Agent";
  return AGENTS.find((a) => a.id === agentId)?.label ?? agentId;
}

export interface TaskRevisitInput {
  projectRoot: string;
  stepName: string;
  workspaceName: string;
  worktreePath?: string | null;
  reuseKey?: string | null;
  workspace: WorkspaceDto | null;
  terminalRunInputs: readonly RunOverviewInput[];
  runs: readonly RunDto[];
  sessions: readonly SessionMetaDto[];
  /** 步骤当前绑定或目标 Agent（为空时沿用上次会话 Agent） */
  targetAgentId?: string | null;
  isWindows?: boolean;
}

export type TaskRevisitDecision =
  | {
      kind: "active";
      action: "focus_or_expand";
      requiresConfirm: false;
      basis: string;
      tabId: string | null;
      runId: string | null;
      worktreePath: string;
    }
  | {
      kind: "resumable";
      action: "resume_session";
      requiresConfirm: false;
      basis: string;
      agentId: string;
      sessionId: string;
      workspace: WorkspaceDto;
    }
  | {
      kind: "archived";
      action: "handoff_new";
      requiresConfirm: true;
      basis: string;
      workspace: WorkspaceDto | null;
      sourceSession: SessionMetaDto | null;
      sourceRun: RunDto | null;
    }
  | {
      kind: "unrecoverable";
      action: "handoff_new";
      requiresConfirm: true;
      reason: "missing_session_file" | "agent_changed" | "no_prior_session" | "missing_workspace";
      basis: string;
      workspace: WorkspaceDto | null;
      sourceSession: SessionMetaDto | null;
      sourceRun: RunDto | null;
    };

/**
 * 按 A23 规格严格顺序判定「继续」行为（纯函数）：
 * ① 同一执行仍活跃（`terminalRunInputs` 存活非 shell 标签 / `session.live` / `RunDto` 未关闭）→ 只展开或聚焦现有任务块，绝不起第二写者；
 * ② 已关闭但能恢复（活跃工作区 + 原会话未归档且文件存活 + `continueRoute === "resume"`）→ 接回原会话；
 * ③ 已归档（工作区已归档或原会话已归档）→ 先说明原因与时间依据，用户确认后带交接单另开；
 * ④ 会话文件不可恢复（源文件缺失/失效 `alive === false`、无会话文件、或换绑了另一家 Agent 无法同协议接回）→ 先说明原因依据，用户确认后带交接单另开。
 */
export function decideTaskRevisit(input: TaskRevisitInput): TaskRevisitDecision {
  const isWindows = input.isWindows ?? false;
  const ws = input.workspace;
  const effectiveWorktree = (ws?.worktreePath ?? input.worktreePath ?? "").trim();
  const effectiveWsName = (ws?.name || input.workspaceName || input.stepName).trim();
  const effectiveReuseKey =
    input.reuseKey?.trim() || (ws ? workspaceReuseKey(ws) : effectiveWorktree ? `ws:${effectiveWorktree}` : "");

  const wsSessions = [...input.sessions]
    .filter(
      (s) =>
        !s.internal &&
        s.workspace === effectiveWsName &&
        samePath(s.projectPath, input.projectRoot, isWindows),
    )
    .sort((a, b) => ((a.updatedAt ?? "") < (b.updatedAt ?? "") ? 1 : -1));

  const wsRuns = [...input.runs]
    .filter(
      (r) =>
        !r.internal &&
        ((effectiveWorktree && samePath(r.isolationPath, effectiveWorktree, isWindows)) ||
          (effectiveReuseKey && r.reuseKey === effectiveReuseKey)),
    )
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));

  const latestRun = wsRuns[0] ?? null;

  // ① 同一执行仍活跃：存活非 shell 标签 / 外部存活 CLI 会话 / 未关闭 Run
  const liveTab =
    input.terminalRunInputs.find(
      (r) =>
        !r.preview &&
        r.running &&
        !r.shell &&
        ((effectiveReuseKey && r.reuseKey === effectiveReuseKey) ||
          (effectiveWorktree && r.cwd && pathWithin(r.cwd, effectiveWorktree, isWindows))),
    ) ?? null;

  if (liveTab) {
    const who = agentDisplayName(liveTab.agentId || latestRun?.agent);
    return {
      kind: "active",
      action: "focus_or_expand",
      requiresConfirm: false,
      basis: `当前「${input.stepName}」的执行会话（${who}）仍在运行中，已直接展开当前任务块，不重复启动写者`,
      tabId: liveTab.tabId,
      runId: liveTab.runId ?? latestRun?.id ?? null,
      worktreePath: effectiveWorktree || liveTab.cwd,
    };
  }

  const liveSession = wsSessions.find((s) => !s.archived && s.live) ?? null;
  if (liveSession) {
    const when = formatRevisitTimestamp(liveSession.updatedAt);
    return {
      kind: "active",
      action: "focus_or_expand",
      requiresConfirm: false,
      basis: `原会话（${agentDisplayName(liveSession.agent)}${when ? `，${when}` : ""}）进程仍在运行中，直接展开当前任务块`,
      tabId: null,
      runId: latestRun?.id ?? null,
      worktreePath: effectiveWorktree,
    };
  }

  if (
    latestRun &&
    !latestRun.closedAt &&
    (latestRun.status === "created" ||
      latestRun.status === "starting" ||
      latestRun.status === "running")
  ) {
    const when = formatRevisitTimestamp(latestRun.createdAt);
    return {
      kind: "active",
      action: "focus_or_expand",
      requiresConfirm: false,
      basis: `运行记录显示「${input.stepName}」（${agentDisplayName(latestRun.agent)}${when ? `，${when} 启动` : ""}）尚未结束，直接展开当前任务块`,
      tabId: null,
      runId: latestRun.id,
      worktreePath: effectiveWorktree || latestRun.isolationPath,
    };
  }

  // 工作区自身已归档 → ③ archived
  if (ws && ws.status === "archived") {
    const when = formatRevisitTimestamp(ws.archivedAt || ws.createdAt);
    const priorSess = wsSessions[0] ?? null;
    return {
      kind: "archived",
      action: "handoff_new",
      requiresConfirm: true,
      basis: `原工作区「${ws.name}」${when ? `于 ${when} ` : ""}已归档，不能直接在旧会话上继续写入`,
      workspace: ws,
      sourceSession: priorSess,
      sourceRun: latestRun,
    };
  }

  if (!ws) {
    return {
      kind: "unrecoverable",
      action: "handoff_new",
      requiresConfirm: true,
      reason: "missing_workspace",
      basis: `未找到「${input.stepName}」的原工作区目录，无法接回原会话`,
      workspace: null,
      sourceSession: wsSessions[0] ?? null,
      sourceRun: latestRun,
    };
  }

  // ② 已关闭但能恢复：工作区 active + 会话未归档且文件存活（alive !== false && filePath 非空）
  const aliveUnarchivedSessions = wsSessions.filter(
    (s) => !s.archived && s.alive !== false && Boolean(s.filePath && s.filePath.trim()),
  );
  if (aliveUnarchivedSessions.length > 0) {
    const candidate = aliveUnarchivedSessions[0]!;
    const effectiveAgent = input.targetAgentId?.trim() || candidate.agent;
    const route = continueRoute(
      aliveUnarchivedSessions,
      effectiveWsName,
      input.projectRoot,
      effectiveAgent,
      false,
      isWindows,
    );
    if (route.kind === "resume") {
      const when = formatRevisitTimestamp(candidate.updatedAt);
      return {
        kind: "resumable",
        action: "resume_session",
        requiresConfirm: false,
        basis: `原会话（${agentDisplayName(candidate.agent)}${when ? `，${when}` : ""}）已关闭且记录完整，可直接接回继续`,
        agentId: effectiveAgent,
        sessionId: route.sessionId,
        workspace: ws,
      };
    }
    if (route.kind === "carry") {
      const when = formatRevisitTimestamp(candidate.updatedAt);
      return {
        kind: "unrecoverable",
        action: "handoff_new",
        requiresConfirm: true,
        reason: "agent_changed",
        basis: `原会话${when ? `（${when}）` : ""}由 ${agentDisplayName(route.source.agent)} 执行，当前已切换为 ${agentDisplayName(effectiveAgent)}，不能直接接回原会话`,
        workspace: ws,
        sourceSession: candidate,
        sourceRun: latestRun,
      };
    }
  }

  // ③ 原会话已归档
  const archivedSession = wsSessions.find((s) => s.archived) ?? null;
  if (archivedSession) {
    const when = formatRevisitTimestamp(archivedSession.updatedAt || archivedSession.createdAt);
    return {
      kind: "archived",
      action: "handoff_new",
      requiresConfirm: true,
      basis: `原会话${when ? ` ${when}` : ""} 已归档，不能直接接回原会话`,
      workspace: ws,
      sourceSession: archivedSession,
      sourceRun: latestRun,
    };
  }

  // ④ 会话文件缺失/损坏/不可恢复
  const deadSession =
    wsSessions.find((s) => s.alive === false || !s.filePath || !s.filePath.trim()) ?? null;
  if (deadSession) {
    const when = formatRevisitTimestamp(deadSession.updatedAt || deadSession.createdAt);
    return {
      kind: "unrecoverable",
      action: "handoff_new",
      requiresConfirm: true,
      reason: "missing_session_file",
      basis: `原会话${when ? `（${when}）` : ""}的会话文件不可恢复（源文件已缺失或失效）`,
      workspace: ws,
      sourceSession: deadSession,
      sourceRun: latestRun,
    };
  }

  if (latestRun) {
    const when = formatRevisitTimestamp(latestRun.closedAt || latestRun.createdAt);
    return {
      kind: "unrecoverable",
      action: "handoff_new",
      requiresConfirm: true,
      reason: "missing_session_file",
      basis: `上次运行${when ? `（${when}）` : ""}未留下可恢复的会话文件，无法直接接回原会话`,
      workspace: ws,
      sourceSession: null,
      sourceRun: latestRun,
    };
  }

  return {
    kind: "unrecoverable",
    action: "handoff_new",
    requiresConfirm: true,
    reason: "no_prior_session",
    basis: `工作区「${ws.name}」尚无历史会话记录，无法接回旧会话`,
    workspace: ws,
    sourceSession: null,
    sourceRun: null,
  };
}

// ===== 主对话时间线就地任务块内存状态（纯 Mesa 界面元素，绝不写入主对话 CLI 会话文件） =====

export interface InlineTaskBlockItem {
  id: string;
  projectRoot: string;
  stepName: string;
  workspaceName: string;
  worktreePath: string;
  reuseKey: string;
  agentId: string | null;
  model: string | null;
  startedAt: number;
  expanded: boolean;
}

const inlineBlocksByProject = new Map<string, InlineTaskBlockItem[]>();
const inlineBlockListeners = new Set<() => void>();

function notifyInlineBlockListeners(): void {
  for (const fn of inlineBlockListeners) fn();
}

export function getInlineTaskBlocks(
  projectRoot: string | null | undefined,
  isWindows = IS_WINDOWS,
): readonly InlineTaskBlockItem[] {
  const key = projectRoot ? pathKey(projectRoot, isWindows) : "";
  return key ? (inlineBlocksByProject.get(key) ?? []) : [];
}

export function subscribeInlineTaskBlocks(listener: () => void): () => void {
  inlineBlockListeners.add(listener);
  return () => {
    inlineBlockListeners.delete(listener);
  };
}

export function upsertInlineTaskBlock(
  item: Omit<InlineTaskBlockItem, "id" | "startedAt" | "expanded"> & {
    expanded?: boolean;
  },
  isWindows = IS_WINDOWS,
): InlineTaskBlockItem | null {
  const key = pathKey(item.projectRoot, isWindows);
  if (!key) return null;
  const prev = inlineBlocksByProject.get(key) ?? [];
  const existing = prev.find(
    (b) =>
      b.stepName === item.stepName ||
      (item.workspaceName && b.workspaceName === item.workspaceName),
  );
  const nextItem: InlineTaskBlockItem = {
    id: existing?.id ?? `inline:${item.workspaceName || item.stepName}:${Date.now()}`,
    projectRoot: item.projectRoot,
    stepName: item.stepName,
    workspaceName: item.workspaceName,
    worktreePath: item.worktreePath,
    reuseKey: item.reuseKey,
    agentId: item.agentId ?? existing?.agentId ?? null,
    model: item.model ?? existing?.model ?? null,
    startedAt: existing?.startedAt ?? Date.now(),
    expanded: item.expanded ?? true,
  };
  const nextList = existing
    ? prev.map((b) => (b.id === existing.id ? nextItem : b))
    : [...prev, nextItem];
  inlineBlocksByProject.set(key, nextList);
  notifyInlineBlockListeners();
  return nextItem;
}

export function setInlineTaskBlockExpanded(
  projectRoot: string,
  blockId: string,
  expanded: boolean,
  isWindows = IS_WINDOWS,
): void {
  const key = pathKey(projectRoot, isWindows);
  if (!key) return;
  const cur = inlineBlocksByProject.get(key);
  if (!cur) return;
  inlineBlocksByProject.set(
    key,
    cur.map((b) => (b.id === blockId ? { ...b, expanded } : b)),
  );
  notifyInlineBlockListeners();
}

export function removeInlineTaskBlockForStep(
  projectRoot: string,
  stepName: string,
  isWindows = IS_WINDOWS,
): void {
  const key = pathKey(projectRoot, isWindows);
  if (!key) return;
  const cur = inlineBlocksByProject.get(key);
  if (!cur) return;
  const filtered = cur.filter((b) => b.stepName !== stepName);
  if (filtered.length === cur.length) return;
  inlineBlocksByProject.set(key, filtered);
  notifyInlineBlockListeners();
}

// ===== 回访探测与执行器（供任务块与 T03 清单「正在进行」共用） =====

export interface ProbedTaskRevisitTarget {
  projectRoot: string;
  stepName: string;
  workspaceName: string;
  worktreePath?: string | null;
  reuseKey?: string | null;
}

async function resolveStepBindingLaunch(projectRoot: string, stepName: string) {
  const { profiles } = useAppStore.getState();
  const binding = await invoke<{
    profile: string;
    model?: string | null;
    effort?: string | null;
    permissionTier?: string | null;
  } | null>("get_project_agent_binding", {
    projectRoot,
    slot: stepSlotKey(stepName),
  }).catch(() => null);
  const bound = taskBindingLaunch(profiles, binding);
  if (bound?.profileId) return bound;
  const fallback = profiles[0];
  if (!fallback) return null;
  return {
    agentId: fallback.agent,
    profileId: fallback.id,
    model: fallback.models[0] ?? "",
  };
}

/** 实时拉取工作区、运行记录与会话元数据，给出当前步骤的回访判定 */
export async function probeTaskRevisitDecision(
  target: ProbedTaskRevisitTarget,
): Promise<{
  decision: TaskRevisitDecision;
  launch: Awaited<ReturnType<typeof resolveStepBindingLaunch>>;
}> {
  const [rawWs, rawRuns, rawSessions, launch] = await Promise.all([
    invoke<WorkspaceDto[] | null>("list_workspaces").catch(() => [] as WorkspaceDto[]),
    invoke<RunDto[] | null>("run_list", { projectRoot: target.projectRoot }).catch(
      () => [] as RunDto[],
    ),
    invoke<SessionMetaDto[] | null>("list_sessions").catch(() => [] as SessionMetaDto[]),
    resolveStepBindingLaunch(target.projectRoot, target.stepName),
  ]);

  const projectWs = (Array.isArray(rawWs) ? rawWs : []).filter((w) =>
    samePath(w.repoPath, target.projectRoot, IS_WINDOWS),
  );
  const workspace =
    (target.worktreePath
      ? projectWs.find(
          (w) =>
            samePath(w.worktreePath, target.worktreePath!, IS_WINDOWS) && w.status === "active",
        )
      : null) ??
    projectWs.find((w) => w.name === target.workspaceName && w.status === "active") ??
    (target.worktreePath
      ? projectWs.find((w) => samePath(w.worktreePath, target.worktreePath!, IS_WINDOWS))
      : null) ??
    projectWs.find((w) => w.name === target.workspaceName) ??
    null;

  const decision = decideTaskRevisit({
    projectRoot: target.projectRoot,
    stepName: target.stepName,
    workspaceName: workspace?.name ?? target.workspaceName,
    worktreePath: workspace?.worktreePath ?? target.worktreePath,
    reuseKey: target.reuseKey,
    workspace,
    terminalRunInputs: useAppStore.getState().terminalRunInputs,
    runs: Array.isArray(rawRuns) ? rawRuns : [],
    sessions: Array.isArray(rawSessions) ? rawSessions : [],
    targetAgentId: launch?.agentId ?? null,
    isWindows: IS_WINDOWS,
  });

  return { decision, launch };
}

/** 执行 `resumable` 分支：接回原会话（后台拉起标签并在主对话展开任务块，不离开主对话） */
export async function executeResumableTaskRevisit(
  target: ProbedTaskRevisitTarget,
  decision: Extract<TaskRevisitDecision, { kind: "resumable" }>,
  launch: Awaited<ReturnType<typeof resolveStepBindingLaunch>>,
): Promise<void> {
  const req = await buildWorkspaceTerminalRequest(decision.workspace, undefined, {
    autoStart: true,
    resumeSession: true,
    stepLaunch: launch ?? undefined,
  });
  const reuseKey = req.reuseKey ?? workspaceReuseKey(decision.workspace);
  useAppStore.getState().setPendingTerminal({
    ...req,
    resume: req.resume ?? { agentId: decision.agentId, sessionId: decision.sessionId },
    background: true,
  });
  upsertInlineTaskBlock({
    projectRoot: target.projectRoot,
    stepName: target.stepName,
    workspaceName: decision.workspace.name,
    worktreePath: decision.workspace.worktreePath,
    reuseKey,
    agentId: req.agentId ?? decision.agentId,
    model: req.model ?? launch?.model ?? null,
    expanded: true,
  });
  notifyProjectChecklistChanged(target.projectRoot);
}

/**
 * 用户在看到 `archived` / `unrecoverable` 的原因说明后点击「带交接单另开」：
 * - 启动前重验实时状态，若此刻已存在活跃写者则只展开现有任务块，绝不同时启动两个写者；
 * - 若原工作区处于已归档未采纳状态则先 `restore_workspace` 恢复原副本；
 * - 复用后端 `relay_prepare`（`allowSameAgent: true`）或 `build_handoff_brief`（源文件缺失/空会话兜底）写出 `.ccode/handoff-*.md` 脱敏交接简报，再后台启动新会话。
 */
export async function executeConfirmedTaskHandoff(
  target: ProbedTaskRevisitTarget,
): Promise<{ mode: "focused_existing" | "handoff_started"; worktreePath: string }> {
  const { decision: liveCheck, launch } = await probeTaskRevisitDecision(target);

  if (liveCheck.kind === "active") {
    upsertInlineTaskBlock({
      projectRoot: target.projectRoot,
      stepName: target.stepName,
      workspaceName: target.workspaceName,
      worktreePath: liveCheck.worktreePath,
      reuseKey: target.reuseKey || `ws:${liveCheck.worktreePath}`,
      agentId: launch?.agentId ?? null,
      model: launch?.model ?? null,
      expanded: true,
    });
    return { mode: "focused_existing", worktreePath: liveCheck.worktreePath };
  }

  let ws = liveCheck.workspace;
  if (ws && ws.status === "archived" && !ws.mergedAt) {
    await invoke("restore_workspace", { id: ws.id });
    const reloaded = await invoke<WorkspaceDto[] | null>("list_workspaces").catch(
      () => [] as WorkspaceDto[],
    );
    ws =
      (Array.isArray(reloaded) ? reloaded : []).find(
        (w) => w.id === ws!.id && w.status === "active",
      ) ?? { ...ws, status: "active", archivedAt: null };
  }
  if (!ws || ws.status === "archived") {
    ws = await invoke<WorkspaceDto>("create_workspace", {
      repoPath: target.projectRoot,
      name: target.workspaceName,
    });
  }

  const sourceSession =
    liveCheck.kind === "archived" || liveCheck.kind === "unrecoverable"
      ? liveCheck.sourceSession
      : null;
  const sourceRun =
    liveCheck.kind === "archived" || liveCheck.kind === "unrecoverable"
      ? liveCheck.sourceRun
      : null;

  const targetAgent = launch?.agentId || sourceSession?.agent || sourceRun?.agent || "claude-code";
  let handoffPrompt = CONTINUE_STEP_PROMPT;

  if (sourceSession && sourceSession.alive !== false && sourceSession.filePath?.trim()) {
    const prepared = await invoke<{ framing?: string | null } | null>("relay_prepare", {
      source: {
        agent: sourceSession.agent,
        sessionId: sourceSession.sessionId,
        filePath: sourceSession.filePath,
        cwd: ws.worktreePath,
        title: target.stepName,
      },
      targetAgent,
      resumeSession: null,
      withWords: true,
      allowSameAgent: true,
    }).catch(() => null);
    if (prepared?.framing) {
      handoffPrompt = composeRelayPrompt(prepared.framing, CONTINUE_STEP_PROMPT);
    } else {
      const brief = await invoke<HandoffBriefResult | null>("build_handoff_brief", {
        agent: sourceSession.agent,
        sessionId: sourceSession.sessionId,
        filePath: sourceSession.filePath,
        cwd: ws.worktreePath,
        title: target.stepName,
        targetPath: null,
        untilText: null,
      }).catch(() => null);
      if (brief?.filePath) {
        handoffPrompt = `请先阅读工作区交接简报 \`${brief.filePath}\` 与 \`TASK.md\` 核对已完成内容，再继续本步骤。\n\n${CONTINUE_STEP_PROMPT}`;
      }
    }
  } else {
    const fallbackAgent = sourceSession?.agent || sourceRun?.agent || targetAgent;
    const fallbackSid = sourceSession?.sessionId || sourceRun?.sessionId || "prior-session";
    const fallbackPath = sourceSession?.filePath || "";
    const brief = await invoke<HandoffBriefResult | null>("build_handoff_brief", {
      agent: fallbackAgent,
      sessionId: fallbackSid,
      filePath: fallbackPath,
      cwd: ws.worktreePath,
      title: target.stepName,
      targetPath: null,
      untilText: null,
    }).catch(() => null);
    if (brief?.filePath) {
      handoffPrompt = `原会话记录无法直接恢复，Mesa 已生成现场交接单 \`${brief.filePath}\`（${brief.summary}）。请先核对该交接单与工作区 \`TASK.md\` 及现有文件，再继续完成本步骤。\n\n${CONTINUE_STEP_PROMPT}`;
    } else {
      handoffPrompt = `原会话记录无法直接恢复，请先阅读工作区 \`TASK.md\` 与当前已产出文件核对进展，再继续完成本步骤。\n\n${CONTINUE_STEP_PROMPT}`;
    }
  }

  const req = await buildWorkspaceTerminalRequest(ws, handoffPrompt, {
    autoStart: true,
    resumeSession: false,
    stepLaunch: launch ?? undefined,
  });
  const reuseKey = req.reuseKey ?? workspaceReuseKey(ws);
  useAppStore.getState().setPendingTerminal({
    ...req,
    resume: undefined,
    focusSession: undefined,
    initialPrompt: handoffPrompt,
    autoStart: true,
    background: true,
  });
  upsertInlineTaskBlock({
    projectRoot: target.projectRoot,
    stepName: target.stepName,
    workspaceName: ws.name,
    worktreePath: ws.worktreePath,
    reuseKey,
    agentId: req.agentId ?? targetAgent,
    model: req.model ?? launch?.model ?? null,
    expanded: true,
  });
  notifyProjectChecklistChanged(target.projectRoot);
  return { mode: "handoff_started", worktreePath: ws.worktreePath };
}
