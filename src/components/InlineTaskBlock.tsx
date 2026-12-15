/**
 * 主对话时间线就地任务块与右栏 T03 清单「正在进行」回访组件
 * （T10，对应 docs/design-research-main-chat.md §05、§07、§09 T10，验收 A22、A23）：
 * - 任务块仅只读读取真实执行会话记录（`get_session_conversation_page` / `get_session_conversation_rest`），
 *   经 `session_file_sig` 限频门控刷新，默认仅展示最近 4 条并支持展开全部，复用 `ConversationView`；
 * - 任务块收起时零正文刷新，仅更新头部真实派生状态（绝不编造百分比）；
 * - 任务块是纯 Mesa 界面元素，绝不写入主对话 CLI 会话文件；
 * - 任务块与 T03 清单「正在进行」共用四态回访判定（活跃只展开不起第二写者 / 可恢复接回 / 归档与不可恢复先出依据说明再确认带交接单另开）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  MessageSquarePlus,
  Play,
  RefreshCw,
  Square,
} from "lucide-react";
import {
  activateTaskRecipient,
  composerRecipientScopeKey,
  formatComposerPermissionSig,
  updateScopedComposerRecipient,
} from "../composer-recipient";
import { IS_WINDOWS } from "../hotkeys";
import { pathWithin, samePath } from "../path-utils";
import { buildWorkspaceTerminalRequest, workspaceReuseKey } from "../pipeline-start";
import { isProjectMainKeyFor } from "../quick-chat";
import { conversationRestFor } from "../quick-chat-launch";
import { resolveSearchStepWorkspace } from "../research-checklist";
import { stepStopTab } from "../run-overview";
import { useAppStore } from "../store";
import {
  deriveInlineTaskStatus,
  executeConfirmedTaskHandoff,
  executeResumableTaskRevisit,
  getInlineTaskBlocks,
  probeTaskRevisitDecision,
  setInlineTaskBlockExpanded,
  subscribeInlineTaskBlocks,
  upsertInlineTaskBlock,
  type InlineTaskBlockItem,
  type InlineTaskStatusKind,
  type ProbedTaskRevisitTarget,
  type TaskRevisitDecision,
} from "../task-revisit";
import {
  AGENTS,
  type ChatMessageDto,
  type ConversationPageDto,
  type ProjectConfigDto,
  type RunDto,
  type SessionMetaDto,
  type WorkspaceDto,
  type WorkspaceHealthDto,
} from "../types";
import ConversationView from "./ConversationView";
import { triggerMainChatFollowupCheck } from "./MainChatReceiptCards";
import {
  NoticeBar,
  compactPrimaryActionClass,
  quietActionClass,
  secondaryActionClass,
} from "./PageFrame";

/** 展开态下活跃任务检查 `session_file_sig` 的节流间隔（ms） */
export const INLINE_TASK_SIG_POLL_MS = 2_000;
/** 收起态下活跃任务仅刷新头部 `run_list` / `workspace_health` 的低频间隔（ms） */
export const INLINE_TASK_HEADER_POLL_MS = 5_000;
/** 任务块默认展示最近消息条数 */
export const INLINE_TASK_PREVIEW_COUNT = 4;

function statusBadgeToneClass(kind: InlineTaskStatusKind): string {
  switch (kind) {
    case "running":
      return "bg-cta-pill text-cta-pill-text";
    case "awaiting":
    case "unknown":
      return "bg-warn-bg/50 text-warn-text";
    case "review":
    case "saved":
      return "bg-ok-bg/40 text-ok-text";
    case "failed":
      return "bg-err-bg/45 text-err-text";
    default:
      return "bg-inset text-l3";
  }
}

function resolveAgentLabel(agentId: string | null | undefined): string {
  if (!agentId) return "Agent";
  return AGENTS.find((a) => a.id === agentId)?.label ?? agentId;
}

