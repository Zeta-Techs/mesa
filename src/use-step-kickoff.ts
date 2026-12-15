import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { FANOUT_STORAGE_PREFIX } from "./fan-out";
import { IS_WINDOWS } from "./hotkeys";
import { unsavedUpstreamSteps, type UnsavedUpstream } from "./kickoff-inputs";
import type { KickoffLaunch } from "./kickoff-launch";
import { pathKey, samePath } from "./path-utils";
import {
  buildWorkspaceTerminalRequest,
  startPipelineStep,
  workspaceReuseKey,
  type IntakeBridgeDecision,
} from "./pipeline-start";
import { researchToolContractMatches } from "./research-tools";
import { runIdForPath } from "./run-overview";
import { useSkillProvides, type SkillProvides } from "./skill-slots";
import { decisionGate } from "./step-decisions";
import { deriveStepStatus } from "./step-flow";
import { stepKind } from "./step-kind";
import { useAppStore } from "./store";
import { notifyTaskDraftChanged } from "./task-draft-ops";
import { openTerminalInTurn } from "./terminal-queue";
import { toast } from "./toast";
import type {
  ProjectConfigDto,
  ProjectConfigReadDto,
  ProjectDto,
  ProjectStepDto,
  SessionMetaDto,
  WorkspaceDriftDto,
  WorkspaceDto,
  WorkspaceHealthDto,
} from "./types";
import { notifyProjectChecklistChanged } from "./use-research-checklist";
import {
  pickLiveWorkspaceSession,
  pickWorkspaceResume,
  shouldResumeWorkspaceSession,
} from "./workspace-resume";
import {
  recommendStepExecutionPlacement,
  removeInlineTaskBlockForStep,
  upsertInlineTaskBlock,
  type StepExecutionPlacement,
} from "./task-revisit";

export type KickoffDialogMode = "start" | "repair" | "resume";

export type S07OptionId = "inline_here" | "new_chat" | "resume_task" | "repair_task_md" | "later";

export interface S07KickoffOption {
  id: S07OptionId;
  label: string;
  description?: string;
  recommended?: boolean;
  worktreePath?: string;
}

export interface StepRecoveryProbe {
  /** 同项目同步骤当前活跃且未合入（!mergedAt）的工作区；无则 null */
  activeWorkspace: WorkspaceDto | null;
  /** activeWorkspace 根下是否已有非空 TASK.md */
  hasWorkspaceTaskMd: boolean;
  /** activeWorkspace 里仍在运行的会话（pickLiveWorkspaceSession） */
  liveSession: { agentId: string; sessionId: string } | null;
  /** activeWorkspace 里已退出但可接回的最近会话（pickWorkspaceResume） */
  resumableSession: { agentId: string; sessionId: string } | null;
}

export interface StepKickoffOutcome {
  ok: boolean;
  mode: KickoffDialogMode;
  worktreePath?: string;
  reuseKey?: string;
  error?: string;
}

export interface MesaKickoffStatusCardItem {
  id: string;
  projectRoot: string;
  stepName: string;
  workspaceName: string;
  worktreePath: string;
  reuseKey: string;
  kind: "started" | "resumed";
  startedAt: number;
  collapsed: boolean;
}

export interface TaskMdWriteFailureState {
  stepIndex: number;
  step: ProjectStepDto;
  workspace: WorkspaceDto;
  message: string;
  lastConfirm: {
    taskMd: string;
    launch: KickoffLaunch | null;
    decisionPauseAcknowledged: boolean;
    intake?: IntakeBridgeDecision;
    fanOut?: boolean;
  };
}

export interface S07ChoiceState {
  stepIndex: number;
  step: ProjectStepDto;
  cfg: ProjectConfigDto;
  project: ProjectDto | null;
  probe: StepRecoveryProbe;
  options: S07KickoffOption[];
  loading: boolean;
}

export interface KickoffDialogState {
  index: number;
  originCardId: string | null;
  mode: KickoffDialogMode;
  placement?: StepExecutionPlacement;
  existingWorkspace: WorkspaceDto | null;
  cfgOverride?: ProjectConfigDto | null;
  projectOverride?: ProjectDto | null;
  workspacesOverride?: WorkspaceDto[] | null;
  healthOverride?: Record<string, WorkspaceHealthDto | undefined> | null;
  driftOverride?: Record<string, WorkspaceDriftDto | undefined> | null;
}

// ===== 模块级「项目 + 步骤」在途开工防重表（A21） =====

const inFlightStepKickoffs = new Map<string, Promise<StepKickoffOutcome>>();

/**
 * 计算按「项目 + 步骤」唯一标识在途开工请求的防重键：
 * 项目路径经 `pathKey(projectPath, isWindows)` 规范化（Windows 折叠盘符大小写与斜杠），
 * 步骤优先取绑定 `workspaceName`，为空时回退 `name`。
 */
export function stepKickoffKey(
  projectPath: string,
  step: Pick<ProjectStepDto, "name" | "workspaceName">,
  isWindows = IS_WINDOWS,
): string {
  const projKey = pathKey(projectPath, isWindows);
  const stepId = step.workspaceName?.trim() || step.name.trim();
  if (!projKey || !stepId) return "";
  return `${projKey}::${stepId}`;
}

/** 查询指定项目与步骤是否已有在途开工请求（供跨组件与群聊派活复用） */
export function getInFlightStepKickoff(
  projectPath: string,
  step: Pick<ProjectStepDto, "name" | "workspaceName">,
  isWindows = IS_WINDOWS,
): Promise<StepKickoffOutcome> | null {
  const key = stepKickoffKey(projectPath, step, isWindows);
  return key ? (inFlightStepKickoffs.get(key) ?? null) : null;
}

