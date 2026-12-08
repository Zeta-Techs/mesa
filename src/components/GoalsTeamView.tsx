import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ArrowLeft, List, PanelRightOpen, RefreshCw, Target, Users } from "lucide-react";
import { useAppStore } from "../store";
import { IS_WINDOWS } from "../hotkeys";
import { pathKey, samePath } from "../path-utils";
import { usePolling } from "../polling";
import { runAssistantAction } from "../assistant-actions";
import { dispatchWorkOrder } from "../assistant-dispatch";
import { declaredTaskKindsForMode, visibleDeclaredTasks } from "../project-tasks";
import { goalStripItems, goalsOverview, shortGoalName, type GoalNeedYou } from "../goals-team";
import type { ProjectDto, TaskDto } from "../types";
import ProjectAssistantPanel, { type AssistantAsk } from "./ProjectAssistantPanel";
import GoalsOverviewPane from "./GoalsOverviewPane";
import { RoleRosterBar, SpecialistActivityStrip, useRoleTeamState } from "./RoleTeamWidgets";
import RunCaret from "./RunCaret";
import { iconActionClass } from "./PageFrame";
import { useEmbeddedAssistantSlot, useTodayProjectUsage } from "./use-project-page-hooks";

/**
 * 办公团（含记过目标的无流程科研）的「目标」页签（docs/design-team-project-shell.md §4.1，2026-12-03 用户「都按推荐定」）：
 * 和项目群同一种页面——顶上目标条、中间项目对话（项目助手嵌在这里，不设负责人）、右栏概况。
 * 操作靠说：说一句 → 派活单 → 你点「派出去」记成目标 → 做完对话里补回音、概况「要你」里点去验收。
 * 原来的目标列表（新建目标的完整表单、编辑、归档、释放副本空间……）一个按钮不删，收进「全部」（children）。
 */
/** 跨办公团项目切换时的轻量内存缓存，首帧即画目标清单，不再闪一下空态 */
const goalsTasksCache = new Map<string, TaskDto[]>();

