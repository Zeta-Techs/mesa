/**
 * 专家角色契约编辑、同 Agent 双职责预览、无密预设导出/导入重绑、项目版本固定与批量套用逐席回执纯逻辑（R23 · V23A / V23B）：
 * 1. 结构化角色契约（职责、只读/隔离执行范围、所需输入、预期交付、停止询问条件、依赖技能与工作规范）无损编码进 `.ccode/experts/<id>.md`；
 * 2. 同一家 Agent 在两种不同职责（如「只读统计核查」与「隔离写入表格整理」）下的零费用有效指令差异预览，并识别底层同模型族相关性；
 * 3. 导出角色/协作预设时硬性剥除项目正文、密钥/令牌、本机连接 ID、目录路径与运行授权；导入后强制要求在当前本机可用连接中重新选择；
 * 4. 项目固定所选预设版本摘要（`pinnedVersionDigest`），上游预设更新时识别本地修改差异并默认保留本地改动（不覆盖运行中任务）；
 * 5. 批量套用遇到席位超限、成员重复、中途某席（如第 3 项）写入失败或必需技能依赖缺失时返回逐席真实回执，绝不虚报全团成功，且支持仅重试未完成项。
 */

import { diffInstructionLines, type InstructionDiffLine } from "./agent-instructions.ts";
import { MAX_PROJECT_EXPERTS, type ExpertDto } from "./experts.ts";

const ROLE_CONTRACT_MARKER = "【角色契约】";