/**
 * 按「项目 + 步骤」合并并发开工请求：
 * 同一 tick 内连点或跨入口并发触发同一项目同一步骤开工时，直接返回在途 Promise，绝不发第二次 `create_workspace`。
 */
export function coalesceStepKickoff(
  projectPath: string,
  step: Pick<ProjectStepDto, "name" | "workspaceName">,
  runner: () => Promise<StepKickoffOutcome>,
  isWindows = IS_WINDOWS,
): Promise<StepKickoffOutcome> {
  const key = stepKickoffKey(projectPath, step, isWindows);
  if (key) {
    const existing = inFlightStepKickoffs.get(key);
    if (existing) return existing;
  }
  const task = runner().finally(() => {
    if (key && inFlightStepKickoffs.get(key) === task) {
      inFlightStepKickoffs.delete(key);
    }
  });
  if (key) {
    inFlightStepKickoffs.set(key, task);
  }
  return task;
}

// ===== S07 推荐理由与可用选项纯函数 =====

/**
 * 按步骤类型生成 S07「新对话执行」的一句话推荐理由（纯函数）：
 * 优先按 `stepKind(step, provides)`（技能槽 + 预期产物）判定，无技能自定义步骤按工作区名/步骤名关键词兜底。
 */
export function recommendNewChatReason(
  step: Pick<ProjectStepDto, "name" | "workspaceName" | "skills" | "expectedArtifacts">,
  provides: SkillProvides = {},
): string {
  const kind = stepKind(step, provides);
  if (kind === "search") {
    return "检索会产生较多中间记录，建议单独开一段对话";
  }
  if (kind === "notes") {
    return "精读文献会展开较长原文与逐篇笔记，建议单独开一段对话";
  }
  if (kind === "outline" || kind === "writing" || kind === "final") {
    return "撰写与核对稿件需要干净独立的上下文，建议单独开一段对话";
  }
  if (kind === "clean" || kind === "experiment" || kind === "analysis") {
    return "数据处理与分析会产生较多脚本输出，建议单独开一段对话";
  }
  const tag = `${step.workspaceName ?? ""} ${step.name ?? ""}`;
  if (/检索|筛选|search|screen/i.test(tag)) {
    return "检索会产生较多中间记录，建议单独开一段对话";
  }
  if (/精读|阅读|笔记|note/i.test(tag)) {
    return "精读文献会展开较长原文与逐篇笔记，建议单独开一段对话";
  }
  if (/大纲|框架|初稿|写作|撰写|润色|定稿|投稿|返修|outline|draft|writ|manuscript|rebuttal/i.test(tag)) {
    return "撰写与核对稿件需要干净独立的上下文，建议单独开一段对话";
  }
  return "这一步在独立工作区执行并留存待审成果，建议单独开一段对话";
}

/**
 * 根据工作区列表、工作树根下 `TASK.md` 内容与会话列表判定步骤恢复/接回状态（纯函数）：
 * - 已有活跃未合入工作区但无 `TASK.md` → 需补写任务书恢复；
 * - 已有活跃未合入工作区且有 `TASK.md`，按 `shouldResumeWorkspaceSession` + `pickLiveWorkspaceSession` / `pickWorkspaceResume` 判定可接回会话。
 */
export function evaluateStepRecoveryProbe(input: {
  projectPath: string;
  step: Pick<ProjectStepDto, "name" | "workspaceName">;
  workspaces: readonly WorkspaceDto[];
  workspaceTaskMd: string | null | undefined;
  sessions: readonly SessionMetaDto[];
  isWindows?: boolean;
}): StepRecoveryProbe {
  const isWindows = input.isWindows ?? false;
  const wsName = input.step.workspaceName?.trim() || input.step.name.trim();
  const activeWorkspace = wsName
    ? (input.workspaces.find(
        (w) =>
          samePath(w.repoPath, input.projectPath, isWindows) &&
          w.name === wsName &&
          w.status === "active" &&
          !w.mergedAt,
      ) ?? null)
    : null;
  if (!activeWorkspace) {
    return { activeWorkspace: null, hasWorkspaceTaskMd: false, liveSession: null, resumableSession: null };
  }
  const hasWorkspaceTaskMd =
    typeof input.workspaceTaskMd === "string" && input.workspaceTaskMd.trim().length > 0;
  if (!hasWorkspaceTaskMd) {
    return { activeWorkspace, hasWorkspaceTaskMd: false, liveSession: null, resumableSession: null };
  }
  const wantsResume = shouldResumeWorkspaceSession({ hasPrompt: false, resumeSession: true });
  const liveSession = wantsResume
    ? pickLiveWorkspaceSession([...input.sessions], activeWorkspace.name, input.projectPath, isWindows)
    : null;
  const resumableSession =
    wantsResume && !liveSession
      ? pickWorkspaceResume([...input.sessions], activeWorkspace.name, input.projectPath, isWindows)
      : null;
  return { activeWorkspace, hasWorkspaceTaskMd: true, liveSession, resumableSession };
}

