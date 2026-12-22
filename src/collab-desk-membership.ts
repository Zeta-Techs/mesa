/**
 * 多栏协作桌「成员变更」与「布局变更」分离纯逻辑（R4 T15，对应 docs/design-research-main-chat.md §02、§03、§06 E、§11 A33/A34）：
 * - 成员集合（`memberPaneIds`）只由明确动作改变：开启协作桌、加入已有对话、邀请新模型/+加一栏、从某栏移出、结束协作，以及标签永久关闭时的清理；
 * - 布局动作（列表/多栏切换、调换栏位顺序、从「另有 N 位」切入隐藏成员、窗口缩放、切项目）一律只改 `viewMode` 或 `paneOrder`，绝不改 `memberPaneIds`；
 * - 切项目时：协作桌只归属发起它的项目作用域，切到其他项目不展示旧项目协作栏、不将新项目标签拉入协作桌，切回原项目按原成员与视图恢复；
 * - 结束协作：仅解除协作关系并回到单栏，不启动新分屏、不打开启动器、不停止或关闭任何会话。
 */

import {
  defaultPaneAlias,
  detectPaneQuotaBlock,
  extractLatestAssistantReply,
  MAX_DESK_PANES,
  type DeskPaneConfig,
  type DeskPaneSnapshot,
} from "./collab-desk.ts";
import { findWorktreeForCwd, type PersistedDeskLayout } from "./collab-desk-layout.ts";
import { pathKey } from "./path-utils.ts";
import {
  computeSpaceLayout,
  isPendingReviewReadonly,
  toggleListVsMultiLayout,
  type SpaceLayoutResult,
  type SpaceViewMode,
} from "./space-layout.ts";
import type { ChatMessageDto, CodingOverviewDto, WorkspaceDto } from "./types.ts";
import { resolveProjectRoot } from "./workspace-flow.ts";

export interface CollabDeskMembershipState {
  /** 协作桌归属项目作用域键（无活跃协作桌时为 null） */
  ownerScopeKey: string | null;
  /** 真实协作桌成员 tabId 名单（布局操作绝不修改此数组） */
  memberPaneIds: string[];
  /** 栏位展示优先顺序（调换位置、切入隐藏成员仅重排此数组） */
  paneOrder: string[];
  /** 用户视图选择：auto 按可用宽度自动决定，list 强制单栏列表，multi 强制多栏 */
  viewMode: SpaceViewMode;
}

export interface DeskLayoutProjection {
  /** 底层是否存在活跃协作桌（成员数 ≥ 2） */
  deskExists: boolean;
  /** 当前所看标签/项目是否归属这张协作桌 */
  inCurrentScope: boolean;
  /** 空间布局计算结果（可见栏上限、可见数、列表态、隐藏成员数） */
  space: SpaceLayoutResult;
  /** 按展示顺序排好且与成员集合严格一致的完整成员序列 */
  orderedMemberIds: string[];
  /** 当前项目视图下应展示的成员 tabId 列表 */
  visibleMemberIds: string[];
  /** 当前未并排显示、仍在后台保活运行的成员 tabId 列表 */
  hiddenMemberIds: string[];
}

export interface ExitDeskOutcome {
  nextState: CollabDeskMembershipState;
  nextActiveId: string;
  nextExtraPaneIds: string[];
  nextFocusedPaneId: null;
}

const PROJECT_MAIN_PREFIX = "project-main:";

function uniqueValidIds(ids: readonly string[], cap = MAX_DESK_PANES): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    const id = raw?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= cap) break;
  }
  return out;
}

