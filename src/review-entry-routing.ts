/**
 * 综述入口与阶段续接的纯规划层。
 * 只读取当前项目已经存在的材料和用户明确意图，不创建项目、不启动会话，也不静默替换流程。
 */

export type ReviewEntryKind =
  | "new-template"
  | "resume-evidence"
  | "paragraph-feedback"
  | "temporary-review"
  | "continue-main";

export type ReviewStage = "task" | "screening" | "reading" | "outline" | "draft" | "final" | "review";

export interface ReviewEntryContext {
  projectId: string | null;
  projectName?: string | null;
  /** 已存在的项目产物，路径可为相对或绝对路径。 */
  files?: readonly string[];
  /** 当前选区来自稿件段落时填写。 */
  selection?: { path: string; text: string } | null;
  /** 主对话或专家团库给出的明确入口意图。 */
  intent?: "write-review" | "continue" | "feedback" | "temporary-review" | "use-template";
  /** 项目已有运行中的任务或未处理任务。 */
  activeTasks?: readonly { id: string; name: string; stage?: ReviewStage; status?: string }[];
  /** 用户点了「新开并跟进」时才为 true。 */
  requestIndependentSession?: boolean;
  /** 用户拒绝另开会话。拒绝后必须回主会话顺序完成。 */
  declinedIndependentSession?: boolean;
  /** 同名任务或同一工作流的候选。 */
  sameNameTask?: { id: string; name: string; stage?: ReviewStage } | null;
  /** 是否已有可复用的综述模板。 */
  templateId?: string | null;
}

export interface ReviewEntryPlan {
  kind: ReviewEntryKind;
  stage: ReviewStage;
  source: "main-chat" | "selection" | "team-library";
  action: "discuss" | "resume" | "feedback" | "confirm";
  materialScope: string[];
  warnings: string[];
  requiresConfirmation: boolean;
  independent: boolean;
  /** 同名任务只允许显式续接，永不覆盖或重复创建。 */
  existingTaskId: string | null;
}

function normalizedFiles(files: readonly string[] | undefined): string[] {
  return [...new Set((files ?? []).map((file) => file.replace(/\\/g, "/").replace(/^\.\//, "").trim()).filter(Boolean))];
}

function hasFile(files: readonly string[], suffix: string): boolean {
  return files.some((file) => file.toLowerCase().endsWith(suffix));
}

function stageFromFiles(files: readonly string[]): ReviewStage {
  if (hasFile(files, "manuscript/review-final.md") || hasFile(files, "manuscript/draft.md")) return "draft";
  if (hasFile(files, "outline.md") || hasFile(files, "manuscript/outline.md")) return "outline";
  if (files.some((file) => file.startsWith("notes/") && file.endsWith(".md"))) return "reading";
  if (hasFile(files, "papers/included.json") || hasFile(files, "papers/screening.md")) return "screening";
  return "task";
}

function stageMaterials(stage: ReviewStage, files: readonly string[]): string[] {
  const wanted = new Set<string>();
  const add = (suffix: string) => files.filter((file) => file.toLowerCase().endsWith(suffix)).forEach((file) => wanted.add(file));
  if (stage === "task" || stage === "screening") {
    add("papers/screening.md");
    add("papers/included.json");
    add("papers/included.md");
  }
  if (stage === "reading" || stage === "outline" || stage === "draft" || stage === "final") {
    files.filter((file) => file.startsWith("notes/") || file.endsWith("references.bib")).forEach((file) => wanted.add(file));
  }
  if (stage === "outline") add("outline.md");
  if (stage === "draft" || stage === "final") files.filter((file) => file.startsWith("manuscript/")).forEach((file) => wanted.add(file));
  return [...wanted];
}

/** 根据已有材料和入口意图规划一次可追溯的综述入口。 */
export function planReviewEntry(context: ReviewEntryContext): ReviewEntryPlan {
  const files = normalizedFiles(context.files);
  const warnings: string[] = [];
  const existing = context.sameNameTask ?? context.activeTasks?.[0] ?? null;
  const stage = stageFromFiles(files);
  const isParagraph = Boolean(context.selection?.path && context.selection.text.trim());
  const independentRequested = context.requestIndependentSession === true;

  if (!context.projectId) {
    return {
      kind: "new-template",
      stage: "task",
      source: "main-chat",
      action: "discuss",
      materialScope: [],
      warnings: ["空项目只进入任务书讨论，确认模板前不创建流程或会话"],
      requiresConfirmation: true,
      independent: false,
      existingTaskId: null,
    };
  }

  if (isParagraph || context.intent === "feedback") {
    return {
      kind: "paragraph-feedback",
      stage: stage === "task" ? "draft" : stage,
      source: "selection",
      action: "feedback",
      materialScope: [context.selection?.path ?? ""].filter(Boolean),
      warnings: ["段落反馈只读当前选区和用户指定材料，不自动创建五步流程"],
      requiresConfirmation: false,
      independent: false,
      existingTaskId: existing?.id ?? null,
    };
  }

  if (context.intent === "temporary-review") {
    if (context.declinedIndependentSession) {
      warnings.push("用户拒绝另开会话，改为当前主对话顺序完成，不能宣称独立评审");
      return {
        kind: "continue-main",
        stage,
        source: "main-chat",
        action: "resume",
        materialScope: stageMaterials(stage, files),
        warnings,
        requiresConfirmation: false,
        independent: false,
        existingTaskId: existing?.id ?? null,
      };
    }
    return {
      kind: "temporary-review",
      stage,
      source: "team-library",
      action: "confirm",
      materialScope: stageMaterials(stage, files),
      warnings: ["临时职责只生成一次性只读草稿，不保存岗位或替换研究流程"],
      requiresConfirmation: true,
      independent: true,
      existingTaskId: existing?.id ?? null,
    };
  }

  if (existing || context.intent === "continue" || hasFile(files, "outline.md") || hasFile(files, "manuscript/outline.md")) {
    if (existing && existing.stage && existing.stage !== stage) warnings.push(`已有任务处于「${existing.stage}」，本次按已有任务续接，不替换阶段`);
    if (context.sameNameTask) warnings.push("检测到同名任务，只提供显式续接或另存，不静默重复开工");
    if (independentRequested && context.declinedIndependentSession) {
      warnings.push("用户拒绝另开会话，改为当前主对话顺序完成，不能宣称独立评审");
    }
    const independent = independentRequested && !context.declinedIndependentSession;
    return {
      kind: independent ? "temporary-review" : "resume-evidence",
      stage,
      source: "main-chat",
      action: independent ? "confirm" : "resume",
      materialScope: stageMaterials(stage, files),
      warnings,
      requiresConfirmation: independent,
      independent,
      existingTaskId: existing?.id ?? null,
    };
  }

  if (context.intent === "use-template" || context.intent === "write-review") {
    return {
      kind: "new-template",
      stage: "task",
      source: "team-library",
      action: "confirm",
      materialScope: stageMaterials("task", files),
      warnings: ["套用模板前只预览新增步骤、依赖和影响，不覆盖已有文件"],
      requiresConfirmation: true,
      independent: false,
      existingTaskId: null,
    };
  }

  const existingTaskId = context.sameNameTask?.id ?? context.activeTasks?.[0]?.id ?? null;
  return {
    kind: "continue-main",
    stage,
    source: "main-chat",
    action: "resume",
    materialScope: stageMaterials(stage, files),
    warnings,
    requiresConfirmation: false,
    independent: false,
    existingTaskId,
  };
}
