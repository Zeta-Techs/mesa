import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import {
  resolvePendingConfirmStepTarget,
  type PendingConfirmStepTarget,
} from "../step-flow";
import { useAppStore } from "../store";
import { toast } from "../toast";
import type {
  ProjectConfigReadDto,
  WorkspaceDriftDto,
  WorkspaceDto,
  WorkspaceHealthDto,
} from "../types";
import { useHumanTasks } from "./HumanTasksList";
import { Modal } from "./Modal";
import { primaryActionClass, secondaryActionClass } from "./PageFrame";
import PendingConfirmList, { type PendingConfirmHandle } from "./PendingConfirmList";

/**
 * 向后端实时重读项目配置与检索步工作区状态，按与项目页 `ProjectGroup` / `StepFlow` 完全相同的
 * `deriveStepStatus` → `stepStatusToRunStatus` 规则计算待确认文献清单目标。
 */
export async function loadPendingConfirmTarget(
  projectRoot: string,
  stepName?: string,
): Promise<PendingConfirmStepTarget | null> {
  const [cfgRead, rawWorkspaces] = await Promise.all([
    invoke<ProjectConfigReadDto>("read_project_config", { path: projectRoot }),
    invoke<WorkspaceDto[] | null>("list_workspaces"),
  ]);
  const allWorkspaces = Array.isArray(rawWorkspaces) ? rawWorkspaces : [];
  const mine = allWorkspaces.filter((w) => samePath(w.repoPath, projectRoot, IS_WINDOWS));
  const steps = cfgRead?.config?.steps ?? [];
  const candidateWs = mine.filter((w) => w.status === "active");

  const [healthPairs, driftPairs] = await Promise.all([
    Promise.all(
      candidateWs.map(async (ws) => {
        const h = await invoke<WorkspaceHealthDto | null>("workspace_health", { id: ws.id }).catch(
          () => null,
        );
        return [ws.id, h ?? undefined] as const;
      }),
    ),
    Promise.all(
      candidateWs.map(async (ws) => {
        const d = await invoke<WorkspaceDriftDto | null>("workspace_drift", { id: ws.id }).catch(
          () => null,
        );
        return [ws.id, d ?? undefined] as const;
      }),
    ),
  ]);

  return resolvePendingConfirmStepTarget({
    projectRoot,
    steps,
    workspaces: mine,
    health: Object.fromEntries(healthPairs),
    drift: Object.fromEntries(driftPairs),
    liveInputs: useAppStore.getState().terminalRunInputs,
    stepName,
    isWindows: IS_WINDOWS,
  });
}

export interface PendingConfirmModalProps {
  open: boolean;
  projectRoot: string;
  target: PendingConfirmStepTarget | null;
  refreshKey?: string;
  /** 每次写入前向后端重读配置与工作区核验目标仍属当前项目（聊天原地大窗默认开启） */
  reverifyBeforeWrite?: boolean;
  onMeta?: (meta: { count: number; busy: boolean }) => void;
  onOpenPdf?: (path: string) => void;
  onChanged?: () => void;
  onClose: () => void;
}

function PendingConfirmModalContent({
  modalRef,
  target,
  refreshKey,
  openRef,
  projectRootRef,
  onMeta,
  beforeWrite,
  onOpenPdf,
  onChanged,
}: {
  modalRef: RefObject<PendingConfirmHandle | null>;
  target: PendingConfirmStepTarget;
  refreshKey: string;
  openRef: RefObject<boolean>;
  projectRootRef: RefObject<string>;
  onMeta: (meta: { count: number; busy: boolean }) => void;
  beforeWrite: (ctx: {
    projectRoot: string;
    worktreePath: string | null;
    writeRoot: string;
  }) => Promise<boolean> | boolean;
  onOpenPdf?: (path: string) => void;
  onChanged?: () => void;
}) {
  const dummyContainerRef = useRef<HTMLElement | null>(null);
  const { checkPendingConfirmIfOpen } = useHumanTasks({
    projectPath: target.projectRoot,
    stepName: target.stepName,
    containerRef: dummyContainerRef,
    acceptDrops: false,
  });

  return (
    <PendingConfirmList
      key={`${target.projectRoot}\n${target.stepName}\n${target.dataWs?.worktreePath ?? ""}\n${target.commitToProject}`}
      ref={modalRef}
      fill
      onMeta={onMeta}
      refreshKey={refreshKey}
      worktreePath={target.dataWs?.worktreePath}
      projectRoot={target.projectRoot}
      commitToProject={target.commitToProject}
      beforeWrite={beforeWrite}
      onOpenPdf={onOpenPdf}
      onChanged={onChanged}
      onCleared={() => {
        if (!openRef.current || !samePath(projectRootRef.current, target.projectRoot, IS_WINDOWS)) {
          return;
        }
        if (target.pendingTaskTitle) {
          void checkPendingConfirmIfOpen(target.pendingTaskTitle).then(() => onChanged?.());
        }
      }}
    />
  );
}

