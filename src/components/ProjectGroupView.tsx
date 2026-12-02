import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ChevronDown, ChevronRight, PanelRightOpen, RotateCw } from "lucide-react";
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
import GroupOverviewPane, { type GroupRightTab } from "./GroupOverviewPane";
import GroupWelcomeCard from "./GroupWelcomeCard";
import OwnerDmView from "./OwnerDmView";
import {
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
  const threadsSectionRef = useRef<HTMLDivElement>(null);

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
    <div className="space-y-3">
      {/* §7.8 群里快捷 @负责人：交给他做（直写待办箱，不调 AI） / 问他一句（只读进私聊） */}
      {overview.members.length > 0 && (
        <section
          aria-label="快捷交代或询问负责人"
          className="ccode-well flex flex-wrap items-center gap-1.5 rounded-xl px-3 py-2 text-xs"
        >
          <select
            aria-label="选择要交代或询问的负责人"
            value={Math.min(quickTargetIdx, Math.max(0, overview.members.length - 1))}
            onChange={(e) => setQuickTargetIdx(Number(e.target.value))}
            className="h-7 max-w-[130px] rounded-md border border-field bg-canvas px-2 text-micro text-l1"
          >
            {overview.members.map((m) => (
              <option key={m.id} value={m.stepIndex}>
                @{m.shortName}
                {(m.inboxPendingCount ?? 0) > 0 ? `（待办 ${m.inboxPendingCount}）` : ""}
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
            placeholder="交代一件要他做的事，或点「问他一句」只读聊聊…"
            className="h-7 min-w-[160px] flex-1 rounded-md border border-field bg-canvas px-2.5 text-xs text-l1 placeholder:text-l4 focus:border-cta-bd focus:outline-none"
          />
          <button
            type="button"
            disabled={quickBusy || !quickNote.trim()}
            onClick={() => void handleQuickAssignOwner()}
            className={`${secondaryActionClass} !h-7 !px-2.5 !text-micro disabled:opacity-50`}
          >
            {quickBusy ? "写入中…" : "交给他做"}
          </button>
          <button
            type="button"
            onClick={handleQuickAskOwner}
            className={`${ghostActionClass} !h-7 !px-2 !text-micro`}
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

      {/* 老项目温和提示（§18.2） */}
      {overview.isLegacyProject && !legacyNoticeHidden && (
        <NoticeBar onDismiss={() => setLegacyNoticeHidden(true)}>
          已有项目的补料单与派活记录已自动整理进下方线程；负责人自动办清单将在后续版本开启，目前所有开工与保存照旧由你手动确认。
        </NoticeBar>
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
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-project-group-view>
      {/* 顶部：22px 无字步进器式花名册（拍板第 68–69 条） */}
      <div className="ccode-well mb-2 flex shrink-0 items-center gap-3 rounded-xl px-4 py-2.5">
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

        {/* 顶栏右侧：在办计数胶囊 + 刷新 + 展开右栏 */}
        <div className="flex shrink-0 items-center gap-1.5 border-l border-hairline pl-3">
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
      <div className="flex min-h-0 flex-1 overflow-hidden rounded-xl border border-hairline bg-canvas">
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