export default function GoalsTeamView({
  project,
  visible,
  chromeReq = null,
  onProjectChanged,
  children,
}: {
  project: ProjectDto;
  /** 项目页在前台：不在时不轮询 */
  visible: boolean;
  /** 项目头 ⋯ 发来的请求（项目设置、编辑器、历史…）由原页面接：来了就切到「全部」让它接手（改名、改主题项目头自己接） */
  chromeReq?: { action: string; token: number } | null;
  onProjectChanged?: (next: ProjectDto) => void;
  /** 「全部」：原来的整页（办公 = 目标列表；无流程科研 = 原科研页） */
  children: ReactNode;
}) {
  const projectKey = pathKey(project.path, IS_WINDOWS);
  const [tasks, setTasks] = useState<TaskDto[]>(() => goalsTasksCache.get(projectKey) ?? []);
  const [tasksKey, setTasksKey] = useState<string>(() => (goalsTasksCache.has(projectKey) ? projectKey : ""));
  const [view, setView] = useState<"chat" | "all">("chat");
  const [rightOpen, setRightOpen] = useState(true);
  const [toolsHost, setToolsHost] = useState<HTMLDivElement | null>(null);
  const [assistantAsk, setAssistantAsk] = useState<AssistantAsk | null>(null);
  const [mentionExpertReq, setMentionExpertReq] = useState<{ expertId: string; nonce: number } | null>(null);
  const [tick, setTick] = useState(0);
  const taskReviewReq = useAppStore((s) => s.taskReviewReq);
  const setTaskReviewReq = useAppStore((s) => s.setTaskReviewReq);
  const setGoalFocusReq = useAppStore((s) => s.setGoalFocusReq);
  const roleTeam = useRoleTeamState({
    project,
    visible,
    onChanged: () => setTick((n) => n + 1),
  });

  useEffect(() => {
    setView("chat");
    const cached = goalsTasksCache.get(projectKey);
    setTasks(cached ?? []);
    setTasksKey(cached ? projectKey : "");
  }, [projectKey]);

  const load = useCallback(async () => {
    try {
      const list = await invoke<TaskDto[]>("task_list", { projectRoot: project.path, includeArchived: false });
      const next = visibleDeclaredTasks(list, declaredTaskKindsForMode(project.workMode));
      goalsTasksCache.set(projectKey, next);
      setTasks((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
      setTasksKey(projectKey);
    } catch {
      // 读不到就不画目标条与概况里的目标段，不弹错（「全部」页照旧会报）
    }
  }, [project.path, project.workMode, projectKey]);
  const activeTasks = tasksKey === projectKey ? tasks : (goalsTasksCache.get(projectKey) ?? []);

  useEffect(() => {
    void load();
  }, [load, tick]);
  usePolling(() => load(), visible ? 5000 : null);
  // 待验收是后端事件：立即刷新，不等轮询
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    listen<{ projectRoot: string }>("goal-review-ready", (e) => {
      if (samePath(e.payload.projectRoot, project.path, IS_WINDOWS)) void load();
    })
      .then((u) => (unlisten = u))
      .catch(() => {});
    return () => unlisten?.();
  }, [load, project.path]);

  // ⌘J、别处「问项目助手」打到这个项目：回到对话，带着的问题交给中间这一份
  useEmbeddedAssistantSlot(project.path, (ask) => {
    setView("chat");
    if (ask) setAssistantAsk(ask);
  });

  // 别处要验收这个项目的目标（工作台「待你验收」等）：切到「全部」，那一页的目标列表接手打开验收
  useEffect(() => {
    if (taskReviewReq && taskReviewReq.projectRoot === project.path) setView("all");
  }, [taskReviewReq, project.path]);

  useEffect(() => {
    if (chromeReq && chromeReq.action !== "rename" && chromeReq.action !== "topic") setView("all");
  }, [chromeReq]);

  const chips = useMemo(() => goalStripItems(activeTasks), [activeTasks]);
  const overview = useMemo(() => goalsOverview(activeTasks), [activeTasks]);
  const todayUsage = useTodayProjectUsage(project.path, `${tick}:${overview.running.length}`);

  const openGoal = (taskId: string) => {
    setView("all");
    setGoalFocusReq({ projectRoot: project.path, taskId, token: Date.now() });
  };
  const reviewGoal = (taskId: string) => {
    setView("all");
    setTaskReviewReq({ projectRoot: project.path, taskId });
  };
  const onNeedYou = (item: GoalNeedYou) => (item.action === "review" ? reviewGoal(item.id) : openGoal(item.id));

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas"
      data-goals-team-view
    >
      {/* 顶上目标条：一个目标一枚，按状态做轻区分；「全部」固定在右侧工具区旁不混进滚动芯片 */}
      <div className="flex shrink-0 items-center gap-3 border-b border-hairline bg-inset/25 px-3.5 py-2">
        <div className="ccode-rail-scroll flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto" aria-label="目标">
          {view === "all" && (
            <button
              type="button"
              onClick={() => setView("chat")}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
              title="回到项目群"
            >
              <ArrowLeft size={13} strokeWidth={1.8} aria-hidden="true" />
              项目群
            </button>
          )}
          {chips.length === 0 ? (
            <span className="truncate text-xs text-l4">
              还没有目标 · 在下面说一句要做什么，点「派出去」即可开始
            </span>
          ) : (
            chips.map((chip) => {
              const needsYou = chip.bucket === "review" || chip.bucket === "stuck";
              const isRunning = chip.bucket === "running";
              const muted = chip.bucket === "done" || chip.bucket === "open";
              return (
                <button
                  key={chip.id}
                  type="button"
                  onClick={() => openGoal(chip.id)}
                  title={`${chip.name} · ${chip.statusLabel}\n点击在「全部」里展开`}
                  className={`inline-flex h-7 max-w-[200px] shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-xs transition-colors ${
                    needsYou
                      ? "border-warn-text/30 bg-warn-bg/20 font-medium text-l1 hover:bg-warn-bg/35"
                      : isRunning
                        ? "border-cta-bd/40 bg-cta-soft font-medium text-l1 hover:brightness-105"
                        : "border-hairline/80 bg-canvas/50 text-l3 hover:border-field hover:bg-hover hover:text-l1"
                  }`}
                >
                  <Target
                    size={11}
                    strokeWidth={1.8}
                    className={muted ? "shrink-0 text-l4" : "shrink-0 text-l2"}
                    aria-hidden="true"
                  />
                  <span className="truncate">{shortGoalName(chip.name)}</span>
                  {chip.caret && <RunCaret state={chip.caret} label={chip.statusLabel} />}
                </button>
              );
            })
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5 border-l border-hairline pl-3">
          <button
            type="button"
            aria-pressed={view === "all"}
            onClick={() => setView((v) => (v === "all" ? "chat" : "all"))}
            className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs transition-colors ${
              view === "all"
                ? "border border-cta-bd/40 bg-cta-soft font-medium text-l1"
                : "text-l2 hover:bg-hover hover:text-l1"
            }`}
            title="全部目标：新建、编辑、归档、释放副本空间都在这里"
          >
            <List size={13} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
            <span>全部</span>
          </button>
          <div ref={setToolsHost} className="flex items-center gap-1" />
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

      {/* 岗位并行专家条（已请入岗位专家时自动露出，点击立刻在群里 @他） */}
      {view === "chat" && (
        <RoleRosterBar
          project={project}
          experts={roleTeam.experts}
          specialistTasks={roleTeam.specialistTasks}
          onMentionExpert={(expertId) => setMentionExpertReq({ expertId, nonce: Date.now() })}
          onExpertsChanged={() => {
            void roleTeam.reload();
            setTick((n) => n + 1);
          }}
        />
      )}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* 项目对话一直挂着（切到「全部」只是藏起来）：正在答的那一轮不断 */}
        <div className={view === "chat" ? "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" : "hidden"}>
          <ProjectAssistantPanel
            embedded
            hideDesk
            open
            onClose={() => {}}
            projectPath={project.path}
            projectName={project.name}
            project={project}
            stepCount={0}
            ask={assistantAsk}
            where={`项目群 · ${project.name}`}
            embeddedExperts={roleTeam.embeddedExperts}
            mentionExpertReq={mentionExpertReq}
            onAskOwners={roleTeam.embeddedExperts.length > 0 ? roleTeam.handleAskExperts : undefined}
            onAssignExpert={roleTeam.embeddedExperts.length > 0 ? roleTeam.handleAssignExpert : undefined}
            embeddedStreamBottom={
              <SpecialistActivityStrip
                tasks={roleTeam.specialistTasks}
                busyTaskId={roleTeam.busyTaskId}
                onReviewGoal={(goalId) => reviewGoal(goalId)}
                onRetry={(task) => void roleTeam.handleRetryTask(task)}
                onStop={(task) => void roleTeam.handleStopTask(task)}
                onMarkDone={(task) => void roleTeam.handleResolveTask(task, "done")}
              />
            }
            embeddedToolsHost={view === "chat" ? toolsHost : null}
            embeddedHeaderExtra={
              <button
                type="button"
                onClick={() => useAppStore.getState().openConsult({ projectRoot: project.path })}
                className="inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
                title="请 2–4 位（可以是本项目的专家）对这个项目开一场只读研讨，谁都不改文件"
              >
                <Users size={13} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
                <span>研讨</span>
              </button>
            }
            embeddedMenuExtra={[
              {
                key: "refresh",
                label: "刷新目标",
                icon: <RefreshCw size={13} strokeWidth={1.8} />,
                title: "重新读取目标",
                onSelect: () => setTick((n) => n + 1),
              },
            ]}
            onAction={(action, turn) => {
              if (action.kind === "project" && action.text.startsWith("goal:")) {
                const id = action.text.slice(5).trim();
                if (id) {
                  reviewGoal(id);
                  return;
                }
              }
              if (action.kind === "project" && !action.text) {
                setView("all");
                return;
              }
              void runAssistantAction(action, turn, { path: project.path, project });
            }}
            onDispatch={async (order) => {
              const res = await dispatchWorkOrder({ order, projectPath: project.path, project });
              setTick((n) => n + 1);
              return res;
            }}
            onDispatched={() => setTick((n) => n + 1)}
            onProjectChanged={onProjectChanged}
          />
        </div>
        {view === "all" && (
          <div data-project-main-scroll className="min-h-0 min-w-0 flex-1 overflow-auto px-4 pb-6 pt-3">
            {children}
          </div>
        )}

        {rightOpen && (
          <GoalsOverviewPane
            projectRoot={project.path}
            overview={overview}
            todayUsage={todayUsage}
            onCollapse={() => setRightOpen(false)}
            onNeedYou={onNeedYou}
            onOpenGoal={openGoal}
            onOpenAll={() => setView("all")}
          />
        )}
      </div>
    </div>
  );
}

/** 没登记成项目的目录（只有工作区）或不是目标页时原样放行：只在真是办公团 / 记过目标的科研项目时套目标页 */
export function GoalsTeamFrame({
  project,
  enabled,
  visible,
  chromeReq = null,
  onProjectChanged,
  children,
}: {
  project: ProjectDto | null;
  enabled: boolean;
  visible: boolean;
  chromeReq?: { action: string; token: number } | null;
  onProjectChanged?: (next: ProjectDto) => void;
  children: ReactNode;
}) {
  if (!enabled || !project) return <>{children}</>;
  return (
    <GoalsTeamView project={project} visible={visible} chromeReq={chromeReq} onProjectChanged={onProjectChanged}>
      {children}
    </GoalsTeamView>
  );
}
