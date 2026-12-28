/**
 * 手上已有材料的人从中间某一步做起（2026-12-27）：设定卡上选「手上已有什么」，给出从哪步起、东西放哪。
 * 前面的步骤仍留在流程里（以后要补文献还能回去做），只是不催。选择记成一行项目设定：
 * 人在项目设置里看得见、能删，AI 每一步的任务书也会带上，不另存一份状态。纯逻辑。
 * 后端 start_points.rs 按同一口径告诉 AI 哪些步骤不用做，两端由 tests/fixtures/mirror-contracts.json 对账。
 */
import { PIPELINE_TEMPLATES, pipelineStepsForTemplate } from "./pipeline-presets.ts";
import type { ProjectStepDto } from "./types.ts";

type StepRef = Pick<ProjectStepDto, "name" | "workspaceName">;

export interface StartPoint {
  /** 手上已有的东西 */
  have: string;
  /** 从哪一步做起（内置模板里的工作区名） */
  workspaceName: string;
  /** 开工前放到项目里的哪 */
  place: string;
  /** 格式不一样时怎么放 */
  placeNote?: string;
}

const WORD_OK = "Word 稿放进 manuscript/ 也行";

/** 数据处理第一步就是摸清手上的数据，投稿返修、LaTeX 本来就从已有稿件做起，都不用问 */
const START_POINTS: Record<string, readonly StartPoint[]> = {
  review: [
    { have: "文献笔记", workspaceName: "outline", place: "notes/" },
    { have: "大纲", workspaceName: "draft", place: "outline.md" },
    { have: "初稿", workspaceName: "polish", place: "manuscript/draft.md", placeNote: WORD_OK },
  ],
  "research-paper": [
    { have: "实验方案", workspaceName: "exp-run", place: "design.md" },
    { have: "实验数据", workspaceName: "exp-analysis", place: "data/raw/", placeNote: "连同怎么做的实验说明" },
    { have: "分析结果和图", workspaceName: "paper-outline", place: "analysis/ 和 figures/" },
    { have: "初稿", workspaceName: "research-paper-polish", place: "manuscript/draft.md", placeNote: WORD_OK },
  ],
  thesis: [
    { have: "开题报告", workspaceName: "methodology", place: "proposal/proposal.md", placeNote: "Word 稿放进 proposal/ 也行" },
    { have: "实验数据", workspaceName: "thesis-exp-analysis", place: "data/raw/", placeNote: "连同怎么做的实验说明" },
    { have: "各章草稿", workspaceName: "thesis-draft", place: "chapters/" },
    { have: "初稿", workspaceName: "thesis-final", place: "manuscript/thesis-draft.md", placeNote: WORD_OK },
  ],
};

export function startPointsOf(templateId: string): readonly StartPoint[] {
  return START_POINTS[templateId] ?? [];
}

/** 撞名时后端给工作区名加 -2、-3 */
const sameWorkspace = (actual: string, wanted: string) =>
  actual === wanted || (actual.startsWith(`${wanted}-`) && /^\d+$/.test(actual.slice(wanted.length + 1)));

/** 起点在这几步里排第几；没有给 -1。同名工作区有好几个时认最后加的 */
export function startStepIndex(steps: readonly StepRef[], point: StartPoint): number {
  for (let i = steps.length - 1; i >= 0; i -= 1) if (sameWorkspace(steps[i]!.workspaceName, point.workspaceName)) return i;
  return -1;
}

const KEY = "从哪步做起";

/** 材料放哪的一句话，界面和给 AI 的设定行共用 */
export function startPlace(point: StartPoint): string {
  return `${point.place}${point.placeNote ? `，${point.placeNote}` : ""}`;
}

/** 写进项目设定的那一行；给 AI 的进展快照只带前 200 字，要紧的放前面 */
export function startPointLine(templateName: string, stepName: string, point: StartPoint): string {
  return `${templateName}${KEY}：「${stepName}」。手上已有${point.have}（放在 ${startPlace(point)}），前面几步没在 Mesa 里做过。` +
    "缺的前序文件先从手上的材料整理并写明来源；整理不出、核对不了的写明缺哪份，请人补，不编造";
}

/** 这套模板在这个项目里早就定过起点：沿用，不重问（后端也不会用新答案盖掉旧的） */
export function settledStartPoint(templateId: string, templateName: string, settled: Readonly<Record<string, string>>): StartPoint | null {
  const line = settled[`${templateName}${KEY}`];
  return (line && startPointsOf(templateId).find((point) => line.includes(`手上已有${point.have}（`))) || null;
}

export interface ChosenStart {
  templateName: string;
  stepName: string;
}

export function chosenStarts(settings: readonly string[]): ChosenStart[] {
  return settings.flatMap((line) => {
    const hit = new RegExp(`^(.+?)${KEY}[：:]\\s*「(.+?)」`).exec(line.trim());
    return hit ? [{ templateName: hit[1]!, stepName: hit[2]! }] : [];
  });
}

/** 这一步是人选的起点时，它要用的材料放哪 */
export function startPointOfStep(settings: readonly string[], step: StepRef | undefined): StartPoint | null {
  const start = step && chosenStarts(settings).find((item) => item.stepName === step.name);
  const template = start && PIPELINE_TEMPLATES.find((t) => t.name === start.templateName);
  return (template && startPointsOf(template.id).find((point) => sameWorkspace(step.workspaceName, point.workspaceName))) ?? null;
}

/** 起点前面、同一套模板里的步骤：手上已有材料，不用做（序号，0 起） */
export function coveredByStart(steps: readonly StepRef[], settings: readonly string[] = []): Set<number> {
  const covered = new Set<number>();
  for (const start of chosenStarts(settings)) {
    const template = PIPELINE_TEMPLATES.find((t) => t.name === start.templateName);
    if (!template || startPointsOf(template.id).length === 0) continue;
    const own = pipelineStepsForTemplate(template);
    const ownIndex = (step: StepRef) => own.findIndex((item) => sameWorkspace(step.workspaceName, item.workspaceName));
    const at = steps.findIndex((step) => step.name === start.stepName && ownIndex(step) >= 0);
    if (at < 0) continue;
    const before = own.slice(0, ownIndex(steps[at]!));
    // 同一套模板的步骤是连着加进来的：往前走到不属于它的那步为止
    for (let i = at - 1; i >= 0 && before.some((step) => sameWorkspace(steps[i]!.workspaceName, step.workspaceName)); i -= 1) covered.add(i);
  }
  return covered;
}
