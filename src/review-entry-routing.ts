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
}

export interface ReviewEntryInventory {
  files: readonly string[];
  activeTasks: readonly ReviewEntryTask[];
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

function inferStage(files: readonly string[]): ReviewStage {
  if (files.some((file) => /^(manuscript\/)?outline\.md$/i.test(file))) return "outline";
  if (files.some((file) => /^manuscript\/(?:review-final|paper-final|thesis-final)\.md$/i.test(file))) return "final";
  if (files.some(isReviewParagraphPath)) return "draft";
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
  if (stage === "outline") priorities.unshift(/^(?:manuscript\/)?outline\.md$/i);
  if (stage === "draft" || stage === "final") priorities.unshift(/^manuscript\/(?:draft|review-final|paper-final|thesis-final)\.md$/i);
  if (stage === "reading" || stage === "outline") priorities.push(/^notes\/.*\.md$/i);
  return [...new Set(priorities.flatMap((pattern) => files.filter((file) => pattern.test(file))))];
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

  const existingTask = (context.intent === "temporary-review" ? context.sameNameTask : null)
    ?? context.activeTasks[0] ?? null;
  const inferred = inferStage(files);
  const stage = inferred === "outline" ? inferred : existingTask?.stage ?? inferred;
  const materialScope = stageMaterials(stage, files);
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
