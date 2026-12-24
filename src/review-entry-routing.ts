import { normSep, pathWithin, relativeUnder } from "./path-utils.ts";

export type ReviewStage = "task" | "screening" | "reading" | "outline" | "draft" | "final";

export const REVIEW_STAGE_LABEL: Record<ReviewStage, string> = {
  task: "任务书讨论",
  screening: "题录筛选与缺口盘点",
  reading: "原文与精读核对",
  outline: "证据与大纲复核",
  draft: "稿件与论断复核",
  final: "定稿与交付复核",
};

export const SEQUENTIAL_REVIEW_LABEL = "顺序自查（非独立盲审）";

export interface ReviewEntryTask {
  id: string;
  name: string;
  stepName?: string;
  stage?: ReviewStage;
  workspaceFiles?: Readonly<Record<string, string>>;
}

export interface ReviewEntryInventory {
  files: readonly string[];
  activeTasks: readonly ReviewEntryTask[];
  acceptedFiles?: readonly string[];
  /** 已保存进项目的阶段：没有任务在做时，接续点是它后面那一步，不是回头重做它 */
  savedStages?: readonly ReviewStage[];
  selectedTask?: ReviewEntryTask | null;
}

type ReviewEntryContext = ReviewEntryInventory & ({
  intent: "write-review";
} | {
  intent: "temporary-review";
  sameNameTask: ReviewEntryTask | null;
  declinedIndependentSession: boolean;
} | {
  intent: "feedback";
  selection: { path: string; text: string };
});

export interface ReviewEntryPlan {
  kind: "new-template" | "resume-evidence" | "paragraph-feedback" | "temporary-review" | "continue-main";
  stage: ReviewStage;
  materialScope: string[];
  independent: boolean;
  existingTask: ReviewEntryTask | null;
}

export function isReviewParagraphPath(path: string): boolean {
  const relative = normSep(path).replace(/^\.\//, "");
  if (relative.split("/").some((part) => part === "..")) return false;
  return /^(?:outline\.md|manuscript\/(?:[^/]+\/)*[^/]+\.(?:md|qmd|tex|txt))$/i.test(relative);
}

export function projectReviewParagraphPath(path: string, root: string, isWindows: boolean): string | null {
  const relative = relativeUnder(path, root, isWindows);
  return pathWithin(path, root, isWindows) && isReviewParagraphPath(relative) ? relative : null;
}

const OUTLINE = /^(?:manuscript\/)?outline\.md$/i;
const FINAL_MANUSCRIPT = /^manuscript\/(?:review-final|paper-final|thesis-final)\.(?:md|qmd|tex)$/i;
const DRAFT_MANUSCRIPT = /^manuscript\/(?:[^/]+\/)*[^/]+\.(?:md|qmd|tex|txt)$/i;

function inferStage(files: readonly string[]): ReviewStage {
  if (files.some((file) => FINAL_MANUSCRIPT.test(file))) return "final";
  if (files.some((file) => DRAFT_MANUSCRIPT.test(file) && !OUTLINE.test(file))) return "draft";
  if (files.some((file) => OUTLINE.test(file))) return "outline";
  if (files.some((file) => /^notes\/.*\.(?:json|md)$/i.test(file))) return "reading";
  if (files.some((file) => /^papers\//i.test(file))) return "screening";
  return "task";
}

function stageMaterials(stage: ReviewStage, files: readonly string[]): string[] {
  const taskBook = /^(?:task\.md|\.ccode\/drafts\/[^/]+\.md)$/i;
  const readingIndex = /^(?:references\.bib|notes\/(?:index\.json|handoff\.md|skim\.md|angles\.md|extraction\.md))$/i;
  const priorities = [
    /^papers\/(?:included\.(?:json|md)|screening\.md)$/i,
    taskBook,
  ];
  if (stage !== "task" && stage !== "screening") priorities.unshift(readingIndex);
  if (stage === "outline") priorities.unshift(OUTLINE);
  if (stage === "final") priorities.unshift(FINAL_MANUSCRIPT);
  if (stage === "reading" || stage === "outline") priorities.push(/^notes\/.*\.md$/i);
  const draft = stage === "draft"
    ? files.filter((file) => DRAFT_MANUSCRIPT.test(file) && !OUTLINE.test(file) && !FINAL_MANUSCRIPT.test(file)) : [];
  return [...new Set([...draft, ...priorities.flatMap((pattern) => files.filter((file) => pattern.test(file)))])];
}

const STAGE_ORDER: readonly ReviewStage[] = ["task", "screening", "reading", "outline", "draft", "final"];

function stageAfterSaved(stage: ReviewStage, saved: readonly ReviewStage[] | undefined): ReviewStage {
  const last = Math.max(-1, ...(saved ?? []).map((item) => STAGE_ORDER.indexOf(item)));
  return last >= STAGE_ORDER.indexOf(stage) ? STAGE_ORDER[Math.min(last + 1, STAGE_ORDER.length - 1)] : stage;
}

export function planReviewEntry(context: Exclude<ReviewEntryContext, { intent: "feedback" }>): ReviewEntryPlan;
export function planReviewEntry(context: Extract<ReviewEntryContext, { intent: "feedback" }>): ReviewEntryPlan | null;
export function planReviewEntry(context: ReviewEntryContext): ReviewEntryPlan | null {
  const files = context.files.map((file) => normSep(file).replace(/^\.\//, "").trim());
  if (context.intent === "feedback") {
    const { path, text } = context.selection;
    if (!isReviewParagraphPath(path) || !text.trim()) return null;
    return {
      kind: "paragraph-feedback",
      stage: /outline\.md$/i.test(path) ? "outline" : "draft",
      materialScope: [path],
      independent: false,
      existingTask: null,
    };
  }

  const selectedTask = context.selectedTask ?? (context.intent === "temporary-review" ? context.sameNameTask : null);
  const existingTask = selectedTask ?? context.activeTasks.find((task) => task.stage) ?? context.activeTasks[0] ?? null;
  const rawWorkspaceFiles = existingTask?.workspaceFiles;
  const workspaceFiles = rawWorkspaceFiles && Object.keys(rawWorkspaceFiles).length > 0 ? rawWorkspaceFiles : undefined;
  const availableFiles = workspaceFiles ? Object.keys(workspaceFiles) : files;
  const accepted = new Set(context.acceptedFiles?.map((path) => normSep(path).replace(/^\.\//, "").trim()));
  const confirmedStage = workspaceFiles ? "task" : inferStage(files.filter((file) => accepted.has(file)));
  const inferred = confirmedStage !== "task" ? confirmedStage : inferStage(availableFiles);
  const activeStage = existingTask?.stage;
  const stage = activeStage === "final" && !selectedTask && !availableFiles.some((file) => FINAL_MANUSCRIPT.test(file))
    ? inferred : activeStage ?? (existingTask ? inferred : stageAfterSaved(inferred, context.savedStages));
  const materialScope = stageMaterials(stage, availableFiles).map((file) => workspaceFiles?.[file] ?? file);
  if (context.intent === "temporary-review") {
    return {
      kind: context.declinedIndependentSession ? "continue-main" : "temporary-review",
      stage,
      materialScope,
      independent: !context.declinedIndependentSession,
      existingTask,
    };
  }

  return {
    kind: existingTask || stage !== "task" ? "resume-evidence" : "new-template",
    stage,
    materialScope,
    independent: false,
    existingTask,
  };
}