/**
 * 派生 S07「开工方式」当前可用选项（纯函数，T10 启用「在这里做」与「新对话执行」按 §05 推荐）：
 * - 活跃工作区存在但缺 `TASK.md`：只给「在原工作区补写任务书并继续」+「稍后」；
 * - 活跃工作区已有运行中的对话（`liveSession`）：只给「继续原任务」+「稍后」（禁止同一工作区并发双写）；
 * - 其余可开工/可接回态：同时展示「在这里做」与「新对话执行」（按 `recommendStepExecutionPlacement` 标出推荐项），有 `resumableSession` 时附「继续原任务」，最后为「稍后」。
 */
export function deriveS07KickoffOptions(
  step: Pick<ProjectStepDto, "name" | "workspaceName" | "skills" | "expectedArtifacts">,
  probe: StepRecoveryProbe,
  provides: SkillProvides = {},
): S07KickoffOption[] {
  if (probe.activeWorkspace && !probe.hasWorkspaceTaskMd) {
    return [
      {
        id: "repair_task_md",
        label: "在原工作区补写任务书并继续",
        description: `原工作区已创建（${probe.activeWorkspace.worktreePath}），补写 TASK.md 后继续启动，不再重复创建工作区`,
        recommended: true,
        worktreePath: probe.activeWorkspace.worktreePath,
      },
      { id: "later", label: "稍后" },
    ];
  }
  if (probe.activeWorkspace && probe.hasWorkspaceTaskMd && probe.liveSession) {
    return [
      {
        id: "resume_task",
        label: "继续原任务",
        description: `原工作区（${probe.activeWorkspace.worktreePath}）已有进行中的任务对话，确认后接回跟进`,
        recommended: true,
        worktreePath: probe.activeWorkspace.worktreePath,
      },
      { id: "later", label: "稍后" },
    ];
  }
  const placement = recommendStepExecutionPlacement(step, provides);
  const inlineOpt: S07KickoffOption = {
    id: "inline_here",
    label: "在这里做",
    description: placement.inlineDescription,
    recommended: placement.recommended === "inline_here",
  };
  const newChatOpt: S07KickoffOption = {
    id: "new_chat",
    label: "新对话执行",
    description:
      placement.recommended === "new_chat"
        ? recommendNewChatReason(step, provides)
        : placement.newChatReason,
    recommended: placement.recommended === "new_chat",
  };
  const primaryPair =
    placement.recommended === "inline_here"
      ? [inlineOpt, newChatOpt]
      : [newChatOpt, inlineOpt];
  if (probe.activeWorkspace && probe.hasWorkspaceTaskMd && probe.resumableSession) {
    return [
      ...primaryPair,
      {
        id: "resume_task",
        label: "继续原任务",
        description: `接回原工作区（${probe.activeWorkspace.worktreePath}）上次的任务对话继续执行`,
        worktreePath: probe.activeWorkspace.worktreePath,
      },
      { id: "later", label: "稍后" },
    ];
  }
  return [...primaryPair, { id: "later", label: "稍后" }];
}

// ===== 主对话 Mesa 开工状态卡内存状态（绝不写入 CLI 会话文件，不伪装模型回答） =====

const statusCardsByProject = new Map<string, MesaKickoffStatusCardItem[]>();
const statusCardListeners = new Set<() => void>();

function notifyStatusCardListeners(): void {
  for (const fn of statusCardListeners) fn();
}

function recordMesaKickoffStatusCard(
  item: Omit<MesaKickoffStatusCardItem, "id" | "startedAt" | "collapsed">,
): void {
  const key = pathKey(item.projectRoot, IS_WINDOWS);
  if (!key) return;
  const prev = statusCardsByProject.get(key) ?? [];
  const filtered = prev.filter((c) => c.stepName !== item.stepName);
  const next: MesaKickoffStatusCardItem = {
    ...item,
    id: `${item.workspaceName || item.stepName}:${Date.now()}`,
    startedAt: Date.now(),
    collapsed: false,
  };
  statusCardsByProject.set(key, [...filtered, next]);
  notifyStatusCardListeners();
}

export function toggleMesaKickoffStatusCard(projectRoot: string, cardId: string): void {
  const key = pathKey(projectRoot, IS_WINDOWS);
  if (!key) return;
  const cur = statusCardsByProject.get(key);
  if (!cur) return;
  statusCardsByProject.set(
    key,
    cur.map((c) => (c.id === cardId ? { ...c, collapsed: !c.collapsed } : c)),
  );
  notifyStatusCardListeners();
}

export function dismissMesaKickoffStatusCard(projectRoot: string, cardId: string): void {
  const key = pathKey(projectRoot, IS_WINDOWS);
  if (!key) return;
  const cur = statusCardsByProject.get(key);
  if (!cur) return;
  statusCardsByProject.set(
    key,
    cur.filter((c) => c.id !== cardId),
  );
  notifyStatusCardListeners();
}

function clearMesaKickoffStatusCardForStep(projectRoot: string, stepName: string): void {
  const key = pathKey(projectRoot, IS_WINDOWS);
  if (!key) return;
  const cur = statusCardsByProject.get(key);
  if (!cur) return;
  const next = cur.filter((c) => c.stepName !== stepName);
  if (next.length === cur.length) return;
  statusCardsByProject.set(key, next);
  notifyStatusCardListeners();
}

export function useMesaKickoffStatusCards(projectRoot: string | null | undefined): readonly MesaKickoffStatusCardItem[] {
  const key = projectRoot ? pathKey(projectRoot, IS_WINDOWS) : "";
  const [, setTick] = useState(0);
  useEffect(() => {
    const listener = () => setTick((t) => t + 1);
    statusCardListeners.add(listener);
    return () => {
      statusCardListeners.delete(listener);
    };
  }, []);
  return key ? (statusCardsByProject.get(key) ?? []) : [];
}

