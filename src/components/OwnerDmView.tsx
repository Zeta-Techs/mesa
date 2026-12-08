import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import {
  ArrowLeft,
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  Copy,
  FileCheck2,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  MessageSquare,
  PanelRightOpen,
  PencilLine,
  Play,
  SlidersHorizontal,
  Sparkles,
  Square,
  SquareTerminal,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { selectHiddenProfiles, useAppStore, type TerminalOwnerReturn } from "../store";
import { toast } from "../toast";
import { IS_WINDOWS } from "../hotkeys";
import { pathWithin, samePath } from "../path-utils";
import { createImeLock } from "../ime-guard";
import { applySlotBindingUpdate } from "../chat-slot-model";
import ChatMarkdown from "./ChatMarkdown";
import ChatSelectionBar from "./ChatSelectionBar";
import ChatSlotModelMenu, { type SlotModelSelection } from "./ChatSlotModelMenu";
import ComposerAura from "./ComposerAura";
import {
  applyPrompt, captureScreenForTeam, formatProjectFileRefs, markChatScrolling,
  TeamChatFindBar, TeamChatOutlineRail, TeamComposerPlusMenu, TeamComposerStashBar,
  TeamComposerTrailingTools, useTeamComposerPet, useTeamComposerStash, useTeamComposerVoice,
} from "./TeamComposerTools";
import { MesaStatusLead } from "./MesaMark";
import type { GroupMemberDto, GroupOverviewDto } from "../project-group";
import {
  applyPlanToTaskDraft,
  buildDecidedSummary,
  buildDmTimelineSections,
  buildStepDiscussOpeningQuestion,
  cleanRunReplyBody,
  consecutiveAdvisorTurns,
  dedupeRunCardDisplay,
  formatRunPreviewSnippet,
  OWNER_DM_RUNNING_MODES,
  ownerDmHowLabel,
  parseOwnerAsideReply,
  parseOwnerComposerInput,
  type OwnerDmEntryDto,
  type OwnerDmEntryInput,
  type OwnerDmRunningMode,
  type OwnerDmSnapshotDto,
} from "../owner-dm";
import { collectStepConsultMaterials, stepConsultQuestion } from "../consult";
import { decisionAsk } from "../step-decisions";
import {
  buildInboxRoundPrompt,
  parseSubscriptionQueries,
  selectBatchableInboxItems,
  type OwnerInboxItemDto,
  type OwnerSelfCheckEvalDto,
  type SubscriptionQueryItem,
} from "../owner-inbox";
import { bringLatest, stepBusy } from "../step-latest";
import {
  assertRoundable,
  ensureActive,
  hasUnsavedRound,
  launchRound,
  recordRound,
  sendReworkRound,
} from "../step-round";
import { readResearchLedger } from "../research-report-load";
import { confirmDialog } from "./ConfirmDialog";
import { ReworkDialog, type ReworkFields } from "./StepLoop";
import {
  memberTaskSlotKey,
  projectAgentLaunch,
  projectAgentPrefs,
  projectResumeProfileId,
  resolveMemberTaskLaunchWithSource,
  stepSlotKey,
  type ResolvedTaskBindingLaunch,
} from "../project-agents";
import { stepChats } from "../sidebar-chats";
import { openConversation } from "../quick-chat-launch";
import {
  buildTaskMdPreview,
  buildWorkspaceTerminalRequest,
  startPipelineStep,
  type IntakeBridgeDecision,
} from "../pipeline-start";
import { FANOUT_STORAGE_PREFIX } from "../fan-out";
import { openTerminalInTurn } from "../terminal-queue";
import { continueRoute } from "../workspace-resume";
import {
  CONTINUE_RESUME_PROMPT,
  CONTINUE_STEP_PROMPT,
  decisionGate,
  isTaskMdStub,
} from "../step-decisions";
import { DEFAULT_KICKOFF_PROMPT } from "../pipeline-presets";
import {
  commentsPrompt,
  followupConfirmText,
  followupFiles,
  followupPrompt,
  followupScale,
  notesDroppedIds,
  notesFollowupIds,
  reworkTargets,
  withLatestNote,
  type FollowupScopeDto,
} from "../step-loop";
import { chainDefaultOff, ROUND_CLAUSE, stepKind } from "../step-kind";
import { unsavedUpstreamSteps } from "../kickoff-inputs";
import { researchToolsFromSettings, withResearchTools } from "../research-tools";
import { stepFillsAnySlot, useSkillProvides } from "../skill-slots";
import { upsertLitSourceSection, upsertPendingSettingsSection } from "../task-md-sections";
import type { KickoffLaunch } from "../kickoff-launch";
import { runIdForPath } from "../run-overview";
import { AGENTS, type FanOutPlanDto, type ProjectConfigDto, type ProjectConfigReadDto, type ProjectDto, type ProjectStepDto, type WorkspaceDto } from "../types";
import {
  autoApplyOwnerDraftPlan,
  OwnerDecisionCard,
  OwnerDraftPlanCard,
  OwnerHandbackCard,
  OwnerKickoffCard,
  OwnerProposeTaskCard,
  OwnerTaskBookCard,
} from "./OwnerDmCards";
import OwnerStationPane, { type OwnerRightTab } from "./OwnerStationPane";
import OwnerLiveRunCard from "./OwnerLiveRunCard";
import KickoffConfirmDialog from "./KickoffConfirmDialog";
import ConsultStartDialog from "./ConsultStartDialog";
import RunCaret from "./RunCaret";
import {
  compactPrimaryActionClass,
  ghostActionClass,
  iconActionClass,
  LoadingRows,
  NoticeBar,
  secondaryActionClass,
} from "./PageFrame";

interface OwnerDmChatResDto {
  text: string;
  how: string;
  costUsd?: number | null;
  responderAgent?: string | null;
  responderProfile?: string | null;
  responderModel?: string | null;
  proposals?: {
    draftPlan?: {
      summary: string;
      decisions: Array<{ q: string; answer: string }>;
      additions: string;
    } | null;
    kickoffReady?: { summary: string } | null;
    proposedTask?: { title: string; task: string; doneCriteria: string } | null;
  } | null;
}

interface TaskDraftDto {
  relPath: string;
  text: string | null;
  revision?: string | null;
}

function formatClock(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * 负责人私聊主视图（P1a，docs/design-expert-roster.md §17.4 / §20.1–20.3 / §22.1 / §22.3）：
 * - 顶栏：面包屑 `项目名 / 短名 · 私聊` + 迷你成员切丸 + 12-02 统一 3 钮（无 `>_`，终端进 `⋯`）；
 * - 中区：开工前商量 + 执行卡片（决策卡 K6/K7、开工卡、交差卡、提议任务卡）+ 真实干活轮次段 + 底部输入框；
 *   - 平时默认只读提问（复用全 10 家 `chat_ask_aside` + 流式回答 + 持久化 `owner-dm/*.jsonl`）；
 *   - `@其他成员` 选好回车即拉进来只读答一句（与项目群同一套规矩，附录 C.4）；研讨只从 ⋯「请几位研讨…」进；
 *   - 运行中 3 态发送：`排到下一轮`（默认）/ `插一句` / `只问不派` + `停下`；
 *   - 底栏上下文一行：`成员 · Agent 模型 · 权限档 · 工作区`，支持临时换连接与 `存为默认`；
 * - 右栏：方案 D 同构 `OwnerStationPane`（`工位` + `文件` 同栏切换）。
 */
const CIRCLED_STEPS = "①②③④⑤⑥⑦⑧⑨⑩";
function circledStep(n: number): string {
  return n >= 1 && n <= CIRCLED_STEPS.length ? CIRCLED_STEPS[n - 1] : `${n}.`;
}

export default function OwnerDmView({
  project,
  overview,
  stepIndex,
  workspaces,
  refreshToken,
  onBackToGroup,
  onSwitchMember,
  onOpenReviewWorkspace,
  onOpenMembersTab,
  onRequestChrome,
  onRefreshProject,
  onProjectChanged,
}: {
  project: ProjectDto;
  overview: GroupOverviewDto;
  stepIndex: number;
  workspaces: WorkspaceDto[];
  refreshToken: number;
  onBackToGroup: () => void;
  onSwitchMember: (nextStepIndex: number) => void;
  onOpenReviewWorkspace: (workspaceId: string) => void;
  onOpenMembersTab: () => void;
  onRequestChrome?: (action: "settings" | "editor" | "history") => void;
  onRefreshProject: () => void;
  onProjectChanged?: (next: ProjectDto) => void;
}) {
  const [localProject, setLocalProject] = useState<ProjectDto>(project);
  useEffect(() => {
    setLocalProject(project);
  }, [project]);
  const effectiveProject = samePath(localProject.path, project.path, IS_WINDOWS)
    ? localProject
    : project;

  const profiles = useAppStore((s) => s.profiles);
  const gateways = useAppStore((s) => s.gateways);
  const hiddenProfiles = useAppStore(selectHiddenProfiles);
  const terminalRunInputs = useAppStore((s) => s.terminalRunInputs);
  const setPendingTerminal = useAppStore((s) => s.setPendingTerminal);
  const setPage = useAppStore((s) => s.setPage);
  const focusTab = useAppStore((s) => s.focusTab);
  const setHelpViewReq = useAppStore((s) => s.setHelpViewReq);
  const sessions = useAppStore((s) => s.sessions);

  const member = overview.members[stepIndex] ?? overview.members[0];
  const [cfg, setCfg] = useState<ProjectConfigDto | null>(null);
  const [draft, setDraft] = useState<TaskDraftDto | null>(null);
  const [dm, setDm] = useState<OwnerDmSnapshotDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [localTick, setLocalTick] = useState(0);

  // 右栏（方案 D 工位 + 文件）
  const [rightOpen, setRightOpen] = useState(true);
  const [rightTab, setRightTab] = useState<OwnerRightTab>("station");
  const [previewRelPath, setPreviewRelPath] = useState<string | null>(null);
  const [previewRootOverride, setPreviewRootOverride] = useState<string | null>(null);
  const [previewVirtual, setPreviewVirtual] = useState<{ title: string; text: string } | null>(null);
  const [showDecidedCard, setShowDecidedCard] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [memberMenuOpen, setMemberMenuOpen] = useState(false);
  const skillProvides = useSkillProvides();

  // 底部输入框、流式只读问答、@成员补全、运行中发送模式、聊天层模型选单
  const [inputText, setInputText] = useState("");
  const [runningMode, setRunningMode] = useState<OwnerDmRunningMode>("queue");
  const [asking, setAsking] = useState(false);
  const [streamId, setStreamId] = useState<string | null>(null);
  const [streamingText, setStreamingText] = useState("");
  const [streamingStep, setStreamingStep] = useState<string | null>(null);
  const [streamingQuestion, setStreamingQuestion] = useState<string | null>(null);
  const [streamingActor, setStreamingActor] = useState<string>("");
  const [savingDiscussSlot, setSavingDiscussSlot] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [composerExpanded, setComposerExpanded] = useState(false);
  const [composerFade, setComposerFade] = useState({ top: false, bottom: false, overflow: false });
  const [atEnd, setAtEnd] = useState(true);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const dmScrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const inputTextRef = useRef(inputText);
  inputTextRef.current = inputText;
  const composerScrollIdleRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const chatScrollIdleRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const imeRef = useRef(createImeLock());
  useEffect(
    () => () => {
      imeRef.current.dispose();
      if (composerScrollIdleRef.current) clearTimeout(composerScrollIdleRef.current);
      if (chatScrollIdleRef.current) clearTimeout(chatScrollIdleRef.current);
    },
    [],
  );
  const [savingDraft, setSavingDraft] = useState(false);
  const [starting, setStarting] = useState(false);
  const [inlineKickoffOpen, setInlineKickoffOpen] = useState(false);
  const [kickoffDialogOpen, setKickoffDialogOpen] = useState(false);
  const [consultInitial, setConsultInitial] = useState<{
    projectRoot: string;
    question?: string;
    step?: string;
    autoMaterials?: string[];
  } | null>(null);
  const [carriedConsultNote, setCarriedConsultNote] = useState<string | null>(null);
  const [replyDraftEntryId, setReplyDraftEntryId] = useState<string | null>(null);
  const [replyDraftText, setReplyDraftText] = useState("");
  const discussCarryReq = useAppStore((s) => s.discussCarryReq);
  const [expandedRuns, setExpandedRuns] = useState<Record<string, boolean>>({});
  const [inboxItems, setInboxItems] = useState<OwnerInboxItemDto[]>([]);
  const [runningInbox, setRunningInbox] = useState(false);
  const [followBusy, setFollowBusy] = useState(false);
  const [reworkOpen, setReworkOpen] = useState(false);
  const [reworkInitial, setReworkInitial] = useState<{
    target: string;
    topics: string;
    reads?: string;
    reason: string;
  } | null>(null);
  const [reworkBusy, setReworkBusy] = useState(false);
  const [reworkError, setReworkError] = useState<string | null>(null);
  const [stoppingRun, setStoppingRun] = useState(false);
  const [selfCheck, setSelfCheck] = useState<OwnerSelfCheckEvalDto | null>(null);
  const [subscriptionQueries, setSubscriptionQueries] = useState<SubscriptionQueryItem[]>([]);
  const streamEndRef = useRef<HTMLDivElement>(null);

  const step: ProjectStepDto | undefined = useMemo(() => {
    if (!cfg || !member) return undefined;
    return (
      cfg.steps.find((s) => s.name === member.name) ??
      cfg.steps[member.stepIndex]
    );
  }, [cfg, member]);

  const workspace = useMemo(() => {
    if (!member) return undefined;
    return (
      workspaces.find((w) => w.id === member.workspaceId) ??
      workspaces.find(
        (w) => w.name === member.workspaceName && w.status !== "archived",
      )
    );
  }, [workspaces, member]);
  // 已收起归档的工作区目录已从磁盘删除，读文件/查检索式/只读问答必须回落项目主目录
  const activeWorktreePath = workspace?.status === "active" ? workspace.worktreePath : null;
  const effectiveWorkRoot = activeWorktreePath ?? project.path;

  // 开工卡上「分路」先写能分几路、约调几次（附录 C.7）；没有分路设定不去算
  const [fanOutLanes, setFanOutLanes] = useState<number | null>(null);
  const fanOutSpec = step?.fanOut ?? null;
  const fanOutDir = effectiveWorkRoot;
  useEffect(() => {
    if (!fanOutSpec) {
      setFanOutLanes(null);
      return;
    }
    let stale = false;
    invoke<FanOutPlanDto>("fan_out_plan", { dir: fanOutDir, spec: fanOutSpec })
      .then((plan) => {
        if (!stale) setFanOutLanes(plan.lanes.length);
      })
      .catch(() => {
        if (!stale) setFanOutLanes(null);
      });
    return () => {
      stale = true;
    };
  }, [fanOutSpec, fanOutDir]);

  // 这一步关联的 CLI 对话：供时间线轮次卡片直达「打开对话」（侧栏专家行下已可直接折叠查看全部步骤对话）
  const stepChatList = useMemo(
    () =>
      step
        ? stepChats(
            sessions,
            project.path,
            workspace?.worktreePath ? [workspace.worktreePath] : [],
            { name: step.name, workspaceName: step.workspaceName },
            IS_WINDOWS,
          )
        : [],
    [sessions, project.path, workspace?.worktreePath, step],
  );
  function findSessionForRun(agent: string, sessionId?: string | null) {
    if (!sessionId) return null;
    return (
      stepChatList.find((s) => s.sessionId === sessionId && s.agent === agent) ??
      sessions.find((s) => s.sessionId === sessionId && s.agent === agent) ??
      sessions.find((s) => s.sessionId === sessionId) ??
      null
    );
  }

  const visibleProfiles = useMemo(
    () => profiles.filter((p) => !hiddenProfiles.includes(p.id)),
    [profiles, hiddenProfiles],
  );

  // 解析连接（§20.5 按成员绑定解析塔）
  const projectDefaultLaunch = useMemo(
    () =>
      projectAgentLaunch(
        profiles,
        effectiveProject.defaultAgent,
        effectiveProject.defaultProfiles,
        effectiveProject.defaultModels,
        effectiveProject.defaultPresets,
      ),
    [profiles, effectiveProject],
  );

  const memberWorkResolved = useMemo(() => {
    if (!member) return { launch: projectDefaultLaunch, source: "project" as const };
    const slot = stepSlotKey(member.name);
    const hasMember = Boolean(effectiveProject.taskBindings?.[slot]);
    const res = resolveMemberTaskLaunchWithSource(
      profiles,
      effectiveProject.taskBindings,
      member.name,
      "lane",
      projectDefaultLaunch,
      effectiveProject.defaultPresets,
    );
    // 主干活连接直接取 step:<name> > 项目默认
    const direct = resolveMemberTaskLaunchWithSource(
      profiles,
      hasMember ? { [slot]: effectiveProject.taskBindings![slot] } : {},
      member.name,
      "discuss",
      projectDefaultLaunch,
      effectiveProject.defaultPresets,
    );
    return {
      launch: direct.launch ?? res.launch,
      source: hasMember ? ("member" as const) : ("project" as const),
    };
  }, [member, profiles, effectiveProject, projectDefaultLaunch]);

  const memberDiscussResolved = useMemo(() => {
    if (!member) return { launch: projectDefaultLaunch, source: "project" as const };
    return resolveMemberTaskLaunchWithSource(
      profiles,
      effectiveProject.taskBindings,
      member.name,
      "discuss",
      projectDefaultLaunch,
      effectiveProject.defaultPresets,
      gateways,
    );
  }, [member, profiles, gateways, effectiveProject, projectDefaultLaunch]);

  const activeDiscussLaunch: ResolvedTaskBindingLaunch | null = memberDiscussResolved.launch;
  const discussSlotKey = member ? memberTaskSlotKey(member.name, "discuss") : "";
  const defaultMemberSummary = useMemo(() => {
    const fb = memberWorkResolved.launch;
    if (!fb) return "跟随项目默认";
    const ag = AGENTS.find((a) => a.id === fb.agentId)?.label ?? fb.agentId;
    const prof = profiles.find((p) => p.id === fb.profileId)?.name;
    return [ag, prof, fb.model || "默认模型", fb.effort || null].filter(Boolean).join(" · ");
  }, [memberWorkResolved.launch, profiles]);

  function syncComposerFade(el: HTMLTextAreaElement) {
    const overflow = el.scrollHeight - el.clientHeight > 1;
    const top = overflow && el.scrollTop > 1;
    const bottom = overflow && el.scrollTop + el.clientHeight < el.scrollHeight - 1;
    setComposerFade((cur) =>
      cur.top === top && cur.bottom === bottom && cur.overflow === overflow ? cur : { top, bottom, overflow },
    );
  }

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    if (!inputText) {
      el.style.height = "";
      setComposerExpanded(false);
      syncComposerFade(el);
      return;
    }
    const prevScroll = el.scrollTop;
    el.style.height = "0";
    el.style.height = `${el.scrollHeight}px`;
    el.scrollTop = prevScroll;
    syncComposerFade(el);
  }, [inputText, composerExpanded]);

  const loadAll = useCallback(async () => {
    if (!member) return;
    try {
      const stepKey = member.workspaceName || member.name;
      const [cfgRead, draftRes, dmSnap, inboxList] = await Promise.all([
        invoke<ProjectConfigReadDto>("read_project_config", { path: project.path }),
        invoke<TaskDraftDto>("read_task_draft", {
          projectRoot: project.path,
          stepName: member.name,
        }).catch(() => ({ relPath: `.ccode/drafts/${member.workspaceName}.md`, text: null })),
        invoke<OwnerDmSnapshotDto>("owner_dm_read", {
          projectRoot: project.path,
          stepName: member.name,
        }),
        invoke<OwnerInboxItemDto[]>("owner_inbox_list", {
          projectRoot: project.path,
          stepKey,
        }).catch(() => [] as OwnerInboxItemDto[]),
      ]);
      setCfg(cfgRead.config);
      setDraft(draftRes);
      setDm(dmSnap);
      setInboxItems(inboxList);
      // K5：检索步加载订阅库检索式（优先 papers/queries.md，次选 screening.md，未写则给起手模板）
      if (member.stepKind === "search") {
        const searchRoot = effectiveWorkRoot;
        const qFile =
          (await readResearchLedger(searchRoot, "papers/queries.md").catch(() => null)) ??
          (await readResearchLedger(searchRoot, "papers/screening.md").catch(() => null)) ??
          (searchRoot !== project.path
            ? ((await readResearchLedger(project.path, "papers/queries.md").catch(() => null)) ??
              (await readResearchLedger(project.path, "papers/screening.md").catch(() => null)))
            : null);
        setSubscriptionQueries(
          parseSubscriptionQueries(qFile?.text, cfgRead.config.topic ?? project.name),
        );
      } else {
        setSubscriptionQueries([]);
      }
      // §7.5：交差待审且存在核验拦下时只读窥探自查状态（dryRun: true 绝不扣次数；点「交回自查改」才正式记次）
      if (member.state === "review" && member.checksBlocked > 0 && activeWorktreePath) {
        const latestRunId = dmSnap.runs[dmSnap.runs.length - 1]?.runId ?? `rev:${workspace!.id}`;
        const evalRes = await invoke<OwnerSelfCheckEvalDto>("owner_self_check_eval", {
          projectRoot: project.path,
          stepKey,
          stepName: member.name,
          worktreePath: activeWorktreePath,
          roundId: latestRunId,
          exitKind: "normal",
          dryRun: true,
        }).catch(() => null);
        setSelfCheck(evalRes);
      } else {
        setSelfCheck(null);
      }
      setError(null);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setLoading(false);
    }
  }, [project.path, project.name, member, workspace?.id, activeWorktreePath, effectiveWorkRoot]);

  useEffect(() => {
    setLoading(true);
    setPreviewRelPath(null);
    setPreviewRootOverride(null);
    setPreviewVirtual(null);
    setShowDecidedCard(false);
    setRightTab("station");
    setInlineKickoffOpen(false);
    setMoreMenuOpen(false);
    setMemberMenuOpen(false);
    setCarriedConsultNote(null);
    setReplyDraftEntryId(null);
    setReplyDraftText("");
    void loadAll();
  }, [project.path, member?.name, loadAll]);

  // 接住研讨页点「带回私聊」传来的结论：填进输入框并给出一键直写任务书草稿的快捷条
  useEffect(() => {
    if (!discussCarryReq || !member) return;
    if (
      discussCarryReq.stepName !== member.name ||
      !samePath(discussCarryReq.projectRoot, project.path, IS_WINDOWS)
    ) {
      return;
    }
    useAppStore.getState().setDiscussCarryReq(null);
    setInputText(discussCarryReq.text);
    setCarriedConsultNote(discussCarryReq.text);
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }, [discussCarryReq, member, project.path]);

  useEffect(() => {
    void loadAll();
  }, [refreshToken, localTick, loadAll]);

  // 订阅 owner_dm_chat 流式增量事件（含正文与只读步骤）
  useEffect(() => {
    if (!streamId) return;
    let active = true;
    const unlistenPromise = listen<{ text?: string; chunk?: string; delta?: string; step?: string }>(
      `owner-dm-stream-${streamId}`,
      (ev) => {
        if (!active) return;
        const payload = ev.payload;
        if (typeof payload?.step === "string" && payload.step) {
          setStreamingStep(payload.step);
        }
        if (typeof payload?.text === "string") {
          setStreamingText(payload.text);
        } else if (typeof payload?.delta === "string") {
          setStreamingText((prev) => prev + payload.delta);
        } else if (typeof payload?.chunk === "string") {
          setStreamingText((prev) => prev + payload.chunk);
        }
      },
    );
    return () => {
      active = false;
      void unlistenPromise.then((fn) => fn());
    };
  }, [streamId]);

  if (!member) {
    return (
      <div className="p-4">
        <NoticeBar tone="err">找不到对应的步骤负责人</NoticeBar>
      </div>
    );
  }

  const liveRunInput = useMemo(() => {
    if (member.liveTabId) {
      const hit = terminalRunInputs.find((r) => r.tabId === member.liveTabId);
      if (hit) return hit;
    }
    if (!workspace) return null;
    return (
      terminalRunInputs.find(
        (r) => r.running && !r.shell && pathWithin(r.cwd, workspace.worktreePath, IS_WINDOWS),
      ) ?? null
    );
  }, [member.liveTabId, terminalRunInputs, workspace]);
  const liveTabId = liveRunInput?.tabId ?? member.liveTabId ?? null;
  const isRunning =
    member.state === "working" ||
    member.state === "confirm" ||
    Boolean(liveRunInput?.running);
  const draftText = draft?.text ?? "";
  const draftRelPath = draft?.relPath ?? `.ccode/drafts/${member.workspaceName}.md`;
  const decidedSummary = useMemo(
    () => buildDecidedSummary(cfg, step, draftText),
    [cfg, step, draftText],
  );
  const sections = useMemo(
    () => buildDmTimelineSections(dm?.entries ?? [], dm?.runs ?? []),
    [dm],
  );
  const runCardDedupe = useMemo(
    () => dedupeRunCardDisplay(dm?.runs ?? []),
    [dm?.runs],
  );
  const advisorStreak = useMemo(
    () => consecutiveAdvisorTurns(dm?.entries ?? []),
    [dm],
  );

  // @成员候选（当输入以 @ 开头且还没输入空格时展开）
  const mentionQuery = useMemo(() => {
    const m = /^@([^\s@]*)$/.exec(inputText.trimStart());
    return m ? m[1] : null;
  }, [inputText]);

  const mentionCandidates = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    return overview.members.filter(
      (m) =>
        m.stepIndex !== member.stepIndex &&
        (!q || m.shortName.toLowerCase().includes(q) || m.name.toLowerCase().includes(q)),
    );
  }, [mentionQuery, overview.members, member.stepIndex]);

  const ownerReturn: TerminalOwnerReturn = {
    projectRoot: project.path,
    stepIndex: member.stepIndex,
    shortName: member.shortName,
  };
  const voice = useTeamComposerVoice({
    valueRef: inputTextRef,
    setValue: setInputText,
    disabled: asking,
    onError: (msg) => toast(msg, "error"),
    inputRef,
  });
  const stash = useTeamComposerStash({
    stashKey: `owner-dm:${project.path}:${member.name}`,
    text: inputText,
    setText: setInputText,
    inputRef,
  });
  const pet = useTeamComposerPet({
    enabled: true,
    typing: Boolean(inputText.trim()),
    running: asking || isRunning,
    yielding:
      plusMenuOpen ||
      modelMenuOpen ||
      mentionCandidates.length > 0 ||
      Boolean(stash.stashed) ||
      Boolean(carriedConsultNote),
    effort: activeDiscussLaunch?.effort ?? null,
  });
  const appendInlineText = (snippet: string) => {
    if (!snippet) return;
    setInputText((cur) => `${cur}${cur && !/\s$/.test(cur) ? " " : ""}${snippet} `);
    window.requestAnimationFrame(() => inputRef.current?.focus());
  };
  async function handlePickComposerFiles() {
    try {
      const paths = await invoke<string[]>("pick_attachment_files", { defaultDir: project.path });
      if (paths.length > 0) appendInlineText(formatProjectFileRefs(project.path, paths));
    } catch (reason) {
      toast(`选文件失败：${String(reason)}`, "error");
    }
  }
  async function handleComposerCapture() {
    const cap = await captureScreenForTeam((msg) => toast(msg, "error"));
    if (!cap) return;
    const refText = formatProjectFileRefs(project.path, [cap.path]);
    const block = cap.contextLine ? `${refText}\n${cap.contextLine}` : refText;
    setInputText((cur) => (cur.trim() ? `${cur}\n${block}` : block));
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }

  function openFileInRight(relPath: string, preferredRoot?: string | null) {
    // 开工前尚无工作区也尚无草稿文件时，按简报与已定方向实时拼装 TASK.md 预览，避免去读不存在的项目根 TASK.md
    if (relPath === "TASK.md" && !activeWorktreePath && !draftText.trim() && step && cfg) {
      const title = `TASK.md（${step.name}）`;
      setPreviewRelPath(null);
      setPreviewRootOverride(null);
      setPreviewVirtual({ title, text: "正在按步骤简报与已定方向拼装任务书…" });
      setRightTab("file");
      setRightOpen(true);
      void buildTaskMdPreview(project.path, step, cfg)
        .then((assembled) => {
          setPreviewVirtual({ title, text: assembled });
        })
        .catch((reason) => {
          setPreviewVirtual({ title, text: `拼装任务书预览失败：${String(reason)}` });
        });
      return;
    }
    setPreviewVirtual(null);
    setPreviewRelPath(relPath);
    setPreviewRootOverride(preferredRoot ?? null);
    setRightTab("file");
    setRightOpen(true);
  }

  async function writeDraftText(nextDraft: string, note: string): Promise<boolean> {
    setSavingDraft(true);
    try {
      const saved = await invoke<TaskDraftDto>("write_task_draft", {
        projectRoot: project.path,
        stepName: member.name,
        content: nextDraft,
        expectedRevision: draft?.revision ?? null,
      });
      setDraft((prev) => ({
        relPath: saved?.relPath ?? prev?.relPath ?? draftRelPath,
        text: nextDraft,
        revision: saved?.revision ?? null,
      }));
      toast(note, "success");
      setLocalTick((n) => n + 1);
      return true;
    } catch (reason) {
      toast(`保存决定失败：${String(reason)}`, "error");
      return false;
    } finally {
      setSavingDraft(false);
    }
  }

  function openStepConsult() {
    const pendingQs = decidedSummary.unanswered.map((d) => decisionAsk(d.q)).filter(Boolean);
    const taskKind = workspace ? "round" : draftText.trim() ? "file" : null;
    const question = stepConsultQuestion(member.stepN, member.name, taskKind, pendingQs);
    const autoMaterials = collectStepConsultMaterials({
      steps: cfg?.steps ?? [],
      currentStepName: member.name,
      draftRelPath,
      hasDraft: Boolean(draftText.trim()),
    });
    setConsultInitial({
      projectRoot: project.path,
      step: member.name,
      question,
      autoMaterials,
    });
  }

  async function handleStartStepDiscuss() {
    if (!step || asking) return;
    const q = buildStepDiscussOpeningQuestion({
      topic: cfg?.topic,
      step,
      unanswered: decidedSummary.unanswered,
    });
    await runReadOnlyAsk(q, member, false);
  }

  async function handleApplyDraftPlan(
    entry: OwnerDmEntryDto | null,
    decisions: Array<{ q: string; answer: string }>,
    additions: string,
    sectionTitle = "商定方案",
  ) {
    const nextDraft = applyPlanToTaskDraft(draftText, {
      stepName: member.name,
      decisions,
      sectionTitle,
      additions,
    });
    const ok = await writeDraftText(nextDraft, `已写入「${member.shortName}」任务书草稿`);
    if (!ok) return;
    if (entry) {
      await handleUpdateCardStatus(entry.id, "accepted");
    }
    setReplyDraftEntryId(null);
    setReplyDraftText("");
    setCarriedConsultNote(null);
  }

  async function saveLitSource(nextSource: string) {
    if (!cfg) return;
    const target = ["search", "zotero", "endnote", "folder"].includes(nextSource)
      ? nextSource
      : "search";
    if (target === (cfg.litSource?.trim() || "search")) return;
    try {
      const tools = researchToolsFromSettings(cfg.settings);
      const nextSteps = cfg.steps.map((s) =>
        withResearchTools(s, tools, cfg.artifactDir, target, skillProvides),
      );
      const nextCfg: ProjectConfigDto = { ...cfg, litSource: target, steps: nextSteps };
      await invoke("write_project_config", { path: project.path, config: nextCfg });
      setCfg(nextCfg);
      // 同步已编辑的各步任务书草稿中的「文献来源」段（与旧 ProjectGroup 同口径，单步失败不阻断）
      for (const s of nextSteps) {
        try {
          const cur = await invoke<{ relPath: string; text: string | null; revision?: string | null }>(
            "read_task_draft",
            { projectRoot: project.path, stepName: s.name },
          );
          const raw = cur?.text?.trim() ?? "";
          if (!raw || isTaskMdStub(raw)) continue;
          const nextText = upsertPendingSettingsSection(
            upsertLitSourceSection(cur?.text ?? "", target, s.workspaceName),
            nextCfg.settings ?? [],
          );
          if (nextText !== cur?.text) {
            await invoke("write_task_draft", {
              projectRoot: project.path,
              stepName: s.name,
              content: nextText,
              expectedRevision: cur?.revision ?? null,
            });
          }
        } catch {
          /* 单步读写失败不阻断其余步骤 */
        }
      }
      toast("已更新文献来源并同步任务书草稿", "success");
      setLocalTick((n) => n + 1);
      onRefreshProject();
    } catch (reason) {
      toast(`保存文献来源失败：${String(reason)}`, "error");
    }
  }

  async function importRisFiles() {
    try {
      const selected = await openFileDialog({
        multiple: true,
        directory: false,
        title: "选择导出的检索结果文件（RIS / BibTeX / CSV / TXT）",
        filters: [
          {
            name: "检索结果（RIS / BibTeX / CSV / TXT）",
            extensions: ["ris", "bib", "csv", "txt", "enw", "nbib"],
          },
        ],
      });
      const paths = Array.isArray(selected)
        ? selected
        : typeof selected === "string"
          ? [selected]
          : [];
      if (paths.length === 0) return;
      let ok = 0;
      for (const p of paths) {
        try {
          await invoke("import_human_deliverable", {
            projectRoot: project.path,
            step: null,
            title: null,
            sourcePath: p,
            targetOverride: "papers/imports/",
          });
          ok += 1;
        } catch (reason) {
          toast(`导入失败：${String(reason)}`, "error");
        }
      }
      if (ok > 0) {
        toast(
          `已导入 ${ok} 个题录文件到 papers/imports/，负责人开工或继续时会自动解析去重`,
          "success",
        );
        setLocalTick((n) => n + 1);
        onRefreshProject();
      }
    } catch (reason) {
      toast(`打开文件选择框失败：${String(reason)}`, "error");
    }
  }

  async function openStepTerminal(
    ws: WorkspaceDto,
    initialPrompt?: string,
    opts?: Parameters<typeof buildWorkspaceTerminalRequest>[2] & { stayInDm?: boolean },
  ) {
    const { stayInDm, ...buildOpts } = opts ?? {};
    const req = await buildWorkspaceTerminalRequest(ws, initialPrompt, buildOpts);
    const stay = Boolean(stayInDm && buildOpts.autoStart);
    setPendingTerminal({ ...req, ownerReturn, ...(stay ? { background: true } : {}) });
    if (stay) {
      toast(
        `已启动「${member.shortName}」，实时进展与审批会直接显示在私聊里，也可随时点「在完整对话页打开」`,
        "info",
      );
    } else {
      setPage("terminal");
    }
  }

  /** 真正停下当前运行中的负责人（经 pty_id_for_run + pty_kill 终止进程并收尾 Run，绝不只切页面） */
  async function handleStopRunning() {
    if (stoppingRun) return;
    const ok = await confirmDialog(
      `停下「${member.shortName}」当前正在干的这一轮？\n\n已经写下的文件会保留，之后可以继续或重新安排。`,
      { danger: true, confirmText: "停下" },
    );
    if (!ok) return;
    setStoppingRun(true);
    try {
      const targetRunId =
        liveRunInput?.runId ??
        (workspace ? runIdForPath(terminalRunInputs, workspace.worktreePath, IS_WINDOWS) : null);
      if (targetRunId) {
        const live = await invoke<{ ptyId: string; nativeRuntime: boolean } | null>(
          "pty_id_for_run",
          { runId: targetRunId },
        );
        if (live?.ptyId) {
          await invoke("pty_kill", { ptyId: live.ptyId });
          await invoke("owner_dm_append", {
            projectRoot: project.path,
            stepName: member.name,
            entry: {
              kind: "system",
              actorName: "你",
              text: `已停下「${member.shortName}」当前这一轮，已写文件保留。`,
            },
          }).catch(() => {});
          setLocalTick((n) => n + 1);
          onRefreshProject();
          toast(`已停下「${member.shortName}」当前这一轮`, "info");
          return;
        }
      }
      // 找不到本窗口句柄时兜底切过去让人直接处理
      if (member.liveTabId) {
        focusTab(member.liveTabId);
        setPage("terminal");
      }
      toast("这一轮不在本窗口可控进程里，已切到终端供你直接处理", "info");
    } catch (reason) {
      toast(`停下失败：${String(reason)}`, "error");
    } finally {
      setStoppingRun(false);
    }
  }

  /** 在已有工作区上继续（接回同家会话）或新开一轮，绝不再走 create_workspace 撞分支冲突 */
  async function continueOrFreshRound(
    fresh: boolean,
    overrideLaunch?: KickoffLaunch | null,
  ) {
    if (!step) return;
    if (!workspace) {
      setKickoffDialogOpen(true);
      return;
    }
    setStarting(true);
    try {
      const ws = await ensureActive(workspace, member.name);
      await assertRoundable(ws, member.name, { allowUnsaved: true });
      const incoming = await bringLatest(
        ws,
        member.name,
        confirmDialog,
        fresh ? "新开一轮" : "接着做",
      );
      if (incoming === null) return;
      await useAppStore.getState().loadSessions().catch(() => {});
      const effectiveLaunch =
        overrideLaunch ??
        (memberWorkResolved.launch
          ? {
              agentId: memberWorkResolved.launch.agentId,
              profileId: memberWorkResolved.launch.profileId,
              model: memberWorkResolved.launch.model,
              effort: memberWorkResolved.launch.effort,
              permissionMode:
                memberWorkResolved.launch.permissionTier &&
                memberWorkResolved.launch.permissionTier !== "discuss"
                  ? memberWorkResolved.launch.permissionTier
                  : undefined,
            }
          : null);
      const route = effectiveLaunch
        ? continueRoute(
            useAppStore.getState().sessions,
            ws.name,
            ws.repoPath,
            effectiveLaunch.agentId,
            fresh,
          )
        : { kind: "fresh" as const };
      if (route.kind === "resume" && effectiveLaunch) {
        await openStepTerminal(ws, withLatestNote(CONTINUE_RESUME_PROMPT, incoming), {
          autoStart: true,
          resumeSession: true,
          stepLaunch: effectiveLaunch,
          stayInDm: true,
        });
      } else {
        const basePrompt =
          route.kind === "first" ? DEFAULT_KICKOFF_PROMPT : CONTINUE_STEP_PROMPT;
        await openStepTerminal(ws, withLatestNote(basePrompt, incoming), {
          autoStart: Boolean(effectiveLaunch?.profileId),
          resumeSession: false,
          stepLaunch: effectiveLaunch ?? undefined,
          stayInDm: Boolean(effectiveLaunch?.profileId),
        });
        if (fresh) {
          void recordRound(project.path, ws, member.name, "fresh");
        }
      }
      setInlineKickoffOpen(false);
      onRefreshProject();
      setLocalTick((n) => n + 1);
    } catch (reason) {
      toast(`${fresh ? "新开一轮" : "继续"}失败：${String(reason)}`, "error");
    } finally {
      setStarting(false);
    }
  }

  function makeOpenLanesHandler(stepName: string) {
    return async (
      lanes: Parameters<NonNullable<Parameters<typeof startPipelineStep>[0]["onOpenLanes"]>>[0],
      pending: Parameters<NonNullable<Parameters<typeof startPipelineStep>[0]["onOpenLanes"]>>[1],
    ) => {
      onRefreshProject();
      const taggedPending = {
        ...pending,
        merge:
          pending.merge && typeof pending.merge === "object"
            ? { ...(pending.merge as Record<string, unknown>), ownerReturn }
            : pending.merge,
        laneRequests: pending.laneRequests?.map((r) =>
          r && typeof r === "object" ? { ...(r as Record<string, unknown>), ownerReturn } : r,
        ),
      };
      try {
        localStorage.setItem(
          `${FANOUT_STORAGE_PREFIX}${pending.worktreePath}`,
          JSON.stringify(taggedPending),
        );
      } catch {
        /* 存不下就不自动开收尾，人在各路做完后自己开 */
      }
      setPage("terminal");
      let opened = 0;
      for (const req of lanes) {
        if (await openTerminalInTurn({ ...req, ownerReturn })) opened += 1;
      }
      toast(
        opened === lanes.length
          ? `「${stepName}」分成 ${lanes.length} 路同时做，各路做完 Mesa 会再开一路收尾。`
          : `「${stepName}」分 ${lanes.length} 路，只开起来 ${opened} 路；没开的那几路可回到负责人私聊重开。`,
        opened === lanes.length ? "info" : "warning",
      );
    };
  }

  async function handleKickoffConfirm(
    taskMd: string,
    launch: KickoffLaunch | null,
    decisionPauseAcknowledged: boolean,
    intake?: IntakeBridgeDecision,
    fanOut?: boolean,
  ) {
    if (!step || !cfg) return;
    if (workspace) {
      setKickoffDialogOpen(false);
      await continueOrFreshRound(false, launch);
      return;
    }
    setStarting(true);
    try {
      await startPipelineStep({
        projectPath: project.path,
        step,
        cfg,
        taskMdOverride: taskMd,
        launch,
        decisionPauseAcknowledged,
        intakeBridge: intake,
        fanOut,
        onError: (msg) => toast(msg, "error"),
        onOpenLanes: makeOpenLanesHandler(step.name),
        onOpenTerminal: async (ws, initialPrompt, opts) => {
          await openStepTerminal(ws, initialPrompt, { ...opts, stayInDm: true });
        },
      });
      setKickoffDialogOpen(false);
      setInlineKickoffOpen(false);
      onRefreshProject();
      setLocalTick((n) => n + 1);
    } catch (reason) {
      toast(`开工失败：${String(reason)}`, "error");
    } finally {
      setStarting(false);
    }
  }

  async function handleInlineKickoffStart(
    entry: OwnerDmEntryDto | undefined,
    opts: { overrideProfileId?: string; saveAsDefault?: boolean; fanOut?: boolean },
  ) {
    if (!step || !cfg) return;
    let chosenLaunch: KickoffLaunch | null = null;
    if (opts.overrideProfileId) {
      const p = profiles.find((x) => x.id === opts.overrideProfileId);
      if (p) {
        const sameAsBound = memberWorkResolved.launch?.profileId === p.id;
        chosenLaunch = {
          agentId: p.agent,
          profileId: p.id,
          model: sameAsBound
            ? memberWorkResolved.launch!.model
            : (p.models[0] ?? ""),
          effort: sameAsBound ? memberWorkResolved.launch?.effort : null,
        };
        if (opts.saveAsDefault) {
          try {
            await invoke("set_project_agent_binding", {
              projectRoot: project.path,
              slot: stepSlotKey(member.name),
              profileId: p.id,
              model: chosenLaunch.model || null,
              effort: chosenLaunch.effort ?? null,
              permissionTier: null,
            });
            onRefreshProject();
          } catch (reason) {
            toast(`保存默认连接失败：${String(reason)}`, "error");
          }
        }
      }
    } else if (memberWorkResolved.launch) {
      chosenLaunch = {
        agentId: memberWorkResolved.launch.agentId,
        profileId: memberWorkResolved.launch.profileId,
        model: memberWorkResolved.launch.model,
        effort: memberWorkResolved.launch.effort,
        permissionMode:
          memberWorkResolved.launch.permissionTier &&
          memberWorkResolved.launch.permissionTier !== "discuss"
            ? memberWorkResolved.launch.permissionTier
            : undefined,
      };
    }

    if (entry) {
      void invoke("owner_dm_update_card", {
        projectRoot: project.path,
        stepName: member.name,
        entryId: entry.id,
        cardStatus: "accepted",
      }).catch(() => {});
    }

    // 已有工作区时直接继续，绝不二次弹框也不撞分支冲突
    if (workspace) {
      await continueOrFreshRound(false, chosenLaunch);
      return;
    }

    // 有未授权决策软硬门或未配任何可用连接时，退回完整开工确认弹层让人把关
    const gate = decisionGate(step, draftText);
    if (!chosenLaunch || gate.blocked || gate.needsAck) {
      setKickoffDialogOpen(true);
      return;
    }

    // 首次开工时若待办箱里已有积压项，一并认领并附在首条开场指令里，兑现「待办会一并带上」
    const batch = selectBatchableInboxItems(inboxItems, member.stepKind);
    const stepKey = member.workspaceName || member.name;
    const roundId = `kickoff-inbox-${Date.now().toString(36)}`;
    const inboxIds = batch && batch.items.length > 0 ? batch.items.map((i) => i.id) : [];
    let claimed = false;

    setStarting(true);
    try {
      if (inboxIds.length > 0) {
        await invoke("owner_inbox_claim", {
          projectRoot: project.path,
          stepKey,
          itemIds: inboxIds,
          roundId,
        });
        claimed = true;
      }
      const inboxPromptAddendum =
        batch && batch.items.length > 0
          ? buildInboxRoundPrompt(member.name, batch.items, { mode: "fresh" })
          : "";
      await startPipelineStep({
        projectPath: project.path,
        step,
        cfg,
        launch: chosenLaunch,
        fanOut: Boolean(opts.fanOut),
        onError: (msg) => toast(msg, "error"),
        onOpenLanes: makeOpenLanesHandler(step.name),
        onOpenTerminal: async (ws, initialPrompt, openOpts) => {
          const mergedPrompt = inboxPromptAddendum
            ? `${initialPrompt ?? DEFAULT_KICKOFF_PROMPT}\n\n---\n${inboxPromptAddendum}`
            : initialPrompt;
          await openStepTerminal(ws, mergedPrompt, { ...openOpts, stayInDm: true });
          if (inboxIds.length > 0) {
            await recordRound(project.path, ws, member.name, "inbox", undefined, inboxIds);
            await invoke("owner_dm_append", {
              projectRoot: project.path,
              stepName: member.name,
              entry: {
                kind: "system",
                actorName: "Mesa",
                text: `首次开工已一并带上 ${batch!.items.length} 件待办：${batch!.items.map((i) => i.summary).join("；")}`,
              },
            }).catch(() => {});
          }
        },
      });
      setInlineKickoffOpen(false);
      onRefreshProject();
      setLocalTick((n) => n + 1);
    } catch (reason) {
      if (claimed) {
        await invoke("owner_inbox_release", {
          projectRoot: project.path,
          stepKey,
          roundId,
        }).catch(() => {});
      }
      toast(`开工失败：${String(reason)}`, "error");
    } finally {
      setStarting(false);
    }
  }

  async function handleUpdateCardStatus(
    entryId: string,
    cardStatus: "accepted" | "dismissed",
  ) {
    try {
      await invoke("owner_dm_update_card", {
        projectRoot: project.path,
        stepName: member.name,
        entryId,
        cardStatus,
      });
      setLocalTick((n) => n + 1);
    } catch (reason) {
      toast(`更新卡片状态失败：${String(reason)}`, "error");
    }
  }

  async function handleAcceptProposedTask(
    entry: OwnerDmEntryDto,
    title: string,
    task: string,
    doneCriteria: string,
  ) {
    await handleUpdateCardStatus(entry.id, "accepted");
    const prompt = [
      `请你执行这项任务：${title}`,
      task,
      doneCriteria ? `完成标准：${doneCriteria}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    if (workspace) {
      await openStepTerminal(workspace, prompt, {
        autoStart: true,
        stayInDm: true,
        launch: memberWorkResolved.launch
          ? {
              agentId: memberWorkResolved.launch.agentId,
              profileId: memberWorkResolved.launch.profileId,
              model: memberWorkResolved.launch.model,
              permissionMode:
                memberWorkResolved.launch.permissionTier &&
                memberWorkResolved.launch.permissionTier !== "discuss"
                  ? memberWorkResolved.launch.permissionTier
                  : "auto",
            }
          : undefined,
      });
    } else {
      // 尚未建工作区：打开开工确认弹层，让用户确认后开工
      setKickoffDialogOpen(true);
    }
  }

  async function runReadOnlyAsk(
    question: string,
    targetMember: GroupMemberDto,
    isAdvisor: boolean,
  ) {
    if (!step) return;
    const sid = `dm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    setAsking(true);
    setStreamId(sid);
    setStreamingText("");
    setStreamingStep(null);
    setStreamingQuestion(question);
    setStreamingActor(isAdvisor ? `${targetMember.shortName}（被拉进来 · 只读）` : targetMember.shortName);

    const targetLaunch = isAdvisor
      ? resolveMemberTaskLaunchWithSource(
          profiles,
          effectiveProject.taskBindings,
          targetMember.name,
          "consult",
          projectDefaultLaunch,
          effectiveProject.defaultPresets,
          gateways,
        ).launch
      : activeDiscussLaunch;

    const latestRun = dm && dm.runs.length > 0 ? dm.runs[dm.runs.length - 1] : undefined;
    const agent = targetLaunch?.agentId ?? latestRun?.agent ?? "claude-code";

    try {
      const answer = await invoke<OwnerDmChatResDto>("owner_dm_chat", {
        req: {
          projectRoot: project.path,
          stepName: member.name,
          question,
          advisorStepName: isAdvisor ? targetMember.name : null,
          profileId: targetLaunch?.profileId ?? null,
          model: targetLaunch?.model || null,
          effort: targetLaunch?.effort ?? null,
          streamId: sid,
        },
      });
      const respAgent = answer.responderAgent
        ? answer.responderAgent === "direct-api"
          ? answer.responderProfile || "直连网关"
          : (AGENTS.find((a) => a.id === answer.responderAgent)?.label ?? answer.responderAgent)
        : AGENTS.find((a) => a.id === agent)?.label ?? agent;
      const modelLabel = answer.responderModel
        ? `${respAgent} · ${answer.responderModel}`
        : respAgent;

      const parsedFallback = isAdvisor
        ? { cleanText: answer.text, kickoffReady: null, proposedTask: null, draftPlan: null }
        : parseOwnerAsideReply(answer.text);
      const draftPlan = answer.proposals?.draftPlan ?? parsedFallback.draftPlan;
      const kickoffReady = answer.proposals?.kickoffReady ?? parsedFallback.kickoffReady;
      const proposedTask = answer.proposals?.proposedTask ?? parsedFallback.proposedTask;
      const cleanText = parsedFallback.cleanText;

      const entryInput: OwnerDmEntryInput = {
        kind: isAdvisor ? "advisor" : "qa",
        actorName: targetMember.shortName,
        actorAvatar: targetMember.avatar,
        modelLabel,
        how: answer.how,
        question,
        text: cleanText,
      };
      await invoke<OwnerDmEntryDto>("owner_dm_append", {
        projectRoot: project.path,
        stepName: member.name,
        entry: entryInput,
      });
      // 聊完就改好（2026-12-08 用户拍板）：带出方案修改时自动落进本步任务书草稿并保留一键撤销；失败时退回手动确认卡
      if (draftPlan) {
        const auto = await autoApplyOwnerDraftPlan({
          projectRoot: project.path, stepName: member.name, fallbackDraft: draftText,
          decisions: draftPlan.decisions, additions: draftPlan.additions,
        });
        if (auto.applied) {
          setDraft((prev) => ({ relPath: auto.relPath ?? prev?.relPath ?? draftRelPath, text: auto.nextDraft, revision: auto.revision ?? null }));
          toast(`已自动更新「${member.shortName}」任务书草稿`, "success");
        }
        await invoke<OwnerDmEntryDto>("owner_dm_append", {
          projectRoot: project.path, stepName: member.name,
          entry: {
            kind: "draft_plan", actorName: targetMember.shortName, actorAvatar: targetMember.avatar,
            text: draftPlan.summary, cardStatus: auto.applied ? "accepted" : "pending",
            payload: {
              decisions: draftPlan.decisions, additions: draftPlan.additions,
              ...(auto.applied ? { autoApplied: true, previousDraft: auto.previousDraft } : {}),
            },
          },
        }).catch(() => {});
      }
      if (kickoffReady && !workspace) {
        await invoke<OwnerDmEntryDto>("owner_dm_append", {
          projectRoot: project.path,
          stepName: member.name,
          entry: {
            kind: "kickoff_ready",
            actorName: targetMember.shortName,
            actorAvatar: targetMember.avatar,
            text: kickoffReady.summary,
            cardStatus: "pending",
          },
        }).catch(() => {});
      }
      if (proposedTask) {
        await invoke<OwnerDmEntryDto>("owner_dm_append", {
          projectRoot: project.path,
          stepName: member.name,
          entry: {
            kind: "propose_task",
            actorName: targetMember.shortName,
            actorAvatar: targetMember.avatar,
            text: proposedTask.task,
            cardStatus: "pending",
            payload: {
              title: proposedTask.title,
              task: proposedTask.task,
              doneCriteria: proposedTask.doneCriteria,
            },
          },
        }).catch(() => {});
      }
      setLocalTick((n) => n + 1);
      window.setTimeout(() => {
        streamEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
      }, 40);
    } catch (reason) {
      const msg = String(reason);
      if (!msg.includes("OWNER_DM_CANCELLED") && !msg.includes("ASIDE_CANCELLED")) {
        toast(`只读提问失败：${msg}`, "error");
      }
    } finally {
      setAsking(false);
      setStreamId(null);
      setStreamingText("");
      setStreamingStep(null);
      setStreamingQuestion(null);
    }
  }

  async function handleSend() {
    if (voice.dictating) voice.stopDictation();
    const raw = inputText.trim();
    if (!raw || asking) return;
    const parsed = parseOwnerComposerInput(raw, overview.members, member.stepIndex);
    if (parsed.kind === "empty") return;

    if (parsed.kind === "kickoff") {
      setInputText("");
      setInlineKickoffOpen(true);
      return;
    }
    if (parsed.kind === "stop") {
      setInputText("");
      await handleStopRunning();
      return;
    }

    // 运行中三态发送（§22.3 #7，拍板第 42 / 66 条；P1b「排到下一轮」真写入待办箱）
    if (isRunning && runningMode !== "aside") {
      if (runningMode === "queue") {
        try {
          const stepKey = member.workspaceName || member.name;
          await invoke("owner_inbox_add", {
            projectRoot: project.path,
            input: {
              stepKey,
              stepName: member.name,
              source: "you",
              kind: "instruction",
              summary: raw,
            },
          });
          await invoke("owner_dm_append", {
            projectRoot: project.path,
            stepName: member.name,
            entry: {
              kind: "system",
              actorName: "你",
              text: `已加入「${member.shortName}」待办箱（排到下一轮）：${raw}`,
            },
          });
          setInputText("");
          setLocalTick((n) => n + 1);
          onRefreshProject();
          toast("已记进本步待办箱，本轮结束后可一键合并处理", "success");
          return;
        } catch (reason) {
          toast(`写入待办箱失败：${String(reason)}`, "error");
          return;
        }
      }
      const targetRunId =
        liveRunInput?.runId ??
        (workspace ? runIdForPath(terminalRunInputs, workspace.worktreePath, IS_WINDOWS) : null);
      if (targetRunId) {
        try {
          await invoke("mail_send", {
            toRun: targetRunId,
            text: `[插一句] ${raw}`,
          });
          await invoke("owner_dm_append", {
            projectRoot: project.path,
            stepName: member.name,
            entry: {
              kind: "system",
              actorName: "你",
              text: `已插一句捎给正在干活的「${member.shortName}」：${raw}`,
            },
          });
          setInputText("");
          setLocalTick((n) => n + 1);
          toast("已捎给正在干活的负责人", "success");
          return;
        } catch (reason) {
          toast(`捎话失败：${String(reason)}`, "error");
          return;
        }
      }
      if (liveTabId) {
        try {
          await invoke("chat_channel_send", {
            tabId: liveTabId,
            text: raw,
          });
          await invoke("owner_dm_append", {
            projectRoot: project.path,
            stepName: member.name,
            entry: {
              kind: "system",
              actorName: "你",
              text: `已插一句发给正在干活的「${member.shortName}」：${raw}`,
            },
          });
          setInputText("");
          setLocalTick((n) => n + 1);
          toast("已发给正在干活的负责人", "success");
          return;
        } catch (reason) {
          toast(`当前轮暂时无法直接插话：${String(reason)}，可切「排到下一轮」`, "error");
          return;
        }
      }
      toast("还没连上正在运行的会话，可改用「排到下一轮」或「只问不派」", "info");
      return;
    }

    if (parsed.kind === "mention") {
      if (!parsed.question) {
        toast(`在 @${parsed.target.shortName} 后面写下要问他的问题`, "info");
        return;
      }
      setInputText("");
      await runReadOnlyAsk(parsed.question, parsed.target, true);
      return;
    }

    setInputText("");
    await runReadOnlyAsk(parsed.text, member, false);
  }

  async function handleCancelAsk() {
    const q = streamingQuestion;
    if (streamId) {
      await invoke("owner_dm_cancel", { streamId }).catch(() => {});
    }
    if (!inputText.trim() && q) {
      setInputText(q);
      window.requestAnimationFrame(() => inputRef.current?.focus());
    }
  }

  async function handleClearDm() {
    try {
      await invoke("owner_dm_clear", {
        projectRoot: project.path,
        stepName: member.name,
      });
      toast("已清空本步私聊问答记录（不影响正式工作会话）", "success");
      setLocalTick((n) => n + 1);
    } catch (reason) {
      toast(`清空失败：${String(reason)}`, "error");
    }
  }

  /** P1b §7.3：点一下「处理待办（N 件）」，同类打包认领 → 并入最新 → 拼合轮开场话 → 开轮；任一环节失败自动释放回待办箱 */
  async function handleRunInboxRound() {
    if (!member || !step || runningInbox) return;
    const batch = selectBatchableInboxItems(inboxItems, member.stepKind);
    if (!batch || batch.items.length === 0) return;
    if (!workspace) {
      setInlineKickoffOpen(true);
      toast("这一步还没开过工作区，先在开工卡确认后开第一轮（待办会一并带上）", "info");
      return;
    }
    const stepKey = member.workspaceName || member.name;
    const roundId = `inbox-${Date.now().toString(36)}`;
    const ids = batch.items.map((i) => i.id);
    setRunningInbox(true);
    let claimed = false;
    try {
      const ws = await ensureActive(workspace, member.name);
      await assertRoundable(ws, member.name);
      const got = await bringLatest(ws, member.name, confirmDialog);
      if (got === null) return;
      await invoke("owner_inbox_claim", {
        projectRoot: project.path,
        stepKey,
        itemIds: ids,
        roundId,
      });
      claimed = true;
      const prompt = buildInboxRoundPrompt(member.name, batch.items, {
        mode: "fresh",
        mergedLatestNote:
          got.length > 0
            ? `开轮前已并入项目最新（${got.slice(0, 4).join("、")}${got.length > 4 ? ` 等 ${got.length} 份文件` : ""}）。`
            : undefined,
      });
      await launchRound(ws, member.name, prompt, memberWorkResolved.launch, ownerReturn, {
        background: true,
      });
      await recordRound(project.path, ws, member.name, "inbox", undefined, ids);
      await invoke("owner_dm_append", {
        projectRoot: project.path,
        stepName: member.name,
        entry: {
          kind: "system",
          actorName: "Mesa",
          text: `已开始处理待办（合并 ${batch.items.length} 件）：${batch.items.map((i) => i.summary).join("；")}`,
        },
      }).catch(() => {});
      setLocalTick((n) => n + 1);
      onRefreshProject();
    } catch (reason) {
      if (claimed) {
        await invoke("owner_inbox_release", {
          projectRoot: project.path,
          stepKey,
          roundId,
        }).catch(() => {});
      }
      toast(`处理待办没开起来：${String(reason)}`, "error");
    } finally {
      setRunningInbox(false);
    }
  }

  /** P1b §7.5：交前自查发现拦下项时，一键交回同一位负责人修改（正式记 1 次，最多 2 次） */
  async function handleRunSelfCheckRetry() {
    if (!member || !workspace) return;
    try {
      const ws = await ensureActive(workspace, member.name);
      await assertRoundable(ws, member.name, { allowUnsaved: true });
      const stepKey = member.workspaceName || member.name;
      const latestRunId = dm?.runs[dm.runs.length - 1]?.runId ?? `rev:${workspace.id}`;
      const committed = await invoke<OwnerSelfCheckEvalDto>("owner_self_check_eval", {
        projectRoot: project.path,
        stepKey,
        stepName: member.name,
        worktreePath: ws.worktreePath,
        roundId: latestRunId,
        exitKind: "normal",
        dryRun: false,
      });
      setSelfCheck(committed);
      if (committed.action !== "retry" || !committed.retryPrompt) {
        toast(committed.summary, "info");
        return;
      }
      await launchRound(ws, member.name, committed.retryPrompt, memberWorkResolved.launch, ownerReturn, {
        background: true,
      });
      await invoke("owner_dm_append", {
        projectRoot: project.path,
        stepName: member.name,
        entry: {
          kind: "system",
          actorName: "Mesa",
          text: committed.summary,
        },
      }).catch(() => {});
      setLocalTick((n) => n + 1);
      onRefreshProject();
    } catch (reason) {
      toast(`交回自查改失败：${String(reason)}`, "error");
    }
  }

  /** 原生融合「退回 / 补文献…」：打开 ReworkDialog 并按同套 sendReworkRound 发回上游 */
  function openReworkModal(initial?: { target: string; topics: string; reads?: string; reason: string }) {
    if (!cfg || !step) return;
    const targets = reworkTargets(cfg.steps, member.stepIndex);
    if (targets.length === 0) {
      toast("当前步骤没有可退回的上一步。", "info");
      return;
    }
    setReworkInitial(initial ?? null);
    setReworkError(null);
    setReworkOpen(true);
  }

  async function handleSendRework(fields: ReworkFields) {
    if (!cfg || !step) return;
    const target = cfg.steps.find((s) => s.name === fields.target);
    if (!target?.workspaceName) return;
    setReworkBusy(true);
    setReworkError(null);
    try {
      const rework = await sendReworkRound({
        projectPath: project.path,
        fromStep: step.name,
        target,
        topics: fields.topics,
        reason: fields.reason,
        clues: fields.clues,
        scale: fields.scale,
        chain: fields.chain,
        reads: fields.reads,
        fromWorktreePath: workspace?.status === "active" ? workspace.worktreePath : null,
        provides: skillProvides,
        launch: null,
        confirm: confirmDialog,
      });
      if (!rework) return;
      setReworkOpen(false);
      onRefreshProject();
      setLocalTick((n) => n + 1);
    } catch (reason) {
      setReworkError(String(reason instanceof Error ? reason.message : reason));
    } finally {
      setReworkBusy(false);
    }
  }

  /** 原生融合「跟进更新」：只读算增量 → 人确认规模 → 并入项目最新 → 在本步开一轮只做增量 */
  async function handleFollowUpstream() {
    if (!cfg || !step || !workspace || followBusy) return;
    const upstream =
      member.staleUpstream ?? cfg.steps[member.stepIndex - 1]?.name ?? "上一步";
    setFollowBusy(true);
    try {
      let notesIds: string[] | null = null;
      let droppedIds: string[] = [];
      if (stepFillsAnySlot(step.skills, ["lit-notes"], skillProvides)) {
        const inc = await readResearchLedger(project.path, "papers/included.json").catch(() => null);
        const idx =
          (workspace.status === "active"
            ? await readResearchLedger(workspace.worktreePath, "notes/index.json").catch(() => null)
            : null) ?? (await readResearchLedger(project.path, "notes/index.json").catch(() => null));
        notesIds =
          inc && !inc.truncated
            ? notesFollowupIds(inc.text, idx && !idx.truncated ? idx.text : null)
            : null;
        if (notesIds) {
          const bib =
            (workspace.status === "active"
              ? await readResearchLedger(workspace.worktreePath, "references.bib").catch(() => null)
              : null) ?? (await readResearchLedger(project.path, "references.bib").catch(() => null));
          droppedIds = notesDroppedIds(
            inc!.text,
            idx && !idx.truncated ? idx.text : null,
            bib && !bib.truncated ? bib.text : null,
          );
          if (notesIds.length === 0 && droppedIds.length === 0) notesIds = null;
        }
      }
      let ws = workspace;
      let files: string[] = [];
      if (!notesIds) {
        if (
          workspace.status !== "active" &&
          !(await confirmDialog(
            `「${step.name}」的工作副本已收起：要先恢复它，才能算出上游有多少新内容要跟进。恢复并检查？`,
            { confirmText: "恢复并检查" },
          ))
        ) {
          return;
        }
        ws = await ensureActive(workspace, step.name);
        const scope = await invoke<FollowupScopeDto>("step_followup_scope", { workspaceId: ws.id });
        files = followupFiles(scope.files);
      }
      const unsaved = ws.status === "active" && (await hasUnsavedRound(ws));
      if (ws.status === "active") {
        await assertRoundable(ws, step.name, { allowUnsaved: true });
      }
      const scale = followupScale({
        upstream,
        notesIds,
        droppedIds,
        files,
        reads: [],
        sections: [],
        catchUpCount: 0,
      });
      if (!scale) {
        await recordRound(project.path, ws, step.name, "ack");
        onRefreshProject();
        setLocalTick((n) => n + 1);
        toast("项目里没有这一步还没用上的新内容，不用跟进；提醒已消掉。", "info");
        return;
      }
      if (
        !(await confirmDialog(
          followupConfirmText({ notesIds, droppedIds, files, unsaved, reads: [], catchUpKeys: [] }),
          { confirmText: unsaved ? "接着做，一起评审" : "开始跟进" },
        ))
      ) {
        return;
      }
      if (ws.status !== "active") {
        ws = await ensureActive(ws, step.name);
        await assertRoundable(ws, step.name);
      }
      if ((await bringLatest(ws, step.name, confirmDialog, "跟进")) === null) return;
      await launchRound(
        ws,
        step.name,
        followupPrompt({
          upstream,
          notesIds,
          droppedIds,
          files,
          reads: [],
          sections: [],
          catchUp: [],
          clause: ROUND_CLAUSE[stepKind(step, skillProvides)],
        }),
        memberWorkResolved.launch,
        ownerReturn,
        { background: true },
      );
      await recordRound(project.path, ws, step.name, "followup");
      onRefreshProject();
      setLocalTick((n) => n + 1);
    } catch (reason) {
      toast(String(reason instanceof Error ? reason.message : reason), "error");
    } finally {
      setFollowBusy(false);
    }
  }

  /** 原生融合「导入 Word 批注…」：抽批注 → 提交进工作副本 → 启动修改轮 */
  async function handleImportWordComments() {
    if (!step || !workspace) return;
    try {
      const picked = await openFileDialog({
        multiple: false,
        directory: false,
        filters: [{ name: "Word", extensions: ["docx"] }],
      });
      const docxPath = typeof picked === "string" ? picked : null;
      if (!docxPath) return;
      const ws = await ensureActive(workspace, step.name);
      if (member.saved || workspace.status === "archived") {
        await assertRoundable(ws, step.name);
      } else if (stepBusy(ws)) {
        throw new Error(`「${step.name}」负责人正在干活或等你确认，请等本轮停下后再导入批注。`);
      }
      if ((await bringLatest(ws, step.name, confirmDialog, "处理意见")) === null) return;
      const got = await invoke<{ relPath: string; count: number }>("docx_comments_import", {
        worktree: ws.worktreePath,
        docxPath,
      });
      const name = docxPath.split(/[\\/]/).pop() ?? "批注稿.docx";
      await invoke("git_commit", {
        cwd: ws.worktreePath,
        message: `导入 Word 批注：${name}`,
        push: false,
        paths: [got.relPath],
      });
      const d = new Date();
      await launchRound(
        ws,
        step.name,
        commentsPrompt(got.relPath, got.count, `${d.getMonth() + 1}-${d.getDate()}`),
        memberWorkResolved.launch,
        ownerReturn,
        { background: true },
      );
      await recordRound(project.path, ws, step.name, "comments");
      onRefreshProject();
      setLocalTick((n) => n + 1);
      toast(`已抽出 ${got.count} 条批注写进 ${got.relPath}，并启动修改轮。`, "info");
    } catch (reason) {
      toast(String(reason instanceof Error ? reason.message : reason), "error");
    }
  }

  async function saveDiscussModel(next: SlotModelSelection | null) {
    if (!discussSlotKey || savingDiscussSlot) return;
    setSavingDiscussSlot(true);
    try {
      await invoke("set_project_agent_binding", {
        projectRoot: project.path,
        slot: discussSlotKey,
        profileId: next?.profileId ?? null,
        model: next?.model || null,
        effort: next?.effort ?? null,
        permissionTier: null,
      });
      const updated = applySlotBindingUpdate(effectiveProject, discussSlotKey, next);
      setLocalProject(updated);
      onProjectChanged?.(updated);
    } catch (reason) {
      toast(`切换模型失败：${String(reason)}`, "error");
    } finally {
      setSavingDiscussSlot(false);
    }
  }

  function editResendText(text: string) {
    setInputText(text);
    window.requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(text.length, text.length);
    });
  }

  function handleOpenTerminalDirect() {
    if (liveTabId) {
      focusTab(liveTabId);
      setPage("terminal");
      return;
    }
    if (workspace) {
      void openStepTerminal(workspace);
      return;
    }
    toast("这一步还没建工作区，点「开工」就会拉起终端", "info");
  }

  const projectPrefs = projectAgentPrefs(effectiveProject);

  return (
    <div
      aria-label={`${member.shortName} 负责人私聊`}
      className="flex min-h-0 flex-1 overflow-hidden bg-canvas"
    >
      {/* 主区：顶栏 + 聊天层同款私聊流 + 聊天层输入卡与 32px 底栏 */}
      <div className="ccode-chat-host flex min-w-0 flex-1 flex-col overflow-hidden bg-chat-canvas">
        {/* 顶栏（§22.1 / 12-02 三钮规范：单行 h-9 与右栏工位顶线齐平，无 >_，终端收进 ⋯） */}
        <header className="flex h-9 shrink-0 items-center gap-2 border-b border-hairline bg-canvas px-3">
          <button
            type="button"
            onClick={onBackToGroup}
            className={`${ghostActionClass} !h-7 shrink-0 gap-1 whitespace-nowrap !px-2`}
            title="回到项目群"
          >
            <ArrowLeft size={13} strokeWidth={1.8} aria-hidden="true" />
            <span>项目群</span>
          </button>

          <span className="shrink-0 text-micro text-l4" aria-hidden="true">/</span>

          {/* 窄屏折叠为下拉菜单，宽屏（xl+）直接由下方横向切换条承接，避免「检索 · 私聊」与选中胶囊 `[检索]` 并排重复两遍 */}
          <div
            className={`relative flex min-w-0 shrink items-center gap-1.5 ${
              overview.members.length > 1 ? "xl:hidden" : ""
            }`}
          >
            {overview.members.length > 1 ? (
              <>
                <button
                  type="button"
                  aria-label="切换步骤负责人"
                  aria-expanded={memberMenuOpen}
                  onClick={() => setMemberMenuOpen((v) => !v)}
                  className="inline-flex min-w-0 items-center gap-1.5 rounded-md py-0.5 pr-1 text-left transition-colors hover:bg-hover"
                >
                  <span className="shrink-0 text-xs text-l4" aria-hidden="true">
                    {circledStep(member.stepIndex + 1)}
                  </span>
                  <h2 className="truncate text-xs font-semibold text-l1">
                    {member.shortName}
                  </h2>
                  <ChevronDown
                    size={12}
                    strokeWidth={1.8}
                    className="shrink-0 text-l4"
                    aria-hidden="true"
                  />
                </button>
                {memberMenuOpen && (
                  <div
                    role="menu"
                    aria-label="选择步骤负责人"
                    className="ccode-composer-popover absolute left-0 top-8 z-30 w-52 p-1.5 text-xs"
                  >
                    {overview.members.map((m) => {
                      const current = m.stepIndex === member.stepIndex;
                      return (
                        <button
                          key={m.id}
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setMemberMenuOpen(false);
                            onSwitchMember(m.stepIndex);
                          }}
                          className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                            current
                              ? "ccode-popover-row-active font-medium text-l1"
                              : "text-l2 hover:bg-hover hover:text-l1"
                          }`}
                        >
                          <span className="shrink-0 text-xs text-l4" aria-hidden="true">
                            {circledStep(m.stepIndex + 1)}
                          </span>
                          <span className="min-w-0 flex-1 truncate">{m.shortName}</span>
                          {m.stateLabel && (
                            <span className="shrink-0 text-micro text-l4">{m.stateLabel}</span>
                          )}
                          {current && <Check size={11} strokeWidth={2} className="shrink-0 text-l2" aria-hidden="true" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </>
            ) : (
              <>
                <span className="shrink-0 text-xs text-l4" aria-hidden="true">
                  {circledStep(member.stepIndex + 1)}
                </span>
                <h2 className="truncate text-xs font-semibold text-l1">
                  {member.shortName}
                </h2>
              </>
            )}
            {isRunning && (
              <RunCaret state={member.state === "confirm" ? "confirm" : "working"} />
            )}
          </div>

          {/* 宽屏单排专家切换条：直接接在「项目群 /」后，选中项带主题建筑感细边淡染，不再把当前成员名字重复写两遍 */}
          {overview.members.length > 1 && (
            <div
              className="ccode-rail-scroll hidden min-w-0 flex-1 items-center gap-1 overflow-x-auto xl:flex"
              aria-label="切换步骤负责人"
            >
              {overview.members.map((m) => {
                const current = m.stepIndex === member.stepIndex;
                const mRunning = m.state === "working" || m.state === "confirm";
                const mNeedsYou = m.state === "review" || m.state === "conflict" || m.helpOpen > 0;
                return (
                  <button
                    key={m.id}
                    type="button"
                    aria-current={current ? "page" : undefined}
                    onClick={() => onSwitchMember(m.stepIndex)}
                    title={`${m.stepN}. ${m.name}${m.stateLabel ? `（${m.stateLabel}）` : ""}`}
                    className={`inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2 text-xs transition-colors ${
                      current
                        ? "border-cta-bd/45 bg-cta-soft font-medium text-l1"
                        : "border-transparent text-l3 hover:bg-hover hover:text-l1"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`text-micro ${current ? "text-l2" : "text-l4"}`}
                    >
                      {circledStep(m.stepIndex + 1)}
                    </span>
                    <span>{m.shortName}</span>
                    {mRunning ? (
                      <RunCaret state={m.state === "confirm" ? "confirm" : "working"} />
                    ) : mNeedsYou ? (
                      <span className="size-1.5 shrink-0 rounded-full bg-warn-text" aria-hidden="true" />
                    ) : null}
                  </button>
                );
              })}
            </div>
          )}

          {/* 右侧 12-02 统一 3 钮：主动作 + ⋯ + 右栏工位 */}
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {!workspace && !isRunning && step && (
              <button
                type="button"
                onClick={openStepConsult}
                className={secondaryActionClass}
                title="请 2–4 家不同模型（可拉下游负责人视角）联合商讨这一步的方案"
              >
                <Users size={12} strokeWidth={1.8} className="mr-1 text-l3" aria-hidden="true" />
                联合研讨
              </button>
            )}
            {member.state === "review" || member.state === "conflict" ? (
              <button
                type="button"
                onClick={() => member.workspaceId && onOpenReviewWorkspace(member.workspaceId)}
                className={compactPrimaryActionClass}
              >
                去评审
              </button>
            ) : isRunning ? (
              <button
                type="button"
                onClick={handleOpenTerminalDirect}
                className={secondaryActionClass}
              >
                看终端
              </button>
            ) : (
              <button
                type="button"
                disabled={starting || !step}
                onClick={() =>
                  workspace ? void continueOrFreshRound(false) : setKickoffDialogOpen(true)
                }
                className={compactPrimaryActionClass}
              >
                <Play size={12} strokeWidth={1.8} className="mr-1" aria-hidden="true" />
                {workspace ? "继续" : "开工"}
              </button>
            )}

            <div className="relative">
              <button
                type="button"
                aria-label="更多私聊操作"
                aria-expanded={moreMenuOpen}
                onClick={() => setMoreMenuOpen((v) => !v)}
                className={iconActionClass}
              >
                <MoreHorizontal size={14} strokeWidth={1.8} aria-hidden="true" />
              </button>
              {moreMenuOpen && (
                <div
                  role="menu"
                  className="ccode-composer-popover absolute right-0 top-8 z-30 min-w-44 p-1.5 text-xs"
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      handleOpenTerminalDirect();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-l2 transition-colors hover:bg-hover hover:text-l1"
                  >
                    <SquareTerminal size={13} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
                    <span>打开终端</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      openStepConsult();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-l2 transition-colors hover:bg-hover hover:text-l1"
                  >
                    <Users size={13} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
                    <span>请几位研讨…</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onOpenMembersTab();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-l2 transition-colors hover:bg-hover hover:text-l1"
                  >
                    <SlidersHorizontal size={13} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
                    <span>调整成员连接绑定</span>
                  </button>
                  <div className="my-1 h-px bg-hairline/70" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void handleClearDm();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-l3 transition-colors hover:bg-err/25 hover:text-err-text"
                  >
                    <Trash2 size={13} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
                    <span>清空私聊问答记录</span>
                  </button>
                </div>
              )}
            </div>

            {!rightOpen && (
              <button
                type="button"
                onClick={() => setRightOpen(true)}
                aria-label="展开工位栏"
                title="展开工位与文件栏"
                className={`${iconActionClass} gap-1`}
              >
                <PanelRightOpen size={14} strokeWidth={1.8} aria-hidden="true" />
              </button>
            )}
          </div>
        </header>

        {/* 中区私聊流：同画布中轴、底部渐隐、左缘提问刻度轨与 ⌘F 查找 */}
        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
          {(() => {
            const entries = (dm?.entries ?? []).map((e, i) => ({ index: i, prompt: e.question ?? "", reply: e.text ?? "", timestamp: e.at })).filter((x) => x.prompt.trim().length > 0);
            return (<><TeamChatOutlineRail scrollRef={dmScrollRef} entries={entries} hidden={findOpen} /><TeamChatFindBar open={findOpen} onOpen={() => setFindOpen(true)} onClose={() => setFindOpen(false)} scrollRef={dmScrollRef} entries={entries} /></>);
          })()}
          <div ref={dmScrollRef} onScroll={(ev) => { setAtEnd(ev.currentTarget.scrollHeight - ev.currentTarget.scrollTop - ev.currentTarget.clientHeight < 24); markChatScrolling(ev.currentTarget, chatScrollIdleRef); }} className="ccode-chat-scroll relative min-h-0 flex-1 overflow-auto">
          <div className="flex min-h-full flex-col px-4">
          <div className="ccode-chat-column mx-auto flex w-full flex-1 flex-col gap-4 pb-8 pt-4">
          {loading && !dm ? (
            <LoadingRows />
          ) : error ? (
            <NoticeBar tone="err">
              私聊加载失败：{error}
              <button
                type="button"
                className="ml-2 underline"
                onClick={() => setLocalTick((n) => n + 1)}
              >
                重试
              </button>
            </NoticeBar>
          ) : (
            <>
              <OwnerHandbackCard
                member={member}
                lastReplyText={dm?.runs[dm.runs.length - 1]?.lastReplySnippet}
                selfCheck={selfCheck}
                onRunSelfCheckRetry={
                  selfCheck?.action === "retry"
                    ? () => void handleRunSelfCheckRetry()
                    : undefined
                }
                onOpenReview={() => member.workspaceId && onOpenReviewWorkspace(member.workspaceId)}
              />

              {/* §7.4 开工前它来问你：上一步已保存、本步未开工且还有未拍板决定时，负责人主动先问 */}
              {step &&
                !workspace &&
                member.stepIndex > 0 &&
                overview.members[member.stepIndex - 1]?.saved &&
                decidedSummary.unanswered.length > 0 && (
                  <div
                    aria-label="开工前主动提问提示"
                    className="ccode-well flex items-start gap-2.5 rounded-xl border border-cta-bd/30 px-3.5 py-2.5 text-xs"
                  >
                    <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-cta-pill text-micro font-medium text-cta-pill-text">
                      {member.avatar}
                    </span>
                    <div className="min-w-0 flex-1 leading-5 text-l2">
                      <span className="font-medium text-l1">{member.shortName}</span>：上一步「
                      {overview.members[member.stepIndex - 1].shortName}」已经保存了。开工前请先帮我定一下下面还没拍板的{" "}
                      <strong className="font-medium text-l1">
                        {decidedSummary.unanswered.length}
                      </strong>{" "}
                      件事，每项我都附了建议，选好就能直接开工。
                    </div>
                  </div>
                )}

              {/* 已全定好且已开工/保存的步骤，已定方向与任务书已在右栏工位常驻，不再在聊天顶部重复占位；
                  只在仍有未拍板项、尚未开工、用户主动点开调整、或右栏收起时露在中间 */}
              {step &&
                (decidedSummary.unanswered.length > 0 ||
                  showDecidedCard ||
                  (!workspace && (dm?.runs.length ?? 0) === 0)) && (
                  <OwnerDecisionCard
                    cfg={cfg}
                    step={step}
                    draftText={draftText}
                    saving={savingDraft}
                    onWriteDraft={writeDraftText}
                  />
                )}

              {step &&
                (!rightOpen ||
                  (!workspace && (dm?.runs.length ?? 0) === 0 && (dm?.entries.length ?? 0) === 0)) && (
                  <OwnerTaskBookCard
                    step={step}
                    draftRelPath={draftRelPath}
                    hasDraft={Boolean(draftText.trim())}
                    onPreviewFile={openFileInRight}
                  />
                )}

              {inlineKickoffOpen && step && (
                <OwnerKickoffCard
                  step={step}
                  profiles={visibleProfiles}
                  effectiveLaunch={memberWorkResolved.launch}
                  effectiveSource={memberWorkResolved.source}
                  historicalAvgCostUsd={dm?.historicalAvgCostUsd}
                  historicalRoundCount={dm?.historicalRoundCount ?? 0}
                  fanOutLanes={fanOutLanes}
                  starting={starting}
                  onStart={(opts) => void handleInlineKickoffStart(undefined, opts)}
                  onDismiss={() => setInlineKickoffOpen(false)}
                />
              )}

              {sections.length === 0 && !asking && (
                <section
                  aria-label="开工前方案商讨"
                  className="ccode-well rounded-xl border border-hairline px-4 py-3.5 text-xs"
                >
                  <p className="font-medium text-l1">
                    {workspace
                      ? `直接问「${member.shortName}」进展、核对细节或安排下一轮`
                      : `开工前先和「${member.shortName}」商量方案，定好任务书再点「开工」`}
                  </p>
                  <p className="mt-1 text-micro leading-5 text-l3">
                    平时发消息都是只读商量、不会改文件；输入框右下角可随时换商量用的模型和思考档位，输入 @ 还能临时拉别的负责人旁听。
                  </p>
                  {!workspace && step && (
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={asking}
                        onClick={() => void handleStartStepDiscuss()}
                        className={`${secondaryActionClass} gap-1.5`}
                      >
                        <Sparkles size={12} strokeWidth={1.8} className="text-cta" aria-hidden="true" />
                        <span>和「{member.shortName}」商量本步方案</span>
                      </button>
                      <button
                        type="button"
                        onClick={openStepConsult}
                        className={`${secondaryActionClass} gap-1.5`}
                        title="请 2–4 家不同模型背靠背独立出方案、交叉挑刺，可拉下游步骤负责人视角把关"
                      >
                        <Users size={12} strokeWidth={1.8} className="text-l3" aria-hidden="true" />
                        <span>请多模型联合研讨</span>
                      </button>
                    </div>
                  )}
                </section>
              )}

              {sections.map((sec) => (
                <div key={sec.id} className="space-y-2.5">
                  <div className="flex items-center gap-2 py-0.5">
                    <span className="h-px flex-1 bg-hairline" />
                    <span className="text-micro font-medium text-l3">{sec.heading}</span>
                    {sec.sublabel && (
                      <span className="text-micro text-l4">· {sec.sublabel}</span>
                    )}
                    <span className="h-px flex-1 bg-hairline" />
                  </div>

                  {sec.items.map((item) => {
                    if (item.kind === "run") {
                      const run = item.run;
                      const expanded = Boolean(expandedRuns[run.runId]);
                      const dedup = runCardDedupe.get(run.runId);
                      const matchedSession = findSessionForRun(run.agent, run.sessionId);
                      const showCost =
                        !dedup?.hideDuplicateCost && run.costUsd != null && run.costUsd > 0;
                      const previewText =
                        run.lastReplySnippet && !dedup?.hideDuplicateSnippet
                          ? formatRunPreviewSnippet(run.lastReplySnippet)
                          : "";
                      const expandedMarkdown =
                        run.lastReplySnippet && !dedup?.hideDuplicateSnippet
                          ? cleanRunReplyBody(run.lastReplySnippet)
                          : "";
                      return (
                        <div
                          key={run.runId}
                          className="ccode-well rounded-xl px-3.5 py-2.5 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5">
                              <span className="font-medium text-l1">{run.roundLabel}</span>
                              <span className="text-micro text-l4">{run.agentLabel}</span>
                              {showCost && (
                                <span
                                  className="text-micro tabular-nums text-l4"
                                  title={run.resumedSession ? "本会话累计费用" : undefined}
                                >
                                  ${run.costUsd!.toFixed(2)}
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-2 text-micro text-l4">
                              <span>{formatClock(run.createdAt)}</span>
                              {matchedSession && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    openConversation(matchedSession, {
                                      preferredProfileId: projectResumeProfileId(
                                        profiles,
                                        project,
                                        matchedSession.agent,
                                      ),
                                    })
                                  }
                                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-l3 transition-colors hover:bg-hover hover:text-l1"
                                  title="打开这一轮的完整对话"
                                >
                                  <MessageSquare size={11} strokeWidth={1.8} aria-hidden="true" />
                                  <span>打开对话</span>
                                </button>
                              )}
                              {previewText && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedRuns((prev) => ({
                                      ...prev,
                                      [run.runId]: !prev[run.runId],
                                    }))
                                  }
                                  className="inline-flex items-center gap-0.5 text-l3 hover:text-l1"
                                >
                                  <ChevronDown
                                    size={12}
                                    className={`transition-transform ${expanded ? "rotate-180" : ""}`}
                                    aria-hidden="true"
                                  />
                                  <span>{expanded ? "收起结尾" : "看结尾回答"}</span>
                                </button>
                              )}
                            </div>
                          </div>
                          {dedup?.hideDuplicateSnippet ? (
                            <p className="mt-1.5 text-micro leading-5 text-l4">
                              沿用同一会话，本轮结尾与累计费用已汇总到「{dedup.continuedInRoundLabel}」。
                            </p>
                          ) : previewText ? (
                            expanded ? (
                              <div className="mt-2 border-t border-hairline/50 pt-2 text-xs text-l2">
                                <ChatMarkdown text={expandedMarkdown} cwd={effectiveWorkRoot} />
                              </div>
                            ) : (
                              <p className="mt-1.5 line-clamp-3 whitespace-pre-line leading-5 text-l2">
                                {previewText}
                              </p>
                            )
                          ) : null}
                        </div>
                      );
                    }

                    const e = item.entry;
                    if (e.kind === "kickoff_ready" && step) {
                      return (
                        <OwnerKickoffCard
                          key={e.id}
                          entry={e}
                          step={step}
                          profiles={visibleProfiles}
                          effectiveLaunch={memberWorkResolved.launch}
                          effectiveSource={memberWorkResolved.source}
                          historicalAvgCostUsd={dm?.historicalAvgCostUsd}
                          historicalRoundCount={dm?.historicalRoundCount ?? 0}
                          fanOutLanes={fanOutLanes}
                          starting={starting}
                          onStart={(opts) => void handleInlineKickoffStart(e, opts)}
                          onDismiss={() => void handleUpdateCardStatus(e.id, "dismissed")}
                        />
                      );
                    }
                    if (e.kind === "draft_plan") {
                      return (
                        <OwnerDraftPlanCard
                          key={e.id}
                          entry={e}
                          busy={savingDraft}
                          onApply={(decisions, additions) => void handleApplyDraftPlan(e, decisions, additions)}
                          onDismiss={() => void handleUpdateCardStatus(e.id, "dismissed")}
                          onPreviewDraft={() => openFileInRight(draft?.relPath ?? draftRelPath)}
                          onUndo={(prev) => {
                            void writeDraftText(prev, `已撤销「${member.shortName}」任务书草稿修改`).then((ok) => {
                              if (ok) void handleUpdateCardStatus(e.id, "dismissed");
                            });
                          }}
                        />
                      );
                    }
                    if (e.kind === "propose_task") {
                      return (
                        <OwnerProposeTaskCard
                          key={e.id}
                          entry={e}
                          busy={starting}
                          onAccept={(title, task, done) =>
                            void handleAcceptProposedTask(e, title, task, done)
                          }
                          onDismiss={() => void handleUpdateCardStatus(e.id, "dismissed")}
                        />
                      );
                    }
                    if (e.kind === "system" || e.kind === "decision_note") {
                      return (
                        <div
                          key={e.id}
                          className="flex items-center justify-between gap-2 rounded-lg bg-inset/40 px-3 py-1.5 text-micro text-l3"
                        >
                          <span>{e.text}</span>
                          <span className="shrink-0 text-l4">{formatClock(e.at)}</span>
                        </div>
                      );
                    }

                    const howTag = ownerDmHowLabel(e.how);
                    const isAdvisor = e.kind === "advisor";
                    const qCopyKey = `q-${e.id}`;
                    const aCopyKey = `a-${e.id}`;
                    const actionIconBtn =
                      "inline-flex h-6 w-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1";
                    return (
                      <div key={e.id} data-outline-msg={dm?.entries.indexOf(e)} className="flex scroll-mt-4 flex-col gap-4">
                        {e.question && (
                          <div className="group/msg ccode-chat-user-row flex flex-col items-end">
                            <div className="relative max-w-[70%] rounded-2xl bg-chat-bubble px-3.5 py-2 ccode-chat-user">
                              <p className="whitespace-pre-wrap break-words text-sm leading-6 text-l1">
                                {e.question}
                              </p>
                              <div
                                data-copy-skip=""
                                className="absolute right-0 top-full mt-0.5 flex items-center gap-0.5 whitespace-nowrap opacity-0 transition-opacity group-hover/msg:opacity-100 focus-within:opacity-100"
                              >
                                <button
                                  type="button"
                                  className={actionIconBtn}
                                  aria-label={copiedKey === qCopyKey ? "已复制" : "复制"}
                                  title="复制"
                                  onClick={() => {
                                    void navigator.clipboard
                                      ?.writeText(e.question!)
                                      .then(() => {
                                        setCopiedKey(qCopyKey);
                                        window.setTimeout(() => setCopiedKey((k) => (k === qCopyKey ? null : k)), 1200);
                                      })
                                      .catch(() => {});
                                  }}
                                >
                                  {copiedKey === qCopyKey ? (
                                    <Check size={12} strokeWidth={2} aria-hidden="true" />
                                  ) : (
                                    <Copy size={12} strokeWidth={1.8} aria-hidden="true" />
                                  )}
                                </button>
                                <button
                                  type="button"
                                  className={actionIconBtn}
                                  aria-label="编辑后重发"
                                  title="编辑后重发：把这句放回输入框，改完再发"
                                  onClick={() => editResendText(e.question!)}
                                >
                                  <PencilLine size={12} strokeWidth={1.8} aria-hidden="true" />
                                </button>
                              </div>
                            </div>
                          </div>
                        )}
                        <div data-chat-message="1" className="group/msg relative">
                          <div className="mb-1.5 flex flex-wrap items-center gap-2 text-micro text-l4">
                            <span className="flex size-5 shrink-0 items-center justify-center rounded-full border border-field bg-inset text-micro font-medium text-l1" aria-hidden="true">
                              {e.actorAvatar ?? member.avatar}
                            </span>
                            <span className="text-xs font-medium text-l2">{e.actorName}</span>
                            {isAdvisor && (
                              <span className="rounded bg-inset px-1.5 py-0 text-l3">
                                被拉进来 · 只读
                              </span>
                            )}
                            {howTag && (
                              <span className="rounded bg-inset px-1.5 py-0 text-l4">
                                {howTag}
                              </span>
                            )}
                            {e.modelLabel && <span>{e.modelLabel}</span>}
                            <span className="ml-auto">{formatClock(e.at)}</span>
                          </div>
                          <div className="text-sm text-l1">
                            <ChatMarkdown text={e.text} cwd={effectiveWorkRoot} />
                          </div>
                          <div
                            data-copy-skip=""
                            className={`mt-1 -ml-1.5 flex flex-wrap items-center gap-1 transition-opacity ${
                              !workspace && !isAdvisor
                                ? "opacity-85 hover:opacity-100"
                                : "opacity-0 group-hover/msg:opacity-100 focus-within:opacity-100"
                            }`}
                          >
                            <button
                              type="button"
                              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
                              aria-label={copiedKey === aCopyKey ? "已复制" : "复制回答"}
                              title="复制回答的 Markdown 原文"
                              onClick={() => {
                                void navigator.clipboard
                                  ?.writeText(e.text)
                                  .then(() => {
                                    setCopiedKey(aCopyKey);
                                    window.setTimeout(() => setCopiedKey((k) => (k === aCopyKey ? null : k)), 1200);
                                  })
                                  .catch(() => {});
                              }}
                            >
                              {copiedKey === aCopyKey ? (
                                <Check size={13} strokeWidth={2} aria-hidden="true" />
                              ) : (
                                <Copy size={13} strokeWidth={1.8} aria-hidden="true" />
                              )}
                            </button>
                            {(!workspace || Boolean(draftText.trim())) && (
                              <button
                                type="button"
                                onClick={() => {
                                  if (replyDraftEntryId === e.id) {
                                    setReplyDraftEntryId(null);
                                  } else {
                                    setReplyDraftEntryId(e.id);
                                    setReplyDraftText(e.text);
                                  }
                                }}
                                className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
                                title="把这段商量内容（可先编辑删改）写入本步任务书草稿"
                              >
                                <FileCheck2 size={12} strokeWidth={1.8} aria-hidden="true" />
                                <span>写入任务书草稿</span>
                              </button>
                            )}
                          </div>
                          {replyDraftEntryId === e.id && (
                            <div className="mt-2 rounded-xl border border-hairline bg-inset/40 p-2.5 text-xs">
                              <p className="text-micro font-medium text-l2">
                                编辑后写入「{member.shortName}」任务书草稿（## 商定方案）
                              </p>
                              <textarea
                                aria-label="编辑要写入任务书草稿的内容"
                                value={replyDraftText}
                                onChange={(ev) => setReplyDraftText(ev.target.value)}
                                rows={5}
                                className="mt-1.5 w-full resize-y rounded-lg border border-field bg-canvas px-2.5 py-1.5 font-mono text-micro leading-5 text-l1 outline-none focus:border-cta"
                              />
                              <div className="mt-2 flex items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => setReplyDraftEntryId(null)}
                                  className="inline-flex h-6 items-center rounded-md px-2 text-micro text-l3 hover:bg-hover hover:text-l1"
                                >
                                  取消
                                </button>
                                <button
                                  type="button"
                                  disabled={savingDraft || !replyDraftText.trim()}
                                  onClick={() =>
                                    void handleApplyDraftPlan(null, [], replyDraftText, "商定方案")
                                  }
                                  className={`${compactPrimaryActionClass} !h-6 !px-2.5 !text-micro`}
                                >
                                  {savingDraft ? "写入中…" : "确认写入草稿"}
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ))}

              {/* 连续拉人超过 4 轮提醒转研讨（§20.2） */}
              {advisorStreak >= 4 && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-hairline bg-inset/50 px-3 py-2 text-micro text-l2">
                  <span>已经连续拉其他负责人聊了 {advisorStreak} 轮，需要大家各自深度思考的话可以开一场研讨。</span>
                  <button
                    type="button"
                    onClick={openStepConsult}
                    className={`${secondaryActionClass} !h-6 shrink-0 !px-2 !text-micro`}
                  >
                    开研讨
                  </button>
                </div>
              )}

              {/* 正在流式只读回答：与聊天层同一套 M▁ 状态头 + ChatMarkdown */}
              {asking && (
                <div className="flex flex-col gap-4">
                  {streamingQuestion && (
                    <div className="ccode-chat-user-row flex flex-col items-end">
                      <div className="max-w-[70%] rounded-2xl bg-chat-bubble px-3.5 py-2 ccode-chat-user">
                        <p className="whitespace-pre-wrap break-words text-sm leading-6 text-l1">
                          {streamingQuestion}
                        </p>
                      </div>
                    </div>
                  )}
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center gap-2 text-sm text-l3">
                      <MesaStatusLead
                        text={
                          streamingStep ??
                          (streamingText
                            ? `${streamingActor || member.shortName} 正在写…`
                            : `${streamingActor || member.shortName} 正在只读查看上下文…`)
                        }
                        motion={streamingText ? "write" : streamingStep ? "read" : "thinking"}
                        sweep
                      />
                    </div>
                    {streamingText && (
                      <div className="text-sm text-l1">
                        <ChatMarkdown text={streamingText} cwd={effectiveWorkRoot} />
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* 运行中实时干活流卡：留在私聊原地看工具进展、流式正文、审批按钮或切完整对话 */}
              {isRunning && (
                <OwnerLiveRunCard
                  tabId={liveTabId}
                  memberShortName={member.shortName}
                  memberState={member.state}
                  helpOpen={member.helpOpen}
                  agentId={liveRunInput?.agentId ?? memberWorkResolved.launch?.agentId ?? null}
                  model={liveRunInput?.model ?? memberWorkResolved.launch?.model ?? null}
                  workRoot={effectiveWorkRoot}
                  blocker={liveRunInput?.blocker ?? null}
                  stopping={stoppingRun}
                  onTrustAccept={
                    liveRunInput?.blocker?.kind === "trust" && liveRunInput.tabId
                      ? () =>
                          useAppStore.getState().setTrustAnswerReq({
                            tabId: liveRunInput.tabId,
                            accept: true,
                            token: Date.now(),
                          })
                      : undefined
                  }
                  onOpenHelp={
                    member.helpOpen > 0 ? () => setHelpViewReq(effectiveWorkRoot) : undefined
                  }
                  onOpenFullChat={handleOpenTerminalDirect}
                  onStop={() => void handleStopRunning()}
                  onTurnFinished={() => {
                    setLocalTick((n) => n + 1);
                    onRefreshProject();
                  }}
                />
              )}

              <div ref={streamEndRef} />
              <ChatSelectionBar />
            </>
          )}
          </div>
          </div>
          {(sections.length > 0 || asking) && (
            <div aria-hidden="true" data-tall={!atEnd ? "1" : undefined} className={`ccode-chat-fade pointer-events-none sticky bottom-0 z-10 w-full ${!atEnd ? "-mt-12 h-12" : "-mt-6 h-6"}`} />
          )}
        </div>
        </div>

        {/* 底部输入区：聊天层同款输入卡 + 运行中 3 态切换 + 32px 底栏与对话模型选单（§22.3 #6–#7） */}
        <div className="relative shrink-0 bg-chat-canvas px-4 pt-1.5">
          <div className="ccode-chat-column relative mx-auto w-full">
          {/* @成员补全浮层 */}
          {mentionCandidates.length > 0 && (
            <div
              role="listbox"
              aria-label="选择要拉进来聊的成员"
              className="ccode-float-surface ccode-composer-popover absolute bottom-full left-0 right-0 z-30 mb-1.5 max-h-48 overflow-auto p-1.5 text-xs"
            >
              <p className="px-2 py-1 text-micro text-l4">
                选好回车，他只读答一句；要几份独立意见用右上 ⋯「请几位研讨…」
              </p>
              {mentionCandidates.map((cand) => (
                <div
                  key={cand.id}
                  className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 hover:bg-hover"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setInputText(`@${cand.shortName} `);
                      window.requestAnimationFrame(() => inputRef.current?.focus());
                    }}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    <span className="flex size-5 shrink-0 items-center justify-center rounded-full border border-hairline bg-inset text-micro text-l1">
                      {cand.avatar}
                    </span>
                    <span className="truncate font-medium text-l1">{cand.shortName}</span>
                    <span className="truncate text-micro text-l4">{cand.name}</span>
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* 从研讨页「带回私聊」时的快捷落地条：可直接写入任务书草稿，或在下方微调发给负责人 */}
          {carriedConsultNote && (
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-cta-bd/35 bg-inset/60 px-2.5 py-1.5 text-micro">
              <span className="min-w-0 flex-1 text-l2">
                已带回研讨结论到下方输入框，可直接写入任务书草稿，或修改后发给「{member.shortName}」细化。
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  disabled={savingDraft || !inputText.trim()}
                  onClick={() =>
                    void handleApplyDraftPlan(null, [], inputText.trim(), "方案研讨结论")
                  }
                  className={`${compactPrimaryActionClass} !h-6 !px-2 !text-micro`}
                >
                  直接写入草稿
                </button>
                <button
                  type="button"
                  aria-label="关闭带回提示"
                  onClick={() => setCarriedConsultNote(null)}
                  className="rounded p-0.5 text-l4 hover:bg-hover hover:text-l1"
                >
                  <X size={12} strokeWidth={1.8} aria-hidden="true" />
                </button>
              </div>
            </div>
          )}

          {/* 运行中三态发送条（§22.3 #7，拍板第 42 / 66 条） */}
          {isRunning && (
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
              <div
                role="radiogroup"
                aria-label="运行中发送方式"
                className="inline-flex items-center gap-0.5 rounded-lg bg-inset p-0.5"
              >
                {OWNER_DM_RUNNING_MODES.map((m) => {
                  const selected = runningMode === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      title={m.hint}
                      onClick={() => setRunningMode(m.id)}
                      className={`h-6 rounded-md px-2 text-micro transition-colors ${
                        selected
                          ? "bg-seg-sel font-medium text-l1"
                          : "text-l3 hover:text-l1"
                      }`}
                    >
                      {m.label}
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                onClick={handleOpenTerminalDirect}
                className="text-micro text-l3 hover:text-l1 hover:underline"
              >
                在完整对话页打开
              </button>
            </div>
          )}

          <ComposerAura
            hasPet={pet.hasPet}
            pet={pet.petNode}
            effortTone={pet.effortToneValue}
            above={
              <TeamComposerStashBar
                stashed={stash.stashed}
                hasDraft={Boolean(inputText.trim())}
                onRestore={stash.restoreNow}
                onDiscard={stash.discardStash}
              />
            }
          >
            <div className="ccode-composer-box relative overflow-visible border border-composer-edge bg-composer transition-colors">
              <div className="ccode-composer-row relative px-2 py-1.5">
                <span data-slot="add" className="flex h-[34px] min-w-0 shrink-0 items-center gap-0.5">
                  <TeamComposerPlusMenu
                    cwd={project.path}
                    disabled={asking}
                    hasDraft={Boolean(inputText.trim())}
                    hasStash={Boolean(stash.stashed)}
                    onPickFiles={() => void handlePickComposerFiles()}
                    onScreenCapture={() => void handleComposerCapture()}
                    onInsertProjectFiles={(paths) => appendInlineText(formatProjectFileRefs(project.path, paths))}
                    onInsertPrompt={(body) => {
                      setInputText((cur) => applyPrompt(cur, body, false));
                      window.requestAnimationFrame(() => inputRef.current?.focus());
                    }}
                    onStash={stash.stashNow}
                    onOpenChange={setPlusMenuOpen}
                  />
                  {overview.members.length > 1 && (
                    <button
                      type="button"
                      aria-label="拉其他负责人进来聊"
                      title="输入 @ 拉其他负责人进来只读答一句"
                      disabled={asking}
                      onClick={() => {
                        setInputText((cur) => (cur.startsWith("@") ? cur : `@${cur}`));
                        window.requestAnimationFrame(() => inputRef.current?.focus());
                      }}
                      className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-40"
                    >
                      <AtSign size={15} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                  )}
                </span>
                <div data-slot="text" className="relative min-w-0">
                  <textarea
                    ref={inputRef}
                    rows={1}
                    aria-label={`给 ${member.shortName} 发消息`}
                    value={inputText}
                    disabled={asking}
                    data-fade-top={composerFade.top || undefined}
                    data-fade-bottom={composerFade.bottom || undefined}
                    onCompositionStart={imeRef.current.onCompositionStart}
                    onCompositionEnd={imeRef.current.onCompositionEnd}
                    onChange={(e) => {
                      setInputText(e.target.value);
                      pet.triggerKeyBeat();
                    }}
                    onScroll={(e) => {
                      const el = e.currentTarget;
                      syncComposerFade(el);
                      el.dataset.scrolling = "1";
                      if (composerScrollIdleRef.current) clearTimeout(composerScrollIdleRef.current);
                      composerScrollIdleRef.current = setTimeout(() => {
                        delete el.dataset.scrolling;
                      }, 900);
                    }}
                    onKeyDown={(e) => {
                      if (imeRef.current.blocksKey(e)) return;
                      if (e.key === "Escape" && composerExpanded) {
                        e.preventDefault();
                        setComposerExpanded(false);
                        return;
                      }
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        void handleSend();
                      }
                    }}
                    placeholder={
                      isRunning
                        ? runningMode === "aside"
                          ? `只读问「${member.shortName}」一句（不打断干活）…`
                          : runningMode === "steer"
                            ? `立刻插一句捎给正在干活的「${member.shortName}」…`
                            : `写下下一轮要交给「${member.shortName}」的话…`
                        : `问「${member.shortName}」问题（默认只读，不改文件）· @成员 拉人聊 · /开工`
                    }
                    className={`ccode-composer-text block w-full resize-none bg-transparent px-1.5 pb-[6.5px] pt-[3.5px] text-sm leading-6 text-l1 caret-l1 outline-none placeholder:text-l3 disabled:opacity-60 ${
                      composerExpanded ? "max-h-[min(60vh,40rem)] min-h-[min(40vh,24rem)]" : "max-h-[13.5rem]"
                    } ${composerFade.overflow || composerExpanded ? "pr-8" : ""}`}
                  />
                  {(composerFade.overflow || composerExpanded) && (
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setComposerExpanded((v) => !v);
                        window.requestAnimationFrame(() => inputRef.current?.focus());
                      }}
                      title={composerExpanded ? "收回（Esc）" : "展开输入框，写长文更方便"}
                      aria-label={composerExpanded ? "收回输入框" : "展开输入框"}
                      aria-pressed={composerExpanded}
                      className="absolute right-0 top-0.5 inline-flex size-7 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
                    >
                      {composerExpanded ? (
                        <Minimize2 size={14} strokeWidth={1.8} aria-hidden="true" />
                      ) : (
                        <Maximize2 size={14} strokeWidth={1.8} aria-hidden="true" />
                      )}
                    </button>
                  )}
                </div>
                <div data-slot="send" className="flex h-[34px] shrink-0 items-center gap-1">
                  <TeamComposerTrailingTools
                    dictating={voice.dictating}
                    disabled={asking}
                    onToggleVoice={voice.toggleDictation}
                    hasDraft={Boolean(inputText.trim())}
                    hasStash={Boolean(stash.stashed)}
                    onStash={stash.stashNow}
                  />
                  <button
                    type="button"
                    className="ccode-send-block"
                    data-state={asking ? "stop" : inputText.trim() ? "ready" : "empty"}
                    disabled={!asking && !inputText.trim()}
                    aria-label={
                      asking
                        ? "停止回答"
                        : isRunning
                          ? OWNER_DM_RUNNING_MODES.find((m) => m.id === runningMode)?.label ?? "发送"
                          : "发送"
                    }
                    title={
                      asking
                        ? "停止这次回答（原问题放回输入框）"
                        : isRunning
                          ? `${OWNER_DM_RUNNING_MODES.find((m) => m.id === runningMode)?.label ?? "发送"}（Enter 发送 · Shift+Enter 换行）`
                          : "Enter 发送 · Shift+Enter 换行"
                    }
                    onClick={asking ? () => void handleCancelAsk() : () => void handleSend()}
                  >
                    <ArrowUp size={13} strokeWidth={2.4} aria-hidden="true" className="ccode-send-arrow" />
                    <Square size={8} strokeWidth={0} fill="currentColor" aria-hidden="true" className="ccode-send-stop" />
                  </button>
                </div>
              </div>
            </div>
          </ComposerAura>

          {/* 底部 32px 状态栏（§22.3 #6）：左状态与工作区，右聊天层同款对话模型与思考强度选单 */}
          <div className="flex h-8 min-w-0 items-center justify-between gap-2 px-0.5 text-micro select-none">
            <div className="flex min-w-0 items-center gap-1.5 text-l4">
              <span
                className={`size-1.5 shrink-0 rounded-full ${isRunning ? "bg-cta" : "bg-ok-text/80"}`}
                aria-hidden="true"
              />
              <span className="shrink-0 text-l3">{isRunning ? "干活中" : "默认只读"}</span>
              <span aria-hidden="true">·</span>
              <span className="truncate font-mono">
                {workspace ? workspace.branch : step?.workspaceName ?? member.workspaceName}
              </span>
            </div>
            <ChatSlotModelMenu
              slotKind="owner-discuss"
              binding={effectiveProject.taskBindings?.[discussSlotKey]}
              resolved={
                activeDiscussLaunch
                  ? {
                      agentId: activeDiscussLaunch.agentId,
                      profileId: activeDiscussLaunch.profileId,
                      model: activeDiscussLaunch.model,
                      effort: activeDiscussLaunch.effort ?? null,
                    }
                  : null
              }
              defaultSummary={defaultMemberSummary}
              defaultProfiles={effectiveProject.defaultProfiles}
              disabled={asking || savingDiscussSlot}
              onOpenChange={setModelMenuOpen}
              onSave={saveDiscussModel}
              onAddConnection={() => useAppStore.getState().setPage("profiles")}
              ariaLabel={`切换「${member.shortName}」私聊模型与思考强度`}
            />
          </div>
          </div>
        </div>
      </div>

      {/* 右栏：方案 D 同构工位 + 文件 */}
      {rightOpen && step && (
        <OwnerStationPane
          projectRoot={project.path}
          member={member}
          step={step}
          cfg={cfg}
          workspace={workspace}
          draftRelPath={draftRelPath}
          draftText={draftText}
          profiles={profiles}
          effectiveLaunch={memberWorkResolved.launch}
          effectiveSource={memberWorkResolved.source}
          activeTab={rightTab}
          previewRelPath={previewRelPath}
          previewRoot={previewRootOverride}
          previewVirtual={previewVirtual}
          onSelectTab={setRightTab}
          onCloseFileTab={() => {
            setPreviewRelPath(null);
            setPreviewRootOverride(null);
            setPreviewVirtual(null);
            setRightTab("station");
          }}
          onCollapse={() => setRightOpen(false)}
          onOpenFile={openFileInRight}
          onEditDecisions={() => setShowDecidedCard((v) => !v)}
          onOpenKickoff={() => setKickoffDialogOpen(true)}
          onContinueStep={() => {
            if (workspace) void continueOrFreshRound(false);
            else setKickoffDialogOpen(true);
          }}
          onFreshRound={() => {
            if (workspace) void continueOrFreshRound(true);
            else setKickoffDialogOpen(true);
          }}
          onOpenTerminal={handleOpenTerminalDirect}
          onStopRunning={isRunning ? () => void handleStopRunning() : undefined}
          onOpenReview={() =>
            member.workspaceId && onOpenReviewWorkspace(member.workspaceId)
          }
          onOpenHelp={() => setHelpViewReq(effectiveWorkRoot)}
          onOpenConsult={() =>
            setConsultInitial({ projectRoot: project.path, step: member.name })
          }
          onOpenMembersTab={onOpenMembersTab}
          onLitSourceChange={saveLitSource}
          onRequestChrome={onRequestChrome}
          onClearDm={() => void handleClearDm()}
          onRefresh={() => {
            onRefreshProject();
            setLocalTick((n) => n + 1);
          }}
          inboxItems={inboxItems}
          onRunInboxRound={() => void handleRunInboxRound()}
          runningInbox={runningInbox}
          subscriptionQueries={subscriptionQueries}
          onImportRis={
            member.stepKind === "search" ? () => void importRisFiles() : undefined
          }
          onRework={
            cfg && reworkTargets(cfg.steps, member.stepIndex).length > 0
              ? () => openReworkModal()
              : undefined
          }
          onReworkPrefill={(initial) => openReworkModal(initial)}
          onFollowUpstream={
            workspace && member.stepIndex > 0 ? () => void handleFollowUpstream() : undefined
          }
          followBusy={followBusy}
          onImportComments={
            workspace && ["outline", "draft", "polish", "rebuttal"].includes(member.stepKind)
              ? () => void handleImportWordComments()
              : undefined
          }
          onGoNextStep={
            member.stepIndex + 1 < overview.members.length
              ? () => onSwitchMember(member.stepIndex + 1)
              : undefined
          }
        />
      )}

      {/* 退回上游补文献 / 修改弹层（原生复用 ReworkDialog） */}
      {reworkOpen && step && cfg && (
        <ReworkDialog
          fromStep={step.name}
          targets={reworkTargets(cfg.steps, member.stepIndex).map((st) => st.name)}
          searchTarget={
            reworkTargets(cfg.steps, member.stepIndex).find((st) =>
              stepFillsAnySlot(st.skills, ["lit-search"], skillProvides),
            )?.name
          }
          notesTarget={
            reworkTargets(cfg.steps, member.stepIndex).find((st) =>
              stepFillsAnySlot(st.skills, ["lit-notes"], skillProvides),
            )?.name
          }
          fromInProgress={!member.saved}
          fromPending={!workspace}
          initial={
            reworkInitial ? { ...reworkInitial, clues: "", scale: null } : undefined
          }
          chainOff={cfg.steps
            .filter((st) => chainDefaultOff(stepKind(st, skillProvides)))
            .map((st) => st.name)}
          chainOptions={Object.fromEntries(
            reworkTargets(cfg.steps, member.stepIndex).map((st) => {
              const from = cfg.steps.indexOf(st);
              return [
                st.name,
                cfg.steps
                  .filter((_x, idx) => {
                    if (idx <= from) return false;
                    const m = overview.members[idx];
                    return Boolean(m?.saved || (idx === member.stepIndex && workspace));
                  })
                  .map((x) => x.name),
              ];
            }),
          )}
          busy={reworkBusy}
          error={reworkError}
          onCancel={() => setReworkOpen(false)}
          onSend={(fields) => void handleSendRework(fields)}
        />
      )}

      {/* 复用现有开工确认弹层 */}
      {kickoffDialogOpen && step && cfg && (
        <KickoffConfirmDialog
          projectPath={project.path}
          step={step}
          cfg={cfg}
          taskBindings={effectiveProject.taskBindings}
          defaultPresets={effectiveProject.defaultPresets}
          preferredAgent={projectPrefs.preferredAgent}
          preferredProfile={projectPrefs.preferredProfile}
          preferredModel={projectPrefs.preferredModel}
          originCardId={null}
          busy={starting}
          onCancel={() => setKickoffDialogOpen(false)}
          onConfirm={(taskMd, launch, ack, intake, fanOut) =>
            void handleKickoffConfirm(taskMd, launch, ack, intake, fanOut)
          }
          onCfgChange={(nextCfg) => setCfg(nextCfg)}
          unsavedUpstream={unsavedUpstreamSteps(cfg.steps, member.stepIndex, (idx) => {
            const m = overview.members[idx];
            if (!m) return null;
            const ws =
              workspaces.find((w) => w.id === m.workspaceId) ??
              workspaces.find((w) => w.name === m.workspaceName && w.status !== "archived");
            const key =
              m.state === "conflict"
                ? "blocked"
                : m.state === "review"
                  ? "review"
                  : m.state === "working" || m.state === "confirm" || m.state === "open"
                    ? "active"
                    : m.state;
            return { key, worktreePath: ws?.worktreePath ?? null };
          })}
          onOpenUpstreamReview={(upstream) => {
            setKickoffDialogOpen(false);
            useAppStore.getState().setWorkspaceReviewRequest({
              worktreePath: upstream.worktreePath,
              runId: runIdForPath(terminalRunInputs, upstream.worktreePath, IS_WINDOWS),
              action: upstream.status === "blocked" ? "resolve-conflict" : undefined,
              requestId: crypto.randomUUID(),
            });
          }}
        />
      )}

      {/* 复用现有发起研讨弹层（⋯「请几位研讨…」与连续拉人提示共用） */}
      {consultInitial && (
        <ConsultStartDialog
          open={Boolean(consultInitial)}
          onClose={() => setConsultInitial(null)}
          projects={[{ path: project.path, name: project.name }]}
          initial={consultInitial}
          onCreated={(root, id, count) => {
            setConsultInitial(null);
            toast(`已发起 ${count} 位成员研讨`, "success");
            const s = useAppStore.getState();
            s.showConsult(root, id);
          }}
        />
      )}
    </div>
  );
}
