import { type RefObject } from "react";
import { LayoutList } from "lucide-react";
import { IS_WINDOWS } from "../hotkeys";
import { pathKey } from "../path-utils";
import {
  resolveOverviewTriggerAction,
  type RightPaneModule,
  type RightPaneState,
  type SessionTouchedFile,
} from "../right-pane";
import ProjectOverviewPane from "./ProjectOverviewPane";
import RightPaneOverview, {
  type RightPaneOverviewGitContext,
  type RightPaneOverviewSchedulesContext,
  type RightPaneOverviewWorkContext,
} from "./RightPaneOverview";
import type { RightPaneLiveSummary } from "./RightPaneTabBar";

const NOOP = () => {};

/** 顶栏「工作概览」自适应触发钮：右栏关闭时切独立无标签窄概览侧栏，右栏打开时自动切贴钮浮窗。 */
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
    ? "概览摘要（右栏正处理任务，自动在按钮下方以浮窗弹出）"
    : gitFileCount > 0
      ? `概览摘要（独立窄侧栏）：${gitFileCount} 个文件改动${hasLines ? `（+${gitAdd} −${gitDel}）` : ""}`
      : "概览摘要（展开/收起右侧环境与活动侧栏）";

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
 * 独立无标签窄概览侧栏（对齐 Codex「摘要」+ Claude「环境」侧栏形态，与右栏打开时的浮窗 100% 同源）：
 * - 位于 42px 顶栏下方右缘（宽 288px），不切分顶栏、不带标签条/`+`/铺满钮；
 * - 直接复用 `RightPaneOverview variant="pane"`，确保侧栏态与浮窗态信息结构完全一致；
 * - 点任一重型工具或文件行时自动收起本轻侧栏并在右侧任务工作栏打开目标视图。
 */
export function OverviewInspectorDrawer({
  open,
  projectRoot,
  cwdLabel,
  summary,
  git,
  work,
  schedules,
  touchedFiles = [],
  onOpenFile,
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
  touchedFiles?: readonly SessionTouchedFile[];
  onOpenFile?: (absPath: string, name: string) => void;
  onRunScript?: (name: string, command: string) => void;
  onSelectModule: (id: RightPaneModule) => void;
  onCloseDrawer: () => void;
}) {
  if (!open) return null;

  return (
    <aside
      data-testid="overview-inspector-drawer"
      aria-label="工作概览侧栏"
      className="flex min-h-0 w-[18rem] shrink-0 flex-col border-l border-hairline bg-canvas text-xs"
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-2.5">
        <RightPaneOverview
          variant="pane"
          open={open}
          projectRoot={projectRoot}
          cwdLabel={cwdLabel}
          summary={summary}
          git={git}
          work={work}
          schedules={schedules}
          touchedFiles={touchedFiles}
          onOpenFile={(absPath, name) => {
            onCloseDrawer();
            onOpenFile?.(absPath, name);
          }}
          onRunScript={onRunScript}
          onSelect={(mod) => {
            onCloseDrawer();
            onSelectModule(mod);
          }}
          onClose={NOOP}
        />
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
  touchedFiles = [],
  onOpenFile,
  onRunScript,
  onSelectModule,
  onOpenProjectFile,
  onOpenResearchChecklist,
  onOpenSchedules,
}: {
  projectRoot: string | null;
  active: boolean;
  summary: RightPaneLiveSummary;
  git: RightPaneOverviewGitContext | null;
  work: RightPaneOverviewWorkContext | null;
  schedules: RightPaneOverviewSchedulesContext | null;
  touchedFiles?: readonly SessionTouchedFile[];
  onOpenFile?: (absPath: string, name: string) => void;
  onRunScript?: (name: string, command: string) => void;
  onSelectModule: (id: RightPaneModule) => void;
  onOpenProjectFile: (file: { path: string; root: string; line: number | null; fromOverview?: boolean }) => void;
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
            projectRoot={null}
            cwdLabel="随手聊"
            summary={summary}
            git={git}
            work={work}
            schedules={schedules}
            touchedFiles={touchedFiles}
            onOpenFile={onOpenFile}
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
      onOpenFile={onOpenProjectFile}
      onOpenResearchChecklist={onOpenResearchChecklist}
      onOpenSchedules={onOpenSchedules}
    />
  );
}
