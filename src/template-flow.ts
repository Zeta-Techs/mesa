/** 项目现有步骤与内置模板的关系：哪几套已经在流程里、投稿该接首投还是第几轮返修。纯逻辑。 */
import { isTemplateAlreadyApplied } from "./pipeline-append.ts";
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

/** 已经整套在流程里的模板（投稿返修不算，它总能再接一轮） */
export function appliedTemplateIds(steps: readonly StepRef[]): Set<string> {
  return new Set(
    PIPELINE_TEMPLATES
      .filter((t) => t.id !== SUBMISSION.id && isTemplateAlreadyApplied(steps, pipelineStepsForTemplate(t)))
      .map((t) => t.id),
  );
}
