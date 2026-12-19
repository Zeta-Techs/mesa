import { invoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "./hotkeys";
import { pathKey } from "./path-utils";
import { isTemplateAlreadyApplied } from "./pipeline-append";
import { PIPELINE_TEMPLATES, pipelineStepsForTemplate } from "./pipeline-presets";
import { buildPostApplyInvitation } from "./setting-choices";
import type { ProjectConfigDto, ProjectDto, ProjectStepDto } from "./types";

export interface PostApplyInviteState {
  templateName: string;
  question: string;
  fallbackPrompt: string;
  firstStep: ProjectStepDto | undefined;
  topic: string;
}

type OnboardingPhase = "zotero" | "local" | "discussion" | "done";
type SavedOnboarding = { workspaceName: string; stepName: string; templateName: string; phase: OnboardingPhase };

function onboardingKey(project: ProjectDto): string {
  return `mesa-research-onboarding:${project.id || pathKey(project.path, IS_WINDOWS)}`;
}

export function onboardingInvitation(templateName: string, firstStep: ProjectStepDto | undefined, topic: string): PostApplyInviteState {
  const invite = buildPostApplyInvitation(firstStep, topic);
  return { templateName, firstStep, topic, question: invite.question, fallbackPrompt: invite.openerPrompt };
}

export function saveOnboarding(project: ProjectDto, firstStep: ProjectStepDto | undefined, templateName: string, phase: OnboardingPhase) {
  if (!firstStep) return;
  try {
    localStorage.setItem(onboardingKey(project), JSON.stringify({
      workspaceName: firstStep.workspaceName, stepName: firstStep.name, templateName, phase,
    } satisfies SavedOnboarding));
  } catch {
    // WebView 存储不可用时仍可继续本次导入。
  }
}

export async function restoreOnboarding(project: ProjectDto, config: ProjectConfigDto) {
  let saved: SavedOnboarding | null = null;
  try {
    saved = JSON.parse(localStorage.getItem(onboardingKey(project)) ?? "null");
  } catch {
    // 旧版缺少本地续办状态时，从现有项目流程识别。
  }
  const steps = config.steps ?? [];
  const reviewTemplate = PIPELINE_TEMPLATES.find((template) => template.id === "review");
  if (!saved && config.litSource === "zotero" && reviewTemplate && steps.length && isTemplateAlreadyApplied(steps, pipelineStepsForTemplate(reviewTemplate))) {
    saved = { workspaceName: steps[0].workspaceName, stepName: steps[0].name, templateName: reviewTemplate.name, phase: "zotero" };
  }
  if (!saved || saved.phase === "done") return null;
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
  return { invitation: onboardingInvitation(saved.templateName, firstStep, config.topic?.trim() || ""), importStage };
}
