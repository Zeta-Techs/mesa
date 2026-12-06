import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Archive, MessageSquare, PanelRightOpen, PlayCircle } from "lucide-react";
import { useAppStore } from "../store";
import { IS_WINDOWS } from "../hotkeys";
import { pathKey, samePath } from "../path-utils";
import { toast } from "../toast";
import { runAssistantAction } from "../assistant-actions";
import { dispatchWorkOrder } from "../assistant-dispatch";
import { launchSpecialistTask, stopSpecialistTask } from "../specialist-run";
import { closeoutScanEntries } from "../closeout-pack";
import {
  groupStepperCircleClass,
  overlayLiveGroupOverview,
  type GroupMemberDto,
  type GroupOverviewDto,
  type GroupTodoItemDto,
} from "../project-group";
import type { ProjectConfigDto, ProjectConfigReadDto, ProjectDto, WorkspaceDto } from "../types";
import { useEmbeddedAssistantSlot, useTodayProjectUsage } from "./use-project-page-hooks";
import { StepperCell, StepperChain, StepperEndDiamond } from "./ProjectGroup";
import ProjectAssistantPanel, {
  type AssistantAsk,
  type EmbeddedOwnerTarget,
} from "./ProjectAssistantPanel";
import CloseoutPack from "./CloseoutPack";
import GroupThreadPage from "./GroupThreadPage";
import GroupOverviewPane, { type GroupRightTab } from "./GroupOverviewPane";
import GroupWelcomeCard from "./GroupWelcomeCard";
import OwnerDmView from "./OwnerDmView";
import { askOwnersInGroup } from "../group-ask-run";
import type { AssistantTurn } from "../project-assistant-run";
import {
  compactPrimaryActionClass,
  ghostActionClass,
  iconActionClass,
  NoticeBar,
  secondaryActionClass,
} from "./PageFrame";

/** 按项目路径缓存项目群概览，并在短窗内合并重复请求，彻底消除跨项目群切换时的跳变与双发卡顿 */
const groupOverviewCache = new Map<string, GroupOverviewDto>();
const groupOverviewFetchedAt = new Map<string, number>();
const groupOverviewInflight = new Map<string, Promise<GroupOverviewDto>>();
const OVERVIEW_CACHE_CAP = 24;
const OVERVIEW_DEDUPE_MS = 350;

function storeCachedOverview(key: string, data: GroupOverviewDto) {
  groupOverviewCache.set(key, data);
  groupOverviewFetchedAt.set(key, Date.now());
  if (groupOverviewCache.size > OVERVIEW_CACHE_CAP) {
    const oldest = groupOverviewCache.keys().next().value;
    if (oldest !== undefined) {
      groupOverviewCache.delete(oldest);
      groupOverviewFetchedAt.delete(oldest);
    }
  }
}

function fetchGroupOverview(projectPath: string, force: boolean): Promise<GroupOverviewDto> {
  const key = pathKey(projectPath, IS_WINDOWS);
  const existing = groupOverviewInflight.get(key);
  if (existing) return existing;
  const cached = groupOverviewCache.get(key);
  const fetchedAt = groupOverviewFetchedAt.get(key) ?? 0;
  if (!force && cached && Date.now() - fetchedAt < OVERVIEW_DEDUPE_MS) {
    return Promise.resolve(cached);
  }
  const req = invoke<GroupOverviewDto>("project_group_overview", {
    projectRoot: projectPath,
  })
    .then((data) => {
      storeCachedOverview(key, data);
      return data;
    })
    .finally(() => {
      if (groupOverviewInflight.get(key) === req) groupOverviewInflight.delete(key);
    });
  groupOverviewInflight.set(key, req);
  return req;
}

/**
 * 项目群主视图（P0，docs/design-expert-roster.md §22.1 + 拍板第 67–70 条）：
 * - 顶部：22px 无字纯色圆 / 亮灰已完成空心环 + 6px 实心块链 + 末端 9px 菱形花名册（点圆圈暂切对应步骤）；
 * - 中间：嵌入式 `ProjectAssistantPanel`（保留全部流式、MCP 卡片、搜索、清空保护派活线索）+ 新项目开场卡 + 方案 A 线程卡；
 * - 右栏：方案 D 同构 `GroupOverviewPane`（概况 + 文件同栏切换，不外叠第四栏）；
 * - 点击线程卡进入主区 `GroupThreadPage`。
 */