const SECRET_LIKE_RE =
  /(?:\bsk-[A-Za-z0-9_-]{16,}\b|\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bAKIA[0-9A-Z]{16}\b|\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

const HOST_ABS_PATH_RE = /(?:[A-Za-z]:\\[^\s"'`]+|\/Users\/[^\s"'`]+|\/home\/[^\s"'`]+)/g;

export interface ExpertRoleContractMeta {
  coreInstructions: string;
  inputRequirements: string;
  stopConditions: string;
  requiredSkills: string[];
}

export function parseRoleInstructionsWithMeta(rawInstructions: string): ExpertRoleContractMeta {
  const idx = rawInstructions.indexOf(ROLE_CONTRACT_MARKER);
  if (idx < 0) {
    return {
      coreInstructions: rawInstructions.trim(),
      inputRequirements: "",
      stopConditions: "",
      requiredSkills: [],
    };
  }
  const coreInstructions = rawInstructions.slice(0, idx).trim();
  const tail = rawInstructions.slice(idx + ROLE_CONTRACT_MARKER.length);
  let inputRequirements = "";
  let stopConditions = "";
  let requiredSkills: string[] = [];

  for (const rawLine of tail.split(/\r?\n/)) {
    const line = rawLine.trim();
    const inputMatch = line.match(/^-\s*所需输入[:：]\s*(.+)$/);
    if (inputMatch) {
      inputRequirements = inputMatch[1].trim();
      continue;
    }
    const stopMatch = line.match(/^-\s*停止并询问条件[:：]\s*(.+)$/);
    if (stopMatch) {
      stopConditions = stopMatch[1].trim();
      continue;
    }
    const skillMatch = line.match(/^-\s*依赖技能[:：]\s*(.+)$/);
    if (skillMatch) {
      requiredSkills = skillMatch[1]
        .split(/[、,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return {
    coreInstructions,
    inputRequirements,
    stopConditions,
    requiredSkills,
  };
}

export function composeRoleInstructionsWithMeta(meta: ExpertRoleContractMeta): string {
  const cleanCore = parseRoleInstructionsWithMeta(meta.coreInstructions).coreInstructions;
  const lines: string[] = [];
  if (meta.inputRequirements.trim()) {
    lines.push(`- 所需输入：${meta.inputRequirements.trim()}`);
  }
  if (meta.stopConditions.trim()) {
    lines.push(`- 停止并询问条件：${meta.stopConditions.trim()}`);
  }
  const skills = meta.requiredSkills.map((s) => s.trim()).filter(Boolean);
  if (skills.length > 0) {
    lines.push(`- 依赖技能：${[...new Set(skills)].join("、")}`);
  }
  if (lines.length === 0) return cleanCore;
  return `${cleanCore}\n\n${ROLE_CONTRACT_MARKER}\n${lines.join("\n")}`;
}

export function inferModelFamilyKey(agentId: string, model?: string | null): string {
  const m = (model ?? "").trim().toLowerCase();
  if (m.includes("claude")) return "anthropic-claude";
  if (m.includes("gpt-") || /^o[134]/.test(m) || m.includes("codex")) return "openai-gpt";
  if (m.includes("gemini")) return "google-gemini";
  if (m.includes("deepseek")) return "deepseek";
  if (m.includes("qwen")) return "alibaba-qwen";
  if (m.includes("kimi") || m.includes("moonshot")) return "moonshot-kimi";
  if (m.includes("glm")) return "zhipu-glm";
  if (m.includes("grok")) return "xai-grok";
  switch (agentId.trim()) {
    case "claude-code":
      return "anthropic-claude";
    case "codex":
      return "openai-gpt";
    case "gemini":
    case "agy":
      return "google-gemini";
    case "qwen":
      return "alibaba-qwen";
    case "kimi":
      return "moonshot-kimi";
    case "grok":
      return "xai-grok";
    default:
      return `agent:${agentId.trim() || "unknown"}`;
  }
}

export interface SingleRoleRenderedPreview {
  roleId: string;
  roleName: string;
  agentId: string;
  modelLabel: string;
  modelFamily: string;
  executionScope: "只读" | "隔离写入";
  requiredInputs: string;
  deliverable: string;
  stopConditions: string;
  requiredSkills: string[];
  effectivePromptBlock: string;
}

export interface DualRoleAgentPreview {
  sameAgent: boolean;
  sameModelFamily: boolean;
  correlationNotice: string | null;
  roleA: SingleRoleRenderedPreview;
  roleB: SingleRoleRenderedPreview;
  diffLines: InstructionDiffLine[];
}

function renderSingleRolePreview(
  role: ExpertDto,
  agentId: string,
  model?: string | null,
): SingleRoleRenderedPreview {
  const parsed = parseRoleInstructionsWithMeta(role.instructions);
  const isSpecialist = role.role === "specialist";
  const executionScope: "只读" | "隔离写入" = isSpecialist ? "隔离写入" : "只读";
  const requiredInputs =
    parsed.inputRequirements ||
    (role.scopeDirs.length > 0 ? role.scopeDirs.join("、") : "按本次指定文件或摘录");
  const deliverable = role.deliver.trim() || (isSpecialist ? "隔离分支/目录候选改动" : "只读结构化审查意见");
  const stopConditions =
    parsed.stopConditions ||
    (isSpecialist
      ? "触及允许范围外文件、需求口径不明或需写回正式目录时立即停下询问"
      : "缺少原文证据或需作者做学术取舍时明确标待确认，绝不代改文件");
  const modelLabel = (model ?? "").trim() || "CLI 默认";
  const modelFamily = inferModelFamilyKey(agentId, model);

  const effectivePromptBlock = [
    `[Agent: ${agentId} · 模型: ${modelLabel}]`,
    `角色职责：${role.name}（${role.summary.trim()}）`,
    `执行范围：${executionScope}（${role.boundary.trim() || (isSpecialist ? "仅限隔离工作副本" : "严禁修改任何文件")}）`,
    `所需输入：${requiredInputs}`,
    `期望交付：${deliverable}`,
    `必须停下询问：${stopConditions}`,
    ...(parsed.requiredSkills.length > 0
      ? [`依赖技能：${parsed.requiredSkills.join("、")}`]
      : []),
    `工作规范：\n${parsed.coreInstructions}`,
  ].join("\n");

  return {
    roleId: role.id,
    roleName: role.name,
    agentId,
    modelLabel,
    modelFamily,
    executionScope,
    requiredInputs,
    deliverable,
    stopConditions,
    requiredSkills: parsed.requiredSkills,
    effectivePromptBlock,
  };
}

/**
 * 预览同一家 Agent（或两条连接）在两种不同职责下的有效指令、范围与停止条件差异（R23 · V23A）。
 */
export function previewSameAgentDualRoles(input: {
  agentId: string;
  modelA?: string | null;
  secondAgentId?: string | null;
  modelB?: string | null;
  roleA: ExpertDto;
  roleB: ExpertDto;
}): DualRoleAgentPreview {
  const agentA = input.agentId.trim() || "claude-code";
  const agentB = (input.secondAgentId ?? input.agentId).trim() || agentA;
  const pA = renderSingleRolePreview(input.roleA, agentA, input.modelA);
  const pB = renderSingleRolePreview(input.roleB, agentB, input.modelB ?? input.modelA);
  const sameAgent = agentA === agentB;
  const sameModelFamily = pA.modelFamily === pB.modelFamily;
  const correlationNotice = sameModelFamily
    ? `两项职责底层同属「${pA.modelFamily}」模型族：可分别承担不同分工，但相关性较高，不能包装为跨模型族独立盲审证据。`
    : null;

  return {
    sameAgent,
    sameModelFamily,
    correlationNotice,
    roleA: pA,
    roleB: pB,
    diffLines: diffInstructionLines(pA.effectivePromptBlock, pB.effectivePromptBlock),
  };
}

export interface SanitizedRolePresetBundle {
  schema: "mesa.role-preset.v1";
  presetId: string;
  versionDigest: string;
  exportedAt: string;
  role: {
    id: string;
    name: string;
    role: "advisor" | "specialist";
    permission: "discuss" | "work";
    summary: string;
    boundary: string;
    deliver: string;
    inputRequirements: string;
    stopConditions: string;
    requiredSkills: string[];
    instructions: string;
  };
  strippedFields: string[];
}

export function computeRolePresetDigest(input: {
  name: string;
  role: string;
  summary: string;
  boundary: string;
  deliver: string;
  instructions: string;
}): string {
  const canonical = [
    input.name.trim(),
    input.role === "specialist" ? "specialist" : "advisor",
    input.summary.trim(),
    input.boundary.trim(),
    input.deliver.trim(),
    input.instructions.replace(/\r\n/g, "\n").trim(),
  ].join("\n---\n");
  // FNV-1a 32-bit 双通道确定性摘要（纯前端零异步依赖）
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < canonical.length; i += 1) {
    const ch = canonical.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `rp-${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

const FORBIDDEN_EXPORT_KEYS = [
  "profileId",
  "profile",
  "account",
  "apiKey",
  "api_key",
  "token",
  "baseUrl",
  "base_url",
  "grants",
  "permissionTier",
  "permissionMode",
  "fullAccess",
  "sandbox",
  "hooks",
  "mcpServers",
  "projectRoot",
  "projectTopic",
  "projectMemory",
  "projectText",
  "sessionHistory",
  "relPath",
] as const;

function stripHostPaths(text: string): { cleaned: string; hadHostPath: boolean } {
  let hadHostPath = false;
  const cleaned = text.replace(HOST_ABS_PATH_RE, () => {
    hadHostPath = true;
    return "<项目相对路径>";
  });
  return { cleaned, hadHostPath };
}

/**
 * 导出纯净角色预设：强制剥除项目正文、本机绝对路径、连接 ID、密钥与运行授权（R23 · V23A）。
 * 若角色说明正文中直接内嵌疑似密钥，立即拒绝导出并指出字段。
 */
export function exportSanitizedRolePreset(
  rawInput: ExpertDto & Record<string, unknown>,
  nowIso = new Date().toISOString(),
): { ok: true; bundle: SanitizedRolePresetBundle } | { ok: false; error: string } {
  const checkedFields: Array<[string, string]> = [
    ["名称", rawInput.name ?? ""],
    ["职责", rawInput.summary ?? ""],
    ["边界", rawInput.boundary ?? ""],
    ["交付", rawInput.deliver ?? ""],
    ["工作规范", rawInput.instructions ?? ""],
  ];
  for (const [label, val] of checkedFields) {
    if (SECRET_LIKE_RE.test(val)) {
      return {
        ok: false,
        error: `角色预设「${label}」包含疑似密钥或访问令牌，已阻止导出；请移除敏感凭据后再导出。`,
      };
    }
  }

  const strippedFields: string[] = [];
  for (const key of FORBIDDEN_EXPORT_KEYS) {
    if (rawInput[key] !== undefined && rawInput[key] !== null && rawInput[key] !== "") {
      strippedFields.push(key);
    }
  }
  if ((rawInput.scopeDirs ?? []).some((d) => HOST_ABS_PATH_RE.test(d))) {
    strippedFields.push("scopeDirs(本机绝对路径)");
  }

  const sSummary = stripHostPaths(rawInput.summary ?? "");
  const sBoundary = stripHostPaths(rawInput.boundary ?? "");
  const sDeliver = stripHostPaths(rawInput.deliver ?? "");
  const sInstr = stripHostPaths(rawInput.instructions ?? "");
  if (
    sSummary.hadHostPath ||
    sBoundary.hadHostPath ||
    sDeliver.hadHostPath ||
    sInstr.hadHostPath
  ) {
    strippedFields.push("hostAbsolutePath");
  }

  const meta = parseRoleInstructionsWithMeta(sInstr.cleaned);
  const normalizedRole: "advisor" | "specialist" =
    rawInput.role === "specialist" ? "specialist" : "advisor";
  const normalizedInstructions = composeRoleInstructionsWithMeta(meta);
  const versionDigest = computeRolePresetDigest({
    name: rawInput.name,
    role: normalizedRole,
    summary: sSummary.cleaned,
    boundary: sBoundary.cleaned,
    deliver: sDeliver.cleaned,
    instructions: normalizedInstructions,
  });

  return {
    ok: true,
    bundle: {
      schema: "mesa.role-preset.v1",
      presetId: rawInput.id.trim() || "custom-role",
      versionDigest,
      exportedAt: nowIso,
      role: {
        id: rawInput.id.trim() || "custom-role",
        name: rawInput.name.trim(),
        role: normalizedRole,
        permission: normalizedRole === "specialist" ? "work" : "discuss",
        summary: sSummary.cleaned.trim(),
        boundary: sBoundary.cleaned.trim(),
        deliver: sDeliver.cleaned.trim(),
        inputRequirements: meta.inputRequirements,
        stopConditions: meta.stopConditions,
        requiredSkills: meta.requiredSkills,
        instructions: normalizedInstructions,
      },
      strippedFields,
    },
  };
}

export interface LocalConnectionCandidate {
  profileId: string;
  agent: string;
  name: string;
  models: readonly string[];
}

export interface ImportedRolePresetPlan {
  draft: ExpertDto;
  versionDigest: string;
  strippedIncomingFields: string[];
  requiresLocalConnectionPick: true;
  inheritedProfileId: null;
  inheritedGrants: null;
  availableLocalConnections: LocalConnectionCandidate[];
}

/**
 * 导入他人或跨项目预设时剥除一切外来连接、密钥与授权，并列出本机可用连接供用户重新选择（R23 · V23A）。
 */
export function prepareImportedRolePresetForLocalBinding(
  rawPayload: Record<string, unknown>,
  localProfiles: readonly LocalConnectionCandidate[],
): ImportedRolePresetPlan {
  const strippedIncomingFields: string[] = [];
  for (const k of FORBIDDEN_EXPORT_KEYS) {
    if (k in rawPayload && rawPayload[k] !== null && rawPayload[k] !== undefined) {
      strippedIncomingFields.push(k);
    }
  }
  const roleObj =
    rawPayload.role && typeof rawPayload.role === "object"
      ? (rawPayload.role as Record<string, unknown>)
      : rawPayload;
  for (const k of FORBIDDEN_EXPORT_KEYS) {
    if (
      k in roleObj &&
      roleObj[k] !== null &&
      roleObj[k] !== undefined &&
      !strippedIncomingFields.includes(k)
    ) {
      strippedIncomingFields.push(k);
    }
  }

  const roleKind = roleObj.role === "specialist" ? "specialist" : "advisor";
  const rawInstructions = typeof roleObj.instructions === "string" ? roleObj.instructions : "";
  const parsed = parseRoleInstructionsWithMeta(rawInstructions);
  const mergedInstructions = composeRoleInstructionsWithMeta({
    coreInstructions: parsed.coreInstructions,
    inputRequirements:
      (typeof roleObj.inputRequirements === "string" && roleObj.inputRequirements.trim()) ||
      parsed.inputRequirements,
    stopConditions:
      (typeof roleObj.stopConditions === "string" && roleObj.stopConditions.trim()) ||
      parsed.stopConditions,
    requiredSkills: Array.isArray(roleObj.requiredSkills)
      ? roleObj.requiredSkills.filter((x): x is string => typeof x === "string")
      : parsed.requiredSkills,
  });

  const draft: ExpertDto = {
    id: typeof roleObj.id === "string" && roleObj.id.trim() ? roleObj.id.trim() : "imported-role",
    name:
      typeof roleObj.name === "string" && roleObj.name.trim()
        ? roleObj.name.trim()
        : "导入角色",
    role: roleKind,
    permission: roleKind === "specialist" ? "work" : "discuss",
    summary: typeof roleObj.summary === "string" ? roleObj.summary.trim() : "",
    boundary: typeof roleObj.boundary === "string" ? roleObj.boundary.trim() : "",
    deliver: typeof roleObj.deliver === "string" ? roleObj.deliver.trim() : "",
    scopeDirs: [],
    instructions: mergedInstructions,
    builtin: false,
  };

  const versionDigest = computeRolePresetDigest(draft);
  return {
    draft,
    versionDigest,
    strippedIncomingFields,
    requiresLocalConnectionPick: true,
    inheritedProfileId: null,
    inheritedGrants: null,
    availableLocalConnections: [...localProfiles],
  };
}

export interface PinnedExpertPresetRecord {
  expertId: string;
  presetId: string;
  pinnedVersionDigest: string;
  baseSnapshot: Pick<
    ExpertDto,
    "name" | "role" | "summary" | "boundary" | "deliver" | "instructions"
  >;
  pinnedAt: string;
}

export interface ExpertUpgradeComparison {
  hasUpstreamUpdate: boolean;
  hasLocalEdits: boolean;
  localEditedFields: Array<"name" | "role" | "summary" | "boundary" | "deliver" | "instructions">;
  upstreamChangedFields: Array<
    "name" | "role" | "summary" | "boundary" | "deliver" | "instructions"
  >;
  conflictingFields: Array<"name" | "role" | "summary" | "boundary" | "deliver" | "instructions">;
  mergedPreservingLocal: ExpertDto;
  autoOverwriteRunningTasks: false;
}

const COMPARED_EXPERT_FIELDS = [
  "name",
  "role",
  "summary",
  "boundary",
  "deliver",
  "instructions",
] as const;

/**
 * 评估项目内已固定版本岗位与上游新版预设的三方差异：默认保留项目本地修改，绝不静默覆盖（R23 · V23A）。
 */
export function evaluateExpertPresetUpgrade(input: {
  pin: PinnedExpertPresetRecord;
  currentLocal: ExpertDto;
  upstreamNext: ExpertDto;
  acceptUpstreamConflictFields?: ReadonlySet<string>;
}): ExpertUpgradeComparison {
  const nextDigest = computeRolePresetDigest(input.upstreamNext);
  const hasUpstreamUpdate = nextDigest !== input.pin.pinnedVersionDigest;
  const localEditedFields: Array<(typeof COMPARED_EXPERT_FIELDS)[number]> = [];
  const upstreamChangedFields: Array<(typeof COMPARED_EXPERT_FIELDS)[number]> = [];
  const conflictingFields: Array<(typeof COMPARED_EXPERT_FIELDS)[number]> = [];

  for (const f of COMPARED_EXPERT_FIELDS) {
    const baseVal = (input.pin.baseSnapshot[f] ?? "").trim();
    const localVal = (input.currentLocal[f] ?? "").trim();
    const nextVal = (input.upstreamNext[f] ?? "").trim();
    const localEdited = localVal !== baseVal;
    const upstreamChanged = nextVal !== baseVal;
    if (localEdited) localEditedFields.push(f);
    if (upstreamChanged) upstreamChangedFields.push(f);
    if (localEdited && upstreamChanged && localVal !== nextVal) {
      conflictingFields.push(f);
    }
  }

  const merged: ExpertDto = { ...input.currentLocal };
  for (const f of COMPARED_EXPERT_FIELDS) {
    const localEdited = localEditedFields.includes(f);
    const upstreamChanged = upstreamChangedFields.includes(f);
    if (!upstreamChanged) continue;
    if (!localEdited || input.acceptUpstreamConflictFields?.has(f)) {
      merged[f] = input.upstreamNext[f];
    }
  }
  merged.permission = merged.role === "specialist" ? "work" : "discuss";

  return {
    hasUpstreamUpdate,
    hasLocalEdits: localEditedFields.length > 0,
    localEditedFields,
    upstreamChangedFields,
    conflictingFields,
    mergedPreservingLocal: merged,
    autoOverwriteRunningTasks: false,
  };
}

export type BatchSeatApplyStatus =
  | "saved"
  | "skipped_duplicate"
  | "blocked_seat_cap"
  | "blocked_missing_dependency"
  | "failed_write";

export interface BatchSeatApplyReceipt {
  seatKey: string;
  expertId: string;
  name: string;
  status: BatchSeatApplyStatus;
  missingDependencies: string[];
  detail: string;
  pinnedVersionDigest: string | null;
}

export interface RolePresetBatchApplyResult {
  /** 仅当无超限、无缺依赖、无写入失败时才为 true（杜绝部分失败仍虚报全团成功：V23B） */
  allSucceeded: boolean;
  receipts: BatchSeatApplyReceipt[];
  savedSeatKeys: string[];
  skippedDuplicateSeatKeys: string[];
  retryableSeatKeys: string[];
  pins: PinnedExpertPresetRecord[];
}

export interface BatchRoleSeatInput {
  seatKey: string;
  draft: ExpertDto;
  requiredSkills?: readonly string[];
}

/**
 * 批量套用岗位预设并返回逐席回执（R23 · V23B）：
 * - 处理席位超限（>6）、成员重复（已有或同批重复）、单席写入失败（如第 3 项报错）及必需技能依赖缺失；
 * - 任一席位未完成时 `allSucceeded === false`，并精确产出 `retryableSeatKeys` 供仅重试未完成项。
 */
export async function applyRolePresetBatchWithReceipts(input: {
  seats: readonly BatchRoleSeatInput[];
  existingExperts: readonly Pick<ExpertDto, "id" | "name">[];
  installedSkillIds?: ReadonlySet<string> | null;
  maxSeats?: number;
  onlySeatKeys?: ReadonlySet<string> | null;
  saveOne: (draft: ExpertDto) => Promise<void>;
  nowIso?: string;
}): Promise<RolePresetBatchApplyResult> {
  const cap = input.maxSeats ?? MAX_PROJECT_EXPERTS;
  const nowIso = input.nowIso ?? new Date().toISOString();
  const knownIds = new Set(input.existingExperts.map((e) => e.id.trim().toLowerCase()));
  const knownNames = new Set(input.existingExperts.map((e) => e.name.trim()));
  let occupied = input.existingExperts.length;

  const receipts: BatchSeatApplyReceipt[] = [];
  const savedSeatKeys: string[] = [];
  const skippedDuplicateSeatKeys: string[] = [];
  const retryableSeatKeys: string[] = [];
  const pins: PinnedExpertPresetRecord[] = [];

  for (const item of input.seats) {
    if (input.onlySeatKeys && !input.onlySeatKeys.has(item.seatKey)) {
      continue;
    }
    const { draft } = item;
    const idKey = draft.id.trim().toLowerCase();
    const nameKey = draft.name.trim();

    if (knownIds.has(idKey) || knownNames.has(nameKey)) {
      skippedDuplicateSeatKeys.push(item.seatKey);
      receipts.push({
        seatKey: item.seatKey,
        expertId: draft.id,
        name: draft.name,
        status: "skipped_duplicate",
        missingDependencies: [],
        detail: "成员已存在或重复，保留现有岗位设置不覆盖",
        pinnedVersionDigest: null,
      });
      continue;
    }

    const parsedMeta = parseRoleInstructionsWithMeta(draft.instructions);
    const reqSkills = [
      ...new Set([...(item.requiredSkills ?? []), ...parsedMeta.requiredSkills]),
    ].filter(Boolean);
    if (input.installedSkillIds) {
      const missing = reqSkills.filter(
        (sk) => !input.installedSkillIds!.has(sk.trim().toLowerCase()),
      );
      if (missing.length > 0) {
        retryableSeatKeys.push(item.seatKey);
        receipts.push({
          seatKey: item.seatKey,
          expertId: draft.id,
          name: draft.name,
          status: "blocked_missing_dependency",
          missingDependencies: missing,
          detail: `缺少必需技能依赖：${missing.join("、")}`,
          pinnedVersionDigest: null,
        });
        continue;
      }
    }

    if (occupied >= cap) {
      retryableSeatKeys.push(item.seatKey);
      receipts.push({
        seatKey: item.seatKey,
        expertId: draft.id,
        name: draft.name,
        status: "blocked_seat_cap",
        missingDependencies: [],
        detail: `已达项目席位上限（${cap} 位），未写入`,
        pinnedVersionDigest: null,
      });
      continue;
    }

    try {
      await input.saveOne(draft);
      occupied += 1;
      knownIds.add(idKey);
      knownNames.add(nameKey);
      savedSeatKeys.push(item.seatKey);
      const digest = computeRolePresetDigest(draft);
      pins.push({
        expertId: draft.id,
        presetId: draft.id,
        pinnedVersionDigest: digest,
        baseSnapshot: {
          name: draft.name,
          role: draft.role,
          summary: draft.summary,
          boundary: draft.boundary,
          deliver: draft.deliver,
          instructions: draft.instructions,
        },
        pinnedAt: nowIso,
      });
      receipts.push({
        seatKey: item.seatKey,
        expertId: draft.id,
        name: draft.name,
        status: "saved",
        missingDependencies: [],
        detail: `已保存并锁定版本 ${digest}`,
        pinnedVersionDigest: digest,
      });
    } catch (reason) {
      retryableSeatKeys.push(item.seatKey);
      receipts.push({
        seatKey: item.seatKey,
        expertId: draft.id,
        name: draft.name,
        status: "failed_write",
        missingDependencies: [],
        detail: `写入失败：${String(reason)}`,
        pinnedVersionDigest: null,
      });
    }
  }

  return {
    allSucceeded: retryableSeatKeys.length === 0,
    receipts,
    savedSeatKeys,
    skippedDuplicateSeatKeys,
    retryableSeatKeys,
    pins,
  };
}
