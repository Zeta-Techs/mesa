/**
 * 主对话输入框上方「发给 · <步骤名>」收件人标记条与薄接入控制器
 * （T10，对应 docs/design-research-main-chat.md §05「输入框路由」，验收 A22）：
 * - 按收件人派生隔离的 `draftKey` 交给 `ChatComposer`，切换收件人时自动落盘并恢复对应草稿，互不串稿；
 * - 发送时走 `sendToWorkspace(..., { background: true })`，只投递一次，主对话 CLI 零接收；
 * - 未勾选「持续和这个任务聊」时发送成功后下一微拍自动切回「主对话」（先让 `ChatComposer` 清空已发任务草稿，再恢复主对话原草稿）；
 * - 当目标任务已结束、项目已切换或主对话权限已变化时，保留文字并将标记置为「需重新确认」，未经确认严禁发出或静默落回当前焦点模型。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AlertTriangle, Send, X } from "lucide-react";
import { sendToWorkspace } from "../assistant-dispatch";
import { draftKeyFor } from "../composer-drafts";
import {
  clearTaskRecipient,
  composerDraftKeyForRecipient,
  composerRecipientScopeKey,
  confirmRecipientCurrentEnv,
  deriveRecipientTaskEnded,
  evaluateRecipientValidity,
  formatComposerPermissionSig,
  getScopedComposerRecipient,
  getScopedRecipientFocusSeq,
  INITIAL_COMPOSER_RECIPIENT_STATE,
  recipientDisplayLabel,
  resolveComposerSendDecision,
  setTaskRecipientSticky,
  subscribeScopedComposerRecipient,
  updateScopedComposerRecipient,
  type RecipientRuntimeEnv,
} from "../composer-recipient";
import { IS_WINDOWS } from "../hotkeys";
import { readTurnOnlyProjectRules, sendWithTurnOnlyProjectRules, TURN_ONLY_RULE_EVENT, turnOnlyProjectRuleKey, writeTurnOnlyProjectRules } from "../project-memory-lifecycle";
import {
  composeMesaStatePrompt,
  shouldAttachMesaStateDelta,
  type MainChatStateDeltaDto,
} from "../main-chat-followup";
import { pathWithin, samePath } from "../path-utils";
import { isProjectMainKeyFor, projectMainReuseKey } from "../quick-chat";
import { useAppStore } from "../store";
import type { ProjectDto, RunDto, WorkspaceDto } from "../types";
import { resolveProjectEntryRoute } from "../workspace-flow";
import {
  awaitInFlightMainChatFollowup,
  notifyMainChatStateDeltaConsumed,
} from "./MainChatReceiptCards";
import { useReviewFollowupRecipient } from "./ReviewReplyCard";

export interface UseChatComposerRecipientOptions {
  tabId?: string | null;
  sessionId?: string | null;
  agentId?: string | null;
  reuseKey?: string | null;
  cwd?: string | null;
  permTier?: string | null;
  readOnly?: boolean;
  active?: boolean;
  onRequestFocus?: () => void;
}

export interface ChatComposerRecipientBinding {
  isTaskTarget: boolean;
  recipientLabel: string;
  draftKey: string | null;
  bar: ReactNode;
  reviewFollowup: ReturnType<typeof useReviewFollowupRecipient>;
  sendToTask: (text: string) => Promise<string | null>;
  sendMainText: (text: string, isCommand: boolean, generating: boolean, send: (text: string) => Promise<string | null>) => Promise<string | null>;
  /** 科研主对话发言前向后端拉取脱敏 `〔Mesa 状态〕` 增量并前置拼接；非科研主对话或斜杠命令原样返回 */
  prepareMainSendText: (text: string) => Promise<string>;
}