async function enterTaskTab(item: {
  worktreePath: string;
  reuseKey: string;
  stepName: string;
}): Promise<void> {
  const st = useAppStore.getState();
  const hit = st.terminalRunInputs.find(
    (r) =>
      (item.reuseKey && r.reuseKey === item.reuseKey) ||
      (r.cwd && samePath(r.cwd, item.worktreePath, IS_WINDOWS)),
  );
  if (hit) {
    st.setFocusTabReq(hit.tabId);
    st.setPage("terminal");
    return;
  }
  const rawWs = await invoke<WorkspaceDto[] | null>("list_workspaces").catch(() => null);
  const ws = (Array.isArray(rawWs) ? rawWs : []).find((w) =>
    samePath(w.worktreePath, item.worktreePath, IS_WINDOWS),
  );
  if (ws) {
    const req = await buildWorkspaceTerminalRequest(ws);
    useAppStore.getState().setPendingTerminal(req);
    useAppStore.getState().setPage("terminal");
    return;
  }
  st.setPendingTerminal({
    cwd: item.worktreePath,
    extraEnv: {},
    title: item.stepName,
    reuseKey: item.reuseKey,
  });
  st.setPage("terminal");
}

async function stopTaskExecution(
  worktreePath: string,
  latestRun: RunDto | null,
): Promise<void> {
  const st = useAppStore.getState();
  const stopTabId = stepStopTab({ worktreePath }, st.terminalRunInputs, IS_WINDOWS);
  if (stopTabId) {
    st.requestCloseTab(stopTabId);
    return;
  }
  if (!latestRun || latestRun.closedAt) return;
  if (latestRun.runtime === "headless") {
    await invoke("run_cancel", { id: latestRun.id }).catch(() => {});
    return;
  }
  const live = await invoke<{ ptyId: string } | null>("pty_id_for_run", {
    runId: latestRun.id,
  }).catch(() => null);
  if (live?.ptyId) {
    await invoke("pty_kill", { ptyId: live.ptyId }).catch(() => {});
  }
}

interface PendingHandoffPrompt {
  decision: Extract<TaskRevisitDecision, { kind: "archived" | "unrecoverable" }>;
  target: ProbedTaskRevisitTarget;
}

/** 共用回访交互 Hook（任务块与右栏清单「正在进行」复用） */
function useTaskRevisitAction(onFocusedInline?: (worktreePath: string) => void) {
  const [busyStep, setBusyStep] = useState<string | null>(null);
  const [activeNote, setActiveNote] = useState<{ stepName: string; text: string } | null>(null);
  const [pendingHandoff, setPendingHandoff] = useState<PendingHandoffPrompt | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const triggerContinue = useCallback(
    async (target: ProbedTaskRevisitTarget) => {
      if (busyStep) return;
      setBusyStep(target.stepName);
      setErrorMsg(null);
      setActiveNote(null);
      try {
        const { decision, launch } = await probeTaskRevisitDecision(target);
        if (decision.kind === "active") {
          setPendingHandoff(null);
          upsertInlineTaskBlock({
            projectRoot: target.projectRoot,
            stepName: target.stepName,
            workspaceName: target.workspaceName,
            worktreePath: decision.worktreePath,
            reuseKey: target.reuseKey || `ws:${decision.worktreePath}`,
            agentId: launch?.agentId ?? null,
            model: launch?.model ?? null,
            expanded: true,
          });
          setActiveNote({ stepName: target.stepName, text: decision.basis });
          onFocusedInline?.(decision.worktreePath);
          return;
        }
        if (decision.kind === "resumable") {
          setPendingHandoff(null);
          await executeResumableTaskRevisit(target, decision, launch);
          return;
        }
        // archived / unrecoverable：先展示一句话原因依据，等用户确认才开交接单
        setPendingHandoff({ decision, target });
      } catch (reason) {
        setErrorMsg(`继续任务失败：${String(reason)}`);
      } finally {
        setBusyStep(null);
      }
    },
    [busyStep, onFocusedInline],
  );

  const confirmHandoff = useCallback(async () => {
    if (!pendingHandoff || busyStep) return;
    const { target } = pendingHandoff;
    setBusyStep(target.stepName);
    setErrorMsg(null);
    try {
      const res = await executeConfirmedTaskHandoff(target);
      setPendingHandoff(null);
      if (res.mode === "focused_existing") {
        setActiveNote({
          stepName: target.stepName,
          text: "检测到该任务刚刚已有活跃执行会话，已直接展开现有任务块，未重复启动写者",
        });
      }
      onFocusedInline?.(res.worktreePath);
    } catch (reason) {
      setErrorMsg(`带交接单另开失败：${String(reason)}`);
    } finally {
      setBusyStep(null);
    }
  }, [pendingHandoff, busyStep, onFocusedInline]);

  return {
    busyStep,
    activeNote,
    pendingHandoff,
    errorMsg,
    triggerContinue,
    confirmHandoff,
    cancelHandoff: () => setPendingHandoff(null),
    clearFeedback: () => {
      setActiveNote(null);
      setErrorMsg(null);
    },
  };
}

