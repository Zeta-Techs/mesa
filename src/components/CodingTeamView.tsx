import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { ArrowLeft, GitBranch, List, PanelRightOpen, RefreshCw, Users } from "lucide-react";
import { useAppStore } from "../store";
import { IS_WINDOWS } from "../hotkeys";
import { pathKey, pathWithin, samePath } from "../path-utils";
import { usePolling } from "../polling";
import { runAssistantAction } from "../assistant-actions";
import { dispatchWorkOrder } from "../assistant-dispatch";
import { openCodingLane, openLaneChanges, readCodingOverview } from "../coding-launch";
import { codingLaneItems, codingOverview, type CodingLaneItem, type CodingNeedYou, type LaneLive } from "../coding-team";
import { shortGoalName } from "../goals-team";
import { toast } from "../toast";
import type { CodingOverviewDto, ProjectDto } from "../types";
import ProjectAssistantPanel, { type AssistantAsk } from "./ProjectAssistantPanel";
import CodingOverviewPane from "./CodingOverviewPane";
import { RoleRosterBar, SpecialistActivityStrip, useRoleTeamState } from "./RoleTeamWidgets";
import RunCaret from "./RunCaret";
import { iconActionClass } from "./PageFrame";
import { useEmbeddedAssistantSlot, useTodayProjectUsage } from "./use-project-page-hooks";

/**
 * 编程团的「编程」页签（docs/design-team-project-shell.md §4.1–4.2，2026-12-03 用户「都按推荐定」①②）：
 * 和项目群、目标页同一种页面——顶上车道条（一条分支一枚）、中间项目对话（项目助手嵌在这里）、右栏概况。
 * 操作靠说：说一句 → 开工单 → 你点「开分支开工」从基准开分支、在新工作树里开对话 → 做完对话里补回音，单子上看改动、合并或开 PR。
 * 原来的编程页（建树、拉取推送、合并、开 PR、删分支、端口……）一个按钮不删，收进「全部」（children）。
 */
/** 跨编程项目切换时的轻量内存缓存，切过去首帧直接画目标仓库分支，不再闪一下「正在读仓库…」 */
const codingOverviewCache = new Map<string, CodingOverviewDto>();

