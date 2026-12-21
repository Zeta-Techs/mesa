import { type RefObject } from "react";
import {
  Brain,
  ChevronRight,
  ClipboardCheck,
  Clock3,
  FileText,
  Folder,
  LayoutList,
  SlidersHorizontal,
} from "lucide-react";
import { IS_WINDOWS } from "../hotkeys";
import { pathKey } from "../path-utils";
import {
  resolveOverviewTriggerAction,
  type RightPaneModule,
  type RightPaneState,
} from "../right-pane";
import { frequencyLabel, nextRunLabel } from "../schedule-tasks";
import { useAppStore } from "../store";
import ProjectOverviewPane from "./ProjectOverviewPane";
import RightPaneOverview, {
  type RightPaneOverviewGitContext,
  type RightPaneOverviewSchedulesContext,
  type RightPaneOverviewWorkContext,
} from "./RightPaneOverview";
import type { RightPaneLiveSummary } from "./RightPaneTabBar";

const NOOP = () => {};

function shortDisplayPath(raw: string): string {
  const clean = raw.trim();
  if (!clean || clean === "~") return clean;
  if (clean.length <= 32) return clean;
  const sep = clean.includes("\\") ? "\\" : "/";
  const parts = clean.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return clean;
  return `${parts[0]}${sep}…${sep}${parts[parts.length - 1]}`;
}

/** 顶栏「工作概览」自适应触发钮：右栏关闭时切独立无标签窄概览侧栏，右栏打开时自动切轻量浮窗。 */
export function OverviewTriggerButton({
  buttonRef,
  rightPane,
  drawerOpen,
  popoverOpen,
  gitFileCount,
  gitAdd,
  gitDel,
  onToggleDrawer,
  onTogglePopover,
}: {
  buttonRef: RefObject<HTMLButtonElement | null>;
  rightPane: Pick<RightPaneState, "open" | "active">;
  drawerOpen: boolean;
  popoverOpen: boolean;
  gitFileCount: number;
  gitAdd: number;
  gitDel: number;
  onToggleDrawer: () => void;
  onTogglePopover: (anchor: { right: number; bottom: number }) => void;
}) {
  const rightBusy = rightPane.open;
  const active = rightBusy ? popoverOpen : drawerOpen;
  const hasLines = gitAdd > 0 || gitDel > 0;
  const title = rightBusy
    ? "工作概览（右栏正处理任务，自动以轻量浮窗弹出）"
    : gitFileCount > 0
      ? `工作概览（独立轻侧栏）：${gitFileCount} 个文件改动${hasLines ? `（+${gitAdd} −${gitDel}）` : ""}`
      : "工作概览（展开/收起右侧环境与活动侧栏）";

  return (
    <button
      ref={buttonRef}
      type="button"
      data-testid="overview-trigger-btn"
      onClick={(e) => {
        const action = resolveOverviewTriggerAction(rightPane);
        if (action === "toggle_drawer") {
          onToggleDrawer();
        } else {
          const r = e.currentTarget.getBoundingClientRect();
          onTogglePopover({ right: r.right, bottom: r.bottom });
        }
      }}
      aria-haspopup={rightBusy ? "menu" : undefined}
      aria-expanded={active}
      aria-pressed={!rightBusy && drawerOpen}
      title={title}
      aria-label="工作概览"
      className={`flex size-7 items-center justify-center rounded-md transition-colors ${
        active ? "bg-seg-sel text-l1" : "text-l2 hover:bg-hover hover:text-l1"
      }`}
    >
      <LayoutList size={15} strokeWidth={1.5} aria-hidden="true" />
    </button>
  );
}

/**
 * 独立无标签窄概览侧栏（对齐 Claude Desktop 环境/活动侧栏形态）：
 * - 位于 42px 顶栏下方右缘（宽 296px），不带任务栏顶条/标签/`+`/铺满按钮，不占用右栏任务状态；
 * - 平铺极简分区：环境（目录 / 分支 / 规则与记忆 / 项目设置）→ 更改（+N −M 与快速提交）→ 定时任务与项目全貌 → 快捷工作面板与子 Agent/后台活动；
 * - 点任一重型工具行（改动/文件/终端/预览/侧边对话/科研清单/定时详情/后台任务）自动收起本轻侧栏并在右侧任务工作栏展开对应页签。
 */
