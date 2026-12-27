/** 项目现有步骤与内置模板的关系：哪几套已经在流程里、投稿该接首投还是第几轮返修。纯逻辑。 */
import { isTemplateAlreadyApplied, renameConflictingSteps } from "./pipeline-append.ts";
import { PIPELINE_TEMPLATES, pipelineStepsForTemplate, type SubmissionMode } from "./pipeline-presets.ts";
import type { ProjectStepDto } from "./types.ts";

type StepRef = Pick<ProjectStepDto, "name" | "workspaceName">;

const SUBMISSION = PIPELINE_TEMPLATES.find((t) => t.id === "submission-rebuttal")!;
const MAX_ROUNDS = 20;

/** 投稿返修能接很多轮：没接过首投就是首投，接过就是下一轮返修；want 指定了就按指定的，轮次照样往后数 */
export function nextSubmission(steps: readonly StepRef[], want?: SubmissionMode): { mode: SubmissionMode; round: number } {
  let round = 1;
  while (round <= MAX_ROUNDS && isTemplateAlreadyApplied(steps, pipelineStepsForTemplate(SUBMISSION, "revision", round))) {
    round += 1;
  }
  const initialDone = isTemplateAlreadyApplied(steps, pipelineStepsForTemplate(SUBMISSION, "initial"));
  const mode = want ?? (round > 1 || initialDone ? "revision" : "initial");
  return { mode, round: mode === "revision" ? round : 1 };
}

/** 这一步出自哪套内置模板；自己加的、改过名的给「研究流程」 */
export function templateNameOfStep(step: StepRef): string {
  if (/^rebuttal-r\d+/.test(step.workspaceName)) return SUBMISSION.name;
  const own = PIPELINE_TEMPLATES.filter((t) => pipelineStepsForTemplate(t).some((s) => s.workspaceName === step.workspaceName && s.name === step.name));
  return own.length === 1 ? own[0]!.name : "研究流程";
}

export interface FlowFollowUp {
  headline: string;
  /** 第一个是主按钮 */
  options: { label: string; mode: SubmissionMode }[];
}

type SavedStep = StepRef & Pick<ProjectStepDto, "expectedArtifacts">;
const MANUSCRIPT = /^manuscript\/(?:[\w-]*(?:draft|final)\.(?:md|qmd)|main\.tex)$/;

/** 流程最后一步存好以后还能接什么：出稿件的接投稿，投过的接返修；数据报告这类不接 */
export function followUpAfterLast(steps: readonly SavedStep[], saved: { name: string; workspaceName?: string | null }): FlowFollowUp | null {
  const last = steps[steps.length - 1];
  if (!last || (saved.workspaceName ? last.workspaceName !== saved.workspaceName : last.name !== saved.name)) return null;
  const { mode, round } = nextSubmission(steps);
  if (mode === "revision") {
    return {
      headline: round === 1 ? "审稿意见回来后，在这里接着返修" : `再有审稿意见，就接第 ${round} 轮`,
      options: [{ label: round === 1 ? "意见来了，接返修" : `接第 ${round} 轮返修`, mode: "revision" }],
    };
  }
  const drafts = steps.flatMap((step) => step.expectedArtifacts ?? []).filter((path) => MANUSCRIPT.test(path));
  if (drafts.length === 0) return null;
  if (drafts.some((path) => path.includes("thesis"))) {
    return { headline: "论文定稿了；评阅意见回来后可以接着改", options: [{ label: "意见来了，接返修", mode: "revision" }] };
  }
  return {
    headline: "稿件定稿了，要接着投稿吗？",
    options: [{ label: "接着投稿", mode: "initial" }, { label: "已有审稿意见，接返修", mode: "revision" }],
  };
}

export interface FlowAppendPlan {
  /** 交给后端的步骤：撞名但交付不同的已改名 */
  steps: ProjectStepDto[];
  /** 流程里已经有、不会重复加的 */
  skippedNames: string[];
  submission: { mode: SubmissionMode; round: number } | null;
}

/** 把一套模板接在现有流程后面；投稿返修选的那轮做过了就顺到下一轮 */
export function planFlowAppend(
  existing: ProjectStepDto[],
  template: { id: string | null; name: string; steps: ProjectStepDto[]; renamable: boolean },
  want: { mode: SubmissionMode; round: number },
): FlowAppendPlan {
  let submission: FlowAppendPlan["submission"] = null;
  let steps = template.steps;
  if (template.id === SUBMISSION.id) {
    submission = want;
    steps = pipelineStepsForTemplate(SUBMISSION, want.mode, want.round);
    if (isTemplateAlreadyApplied(existing, steps)) {
      submission = nextSubmission(existing);
      steps = pipelineStepsForTemplate(SUBMISSION, submission.mode, submission.round);
    }
  }
  // 任务包的步骤名由后端按包核对，不能改
  if (template.renamable) steps = renameConflictingSteps(existing, steps, template.name);
  const names = new Set(existing.map((step) => step.name.trim()));
  return { steps, skippedNames: steps.map((step) => step.name).filter((name) => names.has(name.trim())), submission };
}

/** 已经整套在流程里的模板（投稿返修不算，它总能再接一轮） */
export function appliedTemplateIds(steps: readonly StepRef[]): Set<string> {
  return new Set(
    PIPELINE_TEMPLATES
      .filter((t) => t.id !== SUBMISSION.id && isTemplateAlreadyApplied(steps, pipelineStepsForTemplate(t)))
      .map((t) => t.id),
  );
}
