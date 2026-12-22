/**
 * 「去审阅」的唯一入口：一次请求同时说清项目与步骤 / 工作区，并打开右栏科研模块的签字页。
 * 右栏可能还没挂载、停在别的模块或清单还没读完，所以请求先存着，由签字台读到最新步骤后再取用；
 * 找不到对象时由签字台提示重新选择，不代选第一步。
 */
import { pathWithin, samePath } from "./path-utils.ts";
import { requestRightPaneModule } from "./right-pane.ts";
import type { ProjectStepDto, WorkspaceDto } from "./types.ts";
import { requestResearchPaneTab } from "./use-research-checklist.ts";

export interface ResearchSignoffTarget {
  projectRoot: string;
  stepName?: string | null;
  workspaceName?: string | null;
  worktreePath?: string | null;
}

/** 右栏迟迟没打开的请求到时作废，免得过后打开时突然换对象 */
const REQUEST_TTL_MS = 60_000;

let pending: { target: ResearchSignoffTarget; at: number } | null = null;
const listeners = new Set<() => void>();

function hasObject(t: ResearchSignoffTarget): boolean {
  return Boolean(t.stepName?.trim() || t.workspaceName?.trim() || t.worktreePath?.trim());
}

/** 打开右栏签字页并锁定到指定步骤；没带对象时只打开签字页，不动当前锁定。 */
export function requestResearchSignoff(target: ResearchSignoffTarget): void {
  pending = hasObject(target) ? { target, at: Date.now() } : null;
  requestRightPaneModule("research");
  requestResearchPaneTab("signoff");
  for (const fn of listeners) fn();
}

/** 签字台取走属于本项目的请求；别的项目的请求留给它自己的签字台。 */
export function takeResearchSignoffRequest(
  projectRoot: string,
  isWindows: boolean,
  now = Date.now(),
): ResearchSignoffTarget | null {
  if (!pending) return null;
  if (now - pending.at > REQUEST_TTL_MS) {
    pending = null;
    return null;
  }
  if (!samePath(pending.target.projectRoot, projectRoot, isWindows)) return null;
  const { target } = pending;
  pending = null;
  return target;
}

export function subscribeResearchSignoffRequest(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 请求对应哪一步：先认工作区路径，再认工作区名，最后认步骤名。认不出返回 null。 */
export function resolveSignoffStep(
  target: ResearchSignoffTarget,
  steps: readonly ProjectStepDto[],
  workspaces: readonly WorkspaceDto[],
  isWindows: boolean,
): ProjectStepDto | null {
  const path = target.worktreePath?.trim();
  if (path) {
    const ws = workspaces.find((w) => pathWithin(path, w.worktreePath, isWindows));
    const step = ws && steps.find((s) => s.workspaceName === ws.name);
    if (step) return step;
  }
  const wsName = target.workspaceName?.trim();
  const byWs = wsName ? steps.find((s) => s.workspaceName === wsName) : undefined;
  if (byWs) return byWs;
  const stepName = target.stepName?.trim();
  return (stepName ? steps.find((s) => s.name === stepName) : undefined) ?? null;
}

export function signoffTargetLabel(target: ResearchSignoffTarget): string {
  return target.stepName?.trim() || target.workspaceName?.trim() || target.worktreePath?.trim() || "";
}