export default function CodingTeamView({
  project,
  repoPath,
  visible,
  chromeReq = null,
  onProjectChanged,
  children,
}: {
  project: ProjectDto;
  repoPath: string;
  /** 项目页在前台：不在时不轮询 */
  visible: boolean;
  /** 项目头 ⋯ 发来的请求（项目设置…）由原页面接：来了就切到「全部」让它接手（改名、改主题项目头自己接） */
  chromeReq?: { action: string; token: number } | null;
  onProjectChanged?: (next: ProjectDto) => void;
  /** 「全部」：原来的编程页 */
  children: ReactNode;
}) {
  const repoKey = pathKey(repoPath, IS_WINDOWS);
  const [ov, setOv] = useState<CodingOverviewDto | null>(
    () => codingOverviewCache.get(repoKey) ?? null,
  );
  const [ovKey, setOvKey] = useState<string>(() => (codingOverviewCache.has(repoKey) ? repoKey : ""));
  const [view, setView] = useState<"chat" | "all">("chat");
  const [rightOpen, setRightOpen] = useState(true);
  const [toolsHost, setToolsHost] = useState<HTMLDivElement | null>(null);
  const [assistantAsk, setAssistantAsk] = useState<AssistantAsk | null>(null);
  const [mentionExpertReq, setMentionExpertReq] = useState<{ expertId: string; nonce: number } | null>(null);
  const [tick, setTick] = useState(0);
  const runs = useAppStore((s) => s.terminalRunInputs);
  const codingLaneReq = useAppStore((s) => s.codingLaneReq);
  const roleTeam = useRoleTeamState({
    project,
    visible,
    onChanged: () => setTick((n) => n + 1),
  });

  useEffect(() => {
    setView("chat");
    const cached = codingOverviewCache.get(repoKey) ?? null;
    setOv(cached);
    setOvKey(cached ? repoKey : "");
  }, [repoKey]);

  const load = useCallback(async () => {
    try {
      const next = await readCodingOverview(repoPath);
      codingOverviewCache.set(repoKey, next);
      setOv((prev) => (prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
      setOvKey(repoKey);
    } catch {
      // 读不到就不画车道条与概况里的分支（「全部」页照旧会报）
    }
  }, [repoPath, repoKey]);
  const activeOv = ovKey === repoKey ? ov : (codingOverviewCache.get(repoKey) ?? null);
  useEffect(() => {
    void load();
  }, [load, tick]);
  usePolling(() => load(), visible ? 5000 : null);

  // ⌘J、别处「问项目助手」打到这个项目：回到对话，带着的问题交给中间这一份
  useEmbeddedAssistantSlot(project.path, (ask) => {
    setView("chat");
    if (ask) setAssistantAsk(ask);
  });

  // 开工单进展卡上点「合并到基准」「开 PR」：切到「全部」，原编程页接手确认与冲突处理（它收下后清掉请求）
  useEffect(() => {
    if (codingLaneReq && samePath(codingLaneReq.repoPath, repoPath, IS_WINDOWS)) setView("all");
  }, [codingLaneReq, repoPath]);

  useEffect(() => {
    if (chromeReq && chromeReq.action !== "rename" && chromeReq.action !== "topic") setView("all");
  }, [chromeReq]);

  const items = useMemo(() => {
    if (!activeOv) return [] as CodingLaneItem[];
    const names = new Map((activeOv.lanes ?? []).map((l) => [l.worktreePath, l.name]));
    const nameOf = (path: string) => {
      for (const [p, n] of names) if (samePath(p, path, IS_WINDOWS)) return n;
      return null;
    };
    const liveOf = (path: string): LaneLive | null => {
      const r = runs.find((x) => x.running && !x.shell && pathWithin(x.cwd, path, IS_WINDOWS));
      return r ? { attention: r.attention } : null;
    };
    return codingLaneItems(activeOv.worktrees, activeOv.baseBranch, nameOf, liveOf);
  }, [activeOv, runs]);
  const overview = useMemo(
    () => codingOverview(items, { merging: !!activeOv?.merging, base: activeOv?.baseBranch ?? "" }),
    [items, activeOv],
  );
  const todayUsage = useTodayProjectUsage(project.path, `${tick}:${overview.running.length}`);

  const openLane = (it: CodingLaneItem) => {
    void openCodingLane({ project, repoPath, worktreePath: it.path, title: it.name }).catch((reason) =>
      toast(`没打开那段对话：${String(reason)}`, "error"),
    );
  };
  const onNeedYou = (item: CodingNeedYou) => {
    if (item.action === "conflict" || !item.path) {
      setView("all");
      return;
    }
    if (item.action === "changes") {
      openLaneChanges(item.path, item.title);
      return;
    }
    const it = items.find((x) => x.path === item.path);
    if (it) openLane(it);
  };

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas"
      data-coding-team-view
    >
      {/* 顶上车道条：一条分支一枚，按状态做轻区分；「全部」固定在右侧工具区旁不混进滚动芯片 */}
      <div className="flex shrink-0 items-center gap-3 border-b border-hairline bg-inset/25 px-3.5 py-2">
        <div className="ccode-rail-scroll flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto" aria-label="分支">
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
          {items.length === 0 ? (
            <span className="truncate text-xs text-l4">
              {activeOv
                ? `基准 ${activeOv.baseBranch || "main"} · 在下面说要改什么，确认开工单即可开分支`
                : "正在读取仓库…"}
            </span>
          ) : (
            items.map((it) => (
              <button
                key={it.path}
                type="button"
                onClick={() => openLane(it)}
                title={`${it.name} · ${it.branch}\n${it.statusLabel}\n点击进这条分支的对话`}
                className={`inline-flex h-7 max-w-[200px] shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-xs transition-colors ${
                  it.bucket === "need"
                    ? "border-warn-text/30 bg-warn-bg/20 font-medium text-l1 hover:bg-warn-bg/35"
                    : it.bucket === "running"
                      ? "border-cta-bd/40 bg-cta-soft font-medium text-l1 hover:brightness-105"
                      : "border-hairline/80 bg-canvas/50 text-l3 hover:border-field hover:bg-hover hover:text-l1"
                }`}
              >
                <GitBranch
                  size={11}
                  strokeWidth={1.8}
                  className={it.bucket === "idle" ? "shrink-0 text-l4" : "shrink-0 text-l2"}
                  aria-hidden="true"
                />
                <span className="truncate">{shortGoalName(it.name)}</span>
                {it.caret ? (
                  <RunCaret state={it.caret} label={it.statusLabel} />
                ) : it.bucket === "need" ? (
                  <span className="size-1.5 shrink-0 rounded-full bg-warn-text" aria-hidden="true" />
                ) : null}
              </button>
            ))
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
            title="全部分支与工作树：开工作树、拉取推送、合并、开 PR、删分支都在这里"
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
                onOpenBranch={(wtPath, title) => {
                  void openCodingLane({ project, repoPath, worktreePath: wtPath, title }).catch((reason) =>
                    toast(`没打开分支对话：${String(reason)}`, "error"),
                  );
                }}
                onOpenBranchChanges={(wtPath, title) => openLaneChanges(wtPath, title)}
                onApprove={(task) => void roleTeam.handleApproveTask(task)}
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
                label: "刷新分支",
                icon: <RefreshCw size={13} strokeWidth={1.8} />,
                title: "重新读取分支与工作树",
                onSelect: () => setTick((n) => n + 1),
              },
            ]}
            onAction={(action, turn) => {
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
          <CodingOverviewPane
            projectRoot={project.path}
            baseBranch={activeOv?.baseBranch ?? ""}
            overview={overview}
            todayUsage={todayUsage}
            onCollapse={() => setRightOpen(false)}
            onNeedYou={onNeedYou}
            onOpenLane={openLane}
            onOpenAll={() => setView("all")}
          />
        )}
      </div>
    </div>
  );
}

/** 没登记成项目的仓库（只有工作区）原样放行：只在真是编程项目时套这一页 */
export function CodingTeamFrame({
  project,
  repoPath,
  visible,
  chromeReq = null,
  onProjectChanged,
  children,
}: {
  project: ProjectDto | null;
  repoPath: string;
  visible: boolean;
  chromeReq?: { action: string; token: number } | null;
  onProjectChanged?: (next: ProjectDto) => void;
  children: ReactNode;
}) {
  if (!project) return <>{children}</>;
  return (
    <CodingTeamView
      project={project}
      repoPath={repoPath}
      visible={visible}
      chromeReq={chromeReq}
      onProjectChanged={onProjectChanged}
    >
      {children}
    </CodingTeamView>
  );
}