// ===== 探测辅助 =====

async function loadUpstreamHealthAndDrift(
  projectPath: string,
  workspaces: readonly WorkspaceDto[],
): Promise<{
  health: Record<string, WorkspaceHealthDto | undefined>;
  drift: Record<string, WorkspaceDriftDto | undefined>;
}> {
  const activeMine = workspaces.filter(
    (w) => samePath(w.repoPath, projectPath, IS_WINDOWS) && w.status === "active",
  );
  const [healthPairs, driftPairs] = await Promise.all([
    Promise.all(
      activeMine.map(async (ws) => {
        const h = await invoke<WorkspaceHealthDto | null>("workspace_health", { id: ws.id }).catch(
          () => null,
        );
        return [ws.id, h ?? undefined] as const;
      }),
    ),
    Promise.all(
      activeMine.map(async (ws) => {
        const d = await invoke<WorkspaceDriftDto | null>("workspace_drift", { id: ws.id }).catch(
          () => null,
        );
        return [ws.id, d ?? undefined] as const;
      }),
    ),
  ]);
  return {
    health: Object.fromEntries(healthPairs),
    drift: Object.fromEntries(driftPairs),
  };
}

async function probeStepKickoffState(
  projectPath: string,
  step: ProjectStepDto,
  workspacesHint?: readonly WorkspaceDto[] | null,
): Promise<{ workspaces: WorkspaceDto[]; probe: StepRecoveryProbe }> {
  const rawWs =
    workspacesHint ??
    (await invoke<WorkspaceDto[] | null>("list_workspaces").catch(() => [] as WorkspaceDto[]));
  const workspaces = (Array.isArray(rawWs) ? [...rawWs] : []).filter((w) =>
    samePath(w.repoPath, projectPath, IS_WINDOWS),
  );
  const wsName = step.workspaceName?.trim() || step.name.trim();
  const candidateWs = wsName
    ? (workspaces.find((w) => w.name === wsName && w.status === "active" && !w.mergedAt) ?? null)
    : null;
  if (!candidateWs) {
    return {
      workspaces,
      probe: evaluateStepRecoveryProbe({
        projectPath,
        step,
        workspaces,
        workspaceTaskMd: null,
        sessions: [],
        isWindows: IS_WINDOWS,
      }),
    };
  }
  const wsMd = await invoke<string | null>("read_workspace_task_md", {
    worktreePath: candidateWs.worktreePath,
  }).catch(() => null);
  const hasMd = typeof wsMd === "string" && wsMd.trim().length > 0;
  const sessions = hasMd
    ? await invoke<SessionMetaDto[] | null>("list_sessions")
        .then((list) => (Array.isArray(list) ? list : []))
        .catch(() => [] as SessionMetaDto[])
    : [];
  return {
    workspaces,
    probe: evaluateStepRecoveryProbe({
      projectPath,
      step,
      workspaces,
      workspaceTaskMd: wsMd,
      sessions,
      isWindows: IS_WINDOWS,
    }),
  };
}

function extractAttachedWorkspace(reason: unknown): WorkspaceDto | null {
  if (typeof reason === "object" && reason !== null && "workspace" in reason) {
    const ws = (reason as { workspace?: unknown }).workspace;
    if (
      typeof ws === "object" &&
      ws !== null &&
      typeof (ws as WorkspaceDto).worktreePath === "string"
    ) {
      return ws as WorkspaceDto;
    }
  }
  return null;
}

// ===== 共用开工控制器 Hook =====

export interface UseStepKickoffOptions {
  projectPath: string;
  project?: ProjectDto | null;
  cfg?: ProjectConfigDto | null;
  onCfgChange?: (next: ProjectConfigDto) => void;
  workspaces?: readonly WorkspaceDto[];
  health?: Record<string, WorkspaceHealthDto | undefined>;
  drift?: Record<string, WorkspaceDriftDto | undefined>;
  onRefresh?: () => Promise<void> | void;
  /** 项目页显式传入自定义开终端回调；不传且 `background=true` 时走后台标签 + 主对话 Mesa 状态卡 */
  onOpenTerminal?: (
    ws: WorkspaceDto,
    initialPrompt?: string,
    opts?: { autoStart?: boolean; launch?: KickoffLaunch },
  ) => void | Promise<void>;
  onError?: (msg: string) => void;
  /** 主对话 / 右栏发起为 true：新标签带 `background: true` 打开、留在主对话并展示 Mesa 状态卡 */
  background?: boolean;
  /** 页面可见性（项目页离开时自动收起弹层） */
  pageVisible?: boolean;
  /** 正式启动或接回成功后的额外回调（如收起 S04 邀请卡、重读右栏任务书） */
  onKickoffSucceeded?: (outcome: StepKickoffOutcome) => void;
}

