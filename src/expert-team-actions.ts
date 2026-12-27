/**
 * 专家团库检索、依赖核查与三项独立动作纯逻辑（R22 · V22A / V22B）：
 * 1. 按研究目标、职责与预期交付物检索专家团库，支持「全部 / 内置 / 我的 / 最近」筛选（窄屏详情返回列表完整保留筛选态）；
 * 2. 对照本机已装技能与 MCP 服务列出真实依赖与未配置缺项，并提供直达工具库筛选参数；
 * 3. 严格拆开三项互不越界的动作：
 *    - `temporary_use`（临时使用）：勾选本次借用的 1～N 项职责生成主对话一次性会审/核查草稿，项目岗位、研究流程、定时计划与项目类型零改动；
 *    - `save_roles_to_project`（保存到项目）：仅把勾选岗位落盘 `.ccode/experts/`（保留已有同名自定义修改），不改流程、不改项目类型、不自动启动任何对话；
 *    - `change_research_flow`（界面叫「加到流程」）：已有流程默认接在后面（template-flow planFlowAppend），也可整套替换；前置独立模板并排比较（旧新步骤、交付物、全程设定、项目类型与已有成果保留说明），取消、不支持或空项目零副作用。
 */

import {
  MAX_PROJECT_EXPERTS,
  slugExpertId,
  type ExpertDto,
} from "./experts.ts";
import { MAX_MATERIALS } from "./consult.ts";
import {
  applyRolePresetBatchWithReceipts,
  type BatchSeatApplyStatus,
} from "./expert-preset-version.ts";
import {
  teamTagline,
  type ExpertTeamViewModel,
  type TeamMemberSummary,
} from "./expert-teams.ts";
import { planReviewEntry, REVIEW_STAGE_LABEL, SEQUENTIAL_REVIEW_LABEL, type ReviewEntryInventory, type ReviewEntryPlan, type ReviewEntryTask } from "./review-entry-routing.ts";
import { teamChoiceOf } from "./project-kind.ts";
import { parseSettingLine } from "./setting-choices.ts";
import { importedScriptsNote } from "./task-packs.ts";
import type {
  McpServerDto,
  ProjectConfigDto,
  ProjectDto,
  ProjectStepDto,
  SkillDto,
} from "./types.ts";

export type TeamSourceFilter = "all" | "builtin" | "mine" | "recent";

export type TeamIndependentActionKind =
  | "temporary_use"
  | "save_roles_to_project"
  | "change_research_flow";

const RECENT_TEAMS_STORAGE_KEY = "ccode.recentExpertTeams.v1";
const MAX_RECENT_TEAMS = 12;

