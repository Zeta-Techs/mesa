import { type RefObject } from "react";
import { LayoutList } from "lucide-react";
import { IS_WINDOWS } from "../hotkeys";
import { pathKey } from "../path-utils";
import {
  resolveOverviewTriggerAction,
  type RightPaneModule,
  type RightPaneState,
} from "../right-pane";
import ProjectOverviewPane from "./ProjectOverviewPane";
import RightPaneOverview, {
  type RightPaneOverviewGitContext,
  type RightPaneOverviewSchedulesContext,
  type RightPaneOverviewWorkContext,
} from "./RightPaneOverview";
import type { RightPaneLiveSummary } from "./RightPaneTabBar";

const NOOP = () => {};

/** 顶栏「工作概览」自适应触发钮：右栏空闲时以侧栏展开/收起，右栏有任务时自动切为右上角浮窗。 */
export function OverviewTriggerButton({
  buttonRef,
  rightPane,
  popoverOpen,
  gitFileCount,
  gitAdd,
  gitDel,
  onOpenPane,
  onCollapsePane,
  onTogglePopover,
}: {
  buttonRef: RefObject<HTMLButtonElement | null>;
  rightPane: Pick<RightPaneState, "open" | "active">;
  popoverOpen: boolean;
  gitFileCount: number;
  gitAdd: number;
  gitDel: number;
  onOpenPane: () => void;
  onCollapsePane: () => void;
  onTogglePopover: (anchor: { right: number; bottom: number }) => void;
}) {
  const paneShowingOverview = rightPane.open && rightPane.active === "overview";
  const rightBusyOther =
    rightPane.open && rightPane.active !== "overview" && rightPane.active !== "empty";
  const hasLines = gitAdd > 0 || gitDel > 0;
  const title = rightBusyOther
    ? "工作概览（右栏忙碌时以浮窗弹出，不打断当前侧栏任务）"
    : gitFileCount > 0
      ? `工作概览（侧栏展开）：${gitFileCount} 个文件改动${hasLines ? `（+${gitAdd} −${gitDel}）` : ""}`
      : "工作概览（右栏空闲时以侧栏展开完整概览与快捷工具）";

  return (
    <button
      ref={buttonRef}
      type="button"
      onClick={(e) => {
        const action = resolveOverviewTriggerAction(rightPane);
        if (action === "open_pane") {
          onOpenPane();
        } else if (action === "collapse_pane") {
          onCollapsePane();
        } else {
          const r = e.currentTarget.getBoundingClientRect();
          onTogglePopover({ right: r.right, bottom: r.bottom });
        }
      }}
      aria-haspopup={rightBusyOther ? "menu" : undefined}
      aria-expanded={popoverOpen || paneShowingOverview}
      aria-pressed={paneShowingOverview}
      title={title}
      aria-label="工作概览"
      className={`flex size-7 items-center justify-center rounded-md transition-colors ${
        popoverOpen || paneShowingOverview
          ? "bg-seg-sel text-l1"
          : "text-l2 hover:bg-hover hover:text-l1"
      }`}
    >
      <LayoutList size={15} strokeWidth={1.5} aria-hidden="true" />
    </button>
  );
}

/**
 * 统一右侧栏「工作概览」面板（右栏空闲时由顶栏「工作概览」按钮直接展开，或在浮窗中点「固定到右栏」切入）：
 * - 已登记项目：单滚动区融合「工作区快捷与 Git/后台」（RightPaneOverview variant="pane"）与完整「项目全貌」（ProjectOverviewPane，含目标、阶段、资料数、决定、需重核、定时任务与人工事项）；
 * - 随手聊 / 非项目目录：同样展示干净的快捷工作区、外部编辑器、子 Agent 与后台任务，告别空白占位。
 */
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
  const toolsCard = (
    <RightPaneOverview
      variant="pane"
      open={active}
      hideSchedulesSection={Boolean(projectRoot)}
      summary={summary}
      git={git}
      work={work}
      schedules={projectRoot ? null : schedules}
      onRunScript={onRunScript}
      onSelect={onSelectModule}
      onClose={NOOP}
    />
  );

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
        <div className="min-h-0 flex-1 space-y-3 overflow-auto p-3">{toolsCard}</div>
      </div>
    );
  }

  return (
    <ProjectOverviewPane
      key={`overview-${pathKey(projectRoot, IS_WINDOWS)}`}
      projectRoot={projectRoot}
      active={active}
      topSlot={toolsCard}
      onOpenFile={onOpenFile}
      onOpenResearchChecklist={onOpenResearchChecklist}
      onOpenSchedules={onOpenSchedules}
    />
  );
}