export function useChatComposerRecipient({
  tabId = null,
  sessionId = null,
  agentId = null,
  reuseKey = null,
  cwd = null,
  permTier = null,
  readOnly = false,
  active = false,
  onRequestFocus,
}: UseChatComposerRecipientOptions): ChatComposerRecipientBinding {
  const terminalRunInputs = useAppStore((s) => s.terminalRunInputs);
  const storeReuseKey = useMemo(
    () => (tabId ? (terminalRunInputs.find((r) => r.tabId === tabId)?.reuseKey ?? null) : null),
    [tabId, terminalRunInputs],
  );
  const effectiveReuseKey = reuseKey ?? storeReuseKey;

  // 提取当前标签绑定的主对话项目根（即使后续 cwd 切到了别的项目，也能靠 project-main 键或激活时的 target 识别项目切换）
  const mainChatScopeRoot = useMemo(() => {
    if (effectiveReuseKey && effectiveReuseKey.startsWith("project-main:")) {
      if (cwd && isProjectMainKeyFor(effectiveReuseKey, cwd, IS_WINDOWS)) {
        return cwd;
      }
    }
    return null;
  }, [effectiveReuseKey, cwd]);

  const [, refreshTurnOnlyRules] = useState(0);
  const turnOnlyScope = sessionId || effectiveReuseKey;
  const turnOnlyKey = cwd && agentId && turnOnlyScope ? turnOnlyProjectRuleKey(cwd, agentId, turnOnlyScope, IS_WINDOWS) : null;
  const mainTurnOnlyFallbackKey = mainChatScopeRoot
    ? turnOnlyProjectRuleKey(mainChatScopeRoot, "*", projectMainReuseKey(mainChatScopeRoot, IS_WINDOWS), IS_WINDOWS)
    : null;
  const turnOnlyRules = [
    ...(turnOnlyKey ? readTurnOnlyProjectRules(turnOnlyKey) : []),
    ...(mainTurnOnlyFallbackKey ? readTurnOnlyProjectRules(mainTurnOnlyFallbackKey) : []),
  ];

  useEffect(() => {
    const refresh = () => refreshTurnOnlyRules((tick) => tick + 1);
    window.addEventListener(TURN_ONLY_RULE_EVENT, refresh);
    return () => window.removeEventListener(TURN_ONLY_RULE_EVENT, refresh);
  }, []);

  async function sendMainText(text: string, isCommand: boolean, generating: boolean, send: (outgoing: string) => Promise<string | null>) {
    if (isCommand) return send(text);
    const activeFallback = mainTurnOnlyFallbackKey && readTurnOnlyProjectRules(mainTurnOnlyFallbackKey).length > 0
      ? mainTurnOnlyFallbackKey
      : null;
    if (turnOnlyKey && activeFallback) {
      return sendWithTurnOnlyProjectRules(activeFallback, text, generating, (withFallback) =>
        sendWithTurnOnlyProjectRules(turnOnlyKey, withFallback, generating, send),
      );
    }
    const targetKey = turnOnlyKey ?? activeFallback;
    if (!targetKey) return send(text);
    return sendWithTurnOnlyProjectRules(targetKey, text, generating, send);
  }

  const [boundScopeKey, setBoundScopeKey] = useState<string>("");
  useEffect(() => {
    const nextScope = composerRecipientScopeKey(mainChatScopeRoot, IS_WINDOWS);
    if (nextScope) {
      setBoundScopeKey(nextScope);
    }
  }, [mainChatScopeRoot]);

  const activeScopeKey =
    composerRecipientScopeKey(mainChatScopeRoot, IS_WINDOWS) || boundScopeKey;

  const [, setTick] = useState(0);
  const lastFocusSeqRef = useRef(0);
  const focusCbRef = useRef(onRequestFocus);
  focusCbRef.current = onRequestFocus;

  const clearReviewFollowupRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!activeScopeKey) return;
    lastFocusSeqRef.current = getScopedRecipientFocusSeq(activeScopeKey);
    return subscribeScopedComposerRecipient(activeScopeKey, () => {
      setTick((t) => t + 1);
      if (getScopedComposerRecipient(activeScopeKey).kind === "task") {
        clearReviewFollowupRef.current?.();
      }
      const nextFocusSeq = getScopedRecipientFocusSeq(activeScopeKey);
      if (nextFocusSeq !== lastFocusSeqRef.current) {
        lastFocusSeqRef.current = nextFocusSeq;
        focusCbRef.current?.();
      }
    });
  }, [activeScopeKey]);

  const state = activeScopeKey
    ? getScopedComposerRecipient(activeScopeKey)
    : INITIAL_COMPOSER_RECIPIENT_STATE;

  const [probedTaskFact, setProbedTaskFact] = useState<{
    worktreePath: string;
    workspaceArchivedOrMerged: boolean;
    latestClosedRunId: string | null;
    hasOpenRun: boolean;
  } | null>(null);

  // 选中任务收件人或运行输入变化时，后台校验一次工作区与 Run 状态以即时刷新「需重新确认」标记
  const targetWorktreePath = state.target?.worktreePath ?? "";
  const targetProjectRoot = state.target?.projectRoot ?? "";
  useEffect(() => {
    if (state.kind !== "task" || !targetWorktreePath || !targetProjectRoot) {
      setProbedTaskFact(null);
      return;
    }
    let cancelled = false;
    void Promise.all([
      invoke<WorkspaceDto[] | null>("list_workspaces").catch(() => null),
      invoke<RunDto[] | null>("run_list", { projectRoot: targetProjectRoot }).catch(() => null),
    ]).then(([rawWs, rawRuns]) => {
      if (cancelled) return;
      const ws =
        (Array.isArray(rawWs) ? rawWs : []).find((w) =>
          samePath(w.worktreePath, targetWorktreePath, IS_WINDOWS),
        ) ?? null;
      const runs = (Array.isArray(rawRuns) ? rawRuns : [])
        .filter((r) => !r.internal && samePath(r.isolationPath, targetWorktreePath, IS_WINDOWS))
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      const head = runs[0] ?? null;
      setProbedTaskFact({
        worktreePath: targetWorktreePath,
        workspaceArchivedOrMerged: Boolean(
          ws && (ws.status === "archived" || Boolean(ws.mergedAt)),
        ),
        latestClosedRunId: head?.closedAt ? head.id : null,
        hasOpenRun: Boolean(
          head &&
            !head.closedAt &&
            (head.status === "created" ||
              head.status === "starting" ||
              head.status === "running"),
        ),
      });
    });
    return () => {
      cancelled = true;
    };
  }, [state.kind, targetWorktreePath, targetProjectRoot, terminalRunInputs]);

  const currentPermission = formatComposerPermissionSig({ permTier, readOnly });

  const liveTabActive = useMemo(() => {
    if (!state.target) return false;
    return terminalRunInputs.some(
      (r) =>
        !r.preview &&
        r.running &&
        !r.shell &&
        pathWithin(r.cwd, state.target!.worktreePath, IS_WINDOWS),
    );
  }, [terminalRunInputs, state.target]);

  const runtimeEnv = useMemo<RecipientRuntimeEnv>(() => {
    if (state.kind !== "task" || !state.target) {
      return {
        currentProjectRoot: cwd,
        currentPermission,
        taskEnded: false,
      };
    }
    const matchingFact =
      probedTaskFact && samePath(probedTaskFact.worktreePath, state.target.worktreePath, IS_WINDOWS)
        ? probedTaskFact
        : null;
    const currentlyActive = liveTabActive || Boolean(matchingFact?.hasOpenRun);
    const taskEnded = deriveRecipientTaskEnded({
      target: state.target,
      currentlyActive,
      workspaceArchivedOrMerged: matchingFact?.workspaceArchivedOrMerged ?? false,
      latestClosedRunId: matchingFact?.latestClosedRunId ?? null,
    });
    return {
      currentProjectRoot: cwd,
      currentPermission,
      taskEnded,
    };
  }, [state, cwd, currentPermission, probedTaskFact, liveTabActive]);

  const validity = useMemo(
    () => evaluateRecipientValidity(state, runtimeEnv, IS_WINDOWS),
    [state, runtimeEnv],
  );

  const baseDraftKey = draftKeyFor({ sessionId, tabId, projectPath: mainChatScopeRoot, reuseKey: effectiveReuseKey, isWindows: IS_WINDOWS });
  const effectiveDraftKey = composerDraftKeyForRecipient(baseDraftKey, state, IS_WINDOWS);

  const handleClear = useCallback(() => {
    if (!activeScopeKey) return;
    updateScopedComposerRecipient(activeScopeKey, () => clearTaskRecipient(), {
      requestFocus: true,
    });
  }, [activeScopeKey]);
  const reviewFollowup = useReviewFollowupRecipient(mainChatScopeRoot, sessionId, active && !readOnly,
    handleClear, onRequestFocus);
  clearReviewFollowupRef.current = reviewFollowup.clear;

  const handleToggleSticky = useCallback(
    (checked: boolean) => {
      if (!activeScopeKey) return;
      updateScopedComposerRecipient(activeScopeKey, (prev) =>
        setTaskRecipientSticky(prev, checked),
      );
    },
    [activeScopeKey],
  );

  const handleConfirmRevalidation = useCallback(() => {
    if (!activeScopeKey) return;
    updateScopedComposerRecipient(
      activeScopeKey,
      (prev) => confirmRecipientCurrentEnv(prev, runtimeEnv, IS_WINDOWS),
      { requestFocus: true },
    );
  }, [activeScopeKey, runtimeEnv]);

  const sendToTask = useCallback(
    async (text: string): Promise<string | null> => {
      if (!activeScopeKey) return "当前未绑定主对话收件人作用域";
      const curState = getScopedComposerRecipient(activeScopeKey);
      if (curState.kind !== "task" || !curState.target) {
        return "收件人已变更，请重试";
      }
      const target = curState.target;

      // 发送瞬间强制重读工作区与运行状态，严防过期快照漏过「任务已结束」检查
      const [rawWs, rawRuns] = await Promise.all([
        invoke<WorkspaceDto[] | null>("list_workspaces").catch(() => null),
        invoke<RunDto[] | null>("run_list", { projectRoot: target.projectRoot }).catch(() => null),
      ]);
      const wsList = Array.isArray(rawWs) ? rawWs : [];
      const ws =
        wsList.find((w) => samePath(w.worktreePath, target.worktreePath, IS_WINDOWS)) ??
        wsList.find(
          (w) =>
            samePath(w.repoPath, target.projectRoot, IS_WINDOWS) &&
            w.name === target.workspaceName &&
            w.status === "active",
        ) ??
        null;

      const runs = (Array.isArray(rawRuns) ? rawRuns : [])
        .filter((r) => !r.internal && samePath(r.isolationPath, target.worktreePath, IS_WINDOWS))
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      const headRun = runs[0] ?? null;

      const liveInputs = useAppStore.getState().terminalRunInputs;
      const nowLiveTab = liveInputs.some(
        (r) =>
          !r.preview &&
          r.running &&
          !r.shell &&
          pathWithin(r.cwd, target.worktreePath, IS_WINDOWS),
      );
      const hasOpenRun = Boolean(
        headRun &&
          !headRun.closedAt &&
          (headRun.status === "created" ||
            headRun.status === "starting" ||
            headRun.status === "running"),
      );
      const workspaceArchivedOrMerged = Boolean(
        !ws || ws.status === "archived" || Boolean(ws.mergedAt),
      );
      const latestClosedRunId = headRun?.closedAt ? headRun.id : null;

      setProbedTaskFact({
        worktreePath: target.worktreePath,
        workspaceArchivedOrMerged,
        latestClosedRunId,
        hasOpenRun,
      });

      const freshEnv: RecipientRuntimeEnv = {
        currentProjectRoot: cwd,
        currentPermission,
        taskEnded: deriveRecipientTaskEnded({
          target,
          currentlyActive: nowLiveTab || hasOpenRun,
          workspaceArchivedOrMerged,
          latestClosedRunId,
        }),
      };

      const decision = resolveComposerSendDecision(curState, freshEnv, IS_WINDOWS);
      if (decision.route === "block_reconfirm") {
        return decision.message;
      }
      if (decision.route !== "task") {
        return "收件人路由状态异常，请重新确认";
      }
      if (!ws) {
        return `未找到「${target.stepName}」对应的任务工作区，请先核对任务状态`;
      }

      await sendToWorkspace(target.projectRoot, ws, target.stepName, text, {
        background: true,
      });

      // 延后一微拍切回主对话：保证 ChatComposer 先对当前任务 draftKey 执行 clearComposerDraft，再恢复主对话原草稿
      const nextAfterSend = decision.nextStateAfterSend;
      queueMicrotask(() => {
        updateScopedComposerRecipient(activeScopeKey, () => nextAfterSend);
      });
      return null;
    },
    [activeScopeKey, cwd, currentPermission],
  );

  const bar =
    state.kind === "task" && state.target ? (
      <div
        data-composer-recipient-bar="1"
        data-recipient-needs-reconfirm={validity.needsReconfirm ? "1" : undefined}
        role="region"
        aria-label={`当前消息收件人：${state.target.stepName}`}
        className={`mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-1.5 text-xs ${
          validity.needsReconfirm
            ? "border-warn-border bg-warn-bg/30 text-l1"
            : "border-cta-bd/60 bg-inset/80 text-l2"
        }`}
      >
        <div className="flex min-w-0 items-center gap-2">
          {validity.needsReconfirm ? (
            <AlertTriangle size={13} className="shrink-0 text-warn-text" aria-hidden="true" />
          ) : (
            <Send size={12} className="shrink-0 text-cta-pill-text" aria-hidden="true" />
          )}
          <span data-recipient-chip="1" className="truncate font-medium text-l1">
            发给 · {state.target.stepName}
          </span>
          {validity.needsReconfirm && (
            <span
              data-recipient-reconfirm-badge="1"
              className="rounded bg-warn-bg/60 px-1.5 py-0.5 text-micro font-medium text-warn-text"
            >
              需重新确认（{validity.reasonLabels.join("、")}）
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {validity.needsReconfirm && (
            <button
              type="button"
              data-recipient-reconfirm-btn="1"
              onClick={handleConfirmRevalidation}
              className="rounded-md border border-cta-bd bg-cta px-2 py-0.5 text-micro font-medium text-cta-text hover:brightness-105"
            >
              确认继续发送
            </button>
          )}
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-micro text-l3 select-none hover:text-l1">
            <input
              type="checkbox"
              data-recipient-sticky="1"
              checked={state.sticky}
              onChange={(e) => handleToggleSticky(e.target.checked)}
              className="size-3.5 accent-[var(--color-cta)]"
            />
            <span>持续和这个任务聊</span>
          </label>
          <button
            type="button"
            data-recipient-clear="1"
            aria-label="移除任务收件人，回到主对话"
            title="回到主对话（保留两边草稿）"
            onClick={handleClear}
            className="inline-flex size-5 items-center justify-center rounded hover:bg-hover text-l3 hover:text-l1"
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      </div>
    ) : null;

  const prepareMainSendText = useCallback(
    async (text: string): Promise<string> => {
      if (!mainChatScopeRoot) return text;
      if (!shouldAttachMesaStateDelta({ isResearchMainChat: true, text })) {
        return text;
      }
      const rawProjects = await invoke<ProjectDto[] | null>("list_projects").catch(() => null);
      const hit = (Array.isArray(rawProjects) ? rawProjects : []).find((p) =>
        samePath(p.path, mainChatScopeRoot, IS_WINDOWS),
      );
      if (!hit || resolveProjectEntryRoute(hit).workKind !== "research") {
        return text;
      }

      await awaitInFlightMainChatFollowup(mainChatScopeRoot);
      const delta = await invoke<MainChatStateDeltaDto | null>("main_chat_state_delta", {
        projectRoot: mainChatScopeRoot,
        untilSeq: null,
      }).catch(() => null);
      if (!delta?.text?.trim()) {
        return text;
      }
      notifyMainChatStateDeltaConsumed(mainChatScopeRoot, delta.notifiedSeqs ?? []);
      return composeMesaStatePrompt(delta.text, text);
    },
    [mainChatScopeRoot],
  );

  return {
    isTaskTarget: state.kind === "task" && state.target !== null,
    recipientLabel: recipientDisplayLabel(state),
    reviewFollowup,
    draftKey: effectiveDraftKey,
    bar: (turnOnlyKey || mainTurnOnlyFallbackKey) && turnOnlyRules.length && state.kind !== "task" ? (
      <div className="space-y-1" aria-label="仅本轮项目规则">
        {bar}
        {turnOnlyRules.map((rule) => <div key={rule.id} className="flex items-center justify-between gap-2 rounded border border-hairline bg-surface px-2 py-1 text-micro text-l3">
          <span className="break-words">仅本轮：{rule.text}</span>
          <button type="button" className="shrink-0 text-l2 hover:text-l1" aria-label="移除本轮规则"
            onClick={() => {
              if (turnOnlyKey) {
                writeTurnOnlyProjectRules(turnOnlyKey, readTurnOnlyProjectRules(turnOnlyKey).filter((item) => item.id !== rule.id));
              }
              if (mainTurnOnlyFallbackKey) {
                writeTurnOnlyProjectRules(mainTurnOnlyFallbackKey, readTurnOnlyProjectRules(mainTurnOnlyFallbackKey).filter((item) => item.id !== rule.id));
              }
            }}>移除</button>
        </div>)}
      </div>
    ) : bar,
    sendToTask,
    sendMainText,
    prepareMainSendText,
  };
}
