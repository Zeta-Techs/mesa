import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ChevronDown, ChevronRight, MessageSquare, PanelRightOpen, PauseCircle, PlayCircle, RotateCw } from "lucide-react";
import { useAppStore } from "../store";
import { IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import { toast } from "../toast";
import { runAssistantAction } from "../assistant-actions";
import { dispatchWorkOrder } from "../assistant-dispatch";
import {
  groupStepperCircleClass,
  overlayLiveGroupOverview,
  type GroupMemberDto,
  type GroupOverviewDto,
  type GroupTodoItemDto,
} from "../project-group";
import type { ProjectDto, WorkspaceDto } from "../types";
import { StepperCell, StepperChain, StepperEndDiamond } from "./ProjectGroup";
import ProjectAssistantPanel, { type AssistantAsk } from "./ProjectAssistantPanel";
import GroupThreadCard from "./GroupThreadCard";
import GroupThreadPage from "./GroupThreadPage";
import GroupConsultCard from "./GroupConsultCard";
import GroupOverviewPane, { type GroupRightTab } from "./GroupOverviewPane";
import GroupWelcomeCard from "./GroupWelcomeCard";
import OwnerDmView from "./OwnerDmView";
import {
  compactPrimaryActionClass,
  ghostActionClass,
  iconActionClass,
  LoadingRows,
  NoticeBar,
  secondaryActionClass,
} from "./PageFrame";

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
}: {
  project: ProjectDto;
  workspaces: WorkspaceDto[];
  refreshToken: number;
  onJumpToStep?: (stepIndex: number) => void;
  onOpenReviewWorkspace: (workspaceId: string) => void;
  onOpenMembersTab?: () => void;
  onRequestChrome?: (action: "settings" | "editor" | "history") => void;
  onRefreshProject: () => void;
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

  const [rawOverview, setRawOverview] = useState<GroupOverviewDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [localTick, setLocalTick] = useState(0);
  const [openThreadId, setOpenThreadId] = useState<string | null>(null);
  const [openOwnerStepIndex, setOpenOwnerStepIndex] = useState<number | null>(null);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [rightOpen, setRightOpen] = useState(true);
  const [rightTab, setRightTab] = useState<GroupRightTab>("overview");
  const [previewRelPath, setPreviewRelPath] = useState<string | null>(null);
  const [legacyNoticeHidden, setLegacyNoticeHidden] = useState(false);
  const [assistantAsk, setAssistantAsk] = useState<AssistantAsk | null>(null);
  const [quickTargetIdx, setQuickTargetIdx] = useState<number>(0);
  const [quickNote, setQuickNote] = useState("");
  const [quickBusy, setQuickBusy] = useState(false);
  const [delegBusy, setDelegBusy] = useState(false);
  const [peerMailOpen, setPeerMailOpen] = useState(false);
  const threadsSectionRef = useRef<HTMLDivElement>(null);
  const pendingOrdersSectionRef = useRef<HTMLElement>(null);

  const openOwnerDm = useCallback(
    (stepIndex: number) => {
      setOpenThreadId(null);
      setOpenOwnerStepIndex(stepIndex);
      onJumpToStep?.(stepIndex);
    },
    [onJumpToStep],
  );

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

  const loadOverview = useCallback(async () => {
    try {
      const data = await invoke<GroupOverviewDto>("project_group_overview", {
        projectRoot: project.path,
      });
      setRawOverview(data);
      setError(null);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setLoading(false);
    }
  }, [project.path]);

  useEffect(() => {
    setOpenThreadId(null);
    setOpenOwnerStepIndex(null);
    setPreviewRelPath(null);
    setRightTab("overview");
    setLegacyNoticeHidden(false);
    setLoading(true);
    void loadOverview();
  }, [project.path, loadOverview]);

  useEffect(() => {
    void loadOverview();
  }, [refreshToken, helpRefreshTick, localTick, loadOverview]);

  const overview = useMemo(
    () =>
      rawOverview
        ? overlayLiveGroupOverview(rawOverview, terminalRunInputs, IS_WINDOWS)
        : null,
    [rawOverview, terminalRunInputs],
  );

  const stepItems = useMemo(
    () => (overview ? overview.members.map((m) => ({ name: m.name })) : []),
    [overview],
  );

  function openFileInRightPane(relPath: string) {
    setPreviewRelPath(relPath);
    setRightTab("file");
    setRightOpen(true);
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
      pendingOrdersSectionRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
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

  async function handleDismissThread(threadId: string) {
    try {
      await invoke("project_group_close", {
        projectRoot: project.path,
        threadId,
        stopChain: false,
      });
      setLocalTick((n) => n + 1);
    } catch (reason) {
      toast(`收起线程失败：${String(reason)}`, "error");
    }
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
    return (
      <div className="p-4">
        <LoadingRows />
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

  const actionHandlers = {
    onOpenFile: openFileInRightPane,
    onOpenStep: (stepN: number) => openOwnerDm(Math.max(0, stepN - 1)),
    onOpenReview: handleOpenReviewById,
    onOpenThread: (tid: string) => setOpenThreadId(tid),
  };

  async function handleQuickAssignOwner() {
    const target = overview?.members[quickTargetIdx] ?? overview?.members[0];
    const text = quickNote.trim();
    if (!target || !text || quickBusy) return;
    setQuickBusy(true);
    try {
      await invoke("owner_inbox_add", {
        projectRoot: project.path,
        input: {
          stepKey: target.workspaceName || target.name,
          stepName: target.name,
          source: "you",
          kind: "instruction",
          summary: text,
        },
      });
      setQuickNote("");
      setLocalTick((n) => n + 1);
      onRefreshProject();
      toast(`已放进「${target.shortName}」待办箱（不调 AI，随时可合轮处理）`, "success");
    } catch (reason) {
      toast(`写入待办失败：${String(reason)}`, "error");
    } finally {
      setQuickBusy(false);
    }
  }

  function handleQuickAskOwner() {
    const target = overview?.members[quickTargetIdx] ?? overview?.members[0];
    if (!target) return;
    openOwnerDm(target.stepIndex);
  }

  const streamTop = (
    <div className="space-y-2.5">
      {/* §7.8 群里快捷 @负责人：单行紧凑排布，交给他做（直写待办箱，不调 AI） / 问他一句（只读进私聊） */}
      {overview.members.length > 0 && (
        <section
          aria-label="快捷交代或询问负责人"
          className="flex items-center gap-1.5 rounded-lg border border-hairline bg-inset/45 px-2.5 py-1.5 text-xs"
        >
          <select
            aria-label="选择要交代或询问的负责人"
            value={Math.min(quickTargetIdx, Math.max(0, overview.members.length - 1))}
            onChange={(e) => setQuickTargetIdx(Number(e.target.value))}
            className="h-7 max-w-[104px] shrink-0 rounded-md border border-field bg-canvas px-1.5 text-micro text-l1"
          >
            {overview.members.map((m) => (
              <option key={m.id} value={m.stepIndex}>
                @{m.shortName}
                {(m.inboxPendingCount ?? 0) > 0 ? `(${m.inboxPendingCount})` : ""}
              </option>
            ))}
          </select>
          <input
            type="text"
            value={quickNote}
            onChange={(e) => setQuickNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleQuickAssignOwner();
              }
            }}
            placeholder="交代一件要他做的事，或点右侧只读聊聊…"
            className="h-7 min-w-0 flex-1 rounded-md border border-field bg-canvas px-2 text-xs text-l1 placeholder:text-l4 focus:border-cta-bd focus:outline-none"
          />
          <button
            type="button"
            disabled={quickBusy || !quickNote.trim()}
            onClick={() => void handleQuickAssignOwner()}
            className={`${secondaryActionClass} !h-7 shrink-0 whitespace-nowrap !px-2.5 !text-micro disabled:opacity-50`}
          >
            {quickBusy ? "写入中…" : "交给他做"}
          </button>
          <button
            type="button"
            onClick={handleQuickAskOwner}
            className={`${ghostActionClass} !h-7 shrink-0 whitespace-nowrap !px-2 !text-micro`}
          >
            问他一句
          </button>
        </section>
      )}

      {/* 重启后合并确认卡（拍板第 70 条） */}
      {overview.pendingResumes.length > 0 && (
        <section
          aria-label="重启后待续走确认"
          className="ccode-well rounded-xl border border-warn-text/30 px-3.5 py-3"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium text-l1">
                上次离开前有 {overview.pendingResumes.length} 件待接着走，现在继续吗？
              </p>
              <ul className="mt-1 space-y-0.5 text-micro text-l3">
                {overview.pendingResumes.map((r) => (
                  <li key={r.key} className="truncate">
                    · {r.summary}
                  </li>
                ))}
              </ul>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                className={secondaryActionClass}
                onClick={() => {
                  const first = overview.pendingResumes[0];
                  if (first.nextStepN) {
                    openOwnerDm(first.nextStepN - 1);
                  } else {
                    setOpenThreadId(first.threadId);
                  }
                }}
              >
                继续
              </button>
              <button
                type="button"
                className={ghostActionClass}
                onClick={() => void handleDismissResumes()}
              >
                先不
              </button>
            </div>
          </div>
        </section>
      )}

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

      {/* 清单外或撞封顶的待批委派/补料单（§8.2 / §26.3，P2） */}
      {(overview.pendingOrders?.length ?? 0) > 0 && (
        <section
          ref={pendingOrdersSectionRef}
          aria-label="待你批准的补料与委派单"
          className="space-y-2"
        >
          <div className="flex items-center justify-between px-0.5">
            <span className="text-micro font-medium text-warn-text">
              等你的批准 · {overview.pendingOrders!.length} 张
            </span>
          </div>
          {overview.pendingOrders!.map((po) => (
            <div
              key={po.id}
              className="ccode-well rounded-xl border border-warn-text/30 px-3.5 py-3 text-xs"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-l1">
                    {po.fromStep} → {po.toStep}：{po.topics.join("；")}
                  </p>
                  <p className="mt-1 text-micro text-l2">原因：{po.reason}</p>
                  <p className="mt-0.5 text-micro text-l4">未自动发原因：{po.gateReason}</p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    disabled={delegBusy}
                    onClick={() => void handleResolvePendingOrder(po.id, true)}
                    className={compactPrimaryActionClass}
                  >
                    发出去
                  </button>
                  <button
                    type="button"
                    disabled={delegBusy}
                    onClick={() => void handleResolvePendingOrder(po.id, false)}
                    className={ghostActionClass}
                  >
                    不用了
                  </button>
                </div>
              </div>
            </div>
          ))}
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

      {/* §8.1 负责人间问事折叠行（只露摘要，不把私聊倾倒进群里） */}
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
                    <span className="shrink-0 rounded bg-warn-bg px-1.5 py-0.5 text-warn-text">
                      已达 4 条上限
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {/* 新项目开场卡 + 30 秒导览（§19.2 #1） */}
      {!overview.welcomeDismissed && !overview.isLegacyProject && (
        <GroupWelcomeCard
          overview={overview}
          onDismiss={() => void handleDismissWelcome()}
          onSettingsUpdated={() => {
            setLocalTick((n) => n + 1);
            onRefreshProject();
          }}
        />
      )}

      {/* P5 §17.7 & §26.4：流程外专家单路任务与助手的活（assistant#work） */}
      {(overview.specialistTasks?.filter((t) => t.status === "active").length ?? 0) > 0 && (
        <div className="space-y-2" aria-label="流程外专家与助手单路任务">
          <div className="flex items-center justify-between px-0.5">
            <span className="text-micro font-medium text-l3">
              流程外专家 / 助手的活 ·{" "}
              {overview.specialistTasks!.filter((t) => t.status === "active").length} 路
            </span>
          </div>
          {overview.specialistTasks!
            .filter((t) => t.status === "active")
            .map((task) => (
              <div
                key={task.id}
                className="ccode-well rounded-xl border border-hairline px-3.5 py-2.5 text-xs"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="font-medium text-l1">
                      {task.ownerName} · {task.title}
                    </p>
                    <p className="mt-0.5 text-micro text-l2">{task.instructions}</p>
                    {task.deliver && (
                      <p className="mt-0.5 font-mono text-micro text-l4">
                        预期交付：{task.deliver}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={delegBusy}
                      onClick={() => {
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
                      className={secondaryActionClass}
                    >
                      验收完成
                    </button>
                    <button
                      type="button"
                      disabled={delegBusy}
                      onClick={() => {
                        void invoke("specialist_task_resolve", {
                          projectRoot: project.path,
                          taskId: task.id,
                          status: "stopped",
                        })
                          .then(() => {
                            toast(`已停掉「${task.title}」`, "info");
                            setLocalTick((n) => n + 1);
                          })
                          .catch((r) => toast(`操作失败：${String(r)}`, "error"));
                      }}
                      className={ghostActionClass}
                    >
                      停掉
                    </button>
                  </div>
                </div>
              </div>
            ))}
        </div>
      )}

      {/* P5 §17.8：挂到成员的定时职责最近动态（如文献雷达命中） */}
      {(overview.scheduleThreads?.length ?? 0) > 0 && (
        <div className="space-y-1.5" aria-label="成员定时职责动态">
          <div className="flex items-center justify-between px-0.5">
            <span className="text-micro font-medium text-l3">
              定时职责动态 · {overview.scheduleThreads!.length}
            </span>
          </div>
          {overview.scheduleThreads!.map((st) => (
            <div
              key={`${st.scheduleId}:${st.lastRunAt}`}
              className="ccode-well flex items-start gap-2 rounded-xl border border-hairline px-3 py-2 text-xs"
            >
              <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-inset text-micro font-medium text-l1">
                {st.assigneeAvatar}
              </span>
              <div className="min-w-0 flex-1">
                <p className="font-medium text-l1">
                  {st.assigneeName} · {st.scheduleName}
                  {typeof st.newEntries === "number" && st.newEntries > 0
                    ? `（命中 ${st.newEntries} 篇）`
                    : ""}
                </p>
                <p className="mt-0.5 truncate text-micro text-l3">{st.summary}</p>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* P4 §17.5：群里只读研讨线程卡（每位各一句结论，点开宽屏对照，Mesa 不总结不投票） */}
      {(overview.consultThreads?.length ?? 0) > 0 && (
        <div className="space-y-2" aria-label="群里研讨线程列表">
          <div className="flex items-center justify-between px-0.5">
            <span className="text-micro font-medium text-l3">
              群里研讨 · {overview.consultThreads!.length}
            </span>
          </div>
          {overview.consultThreads!.map((c) => (
            <GroupConsultCard
              key={c.id}
              consult={c}
              onOpen={(id) => showConsult(project.path, id)}
            />
          ))}
        </div>
      )}

      {/* 在办线程卡片区 */}
      {overview.activeThreads.length > 0 && (
        <div ref={threadsSectionRef} className="space-y-2" aria-label="在办线程列表">
          <div className="flex items-center justify-between px-0.5">
            <span className="text-micro font-medium text-l3">
              在办线程 · {overview.activeThreads.length}
            </span>
          </div>
          {overview.activeThreads.map((thread) => (
            <GroupThreadCard
              key={thread.id}
              thread={thread}
              onOpen={(tid) => setOpenThreadId(tid)}
              onDismiss={(tid) => void handleDismissThread(tid)}
              handlers={actionHandlers}
            />
          ))}
        </div>
      )}

      {/* 已收起线程折叠区（最多保留 50 件，§6.3） */}
      {overview.archivedThreads.length > 0 && (
        <div className="pt-0.5">
          <button
            type="button"
            aria-expanded={archivedOpen}
            onClick={() => setArchivedOpen((v) => !v)}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-micro text-l4 transition-colors hover:bg-hover hover:text-l2"
          >
            {archivedOpen ? (
              <ChevronDown size={12} strokeWidth={1.8} aria-hidden="true" />
            ) : (
              <ChevronRight size={12} strokeWidth={1.8} aria-hidden="true" />
            )}
            <span>已收起 · 最近 {overview.archivedThreads.length} 件</span>
          </button>
          {archivedOpen && (
            <div className="mt-1.5 space-y-2">
              {overview.archivedThreads.map((thread) => (
                <GroupThreadCard
                  key={thread.id}
                  thread={thread}
                  onOpen={(tid) => setOpenThreadId(tid)}
                  handlers={actionHandlers}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );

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

          {/* 圆下方：步骤短名 + 状态（待开始不写状态字，拍板第 69 条） */}
          <div
            className="mt-1 grid w-full pr-[15px]"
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
                    className="flex min-w-0 flex-col items-center text-center transition-colors hover:text-l1"
                    title={member.name}
                  >
                  <span className="max-w-full truncate text-xs font-medium text-l1">
                    {member.shortName}
                  </span>
                  {(st.statusLine || (member.inboxPendingCount ?? 0) > 0) && (
                    <span
                      className={`max-w-full truncate text-micro ${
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
                      {st.statusLine || `待办 ${member.inboxPendingCount}`}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* 顶栏右侧：在办计数胶囊 + 暂停自动总开关 + 刷新 + 展开右栏 */}
        <div className="flex shrink-0 items-center gap-1.5 border-l border-hairline pl-3">
          {overview.delegationConfigured && (
            <button
              type="button"
              disabled={delegBusy}
              aria-pressed={Boolean(overview.delegationPaused)}
              onClick={() => void handleToggleDelegationPaused()}
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-micro font-medium transition-colors ${
                overview.delegationPaused
                  ? "bg-warn-bg text-warn-text hover:opacity-90"
                  : "bg-inset text-l2 hover:bg-hover hover:text-l1"
              }`}
              title={
                overview.delegationPaused
                  ? "已暂停本项目自动流转，点此恢复"
                  : "暂停本项目所有自动派单与自动跟进"
              }
            >
              {overview.delegationPaused ? (
                <>
                  <PlayCircle size={12} strokeWidth={1.8} aria-hidden="true" />
                  <span>已暂停自动</span>
                </>
              ) : (
                <>
                  <PauseCircle size={12} strokeWidth={1.8} aria-hidden="true" />
                  <span>暂停自动</span>
                </>
              )}
            </button>
          )}
          {overview.activeCount > 0 && (
            <button
              type="button"
              onClick={() =>
                threadsSectionRef.current?.scrollIntoView?.({
                  behavior: "smooth",
                  block: "start",
                })
              }
              className="rounded-full bg-inset px-2.5 py-1 text-micro font-medium tabular-nums text-l2 transition-colors hover:bg-hover hover:text-l1"
              title="查看正在办理的线程"
            >
              在办 {overview.activeCount} 件
            </button>
          )}
          <button
            type="button"
            onClick={() => setLocalTick((n) => n + 1)}
            aria-label="刷新项目群"
            title="刷新项目群状态"
            className={iconActionClass}
          >
            <RotateCw size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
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
            embeddedHeaderExtra={
              <button
                type="button"
                onClick={() => {
                  const target = overview.members[quickTargetIdx];
                  openConsult({
                    projectRoot: project.path,
                    question: quickNote.trim() || undefined,
                    step: target?.name,
                  });
                }}
                className={`${ghostActionClass} !h-6 whitespace-nowrap !px-2 !text-micro`}
                title="请 2–4 位成员（含审稿人与顾问）在群里开一场只读研讨"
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
            onOpenStep={openOwnerDm}
            onOpenMemberTerminal={handleOpenMemberTerminal}
          />
        )}
      </div>
    </div>
  );
}
