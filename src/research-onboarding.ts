import { invoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "./hotkeys";
import { pathKey } from "./path-utils";
import { isReviewOnlyFlow } from "./flow-resume";
import { firstAppendedStep, isTemplateAlreadyApplied } from "./pipeline-append";
import { PIPELINE_TEMPLATES, pipelineStepsForTemplate } from "./pipeline-presets";
import { planReviewEntry, type ReviewEntryInventory } from "./review-entry-routing";
import { buildPostApplyInvitation } from "./setting-choices";
import type { AppendStepsResultDto, ProjectConfigDto, ProjectDto, ProjectStepDto } from "./types";

export interface PostApplyInviteState {
  templateName: string;
  question: string;
  fallbackPrompt: string;
  firstStep: ProjectStepDto | undefined;
  topic: string;
}

/** settings = 在别处套好了步骤、设定还没填；parked = 聊开了或点了「稍后」，空对话里还能找回；done = 已开工 */
export type OnboardingPhase = "settings" | "zotero" | "local" | "discussion" | "parked" | "done";
type OnboardingProject = Pick<ProjectDto, "path"> & { id?: string | null };
type SavedOnboarding = { workspaceName: string; stepName: string; templateName: string; phase: OnboardingPhase };

const KEY_PREFIX = "mesa-research-onboarding:";

function onboardingKey(project: OnboardingProject): string {
  return `${KEY_PREFIX}${project.id || pathKey(project.path, IS_WINDOWS)}`;
}

/** 项目设置、流程编辑器这些入口手里只有路径：它们按路径记的那条一定比按项目 id 记的新，读到就并过去 */
function readSaved(project: OnboardingProject): SavedOnboarding | null {
  const key = onboardingKey(project);
  const byPath = `${KEY_PREFIX}${pathKey(project.path, IS_WINDOWS)}`;
  try {
    const handed = key === byPath ? null : localStorage.getItem(byPath);
    if (handed) {
      localStorage.setItem(key, handed);
      localStorage.removeItem(byPath);
    }
    return JSON.parse(localStorage.getItem(key) ?? "null");
  } catch {
    // 旧版缺少本地续办状态时，从现有项目流程识别。
    return null;
  }
}

export function onboardingInvitation(templateName: string, firstStep: ProjectStepDto | undefined, topic: string): PostApplyInviteState {
  const invite = buildPostApplyInvitation(firstStep, topic);
  return { templateName, firstStep, topic, question: invite.question, fallbackPrompt: invite.openerPrompt };
}

export function saveOnboarding(project: OnboardingProject, firstStep: ProjectStepDto | undefined, templateName: string, phase: OnboardingPhase) {
  if (!firstStep) return;
  try {
    localStorage.setItem(onboardingKey(project), JSON.stringify({
      workspaceName: firstStep.workspaceName, stepName: firstStep.name, templateName, phase,
    } satisfies SavedOnboarding));
    if (project.id) localStorage.removeItem(`${KEY_PREFIX}${pathKey(project.path, IS_WINDOWS)}`);
  } catch {
    // WebView 存储不可用时仍可继续本次导入。
  }
}

/** 在对话以外（项目设置、流程编辑器、工作台）套好步骤：记下从哪一步起，主对话末尾接着出设定卡或第一步邀请 */
export function noteStepsApplied(
  projectPath: string,
  steps: readonly ProjectStepDto[],
  result: Pick<AppendStepsResultDto, "appended" | "skipped" | "renamed"> | null | undefined,
  templateName: string,
  phase: "settings" | "discussion",
) {
  saveOnboarding({ path: projectPath }, firstAppendedStep(steps, result), templateName, phase);
}

export function hasEstablishedReviewProgress(
  inventory: ReviewEntryInventory | null | undefined,
): { hasProgress: boolean; pastInitialStep: boolean } {
  if (!inventory) return { hasProgress: false, pastInitialStep: false };
  const plan = planReviewEntry({ ...inventory, intent: "write-review" });
  const hasAccepted = (inventory.acceptedFiles?.length ?? 0) > 0;
  const hasProgress = plan.kind === "resume-evidence" || hasAccepted || inventory.activeTasks.length > 0;
  const pastInitialStep =
    hasAccepted ||
    plan.stage === "outline" ||
    plan.stage === "draft" ||
    plan.stage === "final";
  return { hasProgress, pastInitialStep };
}

export async function restoreOnboarding(
  project: OnboardingProject,
  config: ProjectConfigDto,
  options?: {
    inventory?: (ReviewEntryInventory & { startedWorkspaces?: readonly string[] }) | null;
    probeFailed?: boolean;
    chatStarted?: boolean;
  },
) {
  let saved = readSaved(project);
  const steps = config.steps ?? [];
  const findSavedStep = () => steps.find((step) => step.workspaceName === saved?.workspaceName && step.name === saved?.stepName);
  const reviewTemplate = PIPELINE_TEMPLATES.find((template) => template.id === "review");
  // 按文件猜阶段只适用于综述；别的流程里本来就可能有稿件、数据，开过工或保存过才算有进展
  const inventory = options?.inventory;
  const flowStarted = steps.some((step) => inventory?.startedWorkspaces?.includes(step.workspaceName)) ||
    Boolean(inventory?.activeTasks.length || inventory?.acceptedFiles?.length);
  const { hasProgress, pastInitialStep } = isReviewOnlyFlow(steps)
    ? hasEstablishedReviewProgress(inventory)
    : { hasProgress: flowStarted, pastInitialStep: flowStarted };

  // 要引导的是接在后面的一段（如综述写完再接投稿）：前面的进展不算它的进展，只看这一步自己开没开工
  const target = findSavedStep();
  const later = Boolean(target && target !== steps[0]);
  const targetStarted = Boolean(target && inventory?.startedWorkspaces?.includes(target.workspaceName));
  if (later && targetStarted) {
    saveOnboarding(project, target, saved!.templateName, "done");
    return null;
  }

  // B05：磁盘已有真实研究进展（活跃工作区、阶段产物或已采纳定稿）时，绝不因缺少本机缓存退回首步检索范围引导。
  if (!later && (pastInitialStep || (!saved && hasProgress))) {
    if (steps[0]) {
      saveOnboarding(project, steps[0], saved?.templateName || reviewTemplate?.name || "综述流程", "done");
    }
    return null;
  }
  if (!saved && options?.probeFailed) {
    return null;
  }
  if (!saved && config.litSource === "zotero" && reviewTemplate && steps.length && isTemplateAlreadyApplied(steps, pipelineStepsForTemplate(reviewTemplate))) {
    saved = { workspaceName: steps[0].workspaceName, stepName: steps[0].name, templateName: reviewTemplate.name, phase: "zotero" };
  }
  if (!saved || saved.phase === "done") return null;
  // 已经聊开的对话里不再插邀请卡；第一步在别处开了工，邀请就算办完
  if (saved.phase === "parked" && (options?.chatStarted || (hasProgress && !later))) return null;
  const firstStep = findSavedStep();
  if (!firstStep) return null;
  let importStage: "local" | "zotero" | null = null;
  if (saved.phase === "zotero") {
    const imported = await invoke<{ path: string }[]>("existing_files", {
      cwd: project.path, paths: [".ccode/local/zotero-imports.json"],
    }).catch(() => []);
    if (imported?.length) saveOnboarding(project, firstStep, saved.templateName, "discussion");
    else importStage = "zotero";
  } else if (saved.phase === "local") {
    importStage = "local";
  }
  const settingsTemplateId = saved.phase === "settings"
    ? (PIPELINE_TEMPLATES.find((template) => template.name === saved?.templateName)?.id ?? null)
    : null;
  return {
    invitation: onboardingInvitation(saved.templateName, firstStep, config.topic?.trim() || ""),
    importStage,
    settingsTemplateId,
    parked: saved.phase === "parked",
  };
}
