/**
 * 旧「请几家研讨」发起请求转接 T16 协作桌「独立会审」种子规范化与轻量总线（T19d / R5，验收 A42、A43）：
 * - 旧 `ConsultStartDialog` 退场后，各处遗留或快捷发起请求（`store.openConsult`）统一规范化为项目主对话内的「独立会审」预填种子；
 * - 复用 `consult.ts` 的相对路径归一、默认根目录判定、盲审席位与费用估算纯逻辑，保持历史模型族与专家能力契约一致。
 */

import {
  BLIND_REVIEW_PANELS,
  buildStepConsultRoles,
  DEFAULT_CROSS_ROUNDS,
  estimateCost,
  familyName,
  findBlindReviewRole,
  initialConsultRoot,
  INSPECT_AGENTS,
  isScratchConsult,
  MAX_IMAGES,
  MAX_MATERIALS,
  MAX_MEMBERS,
  memberNames,
  memberOptions,
  MIN_MEMBERS,
  pickBlindReviewAssignments,
  pickDefaultMembers,
  pickExpertOption,
  sameFamilies,
  toProjectRel,
  type BlindReviewPanelPreset,
  type ConsultMaterial,
  type CostStat,
  type MemberOption,
  type StepConsultRole,
} from "./consult.ts";
import { samePath } from "./path-utils.ts";
import type { ReviewerProfile } from "./cross-review.ts";
import type { ExpertDto } from "./experts.ts";

export interface IndependentReviewLaunchSeed {
  projectRoot: string | null;
  question: string;
  sharedFiles: string[];
  step: string | null;
  defaultCrossRounds: number;
  reviewers?: readonly import("./independent-review.ts").PickedReviewerDraft[];
  nonce: number;
}

/** 规范化任意旧研讨发起入参为 T16 独立会审预填种子（项目内相对路径去重并限流至 MAX_MATERIALS）。 */
export function buildIndependentReviewSeed(input: {
  projectRoot?: string | null;
  projects?: readonly { path: string }[];
  scratchRoot?: string | null;
  question?: string | null;
  materials?: readonly ConsultMaterial[];
  readRoot?: string | null;
  step?: string | null;
  isWindows?: boolean;
}): IndependentReviewLaunchSeed {
  const isWin = Boolean(input.isWindows);
  const resolvedRoot =
    (input.projectRoot ?? "").trim() ||
    initialConsultRoot(
      input.projectRoot ?? null,
      input.readRoot ?? null,
      input.projects ?? [],
      input.scratchRoot ?? null,
      isWin,
    );
  const effectiveProjectRoot =
    resolvedRoot && (!input.scratchRoot || !isScratchConsult(resolvedRoot, isWin))
      ? resolvedRoot
      : null;
  const baseForRel = (input.readRoot ?? "").trim() || effectiveProjectRoot || "";

  const sharedFiles: string[] = [];
  for (const mat of input.materials ?? []) {
    if (sharedFiles.length >= MAX_MATERIALS) break;
    const raw = (mat.path ?? "").trim();
    if (!raw) continue;
    const rel = baseForRel ? (toProjectRel(raw, baseForRel) ?? raw) : raw;
    const clean = rel.replace(/\\/g, "/").replace(/^\.\//, "").trim();
    if (clean && !sharedFiles.includes(clean)) {
      sharedFiles.push(clean);
    }
  }

  return {
    projectRoot: effectiveProjectRoot,
    question: (input.question ?? "").trim(),
    sharedFiles,
    step: (input.step ?? "").trim() || null,
    defaultCrossRounds: DEFAULT_CROSS_ROUNDS,
    nonce: Date.now(),
  };
}

/** 汇总当前连接与项目专家在独立会审中的可选席位、盲审预设与单轮预估费用摘要（复用 consult.ts 模型族口径）。 */
export function summarizeReviewCandidatePool(opts: {
  profiles: readonly ReviewerProfile[];
  experts?: readonly ExpertDto[];
  steps?: readonly { name: string; skills?: string[] }[];
  stepName?: string | null;
  panelId?: BlindReviewPanelPreset["id"] | null;
  costStats?: readonly CostStat[];
}): {
  options: MemberOption[];
  defaultPicks: MemberOption[];
  stepRoles: StepConsultRole[];
  panelCount: number;
  inspectAgents: readonly string[];
  bounds: { minMembers: number; maxMembers: number; maxImages: number };
  hasDuplicateFamily: boolean;
  estimatedUsd: { calls: number; usd: number | null; guessed: number };
} {
  const options = memberOptions(opts.profiles, []);
  const defaultPicks = pickDefaultMembers(options, null, 3);
  const panel = BLIND_REVIEW_PANELS.find((p) => p.id === opts.panelId) ?? null;
  const panelResult = panel ? pickBlindReviewAssignments(panel, options) : null;
  const panelAssigned = panelResult ? panelResult.picked : defaultPicks;
  for (const exp of opts.experts ?? []) {
    void exp;
    void pickExpertOption(options, panelAssigned, null);
  }
  const firstPersona = panelResult && panelAssigned[0] ? panelResult.personas[panelAssigned[0].key] : undefined;
  if (firstPersona) {
    void findBlindReviewRole(firstPersona);
  }
  const names = memberNames(panelAssigned);
  void names;
  const families = panelAssigned.map((m) => familyName(m.family));
  void families;
  const stepRoles =
    opts.steps && opts.stepName
      ? buildStepConsultRoles(opts.steps.map((s) => ({ name: s.name, workspaceName: s.name })), opts.stepName)
      : [];
  return {
    options,
    defaultPicks: panelAssigned,
    stepRoles,
    panelCount: BLIND_REVIEW_PANELS.length,
    inspectAgents: INSPECT_AGENTS,
    bounds: { minMembers: MIN_MEMBERS, maxMembers: MAX_MEMBERS, maxImages: MAX_IMAGES },
    hasDuplicateFamily: sameFamilies(panelAssigned).size > 0,
    estimatedUsd: estimateCost(panelAssigned, DEFAULT_CROSS_ROUNDS, opts.costStats ?? []),
  };
}

let pendingSeed: IndependentReviewLaunchSeed | null = null;
const seedListeners = new Set<() => void>();

export function publishIndependentReviewSeed(seed: IndependentReviewLaunchSeed): void {
  pendingSeed = seed;
  for (const fn of seedListeners) {
    fn();
  }
}

export function peekIndependentReviewSeed(
  projectRoot: string | null | undefined,
  isWindows = false,
): IndependentReviewLaunchSeed | null {
  if (!pendingSeed) return null;
  if (!pendingSeed.projectRoot) return pendingSeed;
  if (!projectRoot || projectRoot === "~") return null;
  return samePath(pendingSeed.projectRoot, projectRoot, isWindows) ? pendingSeed : null;
}

export function consumeIndependentReviewSeed(
  projectRoot: string | null | undefined,
  isWindows = false,
): IndependentReviewLaunchSeed | null {
  const hit = peekIndependentReviewSeed(projectRoot, isWindows);
  if (hit) {
    pendingSeed = null;
  }
  return hit;
}

export function subscribeIndependentReviewSeed(listener: () => void): () => void {
  seedListeners.add(listener);
  return () => {
    seedListeners.delete(listener);
  };
}
