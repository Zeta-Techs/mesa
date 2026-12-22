/**
 * 主对话子任务会话进度与「原对话继续 / 新开干净对话」选择纯逻辑（与 DOM / React 解耦，可直接用 node --test 单测）：
 * - `deriveProjectSubsessions`：从当前项目的活跃未合入工作区与运行中子标签汇总真实子任务状态（不编造进度百分比）；
 * - `deriveRevisitChoiceCopy`：为主对话回访/补充/返工提议生成清晰的二选一（在原对话继续 vs 新开干净对话）提示文案与推荐档位。
 */
import { pathKey, pathWithin, samePath } from "./path-utils.ts";
import { isProjectMainKeyFor } from "./quick-chat.ts";
import type { MainChatActionCardDto } from "./main-chat-actions.ts";
import { mostPressingTab, runTabState, type RunOverviewInput, type RunTabState } from "./run-overview.ts";
import type { ProjectStepDto, WorkspaceDto } from "./types.ts";
import { resolveProjectRoot } from "./workspace-flow.ts";

/** 与 runTabState 同一套：等你处理 / 进行中 / 本轮答完 / 停着（含没有打开的标签） */
export type ProjectSubsessionStatus = RunTabState["kind"];

export interface ProjectSubsessionItem {
  id: string;
  title: string;
  status: ProjectSubsessionStatus;
  statusLabel: string;
  /** 卡住时的完整原因 */
  statusDetail: string | null;
  tabId: string | null;
  worktreePath: string | null;
  workspaceName: string | null;
  /** 是否存在对应隔离工作区可供一键进入审阅/签字 */
  canReview: boolean;
}

const STATUS_ORDER: Record<ProjectSubsessionStatus, number> = {
  awaiting: 0,
  working: 1,
  answered: 2,
  idle: 3,
};

function labelFromTabTitle(tab: RunOverviewInput, fallback: string): string {
  const clean = tab.title?.trim();
  if (clean && clean !== "主对话" && clean !== "新对话") return clean;
  return fallback;
}

/** 预览与纯终端不算子任务；AI 没起来、中断或暂停后落回终端的标签仍要让人看见 */
function isSubsessionTab(tab: RunOverviewInput): boolean {
  if (tab.preview) return false;
  return !tab.shell || runTabState(tab).kind === "awaiting";
}