export function readRecentExpertTeamIds(
  storage?: Pick<Storage, "getItem"> | null,
): string[] {
  const store =
    storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
  if (!store) return [];
  try {
    const raw = store.getItem(RECENT_TEAMS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === "string" && item.trim() && !out.includes(item.trim())) {
        out.push(item.trim());
      }
      if (out.length >= MAX_RECENT_TEAMS) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function recordRecentExpertTeamId(
  teamId: string,
  storage?: Pick<Storage, "getItem" | "setItem"> | null,
): string[] {
  const clean = teamId.trim();
  const prev = readRecentExpertTeamIds(storage);
  if (!clean) return prev;
  const next = [clean, ...prev.filter((id) => id !== clean)].slice(
    0,
    MAX_RECENT_TEAMS,
  );
  const store =
    storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
  if (store) {
    try {
      store.setItem(RECENT_TEAMS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // 无痕或配额满时仅返回内存最新顺序
    }
  }
  return next;
}

export interface TeamSearchMatch {
  team: ExpertTeamViewModel;
  matchedDeliverables: string[];
  matchedMembers: string[];
}

/**
 * 按研究目标、专家职责与预期交付物检索专家团库，并按来源分类筛选。
 */
export function filterAndSearchExpertTeams(input: {
  teams: readonly ExpertTeamViewModel[];
  query: string;
  sourceFilter: TeamSourceFilter;
  recentTeamIds?: readonly string[];
}): TeamSearchMatch[] {
  const recentSet = new Set(input.recentTeamIds ?? []);
  const tokens = input.query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  const bySource = input.teams.filter((team) => {
    switch (input.sourceFilter) {
      case "builtin":
        return team.source === "builtin" || team.source === "role";
      case "mine":
        return team.source === "pack";
      case "recent":
        return recentSet.has(team.id);
      default:
        return true;
    }
  });

  if (input.sourceFilter === "recent" && tokens.length === 0) {
    const order = new Map((input.recentTeamIds ?? []).map((id, i) => [id, i]));
    bySource.sort((a, b) => (order.get(a.id) ?? 999) - (order.get(b.id) ?? 999));
  }

  const results: TeamSearchMatch[] = [];
  for (const team of bySource) {
    if (tokens.length === 0) {
      results.push({ team, matchedDeliverables: [], matchedMembers: [] });
      continue;
    }
    const deliverables = collectTeamDeliverables(team);
    const haystacks = [
      team.name,
      team.description,
      team.deliverableSummary,
      teamTagline(team),
      team.reviewerLine,
      ...deliverables,
      ...team.members.flatMap((m) => [
        m.name,
        m.shortName,
        m.roleSummary,
        m.briefOneLine,
        ...m.skills,
        ...m.expectedArtifacts,
      ]),
      ...(team.roleExperts ?? []).flatMap((e) => [e.name, e.summary, e.deliver]),
    ]
      .join("\n")
      .toLowerCase();

    if (!tokens.every((tok) => haystacks.includes(tok))) {
      continue;
    }

    const matchedDeliverables = deliverables.filter((d) =>
      tokens.some((tok) => d.toLowerCase().includes(tok)),
    );
    const matchedMembers = team.members
      .filter((m) =>
        tokens.some((tok) =>
          [m.name, m.roleSummary, ...m.expectedArtifacts]
            .join("\n")
            .toLowerCase()
            .includes(tok),
        ),
      )
      .map((m) => m.name);

    results.push({
      team,
      matchedDeliverables: matchedDeliverables.slice(0, 4),
      matchedMembers: matchedMembers.slice(0, 4),
    });
  }
  return results;
}

export function collectTeamDeliverables(team: ExpertTeamViewModel): string[] {
  const out: string[] = [];
  const push = (val: string) => {
    const t = val.trim();
    if (t && !out.includes(t)) out.push(t);
  };
  for (const m of team.members) {
    for (const art of m.expectedArtifacts) push(art);
  }
  for (const exp of team.roleExperts ?? []) {
    if (exp.deliver) push(exp.deliver);
  }
  return out;
}

export interface TeamDependencyReport {
  requiredSkills: string[];
  missingSkills: string[];
  recommendedMcps: string[];
  missingMcps: string[];
  requiresGitBranchIsolation: boolean;
  inventoryProbed: boolean;
}

/**
 * 核查专家团依赖的技能、推荐外部 MCP 工具与 Git 分支隔离要求。
 * 当 `installedSkills` / `installedMcps` 为 null（尚未探查）时不虚报缺项。
 */
export function inspectTeamDependencies(input: {
  team: ExpertTeamViewModel;
  installedSkills?: readonly Pick<SkillDto, "id" | "name">[] | null;
  installedMcps?: readonly Pick<McpServerDto, "id" | "name" | "enabled">[] | null;
}): TeamDependencyReport {
  const requiredSkills: string[] = [];
  for (const m of input.team.members) {
    for (const sk of m.skills) {
      const clean = sk.trim();
      if (clean && !requiredSkills.includes(clean)) {
        requiredSkills.push(clean);
      }
    }
  }
  for (const st of input.team.steps) {
    for (const sk of st.requiredSkills ?? []) {
      const clean = sk.trim();
      if (clean && !requiredSkills.includes(clean)) {
        requiredSkills.push(clean);
      }
    }
  }

  const recommendedMcps: string[] = [];
  for (const raw of input.team.pack?.mcp ?? []) {
    const head = raw.split(/[：:]/)[0]?.trim() ?? "";
    if (head && !recommendedMcps.includes(head)) {
      recommendedMcps.push(head);
    }
  }

  const skillsProbed = Array.isArray(input.installedSkills);
  const mcpsProbed = Array.isArray(input.installedMcps);
  const installedSkillKeys = new Set(
    (input.installedSkills ?? []).flatMap((s) => [
      s.id.trim().toLowerCase(),
      s.name.trim().toLowerCase(),
    ]),
  );
  const enabledMcpKeys = new Set(
    (input.installedMcps ?? [])
      .filter((m) => m.enabled !== false)
      .flatMap((m) => [m.id.trim().toLowerCase(), m.name.trim().toLowerCase()]),
  );

  const missingSkills = skillsProbed
    ? requiredSkills.filter((sk) => !installedSkillKeys.has(sk.toLowerCase()))
    : [];
  const missingMcps = mcpsProbed
    ? recommendedMcps.filter((m) => !enabledMcpKeys.has(m.toLowerCase()))
    : [];

  return {
    requiredSkills,
    missingSkills,
    recommendedMcps,
    missingMcps,
    requiresGitBranchIsolation:
      input.team.source === "role" && input.team.workMode === "coding",
    inventoryProbed: skillsProbed || mcpsProbed,
  };
}

export interface SelectableTeamRoleSeat {
  seatKey: string;
  name: string;
  scopeMode: "readonly" | "isolated_write";
  scopeLabel: "只读" | "隔离写入";
  summary: string;
  deliverables: string[];
  requiredInputs: string[];
  skills: string[];
  boundary: string;
  expertDraft: ExpertDto;
}

function extractStepInputHints(step: ProjectStepDto | undefined): string[] {
  if (!step) return [];
  const out: string[] = [];
  for (const p of step.inputs ?? []) {
    const clean = p.trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  const line = step.brief
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => /^[-*#]*\s*(?:输入|所需材料|依据|读取)[:：]/.test(l));
  if (line) {
    const body = line.replace(/^[-*#]*\s*(?:输入|所需材料|依据|读取)[:：]\s*/, "").trim();
    if (body && !out.includes(body)) out.push(body);
  }
  return out;
}

function memberToExpertDraft(
  team: ExpertTeamViewModel,
  member: TeamMemberSummary,
  step: ProjectStepDto | undefined,
): ExpertDto {
  const rawSlug =
    slugExpertId(`${team.builtin?.id ?? team.id}-${member.shortName}`) ||
    slugExpertId(member.name) ||
    `role-step-${member.stepIndex + 1}`;
  const isSpecialist = member.expertRole === "specialist";
  const deliver = member.expectedArtifacts.join("、") || "结构化核查意见与可执行修改清单";
  const baseInstruction = step?.brief?.trim()
    ? `你是「${member.name}」职责顾问。核心职责：${member.roleSummary}。\n预期交付：${deliver}。\n边界约束：${member.neverLine}`
    : `你是「${member.name}」职责顾问。核心职责：${member.roleSummary}。\n边界约束：${member.neverLine}`;
  return {
    id: rawSlug,
    name: member.name,
    role: isSpecialist ? "specialist" : "advisor",
    permission: isSpecialist ? "work" : "discuss",
    summary: member.roleSummary,
    boundary: isSpecialist ? member.neverLine : "只读审阅与给建议，不直接改写项目正式文件",
    deliver,
    scopeDirs: [],
    instructions: baseInstruction,
    builtin: false,
  };
}

/**
 * 将任意专家团拆解为可按席位勾选的职责列表（供「临时使用」与「保存到项目」共用）。
 */
export function buildSelectableTeamRoleSeats(
  team: ExpertTeamViewModel,
): SelectableTeamRoleSeat[] {
  if (team.source === "role" && (team.roleExperts?.length ?? 0) > 0) {
    return (team.roleExperts ?? []).map((exp) => {
      const isWrite = exp.role === "specialist";
      return {
        seatKey: exp.id,
        name: exp.name,
        scopeMode: isWrite ? "isolated_write" : "readonly",
        scopeLabel: isWrite ? "隔离写入" : "只读",
        summary: exp.summary,
        deliverables: exp.deliver ? [exp.deliver] : [],
        requiredInputs: exp.scopeDirs.length > 0 ? [...exp.scopeDirs] : ["项目当前相关文件"],
        skills: [],
        boundary: exp.boundary,
        expertDraft: { ...exp, builtin: false },
      };
    });
  }

  const seats: SelectableTeamRoleSeat[] = team.members.map((m) => {
    const step = team.steps[m.stepIndex];
    const inputs = extractStepInputHints(step);
    return {
      seatKey: `step-${m.stepIndex}-${m.name}`,
      name: m.name,
      scopeMode: "readonly",
      scopeLabel: "只读",
      summary: m.roleSummary,
      deliverables: [...m.expectedArtifacts],
      requiredInputs: inputs.length > 0 ? inputs : ["按你指定的项目资料或选段"],
      skills: [...m.skills],
      boundary: m.neverLine,
      expertDraft: memberToExpertDraft(team, m, step),
    };
  });

  if (team.source !== "role") {
    seats.push({
      seatKey: "team-readonly-reviewer",
      name: "审稿人",
      scopeMode: "readonly",
      scopeLabel: "只读",
      summary: "对初稿与定稿提出独立修改意见，不改文件、不判通过、不打分",
      deliverables: ["分级审稿修改意见与证据缺口清单"],
      requiredInputs: ["当前稿件、大纲或待核验图表"],
      skills: [],
      boundary: "只读审阅，不修改项目里的任何文件",
      expertDraft: {
        id: `${slugExpertId(team.builtin?.id ?? "team") || "team"}-independent-reviewer`,
        name: `${team.name}审稿顾问`,
        role: "advisor",
        permission: "discuss",
        summary: `按「${team.name}」标准独立审阅初稿与定稿并指出证据缺口`,
        boundary: "只读提供修改意见，绝不修改任何文件",
        deliver: "按优先级列出的修改意见与核查出处",
        scopeDirs: [],
        instructions: `你担任「${team.name}」只读审稿顾问。围绕研究问题、证据闭环、前后口径一致性与投稿规范给出可执行修改意见，写清文件位置，绝不直接改文件。`,
        builtin: false,
      },
    });
  }

  return seats;
}

export interface TemporaryTeamUsePlan {
  ok: boolean;
  blockedReason: "no_projects" | "no_seats_selected" | null;
  message: string;
  targetProjectPath: string | null;
  selectedSeats: SelectableTeamRoleSeat[];
  reviewQuestionDraft: string;
  entry: ReviewEntryPlan | null;
  /** V22A 硬契约：临时使用绝不改动持久化岗位、流程、计划与项目类型 */
  mutatesProjectExperts: false;
  mutatesResearchSteps: false;
  mutatesSchedules: false;
  mutatesWorkMode: false;
  autoStartsPaidRun: false;
}

export function planTemporaryTeamUse(input: {
  team: ExpertTeamViewModel;
  projects: readonly Pick<ProjectDto, "path" | "name" | "workMode">[];
  targetProjectPath: string | null | undefined;
  selectedSeatKeys: readonly string[];
  focusNote: string;
  inventory: ReviewEntryInventory & { otherTasks: readonly ReviewEntryTask[] };
  declinedIndependentSession: boolean;
}): TemporaryTeamUsePlan {
  const base = {
    mutatesProjectExperts: false as const,
    mutatesResearchSteps: false as const,
    mutatesSchedules: false as const,
    mutatesWorkMode: false as const,
    autoStartsPaidRun: false as const,
  };
  if (input.projects.length === 0) {
    return {
      ok: false,
      blockedReason: "no_projects",
      message: "当前还没有已登记项目，请先新建或打开一个项目后再临时借用专家职责。",
      targetProjectPath: null,
      selectedSeats: [],
      reviewQuestionDraft: "",
      entry: null,
      ...base,
    };
  }
  const target =
    input.projects.find((p) => p.path === input.targetProjectPath) ?? input.projects[0];
  const matchingNames = new Set([input.team.name, ...input.team.steps.map((step) => step.name)]
    .map((name) => name.trim()));
  const entryPlan = planReviewEntry({
    ...input.inventory,
    intent: "temporary-review",
    sameNameTask: [...input.inventory.activeTasks, ...input.inventory.otherTasks]
      .find((task) => matchingNames.has(task.name.trim())) ?? null,
    declinedIndependentSession: input.declinedIndependentSession,
  });
  const allSeats = buildSelectableTeamRoleSeats(input.team);
  const keySet = new Set(input.selectedSeatKeys);
  const selectedSeats = allSeats.filter((s) => keySet.has(s.seatKey));
  if (selectedSeats.length === 0) {
    return {
      ok: false,
      blockedReason: "no_seats_selected",
      message: "请至少勾选 1 项本次要临时使用的职责。",
      targetProjectPath: target.path,
      selectedSeats: [],
      reviewQuestionDraft: "",
      entry: entryPlan,
      ...base,
    };
  }

  const roleLines = selectedSeats.map(
    (s, idx) =>
      `${idx + 1}. 【${s.name}（只读本次核查）】${s.summary}${
        s.deliverables.length > 0 ? `；预期输出：${s.deliverables.slice(0, 2).join("、")}` : ""
      }`,
  );
  const extra = (input.focusNote ?? "").trim();
  const reviewQuestionDraft = [
    `[临时借用「${input.team.name}」职责 · ${REVIEW_STAGE_LABEL[entryPlan.stage]}${entryPlan.independent ? "" : ` · ${SEQUENTIAL_REVIEW_LABEL}`}]`,
    ...(entryPlan.independent || entryPlan.materialScope.length === 0
      ? [] : [`本次拟核对材料：${entryPlan.materialScope.slice(0, MAX_MATERIALS).join("、")}`]),
    ...roleLines,
    extra ? `本次重点问题：${extra}` : "请按上述职责对当前选定材料做一次性只读核查并列出证据出处与修改建议。",
  ].join("\n");

  return {
    ok: true,
    blockedReason: null,
    message: `已准备「${input.team.name}」的 ${selectedSeats.length} 项临时职责草稿，${entryPlan.independent ? "确认后以一次性独立只读会审" : "回到主对话顺序"}进入「${target.name}」执行。`,
    targetProjectPath: target.path,
    selectedSeats,
    reviewQuestionDraft,
    entry: entryPlan,
    ...base,
  };
}

export interface RoleSaveSeatReceipt {
  seatKey: string;
  expertId: string;
  name: string;
  status:
    | "saved"
    | "skipped_existing"
    | "blocked_cap"
    | "blocked_missing_dependency"
    | "failed";
  detail: string;
}

export interface SaveRolesExecutionSummary {
  ok: boolean;
  blockedReason: "no_projects" | "no_seats_selected" | null;
  receipts: RoleSaveSeatReceipt[];
  savedCount: number;
  skippedCount: number;
  failedSeatKeys: string[];
  /** V22A 硬契约：保存岗位绝不改流程、不改项目类型、不自动启动对话 */
  mutatesResearchSteps: false;
  mutatesSchedules: false;
  mutatesWorkMode: false;
  startsConversation: false;
}

function mapBatchStatusToSaveStatus(status: BatchSeatApplyStatus): RoleSaveSeatReceipt["status"] {
  switch (status) {
    case "saved":
      return "saved";
    case "skipped_duplicate":
      return "skipped_existing";
    case "blocked_seat_cap":
      return "blocked_cap";
    case "blocked_missing_dependency":
      return "blocked_missing_dependency";
    case "failed_write":
      return "failed";
  }
}

/**
 * 逐席位将选中的专家职责保存到目标项目 `.ccode/experts/`：
 * - 已有同名/同 ID 专家原样保留（`skipped_existing`），绝不覆盖用户本地修改；
 * - 触及 `MAX_PROJECT_EXPERTS` 上限、缺少必需技能依赖或单席写入失败时如实记录逐席回执并列出 `failedSeatKeys` 供仅重试未完成项；
 * - 全程零 `set_work_mode`、零流程覆盖、零会话启动。
 */
export async function executeSaveRolesToProject(input: {
  team: ExpertTeamViewModel;
  projects: readonly Pick<ProjectDto, "path" | "name" | "workMode">[];
  targetProjectPath: string | null | undefined;
  selectedSeatKeys: readonly string[];
  existingExperts: readonly Pick<ExpertDto, "id" | "name">[];
  installedSkillIds?: ReadonlySet<string> | null;
  saveOne: (draft: ExpertDto) => Promise<void>;
}): Promise<SaveRolesExecutionSummary> {
  const invariants = {
    mutatesResearchSteps: false as const,
    mutatesSchedules: false as const,
    mutatesWorkMode: false as const,
    startsConversation: false as const,
  };
  if (input.projects.length === 0 || !input.targetProjectPath) {
    return {
      ok: false,
      blockedReason: "no_projects",
      receipts: [],
      savedCount: 0,
      skippedCount: 0,
      failedSeatKeys: [],
      ...invariants,
    };
  }
  const allSeats = buildSelectableTeamRoleSeats(input.team);
  const picked = allSeats.filter((s) => input.selectedSeatKeys.includes(s.seatKey));
  if (picked.length === 0) {
    return {
      ok: false,
      blockedReason: "no_seats_selected",
      receipts: [],
      savedCount: 0,
      skippedCount: 0,
      failedSeatKeys: [],
      ...invariants,
    };
  }

  const batchResult = await applyRolePresetBatchWithReceipts({
    seats: picked.map((seat) => ({
      seatKey: seat.seatKey,
      draft: seat.expertDraft,
      requiredSkills: seat.skills,
    })),
    existingExperts: input.existingExperts,
    installedSkillIds: input.installedSkillIds,
    maxSeats: MAX_PROJECT_EXPERTS,
    saveOne: input.saveOne,
  });

  const receipts: RoleSaveSeatReceipt[] = batchResult.receipts.map((r) => ({
    seatKey: r.seatKey,
    expertId: r.expertId,
    name: r.name,
    status: mapBatchStatusToSaveStatus(r.status),
    detail:
      r.status === "saved"
        ? "已保存到本项目专家名册（未启动对话）"
        : r.status === "skipped_duplicate"
          ? "项目中已有同名岗位，已保留你原有的设置不覆盖"
          : r.detail,
  }));

  return {
    ok:
      batchResult.allSucceeded &&
      (batchResult.savedSeatKeys.length > 0 || batchResult.skippedDuplicateSeatKeys.length > 0),
    blockedReason: null,
    receipts,
    savedCount: batchResult.savedSeatKeys.length,
    skippedCount: batchResult.skippedDuplicateSeatKeys.length,
    failedSeatKeys: batchResult.retryableSeatKeys,
    ...invariants,
  };
}

export interface FlowTemplateComparison {
  supported: boolean;
  unsupportedReason:
    | "no_projects"
    | "team_has_no_flow_steps"
    | "target_mode_incompatible"
    | null;
  unsupportedMessage: string | null;
  targetProjectName: string;
  currentWorkMode: string;
  nextWorkMode: "research";
  workModeChanged: boolean;
  currentSteps: { name: string; artifacts: string[] }[];
  incomingSteps: { name: string; artifacts: string[] }[];
  keptStepNames: string[];
  removedStepNames: string[];
  addedStepNames: string[];
  currentSettingQuestions: string[];
  incomingSettingQuestions: string[];
  addedSettingQuestions: string[];
  scriptsReviewNotice: string | null;
  preservedItemsSummary: string[];
}

/**
 * 构建「变更研究流程」前的独立并排比较模型（V22B）：
 * 空项目、无流程岗位团或不兼容的代码项目直接返回 `supported: false`，保证零隐式写入与零成员堆积。
 */
export function buildFlowTemplateComparison(input: {
  team: ExpertTeamViewModel;
  projects: readonly Pick<ProjectDto, "path" | "name" | "workMode">[];
  targetProject: Pick<ProjectDto, "path" | "name" | "workMode"> | null;
  currentConfig: Pick<ProjectConfigDto, "workMode" | "steps" | "settings" | "topic"> | null;
}): FlowTemplateComparison {
  const emptyBase = {
    targetProjectName: input.targetProject?.name ?? "",
    currentWorkMode: input.targetProject?.workMode ?? "chat",
    nextWorkMode: "research" as const,
    workModeChanged: false,
    currentSteps: [],
    incomingSteps: [],
    keptStepNames: [],
    removedStepNames: [],
    addedStepNames: [],
    currentSettingQuestions: [],
    incomingSettingQuestions: [],
    addedSettingQuestions: [],
    scriptsReviewNotice: null,
    preservedItemsSummary: [],
  };

  if (input.projects.length === 0 || !input.targetProject) {
    return {
      ...emptyBase,
      supported: false,
      unsupportedReason: "no_projects",
      unsupportedMessage:
        "当前还没有已登记项目，无法执行研究流程变更（不会创建新任务或修改任何配置）。",
    };
  }

  if (
    input.team.source === "role" ||
    Boolean(input.team.deskPaneCount) ||
    input.team.steps.length === 0
  ) {
    return {
      ...emptyBase,
      supported: false,
      unsupportedReason: "team_has_no_flow_steps",
      unsupportedMessage: `「${input.team.name}」是并行岗位/协作桌预设，不含研究流程步骤；不能用来替换研究流程（请改用「临时使用」或「保存到项目」）。`,
    };
  }

  const choice = teamChoiceOf(
    input.currentConfig?.workMode ?? input.targetProject.workMode,
  );
  if (choice !== "research" && choice !== "chat") {
    return {
      ...emptyBase,
      supported: false,
      unsupportedReason: "target_mode_incompatible",
      unsupportedMessage: `「${input.targetProject.name}」当前为${
        choice === "coding" ? "代码研发项目" : "日常目标项目"
      }，不支持直接套用串行研究流程模板（未做任何隐式模式切换）。`,
    };
  }

  const oldSteps = (input.currentConfig?.steps ?? []).map((s) => ({
    name: s.name,
    artifacts: [...(s.expectedArtifacts ?? [])],
  }));
  const newSteps = input.team.steps.map((s) => ({
    name: s.name,
    artifacts: [...(s.expectedArtifacts ?? [])],
  }));
  const oldNameSet = new Set(oldSteps.map((s) => s.name));
  const newNameSet = new Set(newSteps.map((s) => s.name));

  const keptStepNames = newSteps.filter((s) => oldNameSet.has(s.name)).map((s) => s.name);
  const removedStepNames = oldSteps.filter((s) => !newNameSet.has(s.name)).map((s) => s.name);
  const addedStepNames = newSteps.filter((s) => !oldNameSet.has(s.name)).map((s) => s.name);

  const oldQs = (input.currentConfig?.settings ?? [])
    .map((l) => parseSettingLine(l).q.trim())
    .filter(Boolean);
  const newQs = (
    input.team.globalSettings.length > 0
      ? input.team.globalSettings
      : input.team.projectSettings
  )
    .map((l) => parseSettingLine(l).q.trim())
    .filter(Boolean);
  const oldQSet = new Set(oldQs);
  const addedSettingQuestions = newQs.filter((q) => !oldQSet.has(q));

  const scriptsReviewNotice =
    input.team.source === "pack" && input.team.pack
      ? importedScriptsNote(input.team.pack)
      : null;

  return {
    supported: true,
    unsupportedReason: null,
    unsupportedMessage: null,
    targetProjectName: input.targetProject.name,
    currentWorkMode: choice,
    nextWorkMode: "research",
    workModeChanged: choice !== "research",
    currentSteps: oldSteps,
    incomingSteps: newSteps,
    keptStepNames,
    removedStepNames,
    addedStepNames,
    currentSettingQuestions: oldQs,
    incomingSettingQuestions: newQs,
    addedSettingQuestions,
    scriptsReviewNotice,
    preservedItemsSummary: [
      "课题主题、已登记文献资料与外部只读引用原样保留",
      "已有步骤工作区目录与磁盘上的草稿/成果文件绝不删除",
      "项目专家名册（.ccode/experts）与定时计划保持不变，不会重复堆积成员",
    ],
  };
}
