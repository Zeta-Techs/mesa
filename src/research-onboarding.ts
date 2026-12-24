import { invoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "./hotkeys";
import { pathKey } from "./path-utils";
import { isTemplateAlreadyApplied } from "./pipeline-append";
import { PIPELINE_TEMPLATES, pipelineStepsForTemplate } from "./pipeline-presets";
import { planReviewEntry, type ReviewEntryInventory } from "./review-entry-routing";
import { buildPostApplyInvitation } from "./setting-choices";
import type { ProjectConfigDto, ProjectDto, ProjectStepDto } from "./types";

export interface PostApplyInviteState {
  templateName: string;
  question: string;
  fallbackPrompt: string;
  firstStep: ProjectStepDto | undefined;
  topic: string;
}

/** settings = 模板库开的项目，步骤已套好、设定还没填；parked = 聊开了或点了「稍后」，空对话里还能找回；done = 已开工 */
type OnboardingPhase = "settings" | "zotero" | "local" | "discussion" | "parked" | "done";
type OnboardingProject = Pick<ProjectDto, "path"> & { id?: string | null };
type SavedOnboarding = { workspaceName: string; stepName: string; templateName: string; phase: OnboardingPhase };

function onboardingKey(project: OnboardingProject): string {
  return `mesa-research-onboarding:${project.id || pathKey(project.path, IS_WINDOWS)}`;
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
  } catch {
    // WebView 存储不可用时仍可继续本次导入。
  }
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
  options?: { inventory?: ReviewEntryInventory | null; probeFailed?: boolean; chatStarted?: boolean },
) {
  let saved: SavedOnboarding | null = null;
  try {
    saved = JSON.parse(localStorage.getItem(onboardingKey(project)) ?? "null");
  } catch {
    // 旧版缺少本地续办状态时，从现有项目流程识别。
  }
  const steps = config.steps ?? [];
  const reviewTemplate = PIPELINE_TEMPLATES.find((template) => template.id === "review");
  const { hasProgress, pastInitialStep } = hasEstablishedReviewProgress(options?.inventory);

  // B05：磁盘已有真实研究进展（活跃工作区、阶段产物或已采纳定稿）时，绝不因缺少本机缓存退回首步检索范围引导。
  if (pastInitialStep || (!saved && hasProgress)) {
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
  if (saved.phase === "parked" && (options?.chatStarted || hasProgress)) return null;
  const firstStep = steps.find((step) => step.workspaceName === saved?.workspaceName && step.name === saved?.stepName);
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
  const settingsTemplateId = saved.phase === "settings" && !options?.chatStarted
    ? (PIPELINE_TEMPLATES.find((template) => template.name === saved?.templateName)?.id ?? null)
    : null;
  return { invitation: onboardingInvitation(saved.templateName, firstStep, config.topic?.trim() || ""), importStage, settingsTemplateId };
}
