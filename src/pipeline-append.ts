import type { AppendStepsResultDto, ProjectStepDto } from "./types";

/**
 * 判断一套模板步骤是否已在当前项目中套用过（T06 / A13）：
 * 目标模板非空，且全部步骤名或全部非空工作区名均已存在于当前项目步骤中。
 * 已套用过同一模板时不再弹「改名追加」，也不再向后端发重复追加请求。
 */
export function isTemplateAlreadyApplied(
  existing: readonly Pick<ProjectStepDto, "name" | "workspaceName">[],
  incoming: readonly Pick<ProjectStepDto, "name" | "workspaceName">[],
): boolean {
  if (incoming.length === 0 || existing.length < incoming.length) return false;
  const existingNames = new Set(existing.map((s) => s.name.trim()).filter(Boolean));
  if (incoming.every((s) => existingNames.has(s.name.trim()))) return true;
  const incomingWs = incoming.map((s) => s.workspaceName.trim()).filter(Boolean);
  if (incomingWs.length === incoming.length) {
    const existingWs = new Set(existing.map((s) => s.workspaceName.trim()).filter(Boolean));
    if (incomingWs.every((w) => existingWs.has(w))) return true;
  }
  return false;
}

/** 同名只在交付相容时可复用；显示名不等于步骤身份。 */
export function conflictingTemplateSteps(existing: ProjectStepDto[], incoming: ProjectStepDto[]): string[] {
  return incoming.filter((step) => {
    const previous = existing.find((s) => s.name.trim() === step.name.trim());
    return previous && step.expectedArtifacts.some((path) => !previous.expectedArtifacts.includes(path));
  }).map((s) => s.name);
}

export function renameConflictingSteps(existing: ProjectStepDto[], incoming: ProjectStepDto[], templateName: string): ProjectStepDto[] {
  const conflicts = new Set(conflictingTemplateSteps(existing, incoming));
  const names = new Set([...existing, ...incoming].map((s) => s.name));
  return incoming.map((step) => {
    if (!conflicts.has(step.name)) return step;
    const base = `${step.name}（${templateName}）`;
    let name = base;
    for (let n = 2; names.has(name); n++) name = `${base}·${n}`;
    names.add(name);
    return { ...step, name };
  });
}

/** 这次真正加进去的第一步（同名跳过的不算；工作区名撞了会被后端改名，按改后的名字给）；一步没加给 undefined */
export function firstAppendedStep(
  steps: readonly ProjectStepDto[],
  result: Pick<AppendStepsResultDto, "appended" | "skipped" | "renamed"> | null | undefined,
): ProjectStepDto | undefined {
  if (result && result.appended === 0) return undefined;
  const skipped = new Set(result?.skipped ?? []);
  const step = steps.find((s) => !skipped.has(s.name.trim()));
  const renamed = step && result?.renamed?.find((r) => r.name === step.name.trim());
  return step && renamed ? { ...step, workspaceName: renamed.to } : step;
}
