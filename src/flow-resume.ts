/** 按项目自己的步骤判断「做到哪了、接着做哪步」：任何模板、我的任务、改过的流程都用同一套。纯逻辑。 */
import { PIPELINE_TEMPLATES, pipelineStepsForTemplate } from "./pipeline-presets.ts";
import { resolveSearchStepWorkspace } from "./research-checklist.ts";
import { deriveStepAdoptionDisplay } from "./research-signoff.ts";
import type { ProjectStepDto, WorkspaceDto } from "./types.ts";

export interface FlowStepRef {
  step: ProjectStepDto;
  /** 0 起 */
  index: number;
}

export interface FlowPosition {
  total: number;
  saved: number;
  /** 开了工、还没保存进项目 */
  active: FlowStepRef[];
  /** 没有在做的步骤时，接下来该开始的那步；已经到头给 null */
  next: FlowStepRef | null;
}

/** 没有步骤返回 null */
export function flowPosition(input: {
  steps: readonly ProjectStepDto[];
  workspaces: readonly WorkspaceDto[];
  projectRoot: string;
  isWindows: boolean;
}): FlowPosition | null {
  const { steps } = input;
  if (steps.length === 0) return null;
  const states = steps.map((step) => {
    const ws = resolveSearchStepWorkspace(step, input.workspaces, input.projectRoot, input.isWindows);
    return deriveStepAdoptionDisplay({
      seedComplete: step.seedComplete,
      workspaceStatus: ws?.status ?? null,
      mergedAt: ws?.mergedAt ?? null,
    });
  });
  const active = steps.flatMap((step, index) => (states[index] === "active_worktree" ? [{ step, index }] : []));
  // 跳过没做的步骤往前走是允许的：接在最后一个已保存的后面，不回头催前面的
  const nextIndex = states.lastIndexOf("adopted") + 1;
  return {
    total: steps.length,
    saved: states.filter((state) => state === "adopted").length,
    active,
    next: active.length === 0 && nextIndex < steps.length ? { step: steps[nextIndex]!, index: nextIndex } : null,
  };
}

const REVIEW_WORKSPACES = new Set(
  pipelineStepsForTemplate(PIPELINE_TEMPLATES.find((t) => t.id === "review")!).map((step) => step.workspaceName),
);

/** 只有综述那五步（或还没有步骤）：这时才按综述的阶段和材料来判断进度 */
export function isReviewOnlyFlow(steps: readonly Pick<ProjectStepDto, "workspaceName">[]): boolean {
  return steps.every((step) => REVIEW_WORKSPACES.has(step.workspaceName));
}