/** 将 `paneOrder` 规范化为 `memberPaneIds` 的完整无重排列 */
export function normalizeDeskPaneOrder(
  memberPaneIds: readonly string[],
  paneOrder?: readonly string[] | null,
): string[] {
  const memberSet = new Set(memberPaneIds);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of paneOrder ?? []) {
    if (memberSet.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  for (const id of memberPaneIds) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function createEmptyDeskMembership(): CollabDeskMembershipState {
  return {
    ownerScopeKey: null,
    memberPaneIds: [],
    paneOrder: [],
    viewMode: "auto",
  };
}

export function createInitialDeskMembership(
  persisted?: PersistedDeskLayout | null,
  fallbackOwnerScopeKey?: string | null,
): CollabDeskMembershipState {
  if (!persisted || !Array.isArray(persisted.paneIds)) {
    return createEmptyDeskMembership();
  }
  const members = uniqueValidIds(persisted.paneIds);
  if (members.length < 2) {
    return createEmptyDeskMembership();
  }
  const viewMode: SpaceViewMode =
    persisted.viewMode === "list" || persisted.viewMode === "multi" || persisted.viewMode === "auto"
      ? persisted.viewMode
      : "auto";
  return {
    ownerScopeKey: persisted.ownerScopeKey || fallbackOwnerScopeKey || null,
    memberPaneIds: members,
    paneOrder: normalizeDeskPaneOrder(members, persisted.paneOrder),
    viewMode,
  };
}

/**
 * 计算某个标签或目录所属的项目作用域键：
 * 同一项目根及其科研工作副本、编程独立工作树、主对话复用键统一收敛到同一个 `scope:<pathKey>`，
 * 避免 `list_projects` 异步加载前后出现前缀漂移。
 */
export function resolveScopeKeyForTab(input: {
  cwd?: string | null;
  reuseKey?: string | null;
  projectPaths?: readonly string[];
  workspaces?: readonly Pick<WorkspaceDto, "repoPath" | "worktreePath">[];
  codingOverviews?: readonly CodingOverviewDto[];
  isWindows: boolean;
}): string {
  const cleanCwd = (input.cwd ?? "").trim();
  const projectPaths = input.projectPaths ?? [];
  const workspaces = input.workspaces ?? [];
  const codingOverviews = input.codingOverviews ?? [];

  if (cleanCwd && cleanCwd !== "~") {
    const resolvedProj = resolveProjectRoot(cleanCwd, projectPaths, workspaces, input.isWindows);
    if (resolvedProj) {
      return `scope:${pathKey(resolvedProj, input.isWindows)}`;
    }
    const codingWt = findWorktreeForCwd(cleanCwd, codingOverviews, input.isWindows);
    if (codingWt?.repoPath) {
      return `scope:${pathKey(codingWt.repoPath, input.isWindows)}`;
    }
  }
  if (input.reuseKey?.startsWith(PROJECT_MAIN_PREFIX)) {
    const rawKey = input.reuseKey.slice(PROJECT_MAIN_PREFIX.length).trim();
    if (rawKey) {
      return `scope:${pathKey(rawKey, input.isWindows)}`;
    }
  }
  if (cleanCwd && cleanCwd !== "~") {
    return `scope:${pathKey(cleanCwd, input.isWindows)}`;
  }
  return "scope:scratch";
}

/** 判断当前活跃标签是否处在协作桌所属项目内（成员自身含独立 `desk/*` 分支工作树一律视为桌内） */
export function isDeskInCurrentScope(
  state: CollabDeskMembershipState,
  activeTabId: string,
  activeTabScopeKey: string,
): boolean {
  if (state.memberPaneIds.length < 2) return false;
  if (activeTabId && state.memberPaneIds.includes(activeTabId)) return true;
  if (!state.ownerScopeKey) return true;
  return Boolean(activeTabScopeKey) && activeTabScopeKey === state.ownerScopeKey;
}

/** 明确动作 1：开启/重配协作桌（组合已开对话或新建多栏预设） */
export function launchDeskMembership(input: {
  paneIds: readonly string[];
  ownerScopeKey: string | null;
  viewMode?: SpaceViewMode;
}): CollabDeskMembershipState {
  const members = uniqueValidIds(input.paneIds);
  if (members.length < 2) {
    return createEmptyDeskMembership();
  }
  return {
    ownerScopeKey: input.ownerScopeKey,
    memberPaneIds: members,
    paneOrder: [...members],
    viewMode: input.viewMode ?? "auto",
  };
}

/** 明确动作 2：把一段对话显式加入当前协作桌（+加一栏 / 将当前对话加入协作） */
export function joinMemberToDesk(
  state: CollabDeskMembershipState,
  tabId: string,
  opts?: { visibleCount?: number; ownerScopeKey?: string | null },
): CollabDeskMembershipState {
  const cleanId = tabId.trim();
  if (!cleanId) return state;
  if (state.memberPaneIds.includes(cleanId)) return state;
  if (state.memberPaneIds.length >= MAX_DESK_PANES) return state;
  const nextMembers = [...state.memberPaneIds, cleanId];
  if (nextMembers.length < 2) return state;

  const baseOrder = normalizeDeskPaneOrder(state.memberPaneIds, state.paneOrder);
  let nextOrder: string[];
  const cap = opts?.visibleCount;
  if (typeof cap === "number" && cap >= 2 && baseOrder.length >= cap) {
    // 窄窗可见栏已满时，把新加入的成员插到最后一个可见槽位，方便用户当场看到新成员
    nextOrder = [...baseOrder.slice(0, cap - 1), cleanId, ...baseOrder.slice(cap - 1)];
  } else {
    nextOrder = [...baseOrder, cleanId];
  }
  return {
    ownerScopeKey: state.ownerScopeKey ?? opts?.ownerScopeKey ?? null,
    memberPaneIds: nextMembers,
    paneOrder: nextOrder,
    viewMode: state.viewMode,
  };
}

/** 明确动作 2b：通过菜单「在右侧分屏打开」把两段对话显式组入协作桌 */
export function joinSplitTabsToDesk(
  state: CollabDeskMembershipState,
  leftTabId: string,
  rightTabId: string,
  ownerScopeKey: string | null,
): CollabDeskMembershipState {
  const left = leftTabId.trim();
  const right = rightTabId.trim();
  if (!left || !right || left === right) return state;
  if (state.memberPaneIds.length >= 2 && (!state.ownerScopeKey || state.ownerScopeKey === ownerScopeKey)) {
    let next = state;
    if (!next.memberPaneIds.includes(left)) {
      next = joinMemberToDesk(next, left, { ownerScopeKey });
    }
    if (!next.memberPaneIds.includes(right)) {
      next = joinMemberToDesk(next, right, { ownerScopeKey });
    }
    return next.viewMode === "list" ? { ...next, viewMode: "auto" } : next;
  }
  return launchDeskMembership({
    paneIds: [left, right],
    ownerScopeKey,
    viewMode: "auto",
  });
}

export type SplitPairPlan =
  | { kind: "desk"; state: CollabDeskMembershipState }
  | { kind: "plain"; reason: "desk_full" | "narrow" };

/**
 * 点「并排」就要当场看到这两段对话并排（2026-12-22 走查：窄窗下停在列表视图，还得再点「多栏视图」）：
 * - 放得下两栏：照常组入协作桌，这两段不在可见栏里时提到最前；
 * - 放不下两栏、桌上只有这两段：直接用多栏视图；
 * - 桌上还有别人而窗口窄，或桌已满：不动成员名单，只把这两段并排看。
 */
export function planSplitPair(
  state: CollabDeskMembershipState,
  leftTabId: string,
  rightTabId: string,
  ownerScopeKey: string | null,
  maxVisiblePanes: number,
): SplitPairPlan {
  const joined = joinSplitTabsToDesk(state, leftTabId, rightTabId, ownerScopeKey);
  const members = joined.memberPaneIds;
  if (!members.includes(leftTabId) || !members.includes(rightTabId)) {
    return { kind: "plain", reason: "desk_full" };
  }
  if (joined.viewMode === "multi") return { kind: "desk", state: joined };
  if (maxVisiblePanes < 2) {
    return members.length === 2
      ? { kind: "desk", state: setDeskViewMode(joined, "multi") }
      : { kind: "plain", reason: "narrow" };
  }
  const order = normalizeDeskPaneOrder(members, joined.paneOrder);
  const shown = order.slice(0, maxVisiblePanes);
  if (shown.includes(leftTabId) && shown.includes(rightTabId)) return { kind: "desk", state: joined };
  const rest = order.filter((id) => id !== leftTabId && id !== rightTabId);
  return { kind: "desk", state: { ...joined, paneOrder: [leftTabId, rightTabId, ...rest] } };
}

/** 明确动作 3：从协作桌移出某一成员（保留原会话继续运行；不足 2 位时自动结束协作） */
export function removeMemberFromDesk(
  state: CollabDeskMembershipState,
  tabId: string,
): CollabDeskMembershipState {
  if (!state.memberPaneIds.includes(tabId)) return state;
  const nextMembers = state.memberPaneIds.filter((id) => id !== tabId);
  if (nextMembers.length < 2) {
    return createEmptyDeskMembership();
  }
  return {
    ownerScopeKey: state.ownerScopeKey,
    memberPaneIds: nextMembers,
    paneOrder: normalizeDeskPaneOrder(
      nextMembers,
      state.paneOrder.filter((id) => id !== tabId),
    ),
    viewMode: state.viewMode,
  };
}

/** 明确动作 4：结束协作（解除协作关系，不关标签、不停运行、不新建分屏） */
export function exitDeskMembership(): CollabDeskMembershipState {
  return createEmptyDeskMembership();
}

/** 计算「结束协作」后的完整界面状态变换（列表视图与多栏视图行为完全一致） */
export function computeExitDeskOutcome(input: {
  state: CollabDeskMembershipState;
  activeTabId: string;
  focusedTabId?: string | null;
}): ExitDeskOutcome {
  const keepActive =
    input.focusedTabId && input.state.memberPaneIds.includes(input.focusedTabId)
      ? input.focusedTabId
      : input.activeTabId;
  return {
    nextState: exitDeskMembership(),
    nextActiveId: keepActive,
    nextExtraPaneIds: [],
    nextFocusedPaneId: null,
  };
}

/** 标签生命周期同步：仅剔除已被永久关闭的 tabId，绝不把可见栏自动并入成员 */
export function pruneClosedTabsFromDesk(
  state: CollabDeskMembershipState,
  openTabIds: ReadonlySet<string>,
): CollabDeskMembershipState {
  if (state.memberPaneIds.length === 0) return state;
  if (state.memberPaneIds.every((id) => openTabIds.has(id))) return state;
  const nextMembers = state.memberPaneIds.filter((id) => openTabIds.has(id));
  if (nextMembers.length < 2) {
    return createEmptyDeskMembership();
  }
  return {
    ownerScopeKey: state.ownerScopeKey,
    memberPaneIds: nextMembers,
    paneOrder: normalizeDeskPaneOrder(
      nextMembers,
      state.paneOrder.filter((id) => openTabIds.has(id)),
    ),
    viewMode: state.viewMode,
  };
}

/** 布局动作 1：直接设置视图模式（仅改布局，绝不修改 `memberPaneIds`） */
export function setDeskViewMode(
  state: CollabDeskMembershipState,
  nextViewMode: SpaceViewMode,
): CollabDeskMembershipState {
  if (state.memberPaneIds.length < 2 || state.viewMode === nextViewMode) return state;
  return {
    ...state,
    viewMode: nextViewMode,
  };
}

/** 布局动作 2：列表 ↔ 多栏一键切换（复用 toggleListVsMultiLayout 仅改布局，绝不修改 `memberPaneIds`） */
export function toggleDeskViewMode(
  state: CollabDeskMembershipState,
  currentlyListMode: boolean,
): CollabDeskMembershipState {
  if (state.memberPaneIds.length < 2) return state;
  const activeId = state.paneOrder[0] ?? state.memberPaneIds[0] ?? "";
  const toggled = toggleListVsMultiLayout({
    memberPaneIds: state.memberPaneIds,
    activeId,
    currentExtraPaneIds: currentlyListMode ? [] : state.memberPaneIds.slice(1),
  });
  const nextMode: SpaceViewMode = toggled.nextListMode ? "list" : "multi";
  return setDeskViewMode(state, nextMode);
}

/** 布局动作 3：调换两位成员的展示栏位顺序（仅改 `paneOrder`，绝不修改 `memberPaneIds`） */
export function swapDeskPaneOrder(
  state: CollabDeskMembershipState,
  tabIdA: string,
  tabIdB: string,
): CollabDeskMembershipState {
  if (
    state.memberPaneIds.length < 2 ||
    !tabIdA ||
    !tabIdB ||
    tabIdA === tabIdB ||
    !state.memberPaneIds.includes(tabIdA) ||
    !state.memberPaneIds.includes(tabIdB)
  ) {
    return state;
  }
  const order = normalizeDeskPaneOrder(state.memberPaneIds, state.paneOrder);
  const idxA = order.indexOf(tabIdA);
  const idxB = order.indexOf(tabIdB);
  if (idxA < 0 || idxB < 0 || idxA === idxB) return state;
  const nextOrder = [...order];
  nextOrder[idxA] = tabIdB;
  nextOrder[idxB] = tabIdA;
  return {
    ...state,
    paneOrder: nextOrder,
  };
}

/**
 * 布局动作 4：从「另有 N 位」或待审批胶囊将一位隐藏成员切入当前可见区
 * （被换下的成员仍在 `memberPaneIds` 中保持后台运行，绝不修改 `memberPaneIds`）。
 */
export function revealHiddenDeskMember(
  state: CollabDeskMembershipState,
  hiddenTabId: string,
  visibleCount: number,
  replaceTabId?: string | null,
): CollabDeskMembershipState {
  if (state.memberPaneIds.length < 2 || !state.memberPaneIds.includes(hiddenTabId)) {
    return state;
  }
  const order = normalizeDeskPaneOrder(state.memberPaneIds, state.paneOrder);
  const cap = Math.max(1, Math.min(order.length, visibleCount));
  const currentIdx = order.indexOf(hiddenTabId);
  if (currentIdx >= 0 && currentIdx < cap) {
    return state;
  }
  if (cap === 1) {
    const rest = order.filter((id) => id !== hiddenTabId);
    return {
      ...state,
      paneOrder: [hiddenTabId, ...rest],
    };
  }
  const visibleSlice = order.slice(0, cap);
  const targetVictim =
    replaceTabId && visibleSlice.includes(replaceTabId)
      ? replaceTabId
      : visibleSlice[cap - 1]!;
  return swapDeskPaneOrder(state, targetVictim, hiddenTabId);
}

/** 按布局计算器与项目归属派生当前可见栏与隐藏成员（纯函数，无副作用） */
export function deriveDeskLayoutProjection(input: {
  state: CollabDeskMembershipState;
  activeTabId: string;
  activeTabScopeKey: string;
  viewportWidth: number;
  rightPaneOpen: boolean;
  rightPaneWidth?: number;
}): DeskLayoutProjection {
  const { state, activeTabId, activeTabScopeKey } = input;
  const deskExists = state.memberPaneIds.length >= 2;
  const orderedMemberIds = deskExists
    ? normalizeDeskPaneOrder(state.memberPaneIds, state.paneOrder)
    : [];
  const space = computeSpaceLayout({
    viewportWidth: input.viewportWidth,
    rightPaneOpen: input.rightPaneOpen,
    rightPaneWidth: input.rightPaneWidth,
    memberCount: Math.max(1, orderedMemberIds.length),
    viewMode: state.viewMode,
  });

  if (!deskExists) {
    return {
      deskExists: false,
      inCurrentScope: false,
      space,
      orderedMemberIds: [],
      visibleMemberIds: [],
      hiddenMemberIds: [],
    };
  }

  const inCurrentScope = isDeskInCurrentScope(state, activeTabId, activeTabScopeKey);
  if (!inCurrentScope) {
    return {
      deskExists: true,
      inCurrentScope: false,
      space,
      orderedMemberIds,
      visibleMemberIds: [],
      hiddenMemberIds: orderedMemberIds,
    };
  }

  if (space.listMode) {
    const activeIsMember = orderedMemberIds.includes(activeTabId);
    const visibleMemberIds = activeIsMember ? [activeTabId] : [];
    const hiddenMemberIds = activeIsMember
      ? orderedMemberIds.filter((id) => id !== activeTabId)
      : orderedMemberIds;
    return {
      deskExists: true,
      inCurrentScope: true,
      space: {
        ...space,
        hiddenMemberCount: hiddenMemberIds.length,
      },
      orderedMemberIds,
      visibleMemberIds,
      hiddenMemberIds,
    };
  }

  const visibleMemberIds = orderedMemberIds.slice(0, space.visibleCount);
  const hiddenMemberIds = orderedMemberIds.slice(space.visibleCount);
  return {
    deskExists: true,
    inCurrentScope: true,
    space: {
      ...space,
      hiddenMemberCount: hiddenMemberIds.length,
    },
    orderedMemberIds,
    visibleMemberIds,
    hiddenMemberIds,
  };
}

/** 校验待放行跨栏指令是否仍指向创建时的同一接收会话（tabId + runId + generation） */
export function isDeliveryTargetSessionMatch(
  delivery: {
    targetTabId: string;
    targetRunId?: string | null;
    targetGeneration?: number | null;
  },
  pane: {
    tabId: string;
    runId?: string | null;
    generation?: number | null;
  },
): boolean {
  if (delivery.targetTabId !== pane.tabId) return false;
  if (delivery.targetRunId !== undefined && (delivery.targetRunId ?? null) !== (pane.runId ?? null)) {
    return false;
  }
  if (delivery.targetGeneration != null && delivery.targetGeneration !== (pane.generation ?? 1)) {
    return false;
  }
  return true;
}

export interface DeskSnapshotTabInput {
  id: string;
  initialAgentId?: string | null;
  initialTitle?: string | null;
  initialCwd?: string | null;
  initialModel?: string | null;
  effort?: string | null;
  permission?: "discuss" | "write_tree";
  readonly?: boolean;
  permissionMode?: string | null;
  nativeMode?: boolean;
  reviewLifecycle?: string | null;
  runId?: string | null;
}

export interface DeskSnapshotStatusInput {
  running?: boolean;
  agentId?: string | null;
  title?: string | null;
  modelSeen?: string | null;
  model?: string | null;
  launchModel?: string | null;
  cwd?: string | null;
  attention?: string | null;
  runId?: string | null;
  startedAt?: number | null;
  profileId?: string | null;
  sessionId?: string | null;
}

export interface DeskSnapshotSessionInput {
  agentId?: string | null;
  sessionId?: string | null;
  pendingReply?: boolean;
  conv?: readonly ChatMessageDto[];
  launchPick?: {
    agentId?: string | null;
    profileId?: string | null;
    model?: string | null;
    effort?: string | null;
  } | null;
  channel?: {
    kind?: string | null;
    turn?: { status?: string | null } | null;
  } | null;
  connIssue?: { kind: string; retrying: boolean; text: string } | null;
  quotaLimitHint?: { currentName: string } | null;
}

export interface DeskSavedGrant {
  deskId: string;
  generation: number;
  runId: string | null;
  revision: number;
  tier: string;
}

/**
 * 按真实会话身份（`tabId + runId + generation + grantRevision`）构建全桌成员快照（纯函数）：
 * - 按 `memberPaneIds` 生成，与当前屏幕栏位顺序无关；
 * - 隐藏成员保持 `running / busy / awaitingConfirm / permissionTier / grantRevision`，仅 `visible` 为 false。
 */
export function buildDeskPaneSnapshots(input: {
  deskActive: boolean;
  inCurrentScope: boolean;
  deskId: string;
  blindRevealed: boolean;
  memberPaneIds: readonly string[];
  visiblePaneIds: readonly string[];
  tabs: readonly DeskSnapshotTabInput[];
  statuses: Record<string, DeskSnapshotStatusInput | undefined>;
  sessionByTab: Record<string, DeskSnapshotSessionInput | undefined>;
  paneMeta: Record<
    string,
    (Omit<DeskPaneConfig, "tabId"> & { blindReviewId?: string | null }) | undefined
  >;
  autoBranches: Record<string, string | undefined>;
  grants: Record<string, DeskSavedGrant | undefined>;
  submittedReviewerTabIds?: ReadonlySet<string>;
}): DeskPaneSnapshot[] {
  if (!input.deskActive) return [];
  const seenAliases: string[] = [];
  return input.memberPaneIds.map((tid, idx) => {
    const tab = input.tabs.find((x) => x.id === tid);
    const st = input.statuses[tid];
    const sess = input.sessionByTab[tid];
    const isRunning = Boolean(st?.running);
    const agentId = isRunning
      ? (st?.agentId ?? sess?.agentId ?? tab?.initialAgentId ?? "claude-code")
      : (sess?.launchPick?.agentId ?? sess?.agentId ?? st?.agentId ?? tab?.initialAgentId ?? "claude-code");
    const meta = input.paneMeta[tid];
    const autoAlias = defaultPaneAlias(agentId, st?.title ?? tab?.initialTitle, seenAliases);
    const alias =
      !isRunning &&
      !meta?.customAlias &&
      sess?.launchPick?.agentId &&
      sess.launchPick.agentId !== tab?.initialAgentId
        ? autoAlias
        : (meta?.alias || autoAlias);
    seenAliases.push(alias);
    const model = isRunning
      ? (st?.modelSeen || st?.model || st?.launchModel || sess?.launchPick?.model || tab?.initialModel || "")
      : (sess?.launchPick?.model || st?.model || st?.launchModel || tab?.initialModel || "");
    const cwd = st?.cwd ?? tab?.initialCwd ?? "";
    const busy = Boolean(
      st?.attention === "working" ||
        sess?.pendingReply ||
        sess?.channel?.turn?.status === "running",
    );
    const awaitingConfirm = Boolean(
      st?.attention === "confirm" ||
        sess?.channel?.turn?.status === "awaiting_approval",
    );
    const branch = meta?.branch ?? input.autoBranches[tid] ?? null;
    const reviewReadonly = isPendingReviewReadonly(tab?.reviewLifecycle);
    const runId = st?.runId ?? tab?.runId ?? null;
    const generation = st?.startedAt ?? 1;
    const saved = input.grants[tid];
    const grant =
      saved?.deskId === input.deskId && saved.generation === generation && saved.runId === runId
        ? saved
        : null;
    const permissionTier =
      reviewReadonly || tab?.readonly
        ? "discuss"
        : (grant?.tier ?? (tab?.permission === "discuss" ? "discuss" : (tab?.permissionMode ?? "ask")));
    const nativeMode = sess?.channel?.kind
      ? ["acp", "claude-native", "codex", "opencode", "qwen"].includes(sess.channel.kind)
      : tab?.nativeMode !== false;
    const isolatedWorktree = Boolean(meta?.branch || (branch && branch.startsWith("desk/")));
    const profileId = isRunning
      ? (st?.profileId || null)
      : (sess?.launchPick?.profileId || st?.profileId || null);
    const sessionId = sess?.sessionId ?? st?.sessionId ?? null;
    const quotaBlocked = detectPaneQuotaBlock({
      connIssue: sess?.connIssue ?? null,
      quotaLimitHint: sess?.quotaLimitHint ?? null,
    });
    const explicitReviewId = meta?.blindReviewId?.trim() || null;
    const isIndependentReviewer = Boolean(explicitReviewId);
    const effectivePermissionTier = isIndependentReviewer ? "discuss" : permissionTier;
    return {
      tabId: tid,
      alias,
      canCommand: !meta?.blind && !isIndependentReviewer && (meta?.canCommand ?? idx === 0),
      blindReviewRound: explicitReviewId ?? (meta?.blind ? input.deskId : null),
      blindSubmitted: isIndependentReviewer
        ? Boolean(input.submittedReviewerTabIds?.has(tid))
        : Boolean(meta?.blind && input.blindRevealed),
      agentId,
      model,
      effort: sess?.launchPick?.effort ?? tab?.effort ?? null,
      cwd,
      branch,
      permissionTier: effectivePermissionTier,
      nativeMode,
      isolatedWorktree,
      profileId,
      sessionId,
      quotaBlocked,
      running: isRunning,
      busy,
      awaitingConfirm,
      lastReply: extractLatestAssistantReply(sess?.conv ?? []),
      visible: input.inCurrentScope && input.visiblePaneIds.includes(tid),
      runId,
      generation,
      grantRevision: grant?.revision ?? 1,
      reviewReadonly,
    };
  });
}