export default function ProjectGroupView({
  project,
  workspaces,
  refreshToken,
  onJumpToStep,
  onOpenReviewWorkspace,
  onOpenMembersTab,
  onRequestChrome,
  onRefreshProject,
  onProjectChanged,
}: {
  project: ProjectDto;
  workspaces: WorkspaceDto[];
  refreshToken: number;
  onJumpToStep?: (stepIndex: number) => void;
  onOpenReviewWorkspace: (workspaceId: string) => void;
  onOpenMembersTab?: () => void;
  onRequestChrome?: (action: "settings" | "editor" | "history") => void;
  onRefreshProject: () => void;
  onProjectChanged?: (next: ProjectDto) => void;
}) {
  const terminalRunInputs = useAppStore((s) => s.terminalRunInputs);
  const helpRefreshTick = useAppStore((s) => s.helpRefreshTick);
  const setPage = useAppStore((s) => s.setPage);
  const focusTab = useAppStore((s) => s.focusTab);
  const openConsult = useAppStore((s) => s.openConsult);
  const showConsult = useAppStore((s) => s.showConsult);
  const setHelpViewReq = useAppStore((s) => s.setHelpViewReq);
  const ownerDmReq = useAppStore((s) => s.ownerDmReq);
  const setOwnerDmReq = useAppStore((s) => s.setOwnerDmReq);
  const setActiveOwnerDm = useAppStore((s) => s.setActiveOwnerDm);
  const profiles = useAppStore((s) => s.profiles);

  const projectKey = pathKey(project.path, IS_WINDOWS);
  const [rawOverview, setRawOverview] = useState<GroupOverviewDto | null>(
    () => groupOverviewCache.get(projectKey) ?? null,
  );
  const [loading, setLoading] = useState(() => !groupOverviewCache.has(projectKey));
  const [error, setError] = useState<string | null>(null);
  const [localTick, setLocalTick] = useState(0);
  // 群对话的顶栏工具挂到步进器右侧这一格（撤掉「项目群对话」标题条）
  const [chatToolsHost, setChatToolsHost] = useState<HTMLDivElement | null>(null);
  const [openThreadId, setOpenThreadId] = useState<string | null>(null);
  const [openOwnerStepIndex, setOpenOwnerStepIndex] = useState<number | null>(null);
  const [rightOpen, setRightOpen] = useState(true);
  const [rightTab, setRightTab] = useState<GroupRightTab>("overview");
  const [previewRelPath, setPreviewRelPath] = useState<string | null>(null);
  const [legacyNoticeHidden, setLegacyNoticeHidden] = useState(false);
  const [assistantAsk, setAssistantAsk] = useState<AssistantAsk | null>(null);
  const [delegBusy, setDelegBusy] = useState(false);
  const [peerMailOpen, setPeerMailOpen] = useState(false);
  const [groupCfg, setGroupCfg] = useState<ProjectConfigDto | null>(null);
  const [archivingSaved, setArchivingSaved] = useState(false);
  const [archiveNotice, setArchiveNotice] = useState<{ tone: "ok" | "warn" | "err"; text: string } | null>(null);

  const openOwnerDm = useCallback(
    (stepIndex: number) => {
      setOpenThreadId(null);
      setOpenOwnerStepIndex(stepIndex);
      onJumpToStep?.(stepIndex);
    },
    [onJumpToStep],
  );

  // 别处叫出项目助手（⌘J、带着问题的「问项目助手」）：回到群对话，问题交给群里这一份（不开浮层，store.openAssistant 改道）
  useEmbeddedAssistantSlot(project.path, (ask) => {
    setOpenThreadId(null);
    setOpenOwnerStepIndex(null);
    if (ask) setAssistantAsk(ask);
  });

  useEffect(() => {
    if (!ownerDmReq) return;
    if (!samePath(ownerDmReq.projectRoot, project.path, IS_WINDOWS)) return;
    setOpenThreadId(null);
    setOpenOwnerStepIndex(ownerDmReq.stepIndex);
    setOwnerDmReq(null);
  }, [ownerDmReq, project.path, setOwnerDmReq]);

  useEffect(() => {
    if (openOwnerStepIndex != null) {
      setActiveOwnerDm({ projectRoot: project.path, stepIndex: openOwnerStepIndex });
    } else {
      const cur = useAppStore.getState().activeOwnerDm;
      if (cur && samePath(cur.projectRoot, project.path, IS_WINDOWS)) {
        setActiveOwnerDm(null);
      }
    }
    return () => {
      const cur = useAppStore.getState().activeOwnerDm;
      if (cur && samePath(cur.projectRoot, project.path, IS_WINDOWS)) {
        setActiveOwnerDm(null);
      }
    };
  }, [openOwnerStepIndex, project.path, setActiveOwnerDm]);

  const lastForceSigRef = useRef(`${helpRefreshTick}:${localTick}`);
  const lastPathRef = useRef(project.path);

  useEffect(() => {
    const pathChanged = !samePath(lastPathRef.current, project.path, IS_WINDOWS);
    if (pathChanged) {
      lastPathRef.current = project.path;
      setOpenThreadId(null);
      setOpenOwnerStepIndex(null);
      setPreviewRelPath(null);
      setRightTab("overview");
      setLegacyNoticeHidden(false);
      setError(null);
      const cached = groupOverviewCache.get(projectKey) ?? null;
      setRawOverview(cached);
      setLoading(!cached);
    }
    const forceSig = `${helpRefreshTick}:${localTick}`;
    const force = forceSig !== lastForceSigRef.current;
    lastForceSigRef.current = forceSig;

    let stale = false;
    void fetchGroupOverview(project.path, force)
      .then((data) => {
        if (stale) return;
        setRawOverview((prev) =>
          prev &&
          samePath(prev.projectRoot, data.projectRoot, IS_WINDOWS) &&
          JSON.stringify(prev) === JSON.stringify(data)
            ? prev
            : data,
        );
        setError(null);
      })
      .catch((reason) => {
        if (!stale) setError(String(reason));
      })
      .finally(() => {
        if (!stale) setLoading(false);
      });
    return () => {
      stale = true;
    };
  }, [project.path, projectKey, refreshToken, helpRefreshTick, localTick]);

  // 绝不把上一个项目的概览画在当前项目上：路径对不上时立即回落当前项目的缓存（或首次冷骨架）
  const activeRawOverview =
    rawOverview && samePath(rawOverview.projectRoot, project.path, IS_WINDOWS)
      ? rawOverview
      : (groupOverviewCache.get(projectKey) ?? null);

  // 概况末尾「今天 N 段对话 · 约 $X」（附录 C.7）：沿用用量页的统计，进群、群里有动作、在做的数变了时重读，另每 2 分钟一次
  const activeCount = activeRawOverview?.activeCount ?? 0;
  const todayUsage = useTodayProjectUsage(project.path, `${localTick}:${activeCount}`);

  const overview = useMemo(
    () =>
      activeRawOverview
        ? overlayLiveGroupOverview(activeRawOverview, terminalRunInputs, IS_WINDOWS)
        : null,
    [activeRawOverview, terminalRunInputs],
  );

  // P5：登记了还没开工的单路活（助手 run_own 或别处派的）在这里认领开工；后端持锁认领，多窗口只开一份
  const launchingRef = useRef(new Set<string>());
  useEffect(() => {
    const waiting = (activeRawOverview?.specialistTasks ?? []).filter(
      (t) => t.status === "active" && !t.goalTaskId && !t.launchError,
    );
    for (const task of waiting) {
      if (launchingRef.current.has(task.id)) continue;
      launchingRef.current.add(task.id);
      void launchSpecialistTask({ task, projectPath: project.path, project })
        .then((note) => {
          if (note) toast(`「${task.ownerName}」开工：${note}`, "success");
        })
        .catch((reason) => toast(`「${task.ownerName}」没开起来：${String(reason)}`, "error"))
        .finally(() => {
          launchingRef.current.delete(task.id);
          setLocalTick((n) => n + 1);
        });
    }
  }, [activeRawOverview, project]);

  // 已有至少 1 步保存时按需读取项目档案卡，驱动右栏「完结文件与收尾」与一键收起已保存步骤工作副本
  const hasSavedStep = Boolean(activeRawOverview?.members.some((m) => m.saved));
  useEffect(() => {
    if (!hasSavedStep) {
      setGroupCfg(null);
      return;
    }
    let stale = false;
    invoke<ProjectConfigReadDto>("read_project_config", { path: project.path })
      .then((read) => {
        if (!stale) setGroupCfg(read.config);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [hasSavedStep, project.path, refreshToken, localTick]);

  const stepItems = useMemo(
    () => (overview ? overview.members.map((m) => ({ name: m.name })) : []),
    [overview],
  );

  const savedActiveStepWorkspaces = useMemo(() => {
    if (!groupCfg) return [];
    return groupCfg.steps.flatMap((st) => {
      if (!st.workspaceName) return [];
      const ws = workspaces.find(
        (w) => w.name === st.workspaceName && w.status === "active" && Boolean(w.mergedAt),
      );
      return ws ? [{ ws, label: st.name }] : [];
    });
  }, [groupCfg, workspaces]);

  async function handleArchiveSavedWorkspaces(items: { ws: WorkspaceDto; label: string }[]) {
    if (archivingSaved || items.length === 0) return;
    setArchivingSaved(true);
    setArchiveNotice(null);
    let ok = 0;
    const failed: string[] = [];
    try {
      for (const item of items) {
        try {
          await invoke("archive_workspace", { id: item.ws.id, force: false });
          ok += 1;
        } catch (reason) {
          failed.push(`${item.label}：${String(reason)}`);
        }
      }
      if (ok > 0) {
        onRefreshProject();
        setLocalTick((n) => n + 1);
      }
      if (failed.length === 0) {
        setArchiveNotice({
          tone: "ok",
          text: `已收起 ${ok} 个已保存步骤的临时副本，成稿与记录完整保留，需要返工随时可恢复。`,
        });
      } else {
        setArchiveNotice({
          tone: ok > 0 ? "warn" : "err",
          text: `${ok > 0 ? `已收起 ${ok} 个；` : ""}有 ${failed.length} 个未收起（${failed.join("；")}）`,
        });
      }
    } finally {
      setArchivingSaved(false);
    }
  }

  function handleOpenReviewById(workspaceId: string) {
    const ws = workspaces.find((w) => w.id === workspaceId);
    if (ws) {
      onOpenReviewWorkspace(ws.id);
      return;
    }
    const member = overview?.members.find((m) => m.workspaceId === workspaceId);
    if (member?.worktreePath) {
      useAppStore.getState().setWorkspaceReviewRequest({
        worktreePath: member.worktreePath,
        runId: null,
        requestId: crypto.randomUUID(),
      });
      setPage("terminal");
      return;
    }
    toast("找不到该步骤的工作区，请点对应负责人进入工位查看", "info");
  }

  function handleTodoAction(todo: GroupTodoItemDto) {
    if (todo.kind === "confirm" && todo.tabId) {
      focusTab(todo.tabId);
      setPage("terminal");
      return;
    }
    if ((todo.kind === "review" || todo.kind === "conflict") && todo.workspaceId) {
      handleOpenReviewById(todo.workspaceId);
      return;
    }
    if (todo.kind === "help") {
      const member = overview?.members.find((m) => m.stepN === todo.stepN);
      setHelpViewReq(member?.worktreePath ?? project.path);
      return;
    }
    if (todo.kind === "approval") {
      setRightTab("overview");
      setRightOpen(true);
      return;
    }
    if (todo.kind === "resume" && todo.threadId) {
      setOpenThreadId(todo.threadId);
      return;
    }
    if (todo.stepN != null && todo.stepN > 0) {
      openOwnerDm(todo.stepN - 1);
    }
  }

  function handleOpenMemberTerminal(member: GroupMemberDto) {
    if (member.liveTabId) {
      focusTab(member.liveTabId);
      setPage("terminal");
      return;
    }
    openOwnerDm(member.stepIndex);
  }

  async function handleDismissWelcome() {
    try {
      await invoke("project_group_dismiss_welcome", { projectRoot: project.path });
      setLocalTick((n) => n + 1);
    } catch (reason) {
      toast(String(reason), "error");
    }
  }

  async function handleDismissResumes() {
    if (!overview || overview.pendingResumes.length === 0) return;
    try {
      await invoke("project_group_dismiss_resumes", {
        projectRoot: project.path,
        keys: overview.pendingResumes.map((r) => r.key),
      });
      setLocalTick((n) => n + 1);
    } catch (reason) {
      toast(String(reason), "error");
    }
  }

  async function handleToggleDelegationPaused() {
    if (!overview || delegBusy) return;
    setDelegBusy(true);
    try {
      await invoke("delegation_toggle_paused", {
        projectRoot: project.path,
        paused: !overview.delegationPaused,
      });
      setLocalTick((n) => n + 1);
      toast(
        overview.delegationPaused ? "已恢复按授权清单自动处理" : "已暂停本项目自动流转",
        "info",
      );
    } catch (reason) {
      toast(`切换暂停自动失败：${String(reason)}`, "error");
    } finally {
      setDelegBusy(false);
    }
  }

  async function handleActivateLegacyDelegation() {
    if (delegBusy) return;
    setDelegBusy(true);
    try {
      await invoke("delegation_activate_recommended", { projectRoot: project.path });
      setLegacyNoticeHidden(true);
      setLocalTick((n) => n + 1);
      toast("已按推荐开启负责人授权清单", "success");
    } catch (reason) {
      toast(`开启授权清单失败：${String(reason)}`, "error");
    } finally {
      setDelegBusy(false);
    }
  }

  async function handleResolvePendingOrder(orderId: string, approve: boolean) {
    if (delegBusy) return;
    setDelegBusy(true);
    try {
      await invoke("delegation_resolve_pending", {
        projectRoot: project.path,
        orderId,
        approve,
      });
      setLocalTick((n) => n + 1);
      onRefreshProject();
      toast(approve ? "已批准发出并写入对方待办箱" : "已取消这条补料单", "success");
    } catch (reason) {
      toast(`处理待批单失败：${String(reason)}`, "error");
    } finally {
      setDelegBusy(false);
    }
  }

  async function handleResolvePromotion(orderKind: string, accept: boolean) {
    if (delegBusy) return;
    setDelegBusy(true);
    try {
      await invoke("delegation_resolve_promotion", {
        projectRoot: project.path,
        orderKind,
        accept,
      });
      setLocalTick((n) => n + 1);
      toast(accept ? "已加入授权清单，以后这类改由他自己办" : "已记下，以后不再提醒这类", "info");
    } catch (reason) {
      toast(`更新授权建议失败：${String(reason)}`, "error");
    } finally {
      setDelegBusy(false);
    }
  }

  if (loading && !overview) {
    // 首次冷加载保持与正式三栏同几何（顶栏步进器位 + 中列聊天画布 + 右栏概况位），数据到达时原位填实不跳框
    return (
      <div
        className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-hairline bg-canvas"
        data-project-group-view
        aria-busy="true"
      >
        <div className="flex h-[54px] shrink-0 items-center justify-between gap-3 border-b border-hairline bg-inset/25 px-3.5 py-2">
          <div className="flex min-w-0 flex-1 items-center gap-6">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="flex flex-1 flex-col items-center gap-1.5">
                <span className="size-[22px] animate-pulse rounded-full bg-hover" />
                <span className="h-2.5 w-12 animate-pulse rounded bg-hover" />
              </div>
            ))}
          </div>
          <div className="flex shrink-0 items-center gap-1.5 border-l border-hairline pl-3">
            <span className="h-6 w-20 animate-pulse rounded-md bg-hover" />
          </div>
        </div>
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-chat-canvas" />
          {rightOpen && (
            <div className="flex h-full w-[268px] shrink-0 flex-col border-l border-hairline bg-canvas xl:w-[310px]">
              <div className="flex h-9 shrink-0 items-center border-b border-hairline px-2">
                <span className="h-6 w-16 animate-pulse rounded-md bg-hover" />
              </div>
              <div className="space-y-2.5 p-3">
                <div className="h-12 w-full animate-pulse rounded-lg bg-hover/70" />
                <div className="h-12 w-full animate-pulse rounded-lg bg-hover/50" />
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (error || !overview) {
    return (
      <div className="p-4">
        <NoticeBar tone="err">
          项目群加载失败：{error ?? "未知错误"}
          <button
            type="button"
            className="ml-2 underline"
            onClick={() => setLocalTick((n) => n + 1)}
          >
            重试
          </button>
        </NoticeBar>
      </div>
    );
  }

  // 主区打开负责人私聊 + 方案 D 工位右栏（P1a）
  if (openOwnerStepIndex !== null && overview.members[openOwnerStepIndex]) {
    return (
      <OwnerDmView
        project={project}
        overview={overview}
        stepIndex={openOwnerStepIndex}
        workspaces={workspaces}
        refreshToken={refreshToken + localTick}
        onBackToGroup={() => setOpenOwnerStepIndex(null)}
        onSwitchMember={(nextIdx) => setOpenOwnerStepIndex(nextIdx)}
        onOpenReviewWorkspace={handleOpenReviewById}
        onOpenMembersTab={() => {
          setOpenOwnerStepIndex(null);
          onOpenMembersTab?.();
        }}
        onRequestChrome={onRequestChrome}
        onRefreshProject={() => {
          setLocalTick((n) => n + 1);
          onRefreshProject();
        }}
        onProjectChanged={onProjectChanged}
      />
    );
  }

  // 主区打开线程详情页
  if (openThreadId) {
    return (
      <GroupThreadPage
        projectRoot={project.path}
        threadId={openThreadId}
        refreshToken={refreshToken + localTick}
        onBack={() => setOpenThreadId(null)}
        onOpenReview={handleOpenReviewById}
        onOpenStep={(stepN) => openOwnerDm(Math.max(0, stepN - 1))}
        onAskAssistant={(question, focusTitle, focusDetail) => {
          setOpenThreadId(null);
          setAssistantAsk({
            question,
            focus: { title: focusTitle, detail: focusDetail },
            nonce: Date.now(),
          });
        }}
        onClosed={() => {
          setOpenThreadId(null);
          setLocalTick((n) => n + 1);
        }}
      />
    );
  }

  const stepperStates = overview.members.map((m) => groupStepperCircleClass(m));
  const dones = stepperStates.map((s) => s.done);
  const allDone = dones.length > 0 && dones.every(Boolean);

  const embeddedOwners: EmbeddedOwnerTarget[] = overview.members.map((m) => ({
    stepIndex: m.stepIndex,
    shortName: m.shortName,
    avatar: m.avatar,
    inboxPendingCount: m.inboxPendingCount,
  }));

  /** 群里 @ 了负责人的默认发法「问他们」：各位只读答一句，答上来的记进群；没答上的逐位提示 */
  async function handleAskOwnersFromComposer(
    stepIndexes: number[],
    question: string,
    recent: AssistantTurn[],
  ): Promise<AssistantTurn[]> {
    if (!overview) return [];
    const { turns, failures } = await askOwnersInGroup({
      project,
      members: overview.members,
      stepIndexes,
      question,
      recentTurns: recent,
      profiles,
    });
    for (const f of failures) toast(`「${f.shortName}」没答上：${f.reason}`, "error");
    if (turns.length > 0) setLocalTick((n) => n + 1);
    return turns;
  }

  async function handleAssignOwnerFromComposer(stepIndex: number, text: string): Promise<boolean> {
    const target = overview?.members.find((m) => m.stepIndex === stepIndex);
    const trimmed = text.trim();
    if (!target || !trimmed) return false;
    try {
      await invoke("owner_inbox_add", {
        projectRoot: project.path,
        input: {
          stepKey: target.workspaceName || target.name,
          stepName: target.name,
          source: "you",
          kind: "instruction",
          summary: trimmed,
        },
      });
      // 在群聊流里留一条轻量可回溯的接单回执，点成员名即可直达其私聊立即处理
      await invoke("assistant_log_append_member", {
        projectRoot: project.path,
        question: `@${target.shortName} ${trimmed}`,
        answer: `已收入「${target.shortName}」待办箱，将在下一次开工或处理待办时执行。点击上方成员名可进入私聊立即处理。`,
        member: {
          stepIndex: target.stepIndex,
          name: target.name,
          shortName: target.shortName,
          modelLabel: "待办箱",
          how: "inbox_assign",
          askId: `inbox-${Date.now().toString(36)}-${target.stepIndex}`,
        },
        costUsd: null,
      }).catch(() => {});
      useAppStore.getState().bumpAssistantEchoTick();
      setLocalTick((n) => n + 1);
      onRefreshProject();
      return true;
    } catch (reason) {
      toast(`写入待办失败：${String(reason)}`, "error");
      return false;
    }
  }

  // 仅全新无进展项目才显示极简开场卡；有任意保存步或历史线程的成熟项目不再糊新手教程
  const showWelcomeCard =
    !overview.welcomeDismissed &&
    !overview.isLegacyProject &&
    overview.members.every((m) => !m.saved) &&
    overview.activeThreads.length === 0 &&
    overview.archivedThreads.length === 0;
  const activeSpecialistTasks = (overview.specialistTasks ?? []).filter(
    (t) => t.status === "active",
  );
  const totalPendingInbox = overview.members.reduce(
    (sum, m) => sum + (m.inboxPendingCount ?? 0),
    0,
  );
  const inProgressBadgeCount =
    overview.activeThreads.length + activeSpecialistTasks.length + totalPendingInbox;

  // 中间聊天区保持纯粹：所有在办状态、待批单、流程外的活与定时动态统一收归右侧「概况」仪表板；
  // 聊天顶部只保留新项目开场卡、老项目一次提示、3 次放开授权建议与负责人间问事一行摘要
  const hasStreamTop =
    (overview.isLegacyProject && !legacyNoticeHidden) ||
    (overview.delegationPromotions?.length ?? 0) > 0 ||
    (overview.peerMailSummaries?.length ?? 0) > 0 ||
    showWelcomeCard;

  const streamTop = hasStreamTop ? (
    <div className="space-y-2.5">
      {/* 老项目一次性激活推荐授权清单卡（§18.2，P2） */}
      {overview.isLegacyProject && !legacyNoticeHidden && (
        <section
          aria-label="老项目开启推荐授权清单"
          className="ccode-well rounded-lg border border-hairline px-3 py-2.5 text-xs"
        >
          <p className="font-medium text-l1">这是已有项目，目前全部改动仍由你手动确认</p>
          <p className="mt-1 text-micro leading-4 text-l3">
            点「按推荐开启」可让负责人自己办补检、补读、保存后下游跟进、交前自查等低风险小事；改大纲/初稿/实验仍由你拍板，随时可在成员页调整或暂停自动。
          </p>
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              disabled={delegBusy}
              onClick={() => void handleActivateLegacyDelegation()}
              className={`${compactPrimaryActionClass} !h-7 !px-2.5 !text-micro`}
            >
              按推荐开启
            </button>
            <button
              type="button"
              onClick={() => setLegacyNoticeHidden(true)}
              className={`${ghostActionClass} !h-7 !px-2 !text-micro`}
            >
              以后再说
            </button>
          </div>
        </section>
      )}

      {/* 连续 3 次原样批准后建议放开授权卡（拍板第 64 条，P2） */}
      {(overview.delegationPromotions?.length ?? 0) > 0 && (
        <section aria-label="授权清单放开建议" className="space-y-2">
          {overview.delegationPromotions!.map((promo) => (
            <div
              key={promo.orderKind}
              className="ccode-well rounded-xl border border-hairline px-3.5 py-2.5 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="min-w-0 flex-1 text-l1">
                  你连续 3 次原样批准了「<span className="font-medium">{promo.label}</span>」，以后这类要改由他自己办吗？
                </p>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    disabled={delegBusy}
                    onClick={() => void handleResolvePromotion(promo.orderKind, true)}
                    className={secondaryActionClass}
                  >
                    改由他自己办
                  </button>
                  <button
                    type="button"
                    disabled={delegBusy}
                    onClick={() => void handleResolvePromotion(promo.orderKind, false)}
                    className={ghostActionClass}
                  >
                    不用
                  </button>
                </div>
              </div>
            </div>
          ))}
        </section>
      )}

      {/* §8.1 负责人间问事折叠行（达 4 条上限时提供「接着送」放行按钮） */}
      {(overview.peerMailSummaries?.length ?? 0) > 0 && (
        <section aria-label="负责人间问事摘要" className="text-micro text-l3">
          <button
            type="button"
            aria-expanded={peerMailOpen}
            onClick={() => setPeerMailOpen((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 transition-colors hover:bg-hover hover:text-l1"
          >
            <MessageSquare size={12} strokeWidth={1.8} aria-hidden="true" />
            <span>
              负责人间问事 ·{" "}
              {overview.peerMailSummaries!
                .slice(0, 2)
                .map((m) => `${m.fromLabel}问了${m.toLabel} ${m.count} 句`)
                .join("，")}
              {overview.peerMailSummaries!.length > 2
                ? ` 等 ${overview.peerMailSummaries!.length} 组`
                : ""}
            </span>
          </button>
          {peerMailOpen && (
            <ul className="mt-1 space-y-1 rounded-lg border border-hairline px-3 py-2 text-micro">
              {overview.peerMailSummaries!.map((m) => (
                <li key={m.pairKey} className="flex items-start justify-between gap-2">
                  <span className="min-w-0 flex-1 text-l2">
                    <span className="font-medium text-l1">
                      {m.fromLabel} ↔ {m.toLabel}（{m.count} 句）
                    </span>
                    ：{m.preview}
                  </span>
                  {m.held && (
                    <span className="flex shrink-0 items-center gap-1.5">
                      <span className="rounded bg-warn-bg px-1.5 py-0.5 text-warn-text">
                        已达 4 条上限
                      </span>
                      {m.fromRun && m.toRun && (
                        <button
                          type="button"
                          onClick={() => {
                            void invoke("mail_release", { a: m.fromRun, b: m.toRun })
                              .then(() => {
                                toast("已放行，这对负责人可继续互相沟通", "success");
                                setLocalTick((n) => n + 1);
                              })
                              .catch((r) => toast(`放行失败：${String(r)}`, "error"));
                          }}
                          className={`${secondaryActionClass} !h-5 !px-1.5 !text-micro`}
                        >
                          接着送
                        </button>
                      )}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {/* 新项目开场卡（仅全新无进展项目） */}
      {showWelcomeCard && (
        <GroupWelcomeCard
          overview={overview}
          onDismiss={() => void handleDismissWelcome()}
          onSettingsUpdated={() => {
            setLocalTick((n) => n + 1);
            onRefreshProject();
          }}
        />
      )}
    </div>
  ) : undefined;

  const closeoutSection =
    groupCfg && hasSavedStep ? (
      <div className="border-t border-hairline pt-2.5">
        <CloseoutPack
          projectRoot={project.path}
          worktrees={workspaces
            .filter((w) => w.status === "active")
            .map((w) => w.worktreePath)}
          entries={closeoutScanEntries(groupCfg.steps)}
          headerNotice={archiveNotice}
          onDismissHeaderNotice={() => setArchiveNotice(null)}
          headerActions={
            savedActiveStepWorkspaces.length > 0 ? (
              <button
                type="button"
                disabled={archivingSaved}
                onClick={() => void handleArchiveSavedWorkspaces(savedActiveStepWorkspaces)}
                title="收起已保存步骤的临时工作副本以释放磁盘空间；项目成稿、文献、笔记与记录完整保留，需要返工随时可恢复"
                className="inline-flex h-6 items-center gap-1 rounded-md border border-hairline px-2 text-micro text-l3 transition-colors hover:border-field hover:bg-hover hover:text-l1 disabled:opacity-50"
              >
                <Archive size={11} strokeWidth={1.8} aria-hidden="true" />
                <span>
                  {archivingSaved
                    ? "收起中…"
                    : `收起临时副本（${savedActiveStepWorkspaces.length}）`}
                </span>
              </button>
            ) : undefined
          }
        />
      </div>
    ) : null;

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-hairline bg-canvas"
      data-project-group-view
    >
      {/* 顶部一体化紧凑花名册：22px 无字步进器（拍板第 68–69 条），直接并入主框顶部不再套两层卡片 */}
      <div className="flex shrink-0 items-center gap-3 border-b border-hairline bg-inset/25 px-3.5 py-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center">
            <StepperChain dones={dones}>
              <ol
                aria-label="项目步骤负责人进度"
                className="relative grid w-full items-center"
                style={{
                  gridTemplateColumns: `repeat(${Math.max(overview.members.length, 1)}, minmax(0, 1fr))`,
                  columnGap: "6px",
                }}
              >
                {overview.members.map((member, idx) => {
                  const st = stepperStates[idx];
                    const tipLines = [
                      `第 ${member.stepN} 步 · ${member.name}`,
                      st.statusLine ? `状态：${st.statusLine}` : "状态：待开始",
                      member.connectionLabel ? `连接：${member.connectionLabel}` : null,
                      "点击进入负责人私聊与工位",
                    ]
                      .filter(Boolean)
                      .join("\n");
                    return (
                      <StepperCell
                        key={member.id}
                        circleClass={st.circleClass}
                        circleTitle={tipLines}
                        circleWarn={
                          member.staleUpstream
                            ? `上游「${member.staleUpstream}」有新保存内容待跟进`
                            : null
                        }
                        circleLabel={`${member.shortName}${st.statusLine ? `，${st.statusLine}` : ""}`}
                        circleDisabled={false}
                        pulsing={st.pulsing}
                        onCircleClick={() => openOwnerDm(member.stepIndex)}
                      />
                    );
                })}
              </ol>
            </StepperChain>
            {/* 末端 9px 旋转菱形终点标（复用 ProjectGroup 步进器统一定义） */}
            <StepperEndDiamond done={allDone} className="ml-1.5" />
          </div>

          {/* 圆下方：步骤短名 · 状态 写成一行（待开始不写状态字，拍板第 69 条；2026-12-03 用户嫌上方太占地方，两行并一行） */}
          <div
            className="mt-0.5 grid w-full pr-[15px]"
            style={{
              gridTemplateColumns: `repeat(${Math.max(overview.members.length, 1)}, minmax(0, 1fr))`,
              columnGap: "6px",
            }}
          >
            {overview.members.map((member, idx) => {
              const st = stepperStates[idx];
              return (
                  <button
                    key={member.id}
                    type="button"
                    onClick={() => openOwnerDm(member.stepIndex)}
                    className="flex min-w-0 items-baseline justify-center gap-1 text-center transition-colors hover:text-l1"
                    title={`${member.name}${st.statusLine ? ` · ${st.statusLine}` : ""}`}
                  >
                  <span className="shrink-0 text-xs font-medium text-l1">
                    {member.shortName}
                  </span>
                  {(st.statusLine || (member.inboxPendingCount ?? 0) > 0) && (
                    <span
                      className={`min-w-0 truncate text-micro ${
                        member.state === "review" ||
                        member.state === "confirm" ||
                        member.state === "conflict" ||
                        member.state === "failed"
                          ? "text-warn-text"
                          : member.state === "working"
                            ? "text-l2"
                            : "text-l4"
                      }`}
                    >
                      · {st.statusLine || `待办 ${member.inboxPendingCount}`}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* 顶栏右侧：在办计数 + 已暂停提示 + 群对话工具（研讨 / 搜索 / 项目知识 / ⋯，由群对话挂进来）+ 展开右栏。
            原「项目群对话」标题条撤掉、工具并到这里；暂停自动与刷新收进 ⋯，只有已暂停时露琥珀胶囊（2026-12-03 用户） */}
        <div className="flex shrink-0 items-center gap-1.5 border-l border-hairline pl-3">
          {inProgressBadgeCount > 0 && (
            <button
              type="button"
              onClick={() => {
                setRightTab("overview");
                setRightOpen(true);
              }}
              className="rounded-full bg-inset px-2.5 py-1 text-micro font-medium tabular-nums text-l2 transition-colors hover:bg-hover hover:text-l1"
              title="在右栏概况查看所有在办线程、流程外的活与待办项"
            >
              在办 {inProgressBadgeCount} 件
            </button>
          )}
          {overview.delegationConfigured && overview.delegationPaused && (
            <button
              type="button"
              disabled={delegBusy}
              aria-pressed
              onClick={() => void handleToggleDelegationPaused()}
              className="inline-flex items-center gap-1 rounded-full bg-warn-bg px-2.5 py-1 text-micro font-medium text-warn-text transition-colors hover:opacity-90"
              title="已暂停本项目自动流转，点此恢复"
            >
              <PlayCircle size={12} strokeWidth={1.8} aria-hidden="true" />
              <span>已暂停自动</span>
            </button>
          )}
          <div ref={setChatToolsHost} className="flex items-center gap-1" />
          {!rightOpen && (
            <button
              type="button"
              onClick={() => setRightOpen(true)}
              aria-label="展开右栏概况"
              title="展开右栏概况"
              className={iconActionClass}
            >
              <PanelRightOpen size={14} strokeWidth={1.8} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* 下半双栏：中间项目群对话 + 右栏方案 D 概况/文件 */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <ProjectAssistantPanel
            embedded
            hideDesk
            open
            onClose={() => {}}
            projectPath={project.path}
            projectName={project.name}
            project={project}
            stepCount={overview.members.length}
            steps={stepItems}
            ask={assistantAsk}
            where={`项目群 · ${project.name}`}
            embeddedStreamTop={streamTop}
            embeddedOwners={embeddedOwners}
            onAssignOwner={handleAssignOwnerFromComposer}
            onAskOwners={handleAskOwnersFromComposer}
            onAskOwner={(idx) => openOwnerDm(idx)}
            embeddedToolsHost={chatToolsHost}
            embeddedMenuExtra={[
              ...(overview.delegationConfigured
                ? [
                    {
                      key: "pause",
                      label: overview.delegationPaused ? "恢复自动" : "暂停自动",
                      title: overview.delegationPaused
                        ? "恢复本项目的自动派单与自动跟进"
                        : "暂停本项目所有自动派单与自动跟进",
                      disabled: delegBusy,
                      onSelect: () => void handleToggleDelegationPaused(),
                    },
                  ]
                : []),
              { key: "refresh", label: "刷新项目群", title: "重新读取项目群状态", onSelect: () => setLocalTick((n) => n + 1) },
            ]}
            embeddedHeaderExtra={
              <button
                type="button"
                onClick={() =>
                  openConsult({
                    projectRoot: project.path,
                    step: overview.members[0]?.name,
                  })
                }
                className={`${ghostActionClass} !h-6 whitespace-nowrap !px-2 !text-micro`}
                title="请 2–4 位（可以是本项目的专家）在群里开一场只读研讨，谁都不改文件"
              >
                请几位研讨…
              </button>
            }
            onAction={(action, turn) => {
              if (action.kind === "step" && action.step) {
                openOwnerDm(Math.max(0, action.step - 1));
                return;
              }
              void runAssistantAction(action, turn, { path: project.path, project });
            }}
            onDispatch={async (order) => {
              const res = await dispatchWorkOrder({ order, projectPath: project.path, project });
              setLocalTick((n) => n + 1);
              return res;
            }}
            onDispatched={() => setLocalTick((n) => n + 1)}
            onProjectChanged={onProjectChanged}
          />
        </div>

        {rightOpen && (
          <GroupOverviewPane
            overview={overview}
            activeTab={rightTab}
            previewRelPath={previewRelPath}
            onSelectTab={setRightTab}
            onCloseFileTab={() => {
              setPreviewRelPath(null);
              setRightTab("overview");
            }}
            onCollapse={() => setRightOpen(false)}
            onTodoAction={handleTodoAction}
            onOpenThread={(tid) => setOpenThreadId(tid)}
            onOpenConsult={(cid) => showConsult(project.path, cid)}
            onOpenStep={openOwnerDm}
            onOpenMemberTerminal={handleOpenMemberTerminal}
            onContinueResume={() => {
              const first = overview.pendingResumes[0];
              if (!first) return;
              if (first.nextStepN) openOwnerDm(first.nextStepN - 1);
              else setOpenThreadId(first.threadId);
            }}
            onDismissResumes={() => void handleDismissResumes()}
            onResolvePendingOrder={(orderId, approve) =>
              void handleResolvePendingOrder(orderId, approve)
            }
            onReviewSpecialistTask={(goalTaskId) =>
              useAppStore.getState().setTaskReviewReq({
                projectRoot: project.path,
                taskId: goalTaskId,
              })
            }
            onRetrySpecialistTask={(task) => {
              launchingRef.current.add(task.id);
              void launchSpecialistTask({
                task,
                projectPath: project.path,
                project,
                retry: true,
              })
                .then((note) => {
                  if (note) toast(`「${task.ownerName}」开工：${note}`, "success");
                })
                .catch((r) => toast(`还是没开起来：${String(r)}`, "error"))
                .finally(() => {
                  launchingRef.current.delete(task.id);
                  setLocalTick((n) => n + 1);
                });
            }}
            onCompleteSpecialistTask={(task) => {
              void invoke("specialist_task_resolve", {
                projectRoot: project.path,
                taskId: task.id,
                status: "done",
              })
                .then(() => {
                  toast(`已完结「${task.title}」`, "success");
                  setLocalTick((n) => n + 1);
                })
                .catch((r) => toast(`操作失败：${String(r)}`, "error"));
            }}
            onStopSpecialistTask={(task) => {
              void stopSpecialistTask(task, project.path)
                .then(() => {
                  toast(`已停掉「${task.title}」`, "info");
                  setLocalTick((n) => n + 1);
                })
                .catch((r) => toast(`操作失败：${String(r)}`, "error"));
            }}
            launchingSpecialistIds={launchingRef.current}
            delegBusy={delegBusy}
            closeoutSection={closeoutSection}
            todayUsage={todayUsage}
          />
        )}
      </div>
    </div>
  );
}
