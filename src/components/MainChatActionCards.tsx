/**
 * 科研项目主对话原生操作卡展示层（T14a，对应 docs/design-research-main-chat.md §07 第 1–6 条，验收 A32）：
 * - 以 Mesa 原生操作卡渲染（带 Mesa 徽标，位于时间线上方回执与邀请区，绝不伪装成模型消息气泡）；
 * - 仅展示来自受控提议通道、带 `mca-` 签发 ID 且经 Rust 校验的 `MainChatActionCardDto`；模型回答正文中的任何伪造卡片均不会进入本组件；
 * - 白名单外 / 越界 / 目标不存在的提议显示为只读「Mesa 说明 · 不代办」卡，0 个可执行按钮；
 * - 目标版本已变化的过期卡（`stale`）只允许打开查看当前最新状态，旧动作绝不执行；
 * - 点击执行时按幂等键合并并发连点，先经 Rust `prepare_main_chat_action_execution` 二次重验，再严格复用现有入口（T09 开工宿主、`runAssistantAction`、T07 导入、T08 任务书、T10 回访、T12 审阅等），完成后按 T11 记一张原生回执。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AlertTriangle, CheckCircle2, Clock, ShieldAlert, Sparkles } from "lucide-react";
import { runAssistantAction } from "../assistant-actions";
import { addProjectKnowledge } from "../assistant-desk";
import { discussOpeningPrompt } from "../discuss-prompt";
import { IS_WINDOWS } from "../hotkeys";
import {
  buildReviewProposalFromActionCard,
  latestReviewLaunchDirective,
  resolveReviewProposalOrigin,
  sharedMainChatReviewProposalGate,
  type EditableReviewProposalState,
} from "../main-chat-review-proposal";
import { buildReviewLaunchApprovalFromProposal, claimAndPrepareIndependentReviewLaunch, type ManualReviewPreviewDto } from "../review-launch-guard";
import { consumeMainChatPrefill, subscribeMainChatPrefill } from "../main-chat-prefill";
import {
  ALLOWED_MAIN_CHAT_ACTION_KINDS,
  buildActionIdempotencyKey,
  coalesceMainChatActionExecution,
  deriveActionCardPresentation,
  isMesaIssuedActionCard,
  subscribeMainChatActionCards,
  triggerMainChatActionCardsRefresh,
  type MainChatActionCardDto,
  type PrepareActionExecutionDto,
} from "../main-chat-actions";
import { pathKey, samePath } from "../path-utils";
import { isSettingPlaceholder } from "../project-context";
import { isProjectMainKeyFor } from "../quick-chat";
import { safeListen } from "../safe-listen";
import { useAppStore } from "../store";
import {
  fallbackDraftRelPath,
  notifyTaskDraftChanged,
  seedTaskDraftIfEmpty,
} from "../task-draft-ops";
import {
  getInlineTaskBlocks,
  setInlineTaskBlockExpanded,
} from "../task-revisit";
import type {
  ChatMessageDto,
  ProjectConfigDto,
  ProjectConfigReadDto,
  ProjectDto,
  WorkspaceDto,
} from "../types";
import {
  buildScheduleDraftFromActionCard,
  detectUserScheduleIntent,
} from "../schedule-draft";
import { requestResearchSignoff } from "../research-signoff-request";
import { requestResearchPaneTab } from "../use-research-checklist";
import { useStepKickoff } from "../use-step-kickoff";
import { resolveProjectEntryRoute } from "../workspace-flow";
import type { ComposerSeed } from "./ChatComposer";
import KickoffHost from "./KickoffHost";
import { triggerMainChatFollowupCheck } from "./MainChatReceiptCards";
import { MainChatRevisitChoiceActions } from "./MainChatSubsessionStrip";
import { buildWorkspaceTerminalRequest } from "../pipeline-start";
import MainChatReviewProposalCard from "./MainChatReviewProposalCard";
import ProjectAutoCollabPanel, { refreshProjectAutoCollab, useProjectAutoCollab } from "./ProjectAutoCollabPanel";
import { isIndependentReviewProposal, useMainChatAutoCollab } from "./useMainChatAutoCollab";
import ScheduleDraftCard from "./ScheduleDraftCard";
import {
  primaryActionClass,
  quietActionClass,
  secondaryActionClass,
} from "./PageFrame";

function joinProjectRelPath(root: string, rel: string): string {
  const sep = IS_WINDOWS && root.includes("\\") ? "\\" : "/";
  const cleanRoot = root.replace(/[\\/]+$/, "");
  const cleanRel = rel.replace(/^[\\/]+/, "").replace(/[\\/]+/g, sep);
  return `${cleanRoot}${sep}${cleanRel}`;
}

type ReviewLaunchDirective = NonNullable<ReturnType<typeof latestReviewLaunchDirective>>;
type SavedReviewLaunchDirective = ReviewLaunchDirective & {
  rejectedBefore?: number;
  declinedMessageId?: string;
  autoCollabPaused?: boolean;
};

function isNewReviewLaunchDirective(next: ReviewLaunchDirective, saved: SavedReviewLaunchDirective | null) {
  if (!saved) return true;
  if (next.at && next.at !== saved.at) return next.at > saved.at;
  return !next.allowed && next.messageId !== saved.messageId && next.messageId !== saved.declinedMessageId;
}

export default function MainChatActionCards({
  cwd,
  tabId = null,
  sessionId = null,
  reuseKey = null,
  active = true,
  generating = false,
  messages,
  scheduleClockNow,
  scheduleTimeZone = null,
  onOpenRightChecklist,
  onOpenFile,
  onSeedInsert,
  onActiveChange,
}: {
  cwd?: string | null;
  tabId?: string | null;
  sessionId?: string | null;
  reuseKey?: string | null;
  active?: boolean;
  generating?: boolean;
  messages?: readonly ChatMessageDto[];
  scheduleClockNow?: Date;
  scheduleTimeZone?: string | null;
  onOpenRightChecklist?: () => void;
  onOpenFile?: (file: { path: string; root: string; line: number | null }) => void;
  onSeedInsert?: (seed: string | ComposerSeed | null) => void;
  onActiveChange?: (hasCards: boolean) => void;
}) {
  const terminalRunInputs = useAppStore((s) => s.terminalRunInputs);
  const projectsVersion = useAppStore((s) => s.projectsVersion);
  const helpRefreshTick = useAppStore((s) => s.helpRefreshTick);
  const humanTasksTick = useAppStore((s) => s.humanTasksTick);

  const storeReuseKey = useMemo(
    () => (tabId ? (terminalRunInputs.find((r) => r.tabId === tabId)?.reuseKey ?? null) : null),
    [tabId, terminalRunInputs],
  );
  const effectiveReuseKey = reuseKey ?? storeReuseKey;
  const isMainChatKey = Boolean(
    cwd &&
      effectiveReuseKey &&
      effectiveReuseKey.startsWith("project-main:") &&
      isProjectMainKeyFor(effectiveReuseKey, cwd, IS_WINDOWS),
  );

  const [researchProject, setResearchProject] = useState<ProjectDto | null>(null);
  const [projectTopic, setProjectTopic] = useState<string | null>(null);
  const [cards, setCards] = useState<MainChatActionCardDto[]>([]);
  const [busyCardIds, setBusyCardIds] = useState<Set<string>>(() => new Set());
  const [cardErrors, setCardErrors] = useState<Record<string, string>>({});
  const [cardNotices, setCardNotices] = useState<Record<string, string>>({});
  const [manualPreviews, setManualPreviews] = useState<Record<string, { revision: number; value: ManualReviewPreviewDto }>>({});
  const [intentDismissTick, setIntentDismissTick] = useState(0);
  const [expandedManualCard, setExpandedManualCard] = useState<string | null>(null);

  const researchRoot = cwd && researchProject && samePath(researchProject.path, cwd, IS_WINDOWS) ? researchProject.path : null;
  const collaboration = useProjectAutoCollab(active ? researchRoot : null);
  const conversationId = sessionId ?? tabId ?? effectiveReuseKey ?? "main";
  const currentRootRef = useRef<string | null>(null);
  currentRootRef.current = researchRoot;
  const loadSeqRef = useRef(0);
  const unmountedRef = useRef(false);

  const kickoff = useStepKickoff({
    projectPath: researchRoot ?? cwd ?? "",
  });

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  // 仅对已登记的科研项目主对话启用
  useEffect(() => {
    let alive = true;
    if (!isMainChatKey || !cwd) {
      setResearchProject(null);
      setCards([]);
      return;
    }
    void invoke<ProjectDto[] | null>("list_projects")
      .then((list) => {
        if (!alive) return;
        const safe = Array.isArray(list) ? list : [];
        const hit = safe.find((p) => samePath(p.path, cwd, IS_WINDOWS)) ?? null;
        if (hit && resolveProjectEntryRoute(hit).workKind === "research") {
          setResearchProject(hit);
        } else {
          setResearchProject(null);
          setCards([]);
        }
      })
      .catch(() => {
        if (alive) {
          setResearchProject(null);
          setCards([]);
        }
      });
    return () => {
      alive = false;
    };
  }, [isMainChatKey, cwd, projectsVersion]);

  const projectKey = useMemo(
    () => (researchRoot ? pathKey(researchRoot, IS_WINDOWS) : ""),
    [researchRoot],
  );

  useEffect(() => {
    setCardErrors({});
    setManualPreviews({});
    setBusyCardIds(new Set());
    setExpandedManualCard(null);
  }, [projectKey]);

  useEffect(() => {
    if (!researchRoot) {
      setProjectTopic(null);
      return;
    }
    let alive = true;
    void invoke<ProjectConfigReadDto | null>("read_project_config", { path: researchRoot })
      .then((res) => {
        if (!alive) return;
        const topic = (res?.config as { topic?: string | null } | undefined)?.topic ?? null;
        setProjectTopic(topic?.trim() || null);
      })
      .catch(() => {
        if (alive) setProjectTopic(null);
      });
    return () => {
      alive = false;
    };
  }, [researchRoot, projectsVersion]);

  const hasValidScheduleActionCard = useMemo(
    () =>
      cards.some(
        (c) =>
          c.kind === "schedule_draft" &&
          c.validationStatus === "valid" &&
          c.executionState !== "dismissed",
      ),
    [cards],
  );

  const userScheduleIntent = useMemo(() => {
    void intentDismissTick;
    if (!researchRoot || !researchProject || hasValidScheduleActionCard) return null;
    return detectUserScheduleIntent(messages ?? [], {
      projectRoot: researchRoot,
      projectName: researchProject.name,
      defaultTopic: projectTopic,
      timeZone: scheduleTimeZone,
      isWindows: IS_WINDOWS,
    });
  }, [
    researchRoot,
    researchProject,
    hasValidScheduleActionCard,
    messages,
    projectTopic,
    scheduleTimeZone,
    intentDismissTick,
  ]);

  const reloadCards = useCallback(async () => {
    const targetRoot = currentRootRef.current;
    if (!targetRoot) return;
    const seq = ++loadSeqRef.current;
    const raw = await invoke<MainChatActionCardDto[] | null>("list_main_chat_action_cards", {
      projectRoot: targetRoot,
    }).catch(() => null);
    if (
      unmountedRef.current ||
      seq !== loadSeqRef.current ||
      !currentRootRef.current ||
      !samePath(currentRootRef.current, targetRoot, IS_WINDOWS)
    ) {
      return;
    }
    const safe = Array.isArray(raw) ? raw.filter(isMesaIssuedActionCard) : [];
    setCards(safe);
  }, []);

  // 初次进入、回合生成结束、本机状态 tick 变化时同步受控通道提议
  const prevGeneratingRef = useRef(generating);
  useEffect(() => {
    const justFinishedTurn = prevGeneratingRef.current && !generating;
    prevGeneratingRef.current = generating;
    if (!researchRoot || !active) return;
    if (justFinishedTurn || !generating) {
      void reloadCards();
    }
  }, [researchRoot, active, generating, projectsVersion, helpRefreshTick, humanTasksTick, reloadCards]);

  useEffect(() => {
    if (!researchRoot) return;
    const unsubBus = subscribeMainChatActionCards(researchRoot, reloadCards);
    const unsubEvt = safeListen<{ projectRoot?: string }>("main-chat-proposals-changed", (e) => {
      if (!e.payload?.projectRoot || samePath(e.payload.projectRoot, researchRoot, IS_WINDOWS)) {
        void triggerMainChatActionCardsRefresh(researchRoot);
      }
    });
    return () => {
      unsubBus();
      unsubEvt();
    };
  }, [researchRoot, reloadCards]);

  useEffect(() => {
    const targetRoot = cwd ?? researchRoot;
    if (!isMainChatKey || !targetRoot || !active || !onSeedInsert) return;
    const drain = () => {
      const prefill = consumeMainChatPrefill(targetRoot, IS_WINDOWS);
      if (prefill) onSeedInsert(prefill);
    };
    drain();
    return subscribeMainChatPrefill(drain);
  }, [isMainChatKey, cwd, researchRoot, active, onSeedInsert]);

  const kickoffFlowOpen = Boolean(
    kickoff.s07State ||
      kickoff.dialogState ||
      kickoff.taskWriteFailure ||
      kickoff.kickoffError ||
      kickoff.startingIndex !== null,
  );

  const reviewDirectiveKey = researchRoot ? `mesa-review-directive:${pathKey(researchRoot, IS_WINDOWS)}` : null;
  const directiveFromHistory = useMemo(() => latestReviewLaunchDirective(messages ?? []), [messages]);
  const [savedReviewDirective, setSavedReviewDirective] = useState<{ key: string; value: SavedReviewLaunchDirective | null } | null>(null);

  useEffect(() => {
    if (!reviewDirectiveKey) return;
    let value: SavedReviewLaunchDirective | null = null;
    try {
      value = JSON.parse(localStorage.getItem(reviewDirectiveKey) ?? "null");
      if (directiveFromHistory && isNewReviewLaunchDirective(directiveFromHistory, value)) {
        const at = directiveFromHistory.at || Date.now();
        const reopened = directiveFromHistory.allowed && value?.allowed === false;
        const autoCollabPaused = !directiveFromHistory.allowed
          ? true
          : Boolean(value?.autoCollabPaused || value?.allowed === false);
        value = {
          ...directiveFromHistory,
          at,
          rejectedBefore: reopened ? at : value?.rejectedBefore,
          declinedMessageId: reopened ? value?.messageId : value?.declinedMessageId,
          autoCollabPaused,
        };
        localStorage.setItem(reviewDirectiveKey, JSON.stringify(value));
      }
    } catch {
      value ??= directiveFromHistory;
    }
    setSavedReviewDirective({ key: reviewDirectiveKey, value });
  }, [reviewDirectiveKey, directiveFromHistory]);

  const directive = savedReviewDirective?.key === reviewDirectiveKey ? savedReviewDirective.value : null;
  const effectiveDirective = directiveFromHistory && !directiveFromHistory.allowed && isNewReviewLaunchDirective(directiveFromHistory, directive)
    ? directiveFromHistory : directive;
  const userBlocksAutoReviewCard = effectiveDirective?.allowed === false;
  const autoCollabPaused = Boolean(
    userBlocksAutoReviewCard || directive?.autoCollabPaused || collaboration?.state?.chatPaused,
  );
  const declinedTurnId = userBlocksAutoReviewCard ? effectiveDirective.messageId : directive?.declinedMessageId;
  const rejectedBefore = directive?.rejectedBefore;
  const reviewWasDeclined = useCallback((card: MainChatActionCardDto) =>
    userBlocksAutoReviewCard || (rejectedBefore != null && !(Date.parse(card.createdAt) >= rejectedBefore)),
  [userBlocksAutoReviewCard, rejectedBefore]);

  const handleResumeAutoCollab = useCallback(async () => {
    if (!researchRoot || !reviewDirectiveKey) return;
    const now = Date.now();
    const next: SavedReviewLaunchDirective = {
      allowed: true,
      messageId: directive?.messageId ?? "",
      at: Math.max(now, directive?.at ?? 0),
      rejectedBefore: directive?.allowed === false ? now : directive?.rejectedBefore,
      declinedMessageId:
        directive?.declinedMessageId ?? (directive?.allowed === false ? directive.messageId : undefined),
      autoCollabPaused: false,
    };
    try {
      localStorage.setItem(reviewDirectiveKey, JSON.stringify(next));
    } catch {
      // ignore
    }
    setSavedReviewDirective({ key: reviewDirectiveKey, value: next });
    await invoke("set_project_collaboration_mode", {
      projectRoot: researchRoot,
      mode: "bounded_auto",
    }).catch(() => {});
    refreshProjectAutoCollab(researchRoot);
  }, [researchRoot, reviewDirectiveKey, directive]);

  useEffect(() => {
    if (!researchRoot || !active || (!userBlocksAutoReviewCard && !rejectedBefore)) return;
    for (const card of cards.filter(isIndependentReviewProposal)) {
      if (!reviewWasDeclined(card)) continue;
      void invoke("dismiss_main_chat_action_card", { projectRoot: researchRoot, cardId: card.cardId, declinedTurnId })
        .then(() => {
          if (currentRootRef.current === researchRoot) setCards((prev) => prev.filter((item) => item.cardId !== card.cardId));
        })
        .catch(() => {});
    }
  }, [researchRoot, active, cards, userBlocksAutoReviewCard, rejectedBefore, declinedTurnId, reviewWasDeclined]);

  const visibleCards = useMemo(() => {
    return cards.filter((card) => {
      if (!isIndependentReviewProposal(card)) return true;
      if (generating || reviewWasDeclined(card)) return false;
      const draft = buildReviewProposalFromActionCard(card, conversationId);
      return !collaboration?.state?.activities.some((activity) => activity.proposalId === card.cardId) &&
        !sharedMainChatReviewProposalGate.isSuppressed(draft);
    });
  }, [cards, conversationId, generating, reviewWasDeclined, collaboration?.state]);

  const pauseAutoCollab = useCallback((cardId: string, message: string) => {
    setCardErrors((prev) => ({ ...prev, [cardId]: message }));
  }, []);
  useMainChatAutoCollab({ projectRoot: researchRoot, conversationId, cards: visibleCards, messages,
    state: collaboration?.state ?? null, enabled: active && !generating && !userBlocksAutoReviewCard && !autoCollabPaused && savedReviewDirective?.key === reviewDirectiveKey,
    onPause: pauseAutoCollab });

  useEffect(() => {
    onActiveChange?.(visibleCards.length > 0 || Boolean(userScheduleIntent) || kickoffFlowOpen);
  }, [visibleCards.length, userScheduleIntent, kickoffFlowOpen, onActiveChange]);

  const openCurrentStateOnly = useCallback(
    (card: MainChatActionCardDto) => {
      if (!researchRoot) return;
      if (
        card.kind === "view" &&
        card.targetRef &&
        !card.targetStepName &&
        onOpenFile
      ) {
        onOpenFile({
          path: joinProjectRelPath(researchRoot, card.targetRef),
          root: researchRoot,
          line: null,
        });
        return;
      }
      if (card.kind === "review") {
        requestResearchSignoff({
          projectRoot: researchRoot,
          stepName: card.targetStepName,
          workspaceName: card.targetWorkspaceName,
        });
        return;
      }
      requestResearchPaneTab("tasks");
      onOpenRightChecklist?.();
    },
    [researchRoot, onOpenFile, onOpenRightChecklist],
  );

  const handleDismiss = useCallback(
    async (cardId: string) => {
      const targetRoot = currentRootRef.current;
      if (!targetRoot) return;
      setCards((prev) => prev.filter((c) => c.cardId !== cardId));
      await invoke("dismiss_main_chat_action_card", {
        projectRoot: targetRoot,
        cardId,
      }).catch(() => {});
    },
    [],
  );

  const executeReadyCard = useCallback(
    async (
      targetRoot: string,
      card: MainChatActionCardDto,
      revisitMode?: "continue" | "fresh",
    ): Promise<string> => {
      if (!(ALLOWED_MAIN_CHAT_ACTION_KINDS as readonly string[]).includes(card.kind)) {
        throw new Error("该动作不在 Mesa 主对话受控白名单内");
      }
      const readCfg = async (): Promise<ProjectConfigDto> => {
        const latest = await invoke<ProjectConfigReadDto | null>("read_project_config", {
          path: targetRoot,
        });
        return (
          latest?.config ?? {
            settings: [],
            artifactDir: "artifacts",
            resources: [],
            steps: [],
            workMode: "research",
          }
        );
      };

      const findTargetStep = (cfg: ProjectConfigDto) => {
        if (card.targetWorkspaceName) {
          const byWs = cfg.steps.find((s) => s.workspaceName === card.targetWorkspaceName);
          if (byWs) return { step: byWs, index: cfg.steps.indexOf(byWs) };
        }
        if (card.targetStepName) {
          const byName = cfg.steps.find((s) => s.name === card.targetStepName);
          if (byName) return { step: byName, index: cfg.steps.indexOf(byName) };
        }
        if (card.targetStepIndex && card.targetStepIndex >= 1 && card.targetStepIndex <= cfg.steps.length) {
          const idx = card.targetStepIndex - 1;
          return { step: cfg.steps[idx], index: idx };
        }
        return null;
      };

      switch (card.kind) {
        case "start": {
          const cfg = await readCfg();
          const hit = findTargetStep(cfg);
          if (!hit) {
            throw new Error(`未在当前项目流程中找到步骤「${card.targetStepName ?? card.targetRef ?? ""}」`);
          }
          await kickoff.openS07Choice({
            stepIndex: hit.index,
            stepName: hit.step.name,
          });
          return `已打开「${hit.step.name}」开工确认面板`;
        }
        case "view": {
          if (card.targetRef && !card.targetStepName && onOpenFile) {
            onOpenFile({
              path: joinProjectRelPath(targetRoot, card.targetRef),
              root: targetRoot,
              line: null,
            });
            return `已在右侧打开文件「${card.targetRef}」`;
          }
          requestResearchPaneTab("tasks");
          onOpenRightChecklist?.();
          return `已在右侧展开「${card.targetStepName ?? "项目任务与清单"}」`;
        }
        case "draft": {
          const isMemory =
            card.rawKind === "propose_memory" ||
            card.rawKind === "memory" ||
            card.payload?.subKind === "memory";
          if (isMemory) {
            const rawItems = Array.isArray(card.payload?.items) ? card.payload.items : [];
            const texts = rawItems
              .map((it) =>
                it && typeof it === "object" && typeof (it as { text?: unknown }).text === "string"
                  ? ((it as { text: string }).text || "").trim()
                  : "",
              )
              .filter(Boolean);
            const fallbackList = texts.length > 0 ? texts : [card.proposedChanges.trim()].filter(Boolean);
            for (const line of fallbackList) {
              await addProjectKnowledge(targetRoot, line);
            }
            return `已确认并记入 ${fallbackList.length} 条项目长期知识`;
          }
          const cfg = await readCfg();
          const hit = findTargetStep(cfg);
          if (hit) {
            let relPath = fallbackDraftRelPath(hit.step);
            await seedTaskDraftIfEmpty(targetRoot, hit.step, cfg, {
              onResolvedRelPath: (p) => {
                if (p) relPath = p;
              },
            });
            const prompt = discussOpeningPrompt({
              stepName: hit.step.name,
              relPath,
              workspaceName: hit.step.workspaceName,
              openSettings: (cfg.settings ?? []).filter((l) => isSettingPlaceholder(l)),
              projectSettings: cfg.settings ?? [],
              seeds: hit.step.discussionSeeds,
              surface: "main-chat",
              topic: cfg.topic?.trim() || null,
            });
            onSeedInsert?.(prompt);
            requestResearchPaneTab("tasks");
            onOpenRightChecklist?.();
            return `已准备「${hit.step.name}」任务书草稿并填入讨论引导`;
          }
          requestResearchPaneTab("tasks");
          onOpenRightChecklist?.();
          return "已打开右侧任务书面板";
        }
        case "update_task_book": {
          const cfg = await readCfg();
          const hit = findTargetStep(cfg);
          if (!hit) {
            throw new Error("未找到要更新任务书的目标步骤");
          }
          const nextContent =
            typeof card.payload?.content === "string" ? card.payload.content.trim() : "";
          if (nextContent) {
            await invoke("write_task_draft", {
              projectRoot: targetRoot,
              stepName: hit.step.name,
              content: nextContent,
              expectedRevision: card.sourceRevision ?? null,
            });
            notifyTaskDraftChanged(targetRoot, hit.step.name);
          }
          requestResearchPaneTab("tasks");
          onOpenRightChecklist?.();
          return nextContent
            ? `已按确认版本更新「${hit.step.name}」任务书草稿`
            : `已打开「${hit.step.name}」任务书对照面板`;
        }
        case "import": {
          requestResearchPaneTab("tasks");
          onOpenRightChecklist?.();
          return "已在右侧展开资料与文献导入面板";
        }
        case "revisit": {
          if (revisitMode === "fresh") {
            const cfg = await readCfg();
            const hit = findTargetStep(cfg);
            if (hit) {
              await kickoff.openS07Choice({
                stepIndex: hit.index,
                stepName: hit.step.name,
              });
              return `已为「${hit.step.name}」打开新对话启动确认`;
            }
          }
          const inlineBlocks = getInlineTaskBlocks(targetRoot, IS_WINDOWS);
          const hitInline = inlineBlocks.find(
            (b) =>
              (card.targetWorkspaceName && b.workspaceName === card.targetWorkspaceName) ||
              (card.targetStepName && b.stepName === card.targetStepName),
          );
          if (hitInline) {
            setInlineTaskBlockExpanded(targetRoot, hitInline.worktreePath, true);
            return `已展开「${hitInline.stepName}」就地任务块`;
          }
          const wsList = (await invoke<WorkspaceDto[] | null>("list_workspaces").catch(() => null)) ?? [];
          const activeWs = wsList.find(
            (w) =>
              samePath(w.repoPath, targetRoot, IS_WINDOWS) &&
              (w.name === card.targetWorkspaceName || w.name === card.targetStepName) &&
              w.status === "active" &&
              !w.mergedAt,
          );
          if (activeWs) {
            const liveTab = useAppStore
              .getState()
              .terminalRunInputs.find(
                (r) => !r.preview && r.cwd && samePath(r.cwd, activeWs.worktreePath, IS_WINDOWS),
              );
            if (liveTab) {
              useAppStore.getState().setFocusTabReq(liveTab.tabId);
              return `已切到「${card.targetStepName ?? activeWs.name}」原对话标签`;
            }
            const req = await buildWorkspaceTerminalRequest(activeWs);
            useAppStore.getState().setPendingTerminal(req);
            useAppStore.getState().setPage("terminal");
            return `已接回「${card.targetStepName ?? activeWs.name}」原任务对话`;
          }
          const cfg = await readCfg();
          const hit = findTargetStep(cfg);
          if (hit) {
            await kickoff.openS07Choice({
              stepIndex: hit.index,
              stepName: hit.step.name,
            });
            return `已打开「${hit.step.name}」任务继续确认面板`;
          }
          requestResearchPaneTab("tasks");
          onOpenRightChecklist?.();
          return "已展开右侧任务清单";
        }
        case "collaborate": {
          if (card.rawKind === "propose_expert") {
            await runAssistantAction(
              { kind: "agents", step: null, text: "", label: card.title },
              null,
              { path: targetRoot, project: researchProject },
            );
            return "已打开项目成员页供确认专家岗位";
          }
          await runAssistantAction(
            {
              kind: "consult",
              step: null,
              text: card.proposedChanges || card.title,
              label: card.title,
            },
            null,
            { path: targetRoot, project: researchProject },
          );
          return "已打开多模型协作发起面板";
        }
        case "propose_rework": {
          if (revisitMode === "fresh") {
            const cfg = await readCfg();
            const hit = findTargetStep(cfg);
            if (hit) {
              await kickoff.openS07Choice({
                stepIndex: hit.index,
                stepName: hit.step.name,
              });
              return `已为「${hit.step.name}」打开新对话返工启动确认`;
            }
          }
          if (revisitMode === "continue") {
            const wsList = (await invoke<WorkspaceDto[] | null>("list_workspaces").catch(() => null)) ?? [];
            const activeWs = wsList.find(
              (w) =>
                samePath(w.repoPath, targetRoot, IS_WINDOWS) &&
                (w.name === card.targetWorkspaceName || w.name === card.targetStepName) &&
                w.status === "active" &&
                !w.mergedAt,
            );
            if (activeWs) {
              const liveTab = useAppStore
                .getState()
                .terminalRunInputs.find(
                  (r) => !r.preview && r.cwd && samePath(r.cwd, activeWs.worktreePath, IS_WINDOWS),
                );
              if (liveTab) {
                useAppStore.getState().setFocusTabReq(liveTab.tabId);
                return `已切回「${card.targetStepName ?? activeWs.name}」原对话继续修改`;
              }
              const req = await buildWorkspaceTerminalRequest(activeWs);
              useAppStore.getState().setPendingTerminal(req);
              useAppStore.getState().setPage("terminal");
              return `已接回「${card.targetStepName ?? activeWs.name}」原任务对话继续修改`;
            }
          }
          if (card.targetStepIndex) {
            await runAssistantAction(
              {
                kind: "review",
                step: card.targetStepIndex,
                text: card.proposedChanges,
                label: card.title,
              },
              null,
              { path: targetRoot, project: researchProject },
            );
            return `已定位至第 ${card.targetStepIndex} 步审阅与退回补充入口`;
          }
          requestResearchPaneTab("tasks");
          onOpenRightChecklist?.();
          return "已展开右侧步骤清单核对返工范围";
        }
        case "review": {
          const wsList = (await invoke<WorkspaceDto[] | null>("list_workspaces").catch(() => null)) ?? [];
          const activeWs = wsList.find(
            (w) =>
              samePath(w.repoPath, targetRoot, IS_WINDOWS) &&
              w.name === card.targetWorkspaceName &&
              w.status === "active" &&
              !w.mergedAt,
          );
          if (activeWs) {
            useAppStore.getState().setWorkspaceReviewRequest({
              worktreePath: activeWs.worktreePath,
              runId: null,
              requestId: `mca-rev-${card.cardId}-${Date.now()}`,
            });
            return `已打开「${card.targetStepName ?? activeWs.name}」审阅面板`;
          }
          requestResearchSignoff({
            projectRoot: targetRoot,
            stepName: card.targetStepName,
            workspaceName: card.targetWorkspaceName,
          });
          return "已展开右侧签字审阅栏";
        }
        case "schedule_draft": {
          return "已在主对话展示定时草案卡供你核对确认";
        }
        default:
          throw new Error("该动作不在 Mesa 主对话受控白名单内");
      }
    },
    [kickoff, researchProject, onOpenFile, onOpenRightChecklist, onSeedInsert],
  );

  const handleExecuteCard = useCallback(
    async (card: MainChatActionCardDto, revisitMode?: "continue" | "fresh") => {
      const targetRoot = currentRootRef.current;
      if (!targetRoot) return;

      const effectiveIdemKey =
        card.idempotencyKey ||
        buildActionIdempotencyKey(
          targetRoot,
          card.kind,
          card.targetWorkspaceName ?? card.targetRef ?? "project",
          card.round,
          card.sourceRevision ?? "unversioned",
        );

      await coalesceMainChatActionExecution(effectiveIdemKey, async () => {
        setBusyCardIds((prev) => {
          const next = new Set(prev);
          next.add(card.cardId);
          return next;
        });
        setCardErrors((prev) => {
          const next = { ...prev };
          delete next[card.cardId];
          return next;
        });

        try {
          const prep = await invoke<PrepareActionExecutionDto>(
            "prepare_main_chat_action_execution",
            {
              projectRoot: targetRoot,
              cardId: card.cardId,
            },
          );
          if (!prep || !isMesaIssuedActionCard(prep.card)) {
            throw new Error("操作卡校验响应无效");
          }

          if (prep.status === "already_executed") {
            setCards((prev) => prev.map((c) => (c.cardId === card.cardId ? prep.card : c)));
            return;
          }

          if (prep.status === "stale") {
            setCards((prev) => prev.map((c) => (c.cardId === card.cardId ? prep.card : c)));
            openCurrentStateOnly(prep.card);
            return;
          }

          if (prep.status !== "ready") {
            setCards((prev) => prev.map((c) => (c.cardId === card.cardId ? prep.card : c)));
            return;
          }

          const resultSummary = await executeReadyCard(targetRoot, prep.card, revisitMode);
          const updated = await invoke<MainChatActionCardDto>(
            "record_main_chat_action_outcome",
            {
              projectRoot: targetRoot,
              cardId: card.cardId,
              resultSummary,
              recordReceipt: true,
            },
          );
          if (!unmountedRef.current && isMesaIssuedActionCard(updated)) {
            setCards((prev) => prev.map((c) => (c.cardId === card.cardId ? updated : c)));
          }
          void triggerMainChatFollowupCheck(targetRoot);
        } catch (reason) {
          if (!unmountedRef.current) {
            setCardErrors((prev) => ({
              ...prev,
              [card.cardId]: String(reason),
            }));
          }
        } finally {
          if (!unmountedRef.current) {
            setBusyCardIds((prev) => {
              const next = new Set(prev);
              next.delete(card.cardId);
              return next;
            });
          }
        }
      });
    },
    [executeReadyCard, openCurrentStateOnly],
  );

  if (!researchRoot) {
    return null;
  }

  const hasAutoCollabActivity = Boolean(collaboration?.state?.activities.length);
  const hasActiveAutoCollabAuth = Boolean(
    collaboration?.state?.authorization && !collaboration.state.authorization.revoked,
  );
  if (visibleCards.length === 0 && !userScheduleIntent && !hasAutoCollabActivity && !hasActiveAutoCollabAuth) {
    return <KickoffHost controller={kickoff} />;
  }

  return (
    <>
      <div
        data-testid="main-chat-action-cards"
        aria-label="Mesa 主对话原生操作卡"
        className="relative z-10 shrink-0 border-b border-hairline bg-surface/65 px-4 py-2"
      >
        <div className="ccode-chat-column mx-auto flex w-full flex-col gap-2">
          {(hasAutoCollabActivity || hasActiveAutoCollabAuth || visibleCards.some(isIndependentReviewProposal)) && (
            <ProjectAutoCollabPanel key={researchRoot} projectRoot={researchRoot} snapshot={collaboration} />
          )}
          {collaboration?.state?.mode === "bounded_auto" && hasActiveAutoCollabAuth && autoCollabPaused && (
            <div
              data-testid="auto-collab-paused-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-hairline bg-card px-3 py-2 text-xs text-l2"
            >
              <span>受限自动复核已在对话中暂停；文字回复不会自动恢复派发，如需恢复请手动点击。</span>
              <button
                type="button"
                aria-label="恢复受限自动复核"
                className={secondaryActionClass}
                onClick={() => void handleResumeAutoCollab()}
              >
                恢复受限自动复核
              </button>
            </div>
          )}
          {userScheduleIntent && (
            <ScheduleDraftCard
              key={userScheduleIntent.draft.draftKey}
              initialDraft={userScheduleIntent.draft}
              now={scheduleClockNow}
              onDismissed={() => setIntentDismissTick((t) => t + 1)}
            />
          )}
          {visibleCards.map((card) => {
            if (card.kind === "schedule_draft" && card.validationStatus === "valid") {
              return (
                <ScheduleDraftCard
                  key={card.cardId}
                  initialDraft={buildScheduleDraftFromActionCard(card, {
                    projectRoot: researchRoot,
                    projectName: researchProject?.name ?? "当前项目",
                    defaultTopic: projectTopic,
                    timeZone: scheduleTimeZone,
                  })}
                  actionCard={card}
                  now={scheduleClockNow}
                  onDismissed={() => {
                    setCards((prev) => prev.filter((c) => c.cardId !== card.cardId));
                  }}
                  onActionCardUpdated={(updated) => {
                    setCards((prev) =>
                      prev.map((c) => (c.cardId === updated.cardId ? updated : c)),
                    );
                  }}
                />
              );
            }
            if (isIndependentReviewProposal(card)) {
              const mode = collaboration?.state?.mode ?? "manual";
              const origin = resolveReviewProposalOrigin(card, conversationId, messages);
              if (mode === "manual" && expandedManualCard !== card.cardId &&
                buildReviewProposalFromActionCard(card, conversationId).provenance !== "user_explicit") {
                return <button key={card.cardId} type="button" aria-label="需要时可发起独立复核"
                  className={`${quietActionClass} self-start`} onClick={() => setExpandedManualCard(card.cardId)}>需要时可发起独立复核</button>;
              }
              return (
                <MainChatReviewProposalCard
                  key={card.cardId}
                  card={card}
                  conversationId={origin.originConversationId}
                  projectRoot={researchRoot}
                  collaborationMode={mode}
                  busy={busyCardIds.has(card.cardId)}
                  errorText={cardErrors[card.cardId]}
                  noticeText={cardNotices[card.cardId] || origin.reason || undefined}
                  launchPreview={manualPreviews[card.cardId]}
                  onOnlyUseCurrentAnswer={() => void handleDismiss(card.cardId)}
                  onConfirm={(proposal: EditableReviewProposalState) => {
                    setBusyCardIds((prev) => new Set(prev).add(card.cardId));
                    setCardErrors((prev) => ({ ...prev, [card.cardId]: "" }));
                    setCardNotices((prev) => ({ ...prev, [card.cardId]: "" }));
                    void coalesceMainChatActionExecution(card.idempotencyKey || card.cardId, async () => {
                      const input = buildReviewLaunchApprovalFromProposal(proposal, {
                        projectRoot: researchRoot,
                        targetStep: card.targetStepName ?? null,
                      });
                      const origin = resolveReviewProposalOrigin(card, conversationId, messages);
                      input.originConversationId = origin.originConversationId;
                      input.originTurnId = origin.originTurnId;
                      const preview = manualPreviews[card.cardId];
                      if (!preview || preview.revision !== proposal.revision) {
                        const value = await invoke<ManualReviewPreviewDto>("preview_manual_review_launch", { input });
                        if (currentRootRef.current === researchRoot) {
                          setManualPreviews((prev) => ({ ...prev, [card.cardId]: { revision: proposal.revision, value } }));
                        }
                        return;
                      }
                      if (currentRootRef.current !== researchRoot) return;
                      const outcome = await claimAndPrepareIndependentReviewLaunch(input, preview.value.approvalDigest);
                      if (outcome.blocked) throw new Error(outcome.message);
                      if (currentRootRef.current === researchRoot) {
                        setCardNotices((prev) => ({ ...prev, [card.cardId]: outcome.message }));
                        refreshProjectAutoCollab(researchRoot);
                        triggerMainChatActionCardsRefresh(researchRoot);
                      }
                    }).catch((error) => {
                      if (currentRootRef.current === researchRoot) {
                        setManualPreviews((prev) => {
                          const next = { ...prev };
                          delete next[card.cardId];
                          return next;
                        });
                        pauseAutoCollab(card.cardId, String(error));
                      }
                    }).finally(() => {
                      if (currentRootRef.current === researchRoot && !unmountedRef.current) {
                        setBusyCardIds((prev) => {
                          const next = new Set(prev);
                          next.delete(card.cardId);
                          return next;
                        });
                      }
                    });
                  }}
                />
              );
            }
            const pres = deriveActionCardPresentation(card);
            const isBusy = busyCardIds.has(card.cardId);
            const errText = cardErrors[card.cardId];

            const badgeClass =
              pres.tone === "rejected"
                ? "bg-warn-bg/45 text-warn-text"
                : pres.tone === "stale"
                  ? "bg-inset text-l3"
                  : pres.tone === "executed"
                    ? "bg-ok-bg/40 text-ok-text"
                    : "bg-accent/15 text-accent";

            return (
              <div
                key={card.cardId}
                data-testid={`mesa-action-card-${card.cardId}`}
                data-action-kind={card.kind}
                data-validation-status={card.validationStatus}
                data-execution-state={card.executionState}
                className="rounded-lg border border-hairline bg-card px-3 py-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-micro font-medium ${badgeClass}`}
                    >
                      {pres.tone === "rejected" ? (
                        <ShieldAlert size={12} />
                      ) : pres.tone === "stale" ? (
                        <Clock size={12} />
                      ) : pres.tone === "executed" ? (
                        <CheckCircle2 size={12} />
                      ) : (
                        <Sparkles size={12} />
                      )}
                      {pres.badgeLabel}
                    </span>
                    <span className="text-xs font-medium text-l1">{card.title}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleDismiss(card.cardId)}
                    className={quietActionClass}
                  >
                    {pres.tone === "rejected" ? "知道了" : card.executionState === "executed" ? "收起" : "忽略"}
                  </button>
                </div>

                {card.proposedChanges && (
                  <p className="mt-1 text-xs leading-relaxed text-l2">{card.proposedChanges}</p>
                )}

                <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-micro text-l3">
                  <span data-testid="mesa-action-card-scope">{card.scopeSummary}</span>
                  {pres.confirmationHint && <span>· {pres.confirmationHint}</span>}
                </div>

                {card.rejectionGuidance && (
                  <div
                    data-testid="mesa-action-card-guidance"
                    className="mt-2 flex items-start gap-1.5 rounded-md bg-inset px-2.5 py-1.5 text-xs text-l2"
                  >
                    <AlertTriangle size={13} className="mt-0.5 shrink-0 text-warn-text" />
                    <span>{card.rejectionGuidance}</span>
                  </div>
                )}

                {card.executionState === "executed" && card.executedResult && (
                  <div
                    data-testid="mesa-action-card-result"
                    className="mt-2 rounded-md bg-ok-bg/25 px-2.5 py-1.5 text-xs text-ok-text"
                  >
                    {card.executedResult}
                  </div>
                )}

                {errText && (
                  <div className="mt-2 rounded-md bg-err-bg/35 px-2.5 py-1.5 text-xs text-err-text">
                    {errText}
                  </div>
                )}

                {(pres.canExecute || pres.canInspectCurrent) && (
                  pres.canExecute && (card.kind === "revisit" || card.kind === "propose_rework") ? (
                    <MainChatRevisitChoiceActions
                      card={card}
                      hasActiveConversation={Boolean(
                        terminalRunInputs.some(
                          (r) =>
                            !r.preview &&
                            r.cwd &&
                            ((card.targetWorkspaceName && r.cwd.includes(card.targetWorkspaceName)) ||
                              (card.targetStepName && r.title === card.targetStepName)),
                        ),
                      )}
                      busy={isBusy}
                      onChooseContinue={() => void handleExecuteCard(card, "continue")}
                      onChooseFresh={() => void handleExecuteCard(card, "fresh")}
                    />
                  ) : (
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      {pres.canExecute && pres.primaryButtonLabel && (
                        <button
                          type="button"
                          disabled={isBusy}
                          data-testid="mesa-action-card-confirm"
                          onClick={() => void handleExecuteCard(card)}
                          className={
                            card.requiresConfirmation ? primaryActionClass : secondaryActionClass
                          }
                        >
                          {isBusy ? "正在核对并执行…" : pres.primaryButtonLabel}
                        </button>
                      )}
                      {pres.canInspectCurrent && (
                        <button
                          type="button"
                          data-testid="mesa-action-card-inspect-current"
                          onClick={() => openCurrentStateOnly(card)}
                          className={secondaryActionClass}
                        >
                          查看当前最新状态
                        </button>
                      )}
                    </div>
                  )
                )}
              </div>
            );
          })}
        </div>
      </div>
      <KickoffHost controller={kickoff} />
    </>
  );
}