/** 汇总当前项目下的子任务会话（排除主对话本身、预览与纯终端标签）。没保存进项目的不写成已完成。 */
export function deriveProjectSubsessions(input: {
  projectRoot: string;
  mainTabId?: string | null;
  liveTabs: readonly RunOverviewInput[];
  workspaces: readonly WorkspaceDto[];
  /** 已登记的项目：父子项目分别登记时按最具体的一层归属 */
  projectPaths?: readonly string[];
  isWindows?: boolean;
}): ProjectSubsessionItem[] {
  const isWindows = input.isWindows ?? false;
  const projectRoot = input.projectRoot.trim();
  if (!projectRoot) return [];

  const matchedTabIds = new Set<string>();
  const items: ProjectSubsessionItem[] = [];

  const activeWorkspaces = input.workspaces.filter(
    (w) =>
      samePath(w.repoPath, projectRoot, isWindows) &&
      w.status === "active" &&
      !w.mergedAt,
  );

  for (const ws of activeWorkspaces) {
    const tabs = input.liveTabs.filter(
      (t) =>
        isSubsessionTab(t) &&
        t.tabId !== input.mainTabId &&
        t.cwd &&
        pathWithin(t.cwd, ws.worktreePath, isWindows),
    );
    for (const t of tabs) matchedTabIds.add(t.tabId);
    const top = mostPressingTab(tabs);
    const liveTab = top?.input ?? null;
    const status = top?.state.kind ?? "idle";
    const statusLabel = status === "idle" ? "未保存进项目 · 可查看" : top!.state.label;

    items.push({
      id: `ws:${pathKey(ws.worktreePath, isWindows) || ws.id}`,
      title: liveTab ? labelFromTabTitle(liveTab, ws.name) : ws.name,
      status,
      statusLabel,
      statusDetail: top?.state.detail ?? null,
      tabId: liveTab?.tabId ?? null,
      worktreePath: ws.worktreePath,
      workspaceName: ws.name,
      canReview: true,
    });
  }

  // 同项目下用户另开的普通子对话标签（非主对话、非已配对工作区、非纯终端）
  for (const tab of input.liveTabs) {
    if (
      !isSubsessionTab(tab) ||
      tab.tabId === input.mainTabId ||
      matchedTabIds.has(tab.tabId) ||
      !tab.cwd
    ) {
      continue;
    }
    if (tab.reuseKey && isProjectMainKeyFor(tab.reuseKey, projectRoot, isWindows)) {
      continue;
    }
    const owner = resolveProjectRoot(
      tab.cwd,
      [projectRoot, ...(input.projectPaths ?? [])],
      input.workspaces,
      isWindows,
    );
    if (!owner || !samePath(owner, projectRoot, isWindows)) continue;

    const state = runTabState(tab);
    items.push({
      id: `tab:${tab.tabId}`,
      title: labelFromTabTitle(tab, "子对话"),
      status: state.kind,
      statusLabel: state.label,
      statusDetail: state.detail,
      tabId: tab.tabId,
      worktreePath: null,
      workspaceName: null,
      canReview: false,
    });
  }

  return items.sort(
    (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.title.localeCompare(b.title),
  );
}

export interface RevisitChoiceCopy {
  stepLabel: string;
  continueLabel: string;
  /** null：这一步有对话在写，不提供新开 */
  freshLabel: string | null;
  recommended: "continue" | "fresh";
  hint: string;
}

/** 同一工作区不允许两个对话同时写；按钮层与 S07 层共用这句原因 */
export const LIVE_CONVERSATION_NO_FRESH =
  "的对话正在进行，同一工作区不能同时有两个对话在写。请在原对话继续，或先停下它再新开";

/** 操作卡说的是哪个工作区、有没有开着的对话：先由步骤定位工作区，再按工作区路径认标签，不看目录名或标题。 */
export function findOriginalConversation(input: {
  projectRoot: string;
  card: Pick<MainChatActionCardDto, "targetStepName" | "targetWorkspaceName" | "targetStepIndex">;
  steps: readonly ProjectStepDto[];
  workspaces: readonly WorkspaceDto[];
  tabs: readonly RunOverviewInput[];
  isWindows: boolean;
}): { step: ProjectStepDto | null; workspace: WorkspaceDto | null; tab: RunOverviewInput | null } {
  const { card, steps, isWindows } = input;
  const step =
    (card.targetWorkspaceName ? steps.find((s) => s.workspaceName === card.targetWorkspaceName) : undefined) ??
    (card.targetStepName ? steps.find((s) => s.name === card.targetStepName) : undefined) ??
    null;
  const wsName = step?.workspaceName?.trim() || card.targetWorkspaceName || card.targetStepName;
  const workspace =
    input.workspaces.find(
      (w) =>
        samePath(w.repoPath, input.projectRoot, isWindows) &&
        w.name === wsName &&
        w.status === "active" &&
        !w.mergedAt,
    ) ?? null;
  const tab = workspace
    ? (input.tabs.find(
        (t) => isSubsessionTab(t) && t.cwd && pathWithin(t.cwd, workspace.worktreePath, isWindows),
      ) ?? null)
    : null;
  return { step, workspace, tab };
}

/** 为回访/补充/返工操作卡生成「在原对话继续」与「新开干净对话」二选一文案；`writing` 时只给前者并说明原因。 */
export function deriveRevisitChoiceCopy(
  card: Pick<MainChatActionCardDto, "kind" | "targetStepName" | "targetWorkspaceName">,
  hasActiveTabOrWorkspace: boolean,
  writing = false,
): RevisitChoiceCopy {
  const rawStep = card.targetStepName?.trim() || card.targetWorkspaceName?.trim() || "";
  const stepLabel = rawStep ? `「${rawStep}」` : "该步骤";
  const isRework = card.kind === "propose_rework";

  if (writing) {
    return {
      stepLabel,
      continueLabel: isRework ? `在原${stepLabel}对话修改` : `在原${stepLabel}对话继续`,
      freshLabel: null,
      recommended: "continue",
      hint: `${stepLabel}${LIVE_CONVERSATION_NO_FRESH}。`,
    };
  }

  if (isRework) {
    return {
      stepLabel,
      continueLabel: hasActiveTabOrWorkspace ? `在原${stepLabel}对话修改` : `沿用${stepLabel}原对话`,
      freshLabel: "新开干净对话返工",
      recommended: hasActiveTabOrWorkspace ? "continue" : "fresh",
      hint: "原对话保留该步骤完整上下文；新开对话可重选模型与权限并隔离上下文。",
    };
  }

  return {
    stepLabel,
    continueLabel: hasActiveTabOrWorkspace ? `在原${stepLabel}对话继续` : `接回${stepLabel}原对话`,
    freshLabel: "新开干净对话",
    recommended: hasActiveTabOrWorkspace ? "continue" : "fresh",
    hint: "原对话保留已有讨论与记录；新开对话可单独指定模型与权限，避免上下文过长。",
  };
}

export interface SubsessionSplitRequest {
  anchorTabId: string;
  targetTabId: string;
}

type SplitSubsessionListener = (req: SubsessionSplitRequest) => void;
const splitSubsessionListeners = new Set<SplitSubsessionListener>();

/** 从主对话子任务进度条一键请求把指定子会话与主对话并排成多栏视图。 */
export function requestSplitWithSubsession(req: SubsessionSplitRequest): void {
  for (const fn of splitSubsessionListeners) {
    fn(req);
  }
}

export function subscribeSplitWithSubsession(listener: SplitSubsessionListener): () => void {
  splitSubsessionListeners.add(listener);
  return () => {
    splitSubsessionListeners.delete(listener);
  };
}