export function OverviewInspectorDrawer({
  open,
  projectRoot,
  cwdLabel,
  summary,
  git,
  work,
  schedules,
  onRunScript,
  onSelectModule,
  onCloseDrawer,
}: {
  open: boolean;
  projectRoot: string | null;
  cwdLabel: string;
  summary: RightPaneLiveSummary;
  git: RightPaneOverviewGitContext | null;
  work: RightPaneOverviewWorkContext | null;
  schedules: RightPaneOverviewSchedulesContext | null;
  onRunScript?: (name: string, command: string) => void;
  onSelectModule: (id: RightPaneModule) => void;
  onCloseDrawer: () => void;
}) {
  if (!open) return null;

  const activeDir = git?.cwd?.trim() || "";
  const isScratch = Boolean(git?.isScratch || !projectRoot);
  const projectSchedules = schedules?.items ?? [];

  const openModuleFromDrawer = (id: RightPaneModule) => {
    onCloseDrawer();
    onSelectModule(id);
  };

  const openProjectTab = (tab: "general" | "rules" | "agents" | "schedules" | "flow" | "manage") => {
    if (!projectRoot) return;
    useAppStore.getState().setProjectSettingsReq({ path: projectRoot, tab, nonce: Date.now() });
  };

  return (
    <aside
      data-testid="overview-inspector-drawer"
      aria-label="工作概览侧栏"
      className="flex min-h-0 w-[18.5rem] shrink-0 flex-col border-l border-hairline bg-canvas text-xs"
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {/* 1. 环境：位置 / 指令与记忆 / 项目设置 */}
        <section className="pb-2.5">
          <div className="px-2 pb-1.5 text-micro font-medium text-l3">环境</div>
          <div className="space-y-0.5">
            <button
              type="button"
              onClick={() => openModuleFromDrawer("files")}
              title={activeDir || cwdLabel}
              className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
            >
              <Folder size={14} strokeWidth={1.7} className="shrink-0 text-l3" aria-hidden="true" />
              <span className="shrink-0 font-medium">{cwdLabel}</span>
              {activeDir && activeDir !== "~" && (
                <span className="min-w-0 flex-1 truncate text-micro text-l4">
                  {shortDisplayPath(activeDir)}
                </span>
              )}
            </button>

            {!isScratch && projectRoot && (
              <>
                <button
                  type="button"
                  onClick={() => openProjectTab("rules")}
                  className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
                >
                  <FileText size={14} strokeWidth={1.7} className="shrink-0 text-l3" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">指令与规则</span>
                  <ChevronRight size={12} className="shrink-0 text-l4" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => openProjectTab("rules")}
                  className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
                >
                  <Brain size={14} strokeWidth={1.7} className="shrink-0 text-l3" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">项目记忆</span>
                  <ChevronRight size={12} className="shrink-0 text-l4" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => openProjectTab("general")}
                  className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
                >
                  <SlidersHorizontal size={14} strokeWidth={1.7} className="shrink-0 text-l3" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">项目设置与模型偏好</span>
                  <ChevronRight size={12} className="shrink-0 text-l4" aria-hidden="true" />
                </button>
              </>
            )}
          </div>
        </section>

        {/* 2. 项目全貌与定时任务（仅已登记项目） */}
        {!isScratch && projectRoot && (
          <section className="border-t border-hairline py-2.5">
            <div className="mb-1 flex items-center justify-between px-2">
              <span className="text-micro font-medium text-l3">项目与定时</span>
              <button
                type="button"
                data-testid="inspector-open-full-overview"
                onClick={() => openModuleFromDrawer("overview")}
                className="text-micro text-l4 transition-colors hover:text-l1"
              >
                完整全貌 ›
              </button>
            </div>
            <div className="space-y-0.5">
              <button
                type="button"
                onClick={() => openModuleFromDrawer("research")}
                className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
              >
                <ClipboardCheck size={14} strokeWidth={1.7} className="shrink-0 text-l3" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">任务清单与签字</span>
                <ChevronRight size={12} className="shrink-0 text-l4" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => openModuleFromDrawer("schedules")}
                className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
              >
                <Clock3 size={14} strokeWidth={1.7} className="shrink-0 text-l3" aria-hidden="true" />
                <span className="shrink-0">定时任务</span>
                <span className="ml-auto flex shrink-0 items-center gap-1 text-micro text-l4 tabular-nums">
                  {summary.activeScheduleCount && summary.activeScheduleCount > 0 ? (
                    <span className="text-ok-text">
                      {summary.activeScheduleCount} 已开启
                    </span>
                  ) : projectSchedules.length > 0 ? (
                    <span>{projectSchedules.length} 条</span>
                  ) : (
                    <span>管理</span>
                  )}
                  <ChevronRight size={12} className="shrink-0 text-l4" aria-hidden="true" />
                </span>
              </button>
              {projectSchedules.slice(0, 3).map((sched) => {
                const timing =
                  nextRunLabel(sched) ??
                  (sched.enabled
                    ? frequencyLabel(
                        sched.frequency,
                        sched.weekday ?? null,
                        sched.hour,
                        sched.minute,
                        sched.intervalHours ?? null,
                      )
                    : "已暂停");
                return (
                  <button
                    key={sched.id}
                    type="button"
                    onClick={() => openModuleFromDrawer("schedules")}
                    title={`${sched.name} · ${timing}`}
                    className="flex h-7 w-full items-center gap-2 rounded-lg pl-7 pr-2 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
                  >
                    <span
                      className={`size-1.5 shrink-0 rounded-full ${
                        sched.enabled ? "bg-ok-text" : "bg-l4/60"
                      }`}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate">{sched.name}</span>
                    <span className="shrink-0 whitespace-nowrap text-micro text-l4">{timing}</span>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* 3. 工作区视图、外部打开、Git 分支/提交与后台活动（复用 RightPaneOverview 零冗余实况） */}
        <section className="border-t border-hairline pt-2.5">
          <div className="px-2 pb-1 text-micro font-medium text-l3">工作区与更改</div>
          <RightPaneOverview
            variant="pane"
            open={open}
            hideSchedulesSection
            summary={summary}
            git={git}
            work={work}
            schedules={null}
            onRunScript={onRunScript}
            onSelect={openModuleFromDrawer}
            onClose={NOOP}
          />
        </section>
      </div>
    </aside>
  );
}

/** 右侧任务工作栏内的「项目概览」完整页签（由 `+ → 概览`、项目路由或轻侧栏「完整全貌 ›」进入）。 */
export default function RightPaneOverviewPane({
  projectRoot,
  active,
  summary,
  git,
  work,
  schedules,
  onRunScript,
  onSelectModule,
  onOpenFile,
  onOpenResearchChecklist,
  onOpenSchedules,
}: {
  projectRoot: string | null;
  active: boolean;
  summary: RightPaneLiveSummary;
  git: RightPaneOverviewGitContext | null;
  work: RightPaneOverviewWorkContext | null;
  schedules: RightPaneOverviewSchedulesContext | null;
  onRunScript?: (name: string, command: string) => void;
  onSelectModule: (id: RightPaneModule) => void;
  onOpenFile: (file: { path: string; root: string; line: number | null; fromOverview?: boolean }) => void;
  onOpenResearchChecklist: () => void;
  onOpenSchedules: () => void;
}) {
  if (!projectRoot) {
    return (
      <div
        data-testid="right-pane-overview-scratch"
        className="flex min-h-0 flex-1 flex-col bg-canvas text-xs"
      >
        <div className="flex shrink-0 items-center gap-1.5 border-b border-hairline px-3.5 py-2.5">
          <LayoutList size={14} className="shrink-0 text-l3" aria-hidden="true" />
          <span className="truncate font-medium text-l1">工作概览</span>
        </div>
        <div className="min-h-0 flex-1 overflow-auto p-3">
          <RightPaneOverview
            variant="pane"
            open={active}
            summary={summary}
            git={git}
            work={work}
            schedules={schedules}
            onRunScript={onRunScript}
            onSelect={onSelectModule}
            onClose={NOOP}
          />
        </div>
      </div>
    );
  }

  return (
    <ProjectOverviewPane
      key={`overview-${pathKey(projectRoot, IS_WINDOWS)}`}
      projectRoot={projectRoot}
      active={active}
      onOpenFile={onOpenFile}
      onOpenResearchChecklist={onOpenResearchChecklist}
      onOpenSchedules={onOpenSchedules}
    />
  );
}
