/**
 * 主对话子任务会话进度与「原对话继续 / 新开干净对话」选择纯逻辑（与 DOM / React 解耦，可直接用 node --test 单测）：
 * - `deriveProjectSubsessions`：从当前项目的活跃未合入工作区与运行中子标签汇总真实子任务状态（不编造进度百分比）；
 * - `deriveRevisitChoiceCopy`：为主对话回访/补充/返工提议生成清晰的二选一（在原对话继续 vs 新开干净对话）提示文案与推荐档位。
 */
import { pathKey, pathWithin, samePath } from "./path-utils.ts";
import { isProjectMainKeyFor } from "./quick-chat.ts";
import type { MainChatActionCardDto } from "./main-chat-actions.ts";
import type { RunOverviewInput } from "./run-overview.ts";
import type { WorkspaceDto } from "./types.ts";

export type ProjectSubsessionStatus = "awaiting" | "working" | "review" | "idle";

export interface ProjectSubsessionItem {
  id: string;
  title: string;
  status: ProjectSubsessionStatus;
  statusLabel: string;
  tabId: string | null;
  worktreePath: string | null;
  workspaceName: string | null;
  /** 是否存在对应隔离工作区可供一键进入审阅/签字 */
  canReview: boolean;
}

const STATUS_ORDER: Record<ProjectSubsessionStatus, number> = {
  awaiting: 0,
  working: 1,
  review: 2,
  idle: 3,
};

function labelFromTabTitle(tab: RunOverviewInput, fallback: string): string {
  const clean = tab.title?.trim();
  if (clean && clean !== "主对话" && clean !== "新对话") return clean;
  return fallback;
}

/** 汇总当前项目下正在进行、等你确认或待审阅的子任务会话（排除主对话本身、预览与纯终端标签）。 */
export function deriveProjectSubsessions(input: {
  projectRoot: string;
  mainTabId?: string | null;
  liveTabs: readonly RunOverviewInput[];
  workspaces: readonly WorkspaceDto[];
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
    const liveTab =
      input.liveTabs.find(
        (t) =>
          !t.preview &&
          !t.shell &&
          t.tabId !== input.mainTabId &&
          t.cwd &&
          pathWithin(t.cwd, ws.worktreePath, isWindows),
      ) ?? null;

    if (liveTab) matchedTabIds.add(liveTab.tabId);

    let status: ProjectSubsessionStatus = "review";
    let statusLabel = "待审阅";
    if (liveTab?.running) {
      if (liveTab.attention === "confirm") {
        status = "awaiting";
        statusLabel = "等你确认";
      } else {
        status = "working";
        statusLabel = "进行中";
      }
    } else if (liveTab) {
      status = "review";
      statusLabel = "已完成 · 可查看";
    }

    items.push({
      id: `ws:${pathKey(ws.worktreePath, isWindows) || ws.id}`,
      title: liveTab ? labelFromTabTitle(liveTab, ws.name) : ws.name,
      status,
      statusLabel,
      tabId: liveTab?.tabId ?? null,
      worktreePath: ws.worktreePath,
      workspaceName: ws.name,
      canReview: true,
    });
  }

  // 同项目下用户另开的普通子对话标签（非主对话、非已配对工作区、非纯终端）
  for (const tab of input.liveTabs) {
    if (
      tab.preview ||
      tab.shell ||
      tab.tabId === input.mainTabId ||
      matchedTabIds.has(tab.tabId) ||
      !tab.cwd
    ) {
      continue;
    }
    if (tab.reuseKey && isProjectMainKeyFor(tab.reuseKey, projectRoot, isWindows)) {
      continue;
    }
    if (!pathWithin(tab.cwd, projectRoot, isWindows)) continue;

    let status: ProjectSubsessionStatus = "idle";
    let statusLabel = "子对话";
    if (tab.running) {
      if (tab.attention === "confirm") {
        status = "awaiting";
        statusLabel = "等你确认";
      } else {
        status = "working";
        statusLabel = "进行中";
      }
    }

    items.push({
      id: `tab:${tab.tabId}`,
      title: labelFromTabTitle(tab, "子对话"),
      status,
      statusLabel,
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
  freshLabel: string;
  recommended: "continue" | "fresh";
  hint: string;
}

/** 为回访/补充/返工操作卡生成「在原对话继续」与「新开干净对话」二选一文案。 */
export function deriveRevisitChoiceCopy(
  card: Pick<MainChatActionCardDto, "kind" | "targetStepName" | "targetWorkspaceName">,
  hasActiveTabOrWorkspace: boolean,
): RevisitChoiceCopy {
  const rawStep = card.targetStepName?.trim() || card.targetWorkspaceName?.trim() || "";
  const stepLabel = rawStep ? `「${rawStep}」` : "该步骤";
  const isRework = card.kind === "propose_rework";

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
