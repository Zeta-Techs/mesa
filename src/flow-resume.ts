/** 按项目自己的步骤判断「做到哪了、接着做哪步」：任何模板、我的任务、改过的流程都用同一套。纯逻辑。 */
import { PIPELINE_TEMPLATES, pipelineStepsForTemplate } from "./pipeline-presets.ts";
import { resolveSearchStepWorkspace } from "./research-checklist.ts";
import { deriveStepAdoptionDisplay, isStepSavedToRoot } from "./research-signoff.ts";
import { coveredByStart } from "./start-points.ts";
import type { AcceptanceLogEntryDto, HumanTaskStateDto, ProjectStepDto, WorkspaceDto } from "./types.ts";

export interface FlowStepRef {
  step: ProjectStepDto;
  /** 0 起 */
  index: number;
}

export interface FlowPosition {
  total: number;
  saved: number;
  /** 手上已有材料、不用做的前几步 */
  covered: number;
  /** 开了工、还没保存进项目 */
  active: FlowStepRef[];
  /** 没有在做的步骤时，接下来该开始的那步；已经到头给 null */
  next: FlowStepRef | null;
}

interface FlowInput {
  steps: readonly ProjectStepDto[];
  workspaces: readonly WorkspaceDto[];
  /** 工作区记录可能清掉，保存过的事实以验收记录为准 */
  acceptanceLog?: readonly AcceptanceLogEntryDto[];
  /** 项目设定行：人选过「从哪步做起」的，前面几步不催 */
  settings?: readonly string[];
  projectRoot: string;
  isWindows: boolean;
}

export function isStepCompleted(
  stepName: string,
  workspaceName: string,
  workspaces: readonly WorkspaceDto[],
  acceptanceLog: readonly AcceptanceLogEntryDto[],
): boolean {
  const ws = workspaces.find((w) => w.name === workspaceName);
  if (ws && isStepSavedToRoot({ workspaceStatus: ws.status, mergedAt: ws.mergedAt })) {
    return true;
  }
  return acceptanceLog.some((e) => {
    if (e.kind && e.kind !== "pipeline_merge" && e.kind !== "task_adopt") return false;
    const prefix = e.goalName.split(" / ")[0]?.trim() ?? "";
    return prefix === workspaceName || prefix === stepName || (ws && e.sceneRef === ws.id);
  });
}

function stepState(step: ProjectStepDto, input: FlowInput) {
  const ws = resolveSearchStepWorkspace(step, input.workspaces, input.projectRoot, input.isWindows);
  const state = deriveStepAdoptionDisplay({
    seedComplete: step.seedComplete,
    workspaceStatus: ws?.status ?? null,
    mergedAt: ws?.mergedAt ?? null,
  });
  if (state === "adopted" || state === "active_worktree") return state;
  return isStepCompleted(step.name, step.workspaceName, ws ? [ws] : [], input.acceptanceLog ?? []) ? "adopted" : state;
}

/** 没有步骤返回 null */
export function flowPosition(input: FlowInput): FlowPosition | null {
  const { steps } = input;
  if (steps.length === 0) return null;
  const states = steps.map((step) => stepState(step, input));
  const active = steps.flatMap((step, index) => (states[index] === "active_worktree" ? [{ step, index }] : []));
  const covered = coveredByStart(steps, input.settings);
  // 跳过没做的步骤往前走是允许的：接在最后一个已保存的后面，不回头催前面的
  let nextIndex = states.lastIndexOf("adopted") + 1;
  while (covered.has(nextIndex)) nextIndex += 1;
  return {
    total: steps.length,
    saved: states.filter((state) => state === "adopted").length,
    covered: states.filter((state, i) => covered.has(i) && state !== "adopted" && state !== "active_worktree").length,
    active,
    next: active.length === 0 && nextIndex < steps.length ? { step: steps[nextIndex]!, index: nextIndex } : null,
  };
}

export interface FlowProgressItem {
  index: number;
  name: string;
  /** covered = 手上已有材料、不用做；skipped = 后面的步骤已经保存，这步没做 */
  state: "saved" | "active" | "next" | "later" | "covered" | "skipped";
  /** 右侧小字：保存日期、进行中… */
  note: string;
  /** 正在做或该做的这步等你做的事 */
  waiting: string | null;
  /** 已保存的步骤交出来的主要文件 */
  file: string | null;
}

export interface FlowProgress {
  total: number;
  saved: number;
  covered: number;
  items: FlowProgressItem[];
}

/** 每一步可能交出来的文件（通配、目录不算），用来问哪些已经在项目里 */
export function stepOutputFiles(steps: readonly ProjectStepDto[]): string[] {
  return [...new Set(steps.flatMap((step) => step.expectedArtifacts ?? []).filter((path) => /\.\w+$/.test(path) && !/[*{}]/.test(path)))];
}

/** 整条流程逐步列出：做完的、在做的、接下来的、还没到的 */
export function buildFlowProgress(input: FlowInput & {
  humanTasks: readonly HumanTaskStateDto[];
  existingFiles?: ReadonlySet<string>;
  formatDay: (iso: string) => string;
}): FlowProgress | null {
  const position = flowPosition(input);
  if (!position) return null;
  const active = new Set(position.active.map((ref) => ref.index));
  const covered = coveredByStart(input.steps, input.settings);
  const lastSaved = input.steps.reduce((last, step, i) => (stepState(step, input) === "adopted" ? i : last), -1);
  const items = input.steps.map((step, index): FlowProgressItem => {
    const state = active.has(index) ? "active"
      : stepState(step, input) === "adopted" ? "saved"
        : covered.has(index) ? "covered"
          : index === position.next?.index ? "next"
            : index < lastSaved ? "skipped" : "later";
    const ws = resolveSearchStepWorkspace(step, input.workspaces, input.projectRoot, input.isWindows);
    const savedAt = ws?.mergedAt || [...(input.acceptanceLog ?? [])].reverse()
      .find((entry) => isStepCompleted(step.name, step.workspaceName, [], [entry]))?.decidedAt;
    const mine = state === "active" || state === "next"
      ? input.humanTasks.filter((task) => task.step === step.name && !task.done && !task.optional && (state === "active" || task.timing === "before"))
      : [];
    return {
      index,
      name: step.name,
      state,
      note: state === "saved" ? (savedAt ? input.formatDay(savedAt) : "已保存")
        : state === "active" ? "进行中" : state === "next" ? "接下来" : state === "covered" ? "手上已有" : state === "skipped" ? "没做" : "",
      waiting: mine.length > 0 ? `等你：${mine[0]!.title}${mine.length > 1 ? ` 等 ${mine.length} 件` : ""}` : null,
      file: state === "saved" ? (stepOutputFiles([step]).find((path) => input.existingFiles?.has(path)) ?? null) : null,
    };
  });
  return { total: position.total, saved: position.saved, covered: position.covered, items };
}

const REVIEW_WORKSPACES = new Set(
  pipelineStepsForTemplate(PIPELINE_TEMPLATES.find((t) => t.id === "review")!).map((step) => step.workspaceName),
);

/** 只有综述那五步（或还没有步骤）：这时才按综述的阶段和材料来判断进度 */
export function isReviewOnlyFlow(steps: readonly Pick<ProjectStepDto, "workspaceName">[]): boolean {
  return steps.every((step) => REVIEW_WORKSPACES.has(step.workspaceName));
}
