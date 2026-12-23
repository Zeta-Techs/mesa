import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ChevronDown, ChevronRight, ClipboardCheck, Columns2, ExternalLink, GitBranch, MessageSquarePlus } from "lucide-react";
import { IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import { buildWorkspaceTerminalRequest } from "../pipeline-start";
import { isProjectMainKeyFor } from "../quick-chat";
import { requestResearchSignoff } from "../research-signoff-request";
import { safeListen } from "../safe-listen";
import { useAppStore } from "../store";
import {
  deriveProjectSubsessions,
  deriveRevisitChoiceCopy,
  requestSplitWithSubsession,
  type ProjectSubsessionItem,
} from "../main-chat-subsessions";
import { onMainChatFollowupCheck } from "./MainChatReceiptCards";
import type { MainChatActionCardDto } from "../main-chat-actions";
import type { WorkspaceDto } from "../types";
import {
  compactPrimaryActionClass,
  primaryActionClass,
  secondaryActionClass,
} from "./PageFrame";

/**
 * 主对话时间线上方的实时子任务会话进度条：
 * - 仅在项目主对话且存在至少一个子任务会话时显现（空闲零高度）；
 * - 状态取自 runTabState：等你处理 / 进行中 / 本轮已答完 / 未保存进项目，没做完的不写成完成；支持一键「切去查看」或「进入审阅」。
 */
export default function MainChatSubsessionStrip({
  cwd,
  tabId = null,
  reuseKey = null,
  active = true,
}: {
  cwd?: string | null;
  tabId?: string | null;
  reuseKey?: string | null;
  active?: boolean;
}) {
  const terminalRunInputs = useAppStore((s) => s.terminalRunInputs);
  const projectsVersion = useAppStore((s) => s.projectsVersion);
  const projectPaths = useAppStore((s) => s.projectPaths);
  const storeReuseKey = useMemo(
    () => (tabId ? (terminalRunInputs.find((r) => r.tabId === tabId)?.reuseKey ?? null) : null),
    [tabId, terminalRunInputs],
  );
  const effectiveReuseKey = reuseKey ?? storeReuseKey;
  const isMainChat = Boolean(
    cwd &&
      effectiveReuseKey &&
      effectiveReuseKey.startsWith("project-main:") &&
      isProjectMainKeyFor(effectiveReuseKey, cwd, IS_WINDOWS),
  );

  const [workspaces, setWorkspaces] = useState<WorkspaceDto[]>([]);
  const [collapsed, setCollapsed] = useState(false);

  const reloadWorkspaces = useCallback(() => {
    if (!isMainChat || !cwd) {
      setWorkspaces([]);
      return;
    }
    let stale = false;
    void invoke<WorkspaceDto[] | null>("list_workspaces")
      .then((rows) => {
        if (!stale) setWorkspaces(Array.isArray(rows) ? rows : []);
      })
      .catch(() => {
        if (!stale) setWorkspaces([]);
      });
    return () => {
      stale = true;
    };
  }, [isMainChat, cwd]);

  useEffect(() => {
    if (!active) return;
    const cancel = reloadWorkspaces();
    return () => {
      cancel?.();
    };
  }, [active, reloadWorkspaces, projectsVersion]);

  useEffect(() => {
    if (!isMainChat || !cwd) return;
    const unsub = safeListen("ws-archived", () => {
      void reloadWorkspaces();
    });
    // 保存进项目不归档工作区，也不动项目列表：跟着主对话复核重读，免得存完还写「未保存进项目」
    const offCheck = onMainChatFollowupCheck(cwd, async () => {
      reloadWorkspaces();
    });
    return () => {
      unsub();
      offCheck();
    };
  }, [isMainChat, cwd, reloadWorkspaces]);

  const items = useMemo(
    () =>
      isMainChat && cwd
        ? deriveProjectSubsessions({
            projectRoot: cwd,
            mainTabId: tabId,
            liveTabs: terminalRunInputs,
            workspaces,
            projectPaths,
            isWindows: IS_WINDOWS,
          })
        : [],
    [isMainChat, cwd, tabId, terminalRunInputs, workspaces, projectPaths],
  );

  const handleOpenItem = useCallback(
    async (item: ProjectSubsessionItem) => {
      const st = useAppStore.getState();
      if (item.tabId) {
        st.setFocusTabReq(item.tabId);
        st.setPage("terminal");
        return;
      }
      if (item.worktreePath) {
        const ws = workspaces.find((w) => samePath(w.worktreePath, item.worktreePath!, IS_WINDOWS));
        if (ws) {
          const req = await buildWorkspaceTerminalRequest(ws);
          useAppStore.getState().setPendingTerminal(req);
          useAppStore.getState().setPage("terminal");
          return;
        }
        st.setPendingTerminal({
          cwd: item.worktreePath,
          extraEnv: {},
          title: item.title,
        });
        st.setPage("terminal");
      }
    },
    [workspaces],
  );

  const handleSplitItem = useCallback(
    async (item: ProjectSubsessionItem) => {
      if (item.tabId && tabId) {
        requestSplitWithSubsession({ anchorTabId: tabId, targetTabId: item.tabId });
        return;
      }
      if (item.worktreePath) {
        const st = useAppStore.getState();
        const ws = workspaces.find((w) => samePath(w.worktreePath, item.worktreePath!, IS_WINDOWS));
        if (ws) {
          const req = await buildWorkspaceTerminalRequest(ws);
          useAppStore.getState().setPendingTerminal({ ...req, split: true });
          useAppStore.getState().setPage("terminal");
          return;
        }
        st.setPendingTerminal({
          cwd: item.worktreePath,
          extraEnv: {},
          title: item.title,
          split: true,
        });
        st.setPage("terminal");
      }
    },
    [tabId, workspaces],
  );

  const handleReviewItem = useCallback((item: ProjectSubsessionItem) => {
    if (!item.worktreePath || !cwd) return;
    requestResearchSignoff({
      projectRoot: cwd,
      worktreePath: item.worktreePath,
      workspaceName: item.workspaceName,
    });
  }, [cwd]);

  if (!isMainChat || items.length === 0) return null;

  const awaitingCount = items.filter((i) => i.status === "awaiting").length;
  const workingCount = items.filter((i) => i.status === "working").length;

  return (
    <div
      data-testid="main-chat-subsession-strip"
      className="relative z-10 shrink-0 px-4 pt-2"
    >
      <div className="ccode-chat-column mx-auto w-full rounded-xl border border-hairline bg-strip px-3 py-2 text-xs">
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((v) => !v)}
            className="inline-flex min-w-0 items-center gap-1.5 text-left font-medium text-l1 transition-colors hover:text-l1"
          >
            {collapsed ? (
              <ChevronRight size={13} className="shrink-0 text-l3" aria-hidden="true" />
            ) : (
              <ChevronDown size={13} className="shrink-0 text-l3" aria-hidden="true" />
            )}
            <GitBranch size={12} className="shrink-0 text-l3" aria-hidden="true" />
            <span>子任务会话</span>
            <span className="rounded-full bg-inset px-1.5 py-0.25 text-micro tabular-nums text-l3">
              {items.length}
            </span>
          </button>
          <span className="ml-auto flex shrink-0 items-center gap-2 text-micro text-l3 tabular-nums">
            {awaitingCount > 0 && <span className="text-warn-text">{awaitingCount} 等你处理</span>}
            {workingCount > 0 && <span className="text-cta-pill-text">{workingCount} 进行中</span>}
          </span>
        </div>

        {!collapsed && (
          <div className="mt-1.5 flex flex-col gap-1">
            {items.map((item) => {
              const dotClass =
                item.status === "awaiting"
                  ? "bg-warn-text"
                  : item.status === "working"
                    ? "animate-pulse bg-cta"
                    : "bg-l4";
              return (
                <div
                  key={item.id}
                  data-subsession-item={item.id}
                  data-subsession-status={item.status}
                  className="flex flex-wrap items-center gap-2 rounded-lg border border-hairline/75 bg-inset/45 px-2.5 py-1.5"
                >
                  <span className={`size-1.5 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate font-medium text-l1" title={item.title}>
                    {item.title}
                  </span>
                  <span className="shrink-0 text-micro text-l3" title={item.statusDetail ?? undefined}>
                    {item.statusLabel}
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      data-subsession-open={item.id}
                      onClick={() => void handleOpenItem(item)}
                      className={secondaryActionClass}
                    >
                      切去查看
                      <ExternalLink size={11} className="ml-1 inline" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      data-subsession-split={item.id}
                      onClick={() => void handleSplitItem(item)}
                      title="放到主对话右边，两段一起看"
                      className={secondaryActionClass}
                    >
                      <Columns2 size={11} className="mr-1 inline" aria-hidden="true" />
                      并排
                    </button>
                    {item.canReview && (item.status === "answered" || item.status === "idle") && (
                      <button
                        type="button"
                        data-subsession-review={item.id}
                        onClick={() => handleReviewItem(item)}
                        className={compactPrimaryActionClass}
                      >
                        <ClipboardCheck size={11} className="mr-1 inline" aria-hidden="true" />
                        去审阅
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * 回访/补充/返工操作卡的行内二选一按钮组（「在原对话继续」vs「新开干净对话」）：
 * 让用户一眼决定沿用原任务窗口上下文，还是开一段干净上下文并重选模型与权限。
 */
export function MainChatRevisitChoiceActions({
  card,
  hasActiveConversation,
  writing = false,
  busy,
  onChooseContinue,
  onChooseFresh,
}: {
  card: Pick<MainChatActionCardDto, "kind" | "targetStepName" | "targetWorkspaceName" | "requiresConfirmation">;
  hasActiveConversation: boolean;
  /** 这一步有对话在写：不给「新开」，写明原因 */
  writing?: boolean;
  busy: boolean;
  onChooseContinue: () => void;
  onChooseFresh: () => void;
}) {
  const copy = deriveRevisitChoiceCopy(card, hasActiveConversation, writing);
  const continuePrimary = copy.recommended === "continue";

  return (
    <div data-testid="mesa-revisit-choice-group" className="mt-2 space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={busy}
          data-testid="mesa-action-card-confirm"
          data-revisit-choice="continue"
          onClick={onChooseContinue}
          className={continuePrimary ? primaryActionClass : secondaryActionClass}
        >
          {busy ? "正在核对并执行…" : copy.continueLabel}
        </button>
        {copy.freshLabel && (
          <button
            type="button"
            disabled={busy}
            data-testid="mesa-action-card-fresh"
            data-revisit-choice="fresh"
            onClick={onChooseFresh}
            className={!continuePrimary ? primaryActionClass : secondaryActionClass}
          >
            <MessageSquarePlus size={12} className="mr-1 inline" aria-hidden="true" />
            {busy ? "准备中…" : copy.freshLabel}
          </button>
        )}
      </div>
      <p className="text-micro text-l3">{copy.hint}</p>
    </div>
  );
}