export function useStepKickoff({
  projectPath,
  project = null,
  cfg = null,
  onCfgChange,
  workspaces,
  health,
  drift,
  onRefresh,
  onOpenTerminal,
  onError,
  background = false,
  pageVisible,
  onKickoffSucceeded,
}: UseStepKickoffOptions) {
  const skillProvides = useSkillProvides();
  const terminalRunInputs = useAppStore((s) => s.terminalRunInputs);
  const setPage = useAppStore((s) => s.setPage);
  const setWorkspaceReviewRequest = useAppStore((s) => s.setWorkspaceReviewRequest);

  const [startingIndex, setStartingIndex] = useState<number | null>(null);
  const [s07State, setS07State] = useState<S07ChoiceState | null>(null);
  const [dialogState, setDialogState] = useState<KickoffDialogState | null>(null);
  const [taskWriteFailure, setTaskWriteFailure] = useState<TaskMdWriteFailureState | null>(null);
  const [kickoffError, setKickoffError] = useState<string | null>(null);

  const currentProjectRef = useRef(projectPath);
  currentProjectRef.current = projectPath;
  const prevProjectRef = useRef(projectPath);
  const probeSeqRef = useRef(0);

  // 切换项目时立即销毁旧项目的 S07 选择、开工弹层与错误条，作废迟到响应
  useEffect(() => {
    if (!samePath(prevProjectRef.current, projectPath, IS_WINDOWS)) {
      prevProjectRef.current = projectPath;
      probeSeqRef.current += 1;
      setStartingIndex(null);
      setS07State(null);
      setDialogState(null);
      setTaskWriteFailure(null);
      setKickoffError(null);
    }
  }, [projectPath]);

  // 项目页离开时收起弹层（保持原 ProjectGroup leftPage 语义）
  const prevVisibleRef = useRef(pageVisible);
  useEffect(() => {
    const leftPage = pageVisible === false && prevVisibleRef.current !== false;
    prevVisibleRef.current = pageVisible;
    if (leftPage) {
      probeSeqRef.current += 1;
      setS07State(null);
      setDialogState(null);
    }
  }, [pageVisible]);

  const reportError = useCallback(
    (msg: string) => {
      if (onError) {
        onError(msg);
      } else {
        setKickoffError(msg);
      }
    },
    [onError],
  );

  /** 项目页直接打开开工确认弹层（若已有未合入工作区且缺 TASK.md，自动切为补写恢复模式） */
  const startStep = useCallback(
    (index: number, originCardId: string | null = null) => {
      if (!projectPath || !cfg) return;
      const step = cfg.steps[index];
      if (!step) return;
      setKickoffError(null);
      const wsName = step.workspaceName?.trim() || step.name.trim();
      const activeWs =
        (workspaces ?? []).find(
          (w) =>
            samePath(w.repoPath, projectPath, IS_WINDOWS) &&
            w.name === wsName &&
            w.status === "active" &&
            !w.mergedAt,
        ) ?? null;
      if (!activeWs) {
        setDialogState({
          index,
          originCardId,
          mode: "start",
          existingWorkspace: null,
        });
        return;
      }
      const targetProject = projectPath;
      const seq = ++probeSeqRef.current;
      void invoke<string | null>("read_workspace_task_md", {
        worktreePath: activeWs.worktreePath,
      })
        .catch(() => null)
        .then((wsMd) => {
          if (
            seq !== probeSeqRef.current ||
            !samePath(currentProjectRef.current, targetProject, IS_WINDOWS)
          ) {
            return;
          }
          const hasMd = typeof wsMd === "string" && wsMd.trim().length > 0;
          setDialogState({
            index,
            originCardId,
            mode: hasMd ? "start" : "repair",
            existingWorkspace: activeWs,
          });
        });
    },
    [projectPath, cfg, workspaces],
  );

  /** 主对话 S04「直接开始」与右栏「开工」：先原地弹出 S07 选项，不跳项目页 */
  const openS07Choice = useCallback(
    async (target?: { stepIndex?: number; stepName?: string }) => {
      if (!projectPath) return;
      const targetProject = projectPath;
      const seq = ++probeSeqRef.current;
      setKickoffError(null);

      try {
        const [cfgRead, rawProjects] = await Promise.all([
          invoke<ProjectConfigReadDto | null>("read_project_config", { path: targetProject }),
          project
            ? Promise.resolve([project])
            : invoke<ProjectDto[] | null>("list_projects").catch(() => [] as ProjectDto[]),
        ]);
        if (
          seq !== probeSeqRef.current ||
          !samePath(currentProjectRef.current, targetProject, IS_WINDOWS)
        ) {
          return;
        }
        const resolvedCfg = cfgRead?.config ?? cfg;
        if (!resolvedCfg || resolvedCfg.steps.length === 0) {
          reportError("当前项目尚未配置研究步骤");
          return;
        }
        const resolvedProject =
          project ??
          (Array.isArray(rawProjects)
            ? (rawProjects.find((p) => samePath(p.path, targetProject, IS_WINDOWS)) ?? null)
            : null);

        let stepIndex = 0;
        if (target?.stepName) {
          const found = resolvedCfg.steps.findIndex((s) => s.name === target.stepName);
          if (found >= 0) stepIndex = found;
        } else if (target?.stepIndex != null && resolvedCfg.steps[target.stepIndex]) {
          stepIndex = target.stepIndex;
        }
        const step = resolvedCfg.steps[stepIndex];
        if (!step) return;

        const { probe } = await probeStepKickoffState(targetProject, step);
        if (
          seq !== probeSeqRef.current ||
          !samePath(currentProjectRef.current, targetProject, IS_WINDOWS)
        ) {
          return;
        }
        const options = deriveS07KickoffOptions(step, probe, skillProvides);
        setS07State({
          stepIndex,
          step,
          cfg: resolvedCfg,
          project: resolvedProject,
          probe,
          options,
          loading: false,
        });
      } catch (reason) {
        if (
          seq === probeSeqRef.current &&
          samePath(currentProjectRef.current, targetProject, IS_WINDOWS)
        ) {
          reportError(`读取步骤状态失败：${String(reason)}`);
        }
      }
    },
    [projectPath, project, cfg, skillProvides, reportError],
  );

  /** 在 S07 选择一项：稍后直接关闭（0 写盘）；其余全部进入同一个 KickoffConfirmDialog 核对门槛 */
  const selectS07Option = useCallback(
    async (optionId: S07OptionId) => {
      if (!s07State) return;
      if (optionId === "later") {
        setS07State(null);
        return;
      }
      const chosenS07 = s07State;
      const targetProject = projectPath;
      const seq = ++probeSeqRef.current;
      setS07State({ ...chosenS07, loading: true });

      const rawWs = await invoke<WorkspaceDto[] | null>("list_workspaces").catch(
        () => [] as WorkspaceDto[],
      );
      if (
        seq !== probeSeqRef.current ||
        !samePath(currentProjectRef.current, targetProject, IS_WINDOWS)
      ) {
        return;
      }
      const mine = (Array.isArray(rawWs) ? rawWs : []).filter((w) =>
        samePath(w.repoPath, targetProject, IS_WINDOWS),
      );
      const { health: probedHealth, drift: probedDrift } = await loadUpstreamHealthAndDrift(
        targetProject,
        mine,
      );
      if (
        seq !== probeSeqRef.current ||
        !samePath(currentProjectRef.current, targetProject, IS_WINDOWS)
      ) {
        return;
      }

      const mode: KickoffDialogMode =
        optionId === "repair_task_md"
          ? "repair"
          : optionId === "resume_task"
            ? "resume"
            : "start";
      const placement: StepExecutionPlacement =
        optionId === "inline_here" ? "inline_here" : "new_chat";
      setS07State(null);
      setDialogState({
        index: chosenS07.stepIndex,
        originCardId: null,
        mode,
        placement,
        existingWorkspace: chosenS07.probe.activeWorkspace,
        cfgOverride: chosenS07.cfg,
        projectOverride: chosenS07.project,
        workspacesOverride: mine,
        healthOverride: probedHealth,
        driftOverride: probedDrift,
      });
    },
    [s07State, projectPath],
  );

  const executeKickoff = useCallback(
    async (params: {
      index: number;
      step: ProjectStepDto;
      activeCfg: ProjectConfigDto;
      mode: KickoffDialogMode;
      placement?: StepExecutionPlacement;
      existingWorkspace: WorkspaceDto | null;
      taskMd: string;
      launch: KickoffLaunch | null;
      decisionPauseAcknowledged: boolean;
      intake?: IntakeBridgeDecision;
      fanOut?: boolean;
    }): Promise<StepKickoffOutcome> => {
      const targetProject = projectPath;
      const {
        index,
        step,
        activeCfg,
        mode,
        placement = "new_chat",
        existingWorkspace,
        taskMd,
        launch,
        decisionPauseAcknowledged,
        intake,
        fanOut = false,
      } = params;

      const existingInFlight = getInFlightStepKickoff(targetProject, step, IS_WINDOWS);
      if (existingInFlight) {
        return existingInFlight;
      }

      setStartingIndex(index);
      setKickoffError(null);

      return coalesceStepKickoff(
        targetProject,
        step,
        async (): Promise<StepKickoffOutcome> => {
          try {
            if (mode === "resume") {
              if (!existingWorkspace) {
                throw new Error(`未找到「${step.name}」可接回的原工作区`);
              }
              const gate = decisionGate(step, taskMd);
              if (gate.blocked) {
                throw new Error(`本步骤处于硬暂停，尚有未授权决策：${gate.missing.join("、")}`);
              }
              if (gate.needsAck && !decisionPauseAcknowledged) {
                throw new Error(
                  `本步骤只允许准备或无依赖工作，请先确认：${gate.missing.join("、") || "仅允许准备"}`,
                );
              }
              if (taskMd.trim() && !researchToolContractMatches(step, taskMd)) {
                throw new Error("任务书工具合同与当前步骤不一致，请重新核对后再继续");
              }
              if (launch && step.skills.length > 0) {
                const checks = await invoke<
                  { name: string; detail: string; blocking: boolean }[]
                >("research_tool_preflight", {
                  projectRoot: targetProject,
                  stepName: step.name,
                  agent: launch.agentId,
                });
                const blocked = checks.filter((c) => c.blocking);
                if (blocked.length > 0) {
                  throw new Error(blocked.map((c) => `${c.name}：${c.detail}`).join("；"));
                }
              }

              await onRefresh?.();
              const req = await buildWorkspaceTerminalRequest(existingWorkspace, undefined, {
                autoStart: Boolean(launch?.profileId),
                launch: launch ?? undefined,
                resumeSession: true,
              });
              const reuseKey = req.reuseKey ?? workspaceReuseKey(existingWorkspace);
              const st = useAppStore.getState();
              st.setPendingTerminal({
                ...req,
                ...(background ? { background: true } : {}),
              });
              if (!background) {
                st.setPage("terminal");
              } else {
                recordMesaKickoffStatusCard({
                  projectRoot: targetProject,
                  stepName: step.name,
                  workspaceName: existingWorkspace.name,
                  worktreePath: existingWorkspace.worktreePath,
                  reuseKey,
                  kind: "resumed",
                });
              }
              setTaskWriteFailure(null);
              notifyProjectChecklistChanged(targetProject);
              notifyTaskDraftChanged(targetProject, step.name);
              useAppStore.getState().bumpProjectsVersion();
              const outcome: StepKickoffOutcome = {
                ok: true,
                mode: "resume",
                worktreePath: existingWorkspace.worktreePath,
                reuseKey,
              };
              onKickoffSucceeded?.(outcome);
              return outcome;
            }

            let launchedWs: WorkspaceDto | null = null;
            let launchedReuseKey = "";
            await startPipelineStep({
              projectPath: targetProject,
              step,
              cfg: activeCfg,
              taskMdOverride: taskMd,
              decisionPauseAcknowledged,
              launch,
              intakeBridge: intake,
              fanOut,
              existingWorkspace: existingWorkspace ?? undefined,
              onError: reportError,
              onOpenLanes: async (lanes, pending) => {
                await onRefresh?.();
                try {
                  localStorage.setItem(
                    `${FANOUT_STORAGE_PREFIX}${pending.worktreePath}`,
                    JSON.stringify(pending),
                  );
                } catch {
                  /* 存不下就不自动开收尾，人在各路做完后自己开 */
                }
                if (!background) {
                  useAppStore.getState().setPage("terminal");
                }
                let opened = 0;
                for (const req of lanes) {
                  const nextReq = background ? { ...req, background: true } : req;
                  if (await openTerminalInTurn(nextReq)) opened += 1;
                }
                toast(
                  opened === lanes.length
                    ? `「${step.name}」分成 ${lanes.length} 路同时做，各路做完 Mesa 会再开一路收尾。`
                    : `「${step.name}」分 ${lanes.length} 路，只开起来 ${opened} 路；没开的那几路到对话页重新开工这一步再勾分路。`,
                  opened === lanes.length ? "info" : "warning",
                );
                launchedWs =
                  existingWorkspace ??
                  ({
                    id: pending.worktreePath,
                    repoPath: targetProject,
                    repoName: "",
                    name: step.workspaceName,
                    branch: "",
                    worktreePath: pending.worktreePath,
                    baseBranch: "main",
                    portBase: 0,
                    status: "active",
                    createdAt: "",
                    archivedAt: null,
                    mergedAt: null,
                    staleUpstream: null,
                    setupResult: null,
                  } satisfies WorkspaceDto);
                launchedReuseKey = lanes[0]?.reuseKey ?? `ws:${pending.worktreePath}`;
              },
              onOpenTerminal: async (ws, initialPrompt, opts) => {
                await onRefresh?.();
                launchedWs = ws;
                if (onOpenTerminal && !background) {
                  await onOpenTerminal(ws, initialPrompt, opts);
                  launchedReuseKey = workspaceReuseKey(ws);
                  return;
                }
                const req = await buildWorkspaceTerminalRequest(ws, initialPrompt, opts);
                launchedReuseKey = req.reuseKey ?? workspaceReuseKey(ws);
                useAppStore.getState().setPendingTerminal({
                  ...req,
                  ...(background ? { background: true } : {}),
                });
                if (!background) {
                  useAppStore.getState().setPage("terminal");
                }
              },
            });

            if (launchedWs) {
              const finalWs: WorkspaceDto = launchedWs;
              const finalReuseKey = launchedReuseKey || workspaceReuseKey(finalWs);
              if (background) {
                if (placement === "inline_here") {
                  clearMesaKickoffStatusCardForStep(targetProject, step.name);
                  upsertInlineTaskBlock({
                    projectRoot: targetProject,
                    stepName: step.name,
                    workspaceName: finalWs.name,
                    worktreePath: finalWs.worktreePath,
                    reuseKey: finalReuseKey,
                    agentId: launch?.agentId ?? null,
                    model: launch?.model ?? null,
                    expanded: true,
                  });
                } else {
                  removeInlineTaskBlockForStep(targetProject, step.name);
                  recordMesaKickoffStatusCard({
                    projectRoot: targetProject,
                    stepName: step.name,
                    workspaceName: finalWs.name,
                    worktreePath: finalWs.worktreePath,
                    reuseKey: finalReuseKey,
                    kind: "started",
                  });
                }
              }
              setTaskWriteFailure(null);
              notifyProjectChecklistChanged(targetProject);
              notifyTaskDraftChanged(targetProject, step.name);
              useAppStore.getState().bumpProjectsVersion();
              const outcome: StepKickoffOutcome = {
                ok: true,
                mode,
                worktreePath: finalWs.worktreePath,
                reuseKey: finalReuseKey,
              };
              onKickoffSucceeded?.(outcome);
              return outcome;
            }

            return { ok: false, mode };
          } catch (reason) {
            const msg = reason instanceof Error ? reason.message : String(reason);
            let failedWs = extractAttachedWorkspace(reason) ?? existingWorkspace;
            if (!failedWs && msg.includes("TASK.md 写入失败")) {
              const rawList = await invoke<WorkspaceDto[] | null>("list_workspaces").catch(
                () => null,
              );
              const wsName = step.workspaceName?.trim() || step.name.trim();
              failedWs =
                (Array.isArray(rawList) ? rawList : []).find(
                  (w) =>
                    samePath(w.repoPath, targetProject, IS_WINDOWS) &&
                    w.name === wsName &&
                    w.status === "active" &&
                    !w.mergedAt,
                ) ?? null;
            }
            if (samePath(currentProjectRef.current, targetProject, IS_WINDOWS)) {
              if (failedWs && msg.includes("TASK.md 写入失败")) {
                setTaskWriteFailure({
                  stepIndex: index,
                  step,
                  workspace: failedWs,
                  message: msg,
                  lastConfirm: {
                    taskMd,
                    launch,
                    decisionPauseAcknowledged,
                    intake,
                    fanOut,
                  },
                });
              }
              reportError(msg);
            }
            return { ok: false, mode, error: msg };
          } finally {
            if (samePath(currentProjectRef.current, targetProject, IS_WINDOWS)) {
              setStartingIndex(null);
              setDialogState(null);
            }
          }
        },
        IS_WINDOWS,
      );
    },
    [projectPath, onRefresh, onOpenTerminal, background, reportError, onKickoffSucceeded],
  );

  const confirmDialogKickoff = useCallback(
    (
      taskMd: string,
      launch: KickoffLaunch | null,
      decisionPauseAcknowledged: boolean,
      intake?: IntakeBridgeDecision,
      fanOut?: boolean,
    ) => {
      if (!dialogState) return;
      const activeCfg = dialogState.cfgOverride ?? cfg;
      const step = activeCfg?.steps[dialogState.index];
      if (!activeCfg || !step) return;
      void executeKickoff({
        index: dialogState.index,
        step,
        activeCfg,
        mode: dialogState.mode,
        placement: dialogState.placement,
        existingWorkspace: dialogState.existingWorkspace,
        taskMd,
        launch,
        decisionPauseAcknowledged,
        intake,
        fanOut,
      });
    },
    [dialogState, cfg, executeKickoff],
  );

  /** 错误提示条「重试补写」：直接在已创建的原工作区补写 TASK.md 后继续启动，不调 create_workspace */
  const retryTaskMdRepair = useCallback(async () => {
    if (!taskWriteFailure) return;
    const targetProject = projectPath;
    const latestRead = await invoke<ProjectConfigReadDto | null>("read_project_config", {
      path: targetProject,
    }).catch(() => null);
    const activeCfg = latestRead?.config ?? cfg;
    if (!activeCfg) return;
    const idx =
      activeCfg.steps.findIndex((s) => s.name === taskWriteFailure.step.name) >= 0
        ? activeCfg.steps.findIndex((s) => s.name === taskWriteFailure.step.name)
        : taskWriteFailure.stepIndex;
    const step = activeCfg.steps[idx] ?? taskWriteFailure.step;
    const { lastConfirm } = taskWriteFailure;
    await executeKickoff({
      index: idx,
      step,
      activeCfg,
      mode: "repair",
      existingWorkspace: taskWriteFailure.workspace,
      taskMd: lastConfirm.taskMd,
      launch: lastConfirm.launch,
      decisionPauseAcknowledged: lastConfirm.decisionPauseAcknowledged,
      intake: lastConfirm.intake,
      fanOut: lastConfirm.fanOut,
    });
  }, [taskWriteFailure, projectPath, cfg, executeKickoff]);

  const openFailedWorkspaceFolder = useCallback(() => {
    if (!taskWriteFailure?.workspace.worktreePath) return;
    void invoke("reveal_in_folder", { path: taskWriteFailure.workspace.worktreePath }).catch(
      (err) => reportError(`无法打开工作区目录：${String(err)}`),
    );
  }, [taskWriteFailure, reportError]);

  const activeDialogCfg = dialogState?.cfgOverride ?? cfg;
  const activeDialogProject = dialogState?.projectOverride ?? project;
  const activeDialogWorkspaces = dialogState?.workspacesOverride ?? workspaces ?? [];
  const activeDialogHealth = dialogState?.healthOverride ?? health ?? {};
  const activeDialogDrift = dialogState?.driftOverride ?? drift ?? {};

  const unsavedUpstream = useMemo<UnsavedUpstream[]>(() => {
    if (!dialogState || !activeDialogCfg) return [];
    return unsavedUpstreamSteps(activeDialogCfg.steps, dialogState.index, (i) => {
      const step = activeDialogCfg.steps[i];
      if (!step) return null;
      const st = deriveStepStatus(
        step,
        activeDialogWorkspaces,
        activeDialogHealth,
        activeDialogDrift,
        terminalRunInputs,
        IS_WINDOWS,
      );
      return { key: st.key, worktreePath: st.ws?.worktreePath ?? null };
    });
  }, [
    dialogState,
    activeDialogCfg,
    activeDialogWorkspaces,
    activeDialogHealth,
    activeDialogDrift,
    terminalRunInputs,
  ]);

  const openUpstreamReview = useCallback(
    (upstream: UnsavedUpstream) => {
      setDialogState(null);
      setWorkspaceReviewRequest({
        worktreePath: upstream.worktreePath,
        runId: runIdForPath(terminalRunInputs, upstream.worktreePath, IS_WINDOWS),
        action: upstream.status === "blocked" ? "resolve-conflict" : undefined,
        requestId: crypto.randomUUID(),
      });
      setPage("terminal");
    },
    [terminalRunInputs, setWorkspaceReviewRequest, setPage],
  );

  return {
    projectPath,
    startingIndex,
    s07State,
    dialogState,
    activeDialogCfg,
    activeDialogProject,
    unsavedUpstream,
    taskWriteFailure,
    kickoffError,
    onCfgChange,
    startStep,
    openS07Choice,
    selectS07Option,
    closeS07: () => setS07State(null),
    closeDialog: () => setDialogState(null),
    confirmDialogKickoff,
    openUpstreamReview,
    retryTaskMdRepair,
    openFailedWorkspaceFolder,
    dismissFailure: () => {
      setTaskWriteFailure(null);
      setKickoffError(null);
    },
  };
}

export type StepKickoffController = ReturnType<typeof useStepKickoff>;