function InlineTaskBlockCard({
  block,
  mainPermSig,
}: {
  block: InlineTaskBlockItem;
  mainPermSig: string;
}) {
  const terminalRunInputs = useAppStore((s) => s.terminalRunInputs);
  const [workspace, setWorkspace] = useState<WorkspaceDto | null>(null);
  const [health, setHealth] = useState<WorkspaceHealthDto | null>(null);
  const [latestRun, setLatestRun] = useState<RunDto | null>(null);
  const [ptyAlive, setPtyAlive] = useState<boolean | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [verifySummary, setVerifySummary] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessageDto[]>([]);
  const [olderMessages, setOlderMessages] = useState<ChatMessageDto[]>([]);
  const [pageCursor, setPageCursor] = useState<number | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [loadingRest, setLoadingRest] = useState(false);
  const [convError, setConvError] = useState<string | null>(null);

  const cardRef = useRef<HTMLElement | null>(null);
  const loadedSigRef = useRef<string>("");
  const loadedFileRef = useRef<string>("");
  const loadedAgentRef = useRef<string>("");
  const fetchingConvRef = useRef(false);
  const pendingConvRefreshRef = useRef(false);
  const unmountedRef = useRef(false);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  const liveTab = useMemo(
    () =>
      terminalRunInputs.find(
        (r) =>
          !r.preview &&
          ((block.reuseKey && r.reuseKey === block.reuseKey) ||
            (r.cwd && pathWithin(r.cwd, block.worktreePath, IS_WINDOWS))),
      ) ?? null,
    [terminalRunInputs, block.reuseKey, block.worktreePath],
  );

  const status = useMemo(
    () =>
      deriveInlineTaskStatus({
        worktreePath: block.worktreePath,
        reuseKey: block.reuseKey,
        liveInputs: terminalRunInputs,
        latestRun,
        workspace,
        health,
        ptyAlive,
        isWindows: IS_WINDOWS,
      }),
    [block.worktreePath, block.reuseKey, terminalRunInputs, latestRun, workspace, health, ptyAlive],
  );

  const refreshHeaderFacts = useCallback(async (): Promise<RunDto | null> => {
    const [rawWs, rawRuns] = await Promise.all([
      invoke<WorkspaceDto[] | null>("list_workspaces").catch(() => null),
      invoke<RunDto[] | null>("run_list", { projectRoot: block.projectRoot }).catch(() => null),
    ]);
    if (unmountedRef.current) return null;
    const ws =
      (Array.isArray(rawWs) ? rawWs : []).find((w) =>
        samePath(w.worktreePath, block.worktreePath, IS_WINDOWS),
      ) ?? null;
    setWorkspace(ws);
    if (ws && ws.status === "active") {
      const h = await invoke<WorkspaceHealthDto | null>("workspace_health", {
        id: ws.id,
      }).catch(() => null);
      if (!unmountedRef.current) setHealth(h);
    }
    const matchingRuns = (Array.isArray(rawRuns) ? rawRuns : [])
      .filter(
        (r) =>
          !r.internal &&
          (samePath(r.isolationPath, block.worktreePath, IS_WINDOWS) ||
            (block.reuseKey && r.reuseKey === block.reuseKey)),
      )
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    const headRun = matchingRuns[0] ?? null;
    let nextPtyAlive: boolean | null = null;
    if (
      headRun &&
      !headRun.closedAt &&
      (headRun.status === "created" ||
        headRun.status === "starting" ||
        headRun.status === "running") &&
      headRun.runtime !== "headless"
    ) {
      const hasLive = useAppStore
        .getState()
        .terminalRunInputs.some(
          (r) =>
            !r.preview &&
            r.running &&
            !r.shell &&
            ((block.reuseKey && r.reuseKey === block.reuseKey) ||
              (r.cwd && pathWithin(r.cwd, block.worktreePath, IS_WINDOWS))),
        );
      if (!hasLive) {
        const livePty = await invoke<{ ptyId?: string } | null>("pty_id_for_run", {
          runId: headRun.id,
        }).catch(() => null);
        nextPtyAlive = Boolean(livePty?.ptyId);
      }
    }
    if (!unmountedRef.current) {
      setLatestRun(headRun);
      setPtyAlive(nextPtyAlive);
    }
    return headRun;
  }, [block.projectRoot, block.worktreePath, block.reuseKey]);

  const resolveTaskSessionMeta = useCallback(
    async (runHint: RunDto | null): Promise<{ agent: string; filePath: string } | null> => {
      const candidateAgent = liveTab?.agentId || runHint?.agent || block.agentId || "";
      const candidateSid = liveTab?.sessionId || runHint?.sessionId || "";
      if (candidateAgent && candidateSid) {
        const found = await invoke<SessionMetaDto | null>("find_session", {
          agent: candidateAgent,
          sessionId: candidateSid,
        }).catch(() => null);
        if (found?.filePath) {
          return { agent: found.agent, filePath: found.filePath };
        }
      }
      const list = await invoke<SessionMetaDto[] | null>("list_sessions").catch(() => null);
      const hit = (Array.isArray(list) ? list : [])
        .filter(
          (s) =>
            !s.internal &&
            s.workspace === block.workspaceName &&
            samePath(s.projectPath, block.projectRoot, IS_WINDOWS) &&
            Boolean(s.filePath),
        )
        .sort((a, b) => ((a.updatedAt ?? "") < (b.updatedAt ?? "") ? 1 : -1))[0];
      return hit ? { agent: hit.agent, filePath: hit.filePath } : null;
    },
    [
      liveTab?.agentId,
      liveTab?.sessionId,
      block.agentId,
      block.workspaceName,
      block.projectRoot,
    ],
  );

  const refreshConversationIfChanged = useCallback(
    async (force = false) => {
      if (!block.expanded) return;
      if (fetchingConvRef.current) {
        pendingConvRefreshRef.current = true;
        return;
      }
      fetchingConvRef.current = true;
      try {
        do {
          pendingConvRefreshRef.current = false;
          const runHint = await refreshHeaderFacts();
          if (unmountedRef.current || !block.expanded) return;
          const target = await resolveTaskSessionMeta(runHint);
          if (unmountedRef.current || !block.expanded || !target) return;

          const fileChanged = loadedFileRef.current !== target.filePath;
          const sig = await invoke<[number, number] | null>("session_file_sig", {
            filePath: target.filePath,
          }).catch(() => null);
          if (unmountedRef.current || !block.expanded) return;

          const sigKey = sig ? `${sig[0]}:${sig[1]}` : "";
          if (!force && !fileChanged && sigKey && sigKey === loadedSigRef.current) {
            continue;
          }
          if (!force && !fileChanged && !sigKey && loadedSigRef.current === "__no_sig__") {
            continue;
          }

          const page = await invoke<ConversationPageDto>("get_session_conversation_page", {
            agent: target.agent,
            filePath: target.filePath,
            before: null,
            around: null,
          });
          if (unmountedRef.current) return;

          if (fileChanged) {
            setOlderMessages([]);
          }
          loadedFileRef.current = target.filePath;
          loadedAgentRef.current = target.agent;
          loadedSigRef.current = sigKey || "__no_sig__";
          setMessages(Array.isArray(page?.messages) ? page.messages : []);
          setPageCursor(page?.cursor ?? null);
          setConvError(null);
        } while (pendingConvRefreshRef.current && !unmountedRef.current && block.expanded);
      } catch (reason) {
        if (!unmountedRef.current) {
          setConvError(String(reason));
        }
      } finally {
        fetchingConvRef.current = false;
      }
    },
    [block.expanded, refreshHeaderFacts, resolveTaskSessionMeta],
  );

  // 初次挂载、展开切换或内存运行态（running / attention / sessionId）翻转时即时单飞对齐；收起时绝不调 session_file_sig 与 get_session_conversation_page
  useEffect(() => {
    if (block.expanded) {
      void refreshConversationIfChanged(false);
    } else {
      void refreshHeaderFacts();
    }
  }, [
    block.expanded,
    liveTab?.running,
    liveTab?.attention,
    liveTab?.sessionId,
    refreshConversationIfChanged,
    refreshHeaderFacts,
  ]);

  // 仅当任务处于活跃态时启用限频刷新；任务结束后立即停表（零空闲轮询）
  useEffect(() => {
    if (!status.active) return;
    if (block.expanded) {
      const id = window.setInterval(() => {
        void refreshConversationIfChanged(false);
      }, INLINE_TASK_SIG_POLL_MS);
      return () => window.clearInterval(id);
    }
    const id = window.setInterval(() => {
      void refreshHeaderFacts();
    }, INLINE_TASK_HEADER_POLL_MS);
    return () => window.clearInterval(id);
  }, [status.active, block.expanded, refreshConversationIfChanged, refreshHeaderFacts]);

  async function handleExpandAllMessages() {
    setShowAll(true);
    if (
      pageCursor != null &&
      olderMessages.length === 0 &&
      loadedAgentRef.current &&
      loadedFileRef.current &&
      !loadingRest
    ) {
      setLoadingRest(true);
      try {
        const rest = await conversationRestFor(
          loadedAgentRef.current,
          loadedFileRef.current,
          pageCursor,
        );
        if (!unmountedRef.current && Array.isArray(rest?.messages)) {
          setOlderMessages(rest.messages);
          setPageCursor(null);
        }
      } catch {
        /* 保留当前已加载页 */
      } finally {
        if (!unmountedRef.current) setLoadingRest(false);
      }
    }
  }

  const revisit = useTaskRevisitAction(() => {
    cardRef.current?.scrollIntoView?.({ block: "nearest" });
  });

  const combinedMessages = useMemo(
    () => (olderMessages.length > 0 ? [...olderMessages, ...messages] : messages),
    [olderMessages, messages],
  );
  const hasHiddenEarlier =
    combinedMessages.length > INLINE_TASK_PREVIEW_COUNT || pageCursor !== null;
  const visibleMessages = useMemo(
    () =>
      showAll
        ? combinedMessages
        : combinedMessages.slice(-INLINE_TASK_PREVIEW_COUNT),
    [showAll, combinedMessages],
  );

  const executorAgent = resolveAgentLabel(liveTab?.agentId || latestRun?.agent || block.agentId);
  const executorModel = liveTab?.model || block.model || "";
  const executorText = executorModel ? `${executorAgent} · ${executorModel}` : executorAgent;

  function handleSelectSupplement() {
    const scopeKey = composerRecipientScopeKey(block.projectRoot, IS_WINDOWS);
    if (!scopeKey) return;
    const closedRunId = latestRun?.closedAt ? latestRun.id : null;
    updateScopedComposerRecipient(
      scopeKey,
      (prev) =>
        activateTaskRecipient(
          prev,
          {
            projectRoot: block.projectRoot,
            stepName: block.stepName,
            workspaceName: block.workspaceName,
            worktreePath: block.worktreePath,
            capturedPermission: mainPermSig,
            capturedTaskActive: status.active,
            capturedClosedRunId: closedRunId,
          },
          { isWindows: IS_WINDOWS },
        ),
      { requestFocus: true },
    );
  }

  return (
    <section
      ref={cardRef}
      data-inline-task-block={block.stepName}
      aria-label={`就地任务块：${block.stepName}`}
      className="my-3 overflow-hidden rounded-xl border border-hairline ccode-well text-xs text-l2"
    >
      {/* 头部：步骤名、执行者、工作区位置、真实派生状态与操作按钮 */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <button
            type="button"
            data-inline-task-toggle={block.stepName}
            aria-expanded={block.expanded}
            aria-label={block.expanded ? `收起「${block.stepName}」任务块` : `展开「${block.stepName}」任务块`}
            onClick={() =>
              setInlineTaskBlockExpanded(block.projectRoot, block.id, !block.expanded)
            }
            className="inline-flex shrink-0 items-center text-l3 hover:text-l1"
          >
            {block.expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>
          <span className="shrink-0 rounded bg-inset px-1.5 py-0.5 text-micro font-medium text-l3">
            Mesa
          </span>
          <span className="truncate font-medium text-l1">{block.stepName}</span>
          <span
            data-inline-task-status={status.kind}
            className={`shrink-0 rounded-full px-2 py-0.5 text-micro font-medium ${statusBadgeToneClass(
              status.kind,
            )}`}
          >
            {status.label}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-inline-task-supplement={block.stepName}
            onClick={handleSelectSupplement}
            className={compactPrimaryActionClass}
          >
            <MessageSquarePlus size={11} className="mr-1" aria-hidden="true" />
            补充要求
          </button>
          <button
            type="button"
            data-inline-task-continue={block.stepName}
            disabled={revisit.busyStep === block.stepName}
            onClick={() =>
              void revisit.triggerContinue({
                projectRoot: block.projectRoot,
                stepName: block.stepName,
                workspaceName: block.workspaceName,
                worktreePath: block.worktreePath,
                reuseKey: block.reuseKey,
              })
            }
            className={secondaryActionClass}
          >
            <Play size={11} className="mr-1" aria-hidden="true" />
            继续
          </button>
          {status.kind === "unknown" && (
            <button
              type="button"
              data-inline-task-verify={block.stepName}
              disabled={verifying}
              onClick={() => {
                if (verifying) return;
                setVerifying(true);
                void (async () => {
                  try {
                    const headRun = await refreshHeaderFacts();
                    const meta = await resolveTaskSessionMeta(headRun);
                    const tail = meta
                      ? await invoke<string | null>("session_tail_state", {
                          agent: meta.agent,
                          filePath: meta.filePath,
                        }).catch(() => null)
                      : null;
                    if (!unmountedRef.current) {
                      setVerifySummary(
                        `已核对：${tail ? `会话尾部状态 ${tail}` : "未读到会话尾部活动"} · 未自动重跑`,
                      );
                    }
                  } finally {
                    if (!unmountedRef.current) setVerifying(false);
                  }
                })();
              }}
              className={secondaryActionClass}
            >
              <RefreshCw size={11} className="mr-1" aria-hidden="true" />
              {verifying ? "核对中…" : "核对"}
            </button>
          )}
          <button
            type="button"
            data-inline-task-enter={block.stepName}
            onClick={() => void enterTaskTab(block)}
            className={secondaryActionClass}
          >
            进入对话
            <ExternalLink size={11} className="ml-1" aria-hidden="true" />
          </button>
          {status.active && (
            <button
              type="button"
              data-inline-task-stop={block.stepName}
              onClick={() =>
                void stopTaskExecution(block.worktreePath, latestRun).then(() =>
                  triggerMainChatFollowupCheck(block.projectRoot),
                )
              }
              className={secondaryActionClass}
            >
              <Square size={10} className="mr-1" aria-hidden="true" />
              停止
            </button>
          )}
          <button
            type="button"
            onClick={() =>
              setInlineTaskBlockExpanded(block.projectRoot, block.id, !block.expanded)
            }
            className={quietActionClass}
          >
            {block.expanded ? "收起" : "展开"}
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-hairline/60 bg-inset/30 px-3.5 py-1.5 text-micro text-l3">
        <span>执行者：{executorText}</span>
        <span className="break-all font-mono">独立工作区：{block.worktreePath}</span>
        {status.basis && (
          <span data-inline-task-basis="1" className="text-l2">
            依据：{status.basis}
          </span>
        )}
        {verifySummary && (
          <span data-inline-task-verify-note="1" className="text-l2">
            {verifySummary}
          </span>
        )}
      </div>

      {revisit.activeNote && (
        <div
          data-revisit-active-note="1"
          role="status"
          className="flex items-center justify-between gap-2 border-t border-hairline bg-inset/50 px-3.5 py-2 text-micro text-l2"
        >
          <span>{revisit.activeNote.text}</span>
          <button type="button" onClick={revisit.clearFeedback} className={quietActionClass}>
            知道了
          </button>
        </div>
      )}

      {revisit.pendingHandoff && (
        <div
          data-revisit-handoff-confirm="1"
          role="alert"
          className="space-y-2 border-t border-warn-border/60 bg-warn-bg/25 px-3.5 py-2.5 text-micro text-l1"
        >
          <p className="leading-5">{revisit.pendingHandoff.decision.basis}</p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-revisit-handoff-submit="1"
              disabled={revisit.busyStep !== null}
              onClick={() => void revisit.confirmHandoff()}
              className={compactPrimaryActionClass}
            >
              {revisit.busyStep ? "正在生成交接单…" : "带交接单另开"}
            </button>
            <button
              type="button"
              onClick={revisit.cancelHandoff}
              className={secondaryActionClass}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {revisit.errorMsg && (
        <div className="border-t border-hairline px-3.5 py-2">
          <NoticeBar tone="err" onDismiss={revisit.clearFeedback}>
            {revisit.errorMsg}
          </NoticeBar>
        </div>
      )}

      {block.expanded && (
        <div
          data-inline-task-body="1"
          className="border-t border-hairline bg-canvas/65 px-3.5 py-3"
        >
          {hasHiddenEarlier && (
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <span className="text-micro text-l4">
                {showAll
                  ? `已展示全部 ${combinedMessages.length} 条真实会话记录`
                  : `仅展示最近 ${visibleMessages.length} 条记录`}
              </span>
              <button
                type="button"
                data-inline-task-expand-all="1"
                disabled={loadingRest}
                onClick={() => {
                  if (showAll) setShowAll(false);
                  else void handleExpandAllMessages();
                }}
                className={quietActionClass}
              >
                {loadingRest
                  ? "正在读取更早记录…"
                  : showAll
                    ? "只看最近几条"
                    : `展开全部${combinedMessages.length > INLINE_TASK_PREVIEW_COUNT ? `（${combinedMessages.length}${pageCursor != null ? "+" : ""} 条）` : ""}`}
              </button>
            </div>
          )}

          {convError ? (
            <p className="text-micro text-err-text">读取任务会话记录失败：{convError}</p>
          ) : visibleMessages.length === 0 ? (
            <p className="text-micro text-l4">
              在独立工作区运行，结果回到这里；真实执行会话写入消息后自动在此展示。
            </p>
          ) : (
            <div className="max-h-96 overflow-y-auto pr-1 ccode-chat-scroll">
              <ConversationView
                messages={visibleMessages}
                cwd={block.worktreePath}
                working={status.kind === "running"}
                awaiting={status.kind === "awaiting"}
              />
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * 挂载在 `ChatTimeline` 内的科研主对话就地任务块宿主：
 * 仅在当前标签为该科研项目的 `project-main:` 主对话且存在就地任务块时渲染。
 */
export function InlineTaskBlocksHost({
  cwd,
  tabId = null,
  reuseKey = null,
  permTier = null,
  readOnly = false,
  onActiveChange,
}: {
  cwd?: string | null;
  tabId?: string | null;
  reuseKey?: string | null;
  permTier?: string | null;
  readOnly?: boolean;
  onActiveChange?: (active: boolean) => void;
}) {
  const storeReuseKey = useAppStore((s) =>
    tabId ? (s.terminalRunInputs.find((r) => r.tabId === tabId)?.reuseKey ?? null) : null,
  );
  const effectiveReuseKey = reuseKey ?? storeReuseKey;
  const isMainChat = Boolean(
    cwd &&
      effectiveReuseKey &&
      effectiveReuseKey.startsWith("project-main:") &&
      isProjectMainKeyFor(effectiveReuseKey, cwd, IS_WINDOWS),
  );

  const [, setTick] = useState(0);
  useEffect(() => subscribeInlineTaskBlocks(() => setTick((t) => t + 1)), []);

  const blocks = isMainChat && cwd ? getInlineTaskBlocks(cwd, IS_WINDOWS) : [];
  const mainPermSig = formatComposerPermissionSig({ permTier, readOnly });

  useEffect(() => {
    onActiveChange?.(blocks.length > 0);
  }, [onActiveChange, blocks.length]);

  useEffect(
    () => () => {
      onActiveChange?.(false);
    },
    [onActiveChange],
  );

  if (!isMainChat || !cwd || blocks.length === 0) return null;

  return (
    <div data-inline-task-blocks-host="1" className="w-full space-y-3">
      {blocks.map((b) => (
        <InlineTaskBlockCard key={b.id} block={b} mainPermSig={mainPermSig} />
      ))}
    </div>
  );
}

/**
 * 右栏 T03 清单「正在进行」区块（A23）：
 * 列出当前项目已有工作区且尚未正式合并保存（`!ws.mergedAt`）的步骤任务，每条提供「继续」按钮，
 * 按同一套四态回访规则（活跃只展开 / 可恢复接回 / 归档与不可恢复先出依据说明、确认后带交接单另开）执行。
 */
export function ChecklistInProgressSection({
  projectRoot,
  cfg,
  workspaces,
}: {
  projectRoot: string;
  cfg: ProjectConfigDto | null;
  workspaces: readonly WorkspaceDto[];
}) {
  const terminalRunInputs = useAppStore((s) => s.terminalRunInputs);
  const revisit = useTaskRevisitAction();

  const entries = useMemo(() => {
    const steps = cfg?.steps ?? [];
    const list: Array<{
      stepName: string;
      workspaceName: string;
      ws: WorkspaceDto;
      statusLabel: string;
      active: boolean;
    }> = [];
    for (const step of steps) {
      const ws = resolveSearchStepWorkspace(step, workspaces, projectRoot, IS_WINDOWS);
      if (!ws || ws.mergedAt) continue;
      const st = deriveInlineTaskStatus({
        worktreePath: ws.worktreePath,
        reuseKey: workspaceReuseKey(ws),
        liveInputs: terminalRunInputs,
        workspace: ws,
        isWindows: IS_WINDOWS,
      });
      list.push({
        stepName: step.name,
        workspaceName: ws.name,
        ws,
        statusLabel: ws.status === "archived" ? "已归档" : st.active ? st.label : "待继续",
        active: st.active,
      });
    }
    return list;
  }, [cfg?.steps, workspaces, projectRoot, terminalRunInputs]);

  return (
    <div
      data-checklist-in-progress="1"
      className="space-y-1.5 rounded-md border border-hairline bg-inset/40 p-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-micro font-medium text-l2">正在进行</span>
        {entries.length > 0 && (
          <span className="text-micro tabular-nums text-l4">{entries.length} 项</span>
        )}
      </div>

      {entries.length === 0 ? (
        <p className="text-micro text-l4">当前没有运行中的任务</p>
      ) : (
        <ul className="space-y-1.5">
          {entries.map((row) => {
            const isHandoffForRow =
              revisit.pendingHandoff?.target.stepName === row.stepName;
            const isNoteForRow = revisit.activeNote?.stepName === row.stepName;
            return (
              <li
                key={row.ws.id}
                data-checklist-progress-item={row.stepName}
                className="space-y-1.5 rounded-md border border-field bg-canvas px-2.5 py-1.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <span className="block truncate text-micro font-medium text-l1">
                      {row.stepName}
                    </span>
                    <span className="text-micro text-l4">{row.statusLabel}</span>
                  </div>
                  <button
                    type="button"
                    data-checklist-continue={row.stepName}
                    disabled={revisit.busyStep === row.stepName}
                    onClick={() =>
                      void revisit.triggerContinue({
                        projectRoot,
                        stepName: row.stepName,
                        workspaceName: row.workspaceName,
                        worktreePath: row.ws.worktreePath,
                        reuseKey: workspaceReuseKey(row.ws),
                      })
                    }
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-field bg-inset/50 px-2 py-0.5 text-micro text-l1 hover:bg-hover disabled:opacity-50"
                  >
                    <Play size={10} aria-hidden="true" />
                    继续
                  </button>
                </div>

                {isNoteForRow && revisit.activeNote && (
                  <p
                    data-checklist-revisit-note="1"
                    className="rounded bg-inset px-2 py-1 text-micro text-l2"
                  >
                    {revisit.activeNote.text}
                  </p>
                )}

                {isHandoffForRow && revisit.pendingHandoff && (
                  <div
                    data-checklist-handoff-confirm="1"
                    role="alert"
                    className="space-y-1.5 rounded border border-warn-border/60 bg-warn-bg/25 p-2 text-micro text-l1"
                  >
                    <p className="leading-4">{revisit.pendingHandoff.decision.basis}</p>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        data-checklist-handoff-submit="1"
                        disabled={revisit.busyStep !== null}
                        onClick={() => void revisit.confirmHandoff()}
                        className={compactPrimaryActionClass}
                      >
                        {revisit.busyStep ? "准备中…" : "带交接单另开"}
                      </button>
                      <button
                        type="button"
                        onClick={revisit.cancelHandoff}
                        className={secondaryActionClass}
                      >
                        取消
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {revisit.errorMsg && (
        <NoticeBar tone="err" onDismiss={revisit.clearFeedback}>
          {revisit.errorMsg}
        </NoticeBar>
      )}
    </div>
  );
}