/**
 * 项目页（StepFlow）与聊天页（RightPaneResearchSignoff）共用的「文献清单 · 核对待确认篇目」大窗组件（T04a，验收 A06）：
 * - 统一承载 `<Modal>`、`<PendingConfirmList>` 与「纳入其余 N 篇待确认 / 完成」页脚；
 * - 仅在 `open` 打开期间按需挂载 `useHumanTasks`，待确认篇目清空时自动勾选对应人工事项；
 * - 切项目时自动关闭旧可写大窗，并在每次写入前重验目标项目、步骤与写入根未发生漂移。
 */
export default function PendingConfirmModal({
  open,
  projectRoot,
  target,
  refreshKey = "",
  reverifyBeforeWrite = false,
  onMeta,
  onOpenPdf,
  onChanged,
  onClose,
}: PendingConfirmModalProps) {
  const modalRef = useRef<PendingConfirmHandle>(null);
  const [meta, setMeta] = useState<{ count: number; busy: boolean }>({ count: 0, busy: false });

  const openRef = useRef(open);
  openRef.current = open;
  const projectRootRef = useRef(projectRoot);
  projectRootRef.current = projectRoot;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // 切换项目或目标项目不匹配时立即关闭旧可写大窗，阻断跨项目误写
  useEffect(() => {
    if (!open || !target) return;
    if (!samePath(projectRoot, target.projectRoot, IS_WINDOWS)) {
      onCloseRef.current();
    }
  }, [open, projectRoot, target]);

  const handleMeta = useCallback(
    (next: { count: number; busy: boolean }) => {
      setMeta(next);
      onMeta?.(next);
    },
    [onMeta],
  );

  const verifyBeforeWrite = useCallback(
    async (ctx: { projectRoot: string; worktreePath: string | null; writeRoot: string }) => {
      if (!openRef.current || !target) return false;
      if (!samePath(projectRootRef.current, target.projectRoot, IS_WINDOWS)) {
        onCloseRef.current();
        return false;
      }
      const expectedWriteRoot = target.commitToProject
        ? target.projectRoot
        : (target.dataWs?.worktreePath ?? target.projectRoot);
      if (!samePath(ctx.writeRoot, expectedWriteRoot, IS_WINDOWS)) {
        toast("当前活跃检索副本缺少纳入清单，回退项目根仅供只读查看，不能直接改写项目根清单", "error");
        return false;
      }
      if (!reverifyBeforeWrite) return true;
      try {
        const live = await loadPendingConfirmTarget(target.projectRoot, target.stepName);
        if (!openRef.current || !samePath(projectRootRef.current, target.projectRoot, IS_WINDOWS)) {
          return false;
        }
        if (!live) {
          toast("当前项目的检索步骤已变更，已停止写入旧清单", "error");
          onCloseRef.current();
          return false;
        }
        const liveWriteRoot = live.commitToProject
          ? live.projectRoot
          : (live.dataWs?.worktreePath ?? live.projectRoot);
        if (
          live.commitToProject !== target.commitToProject ||
          !samePath(liveWriteRoot, expectedWriteRoot, IS_WINDOWS)
        ) {
          toast("检索工作区状态已变化（可能刚合并或归档），请重新打开待确认清单后再操作", "info");
          onCloseRef.current();
          return false;
        }
        return true;
      } catch (reason) {
        toast(`写入前核验检索步目标失败：${String(reason)}`, "error");
        return false;
      }
    },
    [target, reverifyBeforeWrite],
  );

  if (typeof document === "undefined") return null;

  return createPortal(
    <Modal
      open={open && target !== null}
      size="xl"
      overflow="hidden"
      panelClassName="!max-w-[min(90vw,1080px)] h-[min(86vh,860px)]"
      contentClassName="flex flex-1 flex-col overflow-hidden"
      title="文献清单 · 核对待确认篇目"
      description="支持关键词搜索、快捷筛选、按住 Shift 区间连选、原地看摘要与一键撤销；改动实时写入清单。"
      onClose={onClose}
      footer={
        <>
          {meta.count > 0 && (
            <button
              type="button"
              disabled={meta.busy}
              onClick={() => modalRef.current?.includeAll()}
              className={secondaryActionClass}
              title={`只把剩余 ${meta.count} 篇待确认改为纳入（已排除的篇目不受影响）`}
            >
              {meta.busy ? "纳入中…" : `纳入其余 ${meta.count} 篇待确认`}
            </button>
          )}
          <button type="button" onClick={onClose} className={primaryActionClass}>
            完成
          </button>
        </>
      }
    >
      {open && target && (
        <PendingConfirmModalContent
          modalRef={modalRef}
          target={target}
          refreshKey={refreshKey}
          openRef={openRef}
          projectRootRef={projectRootRef}
          onMeta={handleMeta}
          beforeWrite={verifyBeforeWrite}
          onOpenPdf={onOpenPdf}
          onChanged={onChanged}
        />
      )}
    </Modal>,
    document.body,
  );
}
