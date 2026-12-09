import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { safeListen } from "../safe-listen";
import {
  AlertTriangle,
  CheckCircle2,
  GitBranch,
  Plus,
  RotateCw,
  Square,
  Wrench,
} from "lucide-react";
import { IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import { usePolling } from "../polling";
import { useAppStore } from "../store";
import { toast } from "../toast";
import { askOwnersInGroup } from "../group-ask-run";
import { launchSpecialistTask, stopSpecialistTask } from "../specialist-run";
import type { ExpertDto } from "../experts";
import {
  ASSISTANT_WORK_SLOT,
  isExpertTaskPendingConfirm,
  type SpecialistTaskDto,
} from "../p5-group";
import type { AssistantTurn } from "../project-assistant-run";
import type { ProjectDto } from "../types";
import type { EmbeddedExpertTarget } from "./ProjectAssistantPanel";
import AddExpertModal from "./AddExpertModal";
import {
  compactPrimaryActionClass,
  ghostActionClass,
  secondaryActionClass,
} from "./PageFrame";

export function isWritableExpert(exp: Pick<ExpertDto, "role" | "permission">): boolean {
  return exp.role === "specialist" && exp.permission === "work";
}

function summarizeTaskTitle(text: string): string {
  const firstLine = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? text.trim();
  return firstLine.length <= 36 ? firstLine : `${firstLine.slice(0, 36)}…`;
}

/**
 * 岗位并行「项目专家团」共用状态（CodingTeamView 与 GoalsTeamView 共享）：
 * - 拉取 `.ccode/experts/*.md` 岗位清单与 `specialist_tasks.jsonl` 并行单路任务台账；
 * - 自动认领并拉起统筹经 `run_own` 登记的专家任务；
 * - 提供群内 `@岗位专家` 多人只读问答（含受控单跳接棒）与 `@动手专家 → 交给他做` 并行隔离拉起。
 */
export function useRoleTeamState({
  project,
  visible,
  onChanged,
}: {
  project: ProjectDto;
  visible: boolean;
  onChanged?: () => void;
}) {
  const profiles = useAppStore((s) => s.profiles);
  const [experts, setExperts] = useState<ExpertDto[]>([]);
  const [specialistTasks, setSpecialistTasks] = useState<SpecialistTaskDto[]>([]);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const launchingIdsRef = useRef<Set<string>>(new Set());

  const reload = useCallback(async () => {
    try {
      const [expList, taskList] = await Promise.all([
        invoke<ExpertDto[]>("experts_list", { projectRoot: project.path }).catch(() => [] as ExpertDto[]),
        invoke<SpecialistTaskDto[]>("specialist_task_list", { projectRoot: project.path }).catch(
          () => [] as SpecialistTaskDto[],
        ),
      ]);
      setExperts((prev) => (JSON.stringify(prev) === JSON.stringify(expList) ? prev : expList));
      setSpecialistTasks((prev) =>
        JSON.stringify(prev) === JSON.stringify(taskList) ? prev : taskList,
      );
    } catch {
      /* 读取失败不弹窗阻断 */
    }
  }, [project.path]);

  useEffect(() => {
    void reload();
  }, [reload]);

  usePolling(() => reload(), visible ? 5000 : null);

  useEffect(() => {
    return safeListen<{ projectRoot: string }>("goal-review-ready", (e) => {
      if (samePath(e.payload.projectRoot, project.path, IS_WINDOWS)) void reload();
    });
  }, [reload, project.path]);

  // 仅对 §26.4「助手自己的活」（assistant#work）保持自动认领隔离副本开工；
  // `run_own(expert=…)` 派给专家的任务（ownerSlot 为 `expert:*`）不得越权自动开分支/开副本，
  // 留待下方确认卡由用户点「确认开工」再启动（守「编程开工单一张开一条、人点才开」）。
  useEffect(() => {
    const pending = specialistTasks.filter(
      (t) =>
        t.status === "active" &&
        t.ownerSlot === ASSISTANT_WORK_SLOT &&
        !t.goalTaskId &&
        !t.launchClaimedAt &&
        !t.launchError &&
        !launchingIdsRef.current.has(t.id),
    );
    if (pending.length === 0) return;
    for (const task of pending) {
      launchingIdsRef.current.add(task.id);
      void launchSpecialistTask({ task, projectPath: project.path, project })
        .then((note) => {
          if (note) toast(`已启动「${task.ownerName}」：${task.title}`, "success");
          void reload();
          onChanged?.();
        })
        .catch((reason) => {
          toast(`启动「${task.ownerName}」失败：${String(reason)}`, "error");
          void reload();
        })
        .finally(() => {
          launchingIdsRef.current.delete(task.id);
        });
    }
  }, [specialistTasks, project, reload, onChanged]);

  const embeddedExperts: EmbeddedExpertTarget[] = useMemo(
    () =>
      experts.map((exp) => ({
        id: exp.id,
        name: exp.name,
        avatar: exp.name.trim().slice(0, 1) || "专",
        summary: exp.summary,
        canWork: isWritableExpert(exp),
      })),
    [experts],
  );

  const handleAskExperts = useCallback(
    async (
      _stepIndexes: number[],
      question: string,
      recent: AssistantTurn[],
      onStream?: (update: {
        key: string;
        stepIndex: number;
        shortName: string;
        step?: string;
        text?: string;
      }) => void,
      expertIds?: string[],
      cancelHandle?: { cancelled: boolean; streamIds: Set<string> },
    ): Promise<AssistantTurn[]> => {
      const { turns, failures } = await askOwnersInGroup({
        project,
        members: [],
        stepIndexes: [],
        experts: experts.map((e) => ({ id: e.id, name: e.name })),
        expertIds: expertIds ?? [],
        question,
        recentTurns: recent,
        profiles,
        allowHandoff: true,
        cancelHandle,
        onStream,
      });
      if (!cancelHandle?.cancelled) {
        for (const f of failures) toast(`「${f.shortName}」没答上：${f.reason}`, "error");
      }
      if (turns.length > 0) void reload();
      return turns;
    },
    [project, experts, profiles, reload],
  );

  const handleAssignExpert = useCallback(
    async (expertId: string, text: string): Promise<boolean> => {
      const exp = experts.find((e) => e.id === expertId);
      const trimmed = text.trim();
      if (!exp || !trimmed) return false;
      if (!isWritableExpert(exp)) {
        toast(`「${exp.name}」是只读顾问，不能派发动手任务，直接回车问他意见即可`, "info");
        return false;
      }
      try {
        const title = summarizeTaskTitle(trimmed);
        const task = await invoke<SpecialistTaskDto>("specialist_task_dispatch", {
          projectRoot: project.path,
          expertId: exp.id,
          title,
          instructions: trimmed,
          deliver: exp.deliver || null,
        });
        launchingIdsRef.current.add(task.id);
        let note = `已交给「${exp.name}」在隔离目录并行执行`;
        try {
          const launched = await launchSpecialistTask({ task, projectPath: project.path, project });
          if (launched) note = launched;
        } finally {
          launchingIdsRef.current.delete(task.id);
        }
        await invoke("assistant_log_append_member", {
          projectRoot: project.path,
          question: `@${exp.name} ${trimmed}`,
          answer: note,
          member: {
            stepIndex: 0,
            name: exp.name,
            shortName: exp.name,
            modelLabel: project.workMode === "coding" ? "独立分支并行" : "隔离目录并行",
            how: "inbox_assign",
            askId: `spec-${Date.now().toString(36)}-${exp.id}`,
            expertId: exp.id,
          },
          costUsd: null,
        }).catch(() => {});
        useAppStore.getState().bumpAssistantEchoTick();
        toast(note, "success");
        await reload();
        onChanged?.();
        return true;
      } catch (reason) {
        toast(`派给「${exp.name}」失败：${String(reason)}`, "error");
        await reload();
        return false;
      }
    },
    [experts, project, reload, onChanged],
  );

  const handleApproveTask = useCallback(
    async (task: SpecialistTaskDto) => {
      if (busyTaskId || launchingIdsRef.current.has(task.id)) return;
      setBusyTaskId(task.id);
      launchingIdsRef.current.add(task.id);
      try {
        const note = await launchSpecialistTask({
          task,
          projectPath: project.path,
          project,
        });
        toast(note || `已启动「${task.ownerName}」：${task.title}`, "success");
        await reload();
        onChanged?.();
      } catch (reason) {
        toast(`启动「${task.ownerName}」失败：${String(reason)}`, "error");
        await reload();
      } finally {
        launchingIdsRef.current.delete(task.id);
        setBusyTaskId(null);
      }
    },
    [busyTaskId, project, reload, onChanged],
  );

  const handleRetryTask = useCallback(
    async (task: SpecialistTaskDto) => {
      if (busyTaskId) return;
      setBusyTaskId(task.id);
      try {
        const note = await launchSpecialistTask({
          task,
          projectPath: project.path,
          project,
          retry: true,
        });
        toast(note || `已重新启动「${task.ownerName}」`, "success");
        await reload();
        onChanged?.();
      } catch (reason) {
        toast(`重试失败：${String(reason)}`, "error");
        await reload();
      } finally {
        setBusyTaskId(null);
      }
    },
    [busyTaskId, project, reload, onChanged],
  );

  const handleStopTask = useCallback(
    async (task: SpecialistTaskDto) => {
      if (busyTaskId) return;
      setBusyTaskId(task.id);
      try {
        await stopSpecialistTask(task, project.path);
        toast(`已停下「${task.ownerName}」这一路任务`, "info");
        await reload();
        onChanged?.();
      } catch (reason) {
        toast(`停下失败：${String(reason)}`, "error");
      } finally {
        setBusyTaskId(null);
      }
    },
    [busyTaskId, project.path, reload, onChanged],
  );

  const handleResolveTask = useCallback(
    async (task: SpecialistTaskDto, status: "done" | "stopped") => {
      if (busyTaskId) return;
      setBusyTaskId(task.id);
      try {
        await invoke("specialist_task_resolve", {
          projectRoot: project.path,
          taskId: task.id,
          status,
        });
        toast(status === "done" ? `已完结「${task.ownerName}」这一路任务` : "已关闭该任务", "info");
        await reload();
        onChanged?.();
      } catch (reason) {
        toast(`更新任务状态失败：${String(reason)}`, "error");
      } finally {
        setBusyTaskId(null);
      }
    },
    [busyTaskId, project.path, reload, onChanged],
  );

  return {
    experts,
    specialistTasks,
    embeddedExperts,
    busyTaskId,
    reload,
    handleAskExperts,
    handleAssignExpert,
    handleApproveTask,
    handleRetryTask,
    handleStopTask,
    handleResolveTask,
  };
}

/**
 * 项目专家团顶部的岗位成员条：展示每位岗位 Bot 的角色（只读/动手）与实时在办状态，
 * 点任意成员立刻在群输入框点名 `@他`，末尾提供「＋ 添加专家」。
 */
export function RoleRosterBar({
  project,
  experts,
  specialistTasks,
  onMentionExpert,
  onExpertsChanged,
}: {
  project: ProjectDto;
  experts: readonly ExpertDto[];
  specialistTasks: readonly SpecialistTaskDto[];
  onMentionExpert: (expertId: string) => void;
  onExpertsChanged: () => void;
}) {
  const [addOpen, setAddOpen] = useState(false);

  if (experts.length === 0) return null;

  const activeBySlot = new Map<string, SpecialistTaskDto>();
  for (const t of specialistTasks) {
    if (t.status === "active" && !activeBySlot.has(t.ownerSlot)) {
      activeBySlot.set(t.ownerSlot, t);
    }
  }

  return (
    <div
      aria-label="岗位专家成员"
      className="flex shrink-0 items-center gap-2 border-b border-hairline bg-canvas/80 px-3.5 py-1.5 text-xs"
    >
      <span className="shrink-0 text-micro font-medium text-l4">岗位专家</span>
      <div className="ccode-rail-scroll flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
        {experts.map((exp) => {
          const canWork = isWritableExpert(exp);
          const task = activeBySlot.get(`expert:${exp.id}`) ?? null;
          const isReview = task?.goalStatus === "pending_review";
          const isErr = Boolean(task?.launchError || task?.goalStatus === "failed");
          const isPendingConfirm = Boolean(task && isExpertTaskPendingConfirm(task));
          const isRunning = Boolean(task && !isReview && !isErr && !isPendingConfirm);
          return (
            <button
              key={exp.id}
              type="button"
              onClick={() => onMentionExpert(exp.id)}
              title={`${exp.name}（${canWork ? "动手专家 · 可并行隔离干活" : "只读顾问 · 随时点名咨询"}）\n${exp.summary}\n点击在群里 @${exp.name}`}
              className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors ${
                isReview
                  ? "border-ok-text/35 bg-ok/10 text-l1 hover:bg-ok/15"
                  : isPendingConfirm
                    ? "border-warn-text/35 bg-canvas text-l1 hover:bg-hover"
                    : isRunning
                      ? "border-cta-bd/40 bg-cta-soft text-l1 hover:brightness-105"
                      : isErr
                        ? "border-err-text/35 bg-canvas text-l1 hover:bg-hover"
                        : "border-hairline bg-inset/40 text-l2 hover:border-field hover:bg-hover hover:text-l1"
              }`}
            >
              <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-canvas text-micro font-medium text-l1">
                {exp.name.trim().slice(0, 1) || "专"}
              </span>
              <span className="font-medium">{exp.name}</span>
              <span className={`text-micro ${canWork ? "text-cta" : "text-l4"}`}>
                {canWork ? "动手" : "只读"}
              </span>
              {isPendingConfirm && (
                <span className="size-1.5 rounded-full bg-warn-text" aria-label="待确认开工" />
              )}
              {isRunning && (
                <span className="size-1.5 animate-pulse rounded-full bg-cta" aria-label="干活中" />
              )}
              {isReview && (
                <span className="size-1.5 rounded-full bg-ok-text" aria-label="待验收" />
              )}
              {isErr && (
                <span className="size-1.5 rounded-full bg-err-text" aria-label="出错" />
              )}
            </button>
          );
        })}
        {experts.length < 6 && (
          <button
            type="button"
            onClick={() => setAddOpen(true)}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-dashed border-hairline px-2.5 text-micro text-l3 transition-colors hover:border-field hover:bg-hover hover:text-l1"
            title="给当前项目再请一位只读顾问或动手专家"
          >
            <Plus size={11} strokeWidth={2} aria-hidden="true" />
            <span>添加专家</span>
          </button>
        )}
      </div>

      <AddExpertModal
        open={addOpen}
        projectRoot={project.path}
        existing={experts}
        workMode={project.workMode ?? "office"}
        allowSpecialist
        onClose={() => setAddOpen(false)}
        onSaved={() => {
          setAddOpen(false);
          onExpertsChanged();
        }}
      />
    </div>
  );
}

/**
 * 岗位专家团对话流底部的并行任务实况条：
 * 集中展示当前正在并行干活、在独立分支运行、已交差待验收或启动异常的岗位专家任务，
 * 支持直接在群里「去验收写回 / 进分支 / 看改动 / 停下 / 重试 / 标记完结」。
 */
export function SpecialistActivityStrip({
  tasks,
  busyTaskId,
  onReviewGoal,
  onOpenBranch,
  onOpenBranchChanges,
  onApprove,
  onRetry,
  onStop,
  onMarkDone,
}: {
  tasks: readonly SpecialistTaskDto[];
  busyTaskId: string | null;
  onReviewGoal?: (goalTaskId: string) => void;
  onOpenBranch?: (worktreePath: string, title: string) => void;
  onOpenBranchChanges?: (worktreePath: string, title: string) => void;
  onApprove?: (task: SpecialistTaskDto) => void;
  onRetry: (task: SpecialistTaskDto) => void;
  onStop: (task: SpecialistTaskDto) => void;
  onMarkDone: (task: SpecialistTaskDto) => void;
}) {
  const active = tasks.filter((t) => t.status === "active");
  if (active.length === 0) return null;
  const pendingConfirmCount = active.filter(isExpertTaskPendingConfirm).length;
  const runningCount = active.length - pendingConfirmCount;
  const countLabel =
    pendingConfirmCount === 0
      ? `${active.length} 路进行中`
      : runningCount === 0
        ? `${pendingConfirmCount} 项待你确认开工`
        : `${runningCount} 路进行中 · ${pendingConfirmCount} 项待确认`;

  return (
    <section
      aria-label="专家并行任务实况"
      className="space-y-2 rounded-xl border border-hairline bg-inset/35 px-3 py-2.5 text-xs"
    >
      <div className="flex items-center justify-between gap-2 text-micro text-l3">
        <span className="inline-flex items-center gap-1.5 font-medium text-l2">
          <Wrench size={12} strokeWidth={1.8} aria-hidden="true" />
          <span>岗位专家并行实况</span>
        </span>
        <span className="text-l4">{countLabel}</span>
      </div>
      <ul className="space-y-1.5">
        {active.map((task) => {
          const busy = busyTaskId === task.id;
          const branchPath = task.goalTaskId?.startsWith("branch:")
            ? task.goalTaskId.slice("branch:".length)
            : null;
          const isPendingConfirm = isExpertTaskPendingConfirm(task);
          const isReview = task.goalStatus === "pending_review" && Boolean(task.goalTaskId && !branchPath);
          const isProblem = Boolean(task.launchError || task.goalStatus === "failed" || task.goalStatus === "stopped");
          const isBranch = Boolean(branchPath);

          return (
            <li
              key={task.id}
              className={`flex flex-wrap items-center gap-2 rounded-lg border px-2.5 py-2 ${
                isReview
                  ? "border-ok-text/30 bg-canvas/85"
                  : isPendingConfirm
                    ? "border-warn-text/35 bg-canvas/85"
                    : isProblem
                      ? "border-err-text/35 bg-canvas/85"
                      : "border-hairline bg-canvas/75"
              }`}
            >
              <span
                className={`inline-flex size-6 shrink-0 items-center justify-center rounded-md text-micro font-medium ${
                  isReview
                    ? "bg-ok/15 text-ok-text"
                    : isPendingConfirm
                      ? "bg-warn-text/15 text-warn-text"
                      : isProblem
                        ? "bg-err-text/15 text-err-text"
                        : "bg-cta/15 text-cta"
                }`}
              >
                {task.ownerName.trim().slice(0, 1) || "专"}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-l1">{task.ownerName}</span>
                  {isPendingConfirm ? (
                    <span className="inline-flex items-center gap-1 text-micro text-warn-text">
                      待你确认开工
                    </span>
                  ) : isReview ? (
                    <span className="inline-flex items-center gap-1 text-micro text-ok-text">
                      <CheckCircle2 size={11} strokeWidth={2} aria-hidden="true" />
                      已交差 · 待验收
                    </span>
                  ) : isProblem ? (
                    <span className="inline-flex items-center gap-1 text-micro text-err-text">
                      <AlertTriangle size={11} strokeWidth={2} aria-hidden="true" />
                      {task.launchError ? "启动失败" : "已中断"}
                    </span>
                  ) : isBranch ? (
                    <span className="inline-flex items-center gap-1 text-micro text-cta">
                      <GitBranch size={11} strokeWidth={1.8} aria-hidden="true" />
                      独立分支施工中
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-micro text-cta">
                      <span className="size-1.5 animate-pulse rounded-full bg-cta" aria-hidden="true" />
                      隔离目录并行中
                    </span>
                  )}
                </div>
                <p className="mt-0.5 truncate text-micro text-l3" title={task.launchError || task.instructions || task.title}>
                  {task.launchError ? `${task.title} · ${task.launchError}` : task.title}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {isPendingConfirm && onApprove && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onApprove(task)}
                    className={compactPrimaryActionClass}
                  >
                    确认开工
                  </button>
                )}
                {isPendingConfirm && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onStop(task)}
                    className={ghostActionClass}
                  >
                    取消
                  </button>
                )}
                {isReview && onReviewGoal && task.goalTaskId && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onReviewGoal(task.goalTaskId!)}
                    className={compactPrimaryActionClass}
                  >
                    去验收写回
                  </button>
                )}
                {isBranch && branchPath && onOpenBranch && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onOpenBranch(branchPath, task.title)}
                    className={secondaryActionClass}
                  >
                    进分支
                  </button>
                )}
                {isBranch && branchPath && onOpenBranchChanges && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onOpenBranchChanges(branchPath, task.title)}
                    className={ghostActionClass}
                  >
                    看改动
                  </button>
                )}
                {isBranch && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onMarkDone(task)}
                    className={ghostActionClass}
                  >
                    标记完结
                  </button>
                )}
                {isProblem && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onRetry(task)}
                    className={`${secondaryActionClass} gap-1`}
                  >
                    <RotateCw size={11} strokeWidth={2} aria-hidden="true" />
                    <span>重试</span>
                  </button>
                )}
                {!isBranch && !isReview && !isPendingConfirm && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onStop(task)}
                    className={`${ghostActionClass} gap-1`}
                  >
                    <Square size={10} strokeWidth={2} aria-hidden="true" />
                    <span>停下</span>
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
