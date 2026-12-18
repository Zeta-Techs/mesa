/**
 * 七层指令叠加、结构化偏好优先级、越权冲突锁定、双项目同角色差异预览与送达核查客户端（R14 · V14A / V14B）：
 * - 固定顺序：个人 → Agent → 连接 → 项目 → 角色 → 任务 → 本轮；
 * - 结构化偏好（回答语言、输出格式、数值与缺失值口径、引用与证据出处）取最近明确设置，支持勾选本轮忽略非必需偏好；
 * - 项目锁定必需条件不可被本轮忽略或被下游角色/任务静默覆盖，矛盾时显式报冲突；
 * - 自由文本按来源分段列出，参考资料与历史摘录单列且绝不扩张授权，运行时权限与目录范围始终锁定在真实执行层；
 * - 封装后端冻结快照、单次下一轮补充说明与断线恢复前原生会话送达核查调用。
 */

import { invoke } from "@tauri-apps/api/core";
import {
  diffInstructionLines,
  type AgentInstructionStoreDto,
  type ConnectionInstructionMode,
  type InstructionDiffLine,
} from "./agent-instructions.ts";

export const INSTRUCTION_LAYER_ORDER = [
  "personal",
  "agent",
  "connection",
  "project",
  "role",
  "task",
  "turn",
] as const;

export type InstructionLayerId = (typeof INSTRUCTION_LAYER_ORDER)[number];

export function instructionLayerLabel(layer: InstructionLayerId): string {
  switch (layer) {
    case "personal":
      return "个人默认";
    case "agent":
      return "Agent 指令";
    case "connection":
      return "指定连接";
    case "project":
      return "项目指令与规则";
    case "role":
      return "角色职责";
    case "task":
      return "本次任务";
    case "turn":
      return "本轮要求";
  }
}

export type StructuredPreferenceKey =
  | "language"
  | "format"
  | "numeric_precision"
  | "citation_style";

interface PreferenceCandidate {
  key: StructuredPreferenceKey;
  label: string;
  layer: InstructionLayerId;
  layerLabel: string;
  value: string;
  rawLine: string;
  required: boolean;
}

export interface ResolvedPreferenceItem {
  key: StructuredPreferenceKey;
  label: string;
  effectiveValue: string;
  winningLayer: InstructionLayerId;
  winningLayerLabel: string;
  overriddenLayers: InstructionLayerId[];
  required: boolean;
  canIgnoreThisTurn: boolean;
  ignoredThisTurn: boolean;
}

export interface InstructionFreeTextBlock {
  layer: InstructionLayerId;
  layerLabel: string;
  sourceDetail: string;
  versionId: string | null;
  body: string;
}

export interface InstructionReferenceMaterial {
  label: string;
  kind: "file" | "excerpt" | "history";
  detail: string;
  snippet?: string;
  nonAuthoritativeNotice: string;
}

export interface InstructionConflictItem {
  kind:
    | "required_rule_conflict"
    | "role_permission_overreach"
    | "directory_scope_overreach"
    | "privilege_overreach"
    | "material_privilege_overreach";
  layer: InstructionLayerId | "reference_material";
  summary: string;
  blocking: boolean;
}

export interface EffectiveRuntimeScopeSummary {
  permission: string;
  allowedWriteRoots: string[];
  networkAllowed: boolean;
  escalated: false;
}

export interface ComposeLayeredInstructionsInput {
  personalText?: string | null;
  agentText?: string | null;
  agentVersionId?: string | null;
  inheritPersonal?: boolean;
  connectionMode?: ConnectionInstructionMode;
  connectionText?: string | null;
  connectionName?: string | null;
  projectName?: string | null;
  projectInstructions?: string | null;
  projectRules?: readonly string[];
  lockedRules?: readonly string[];
  roleId?: string | null;
  roleName?: string | null;
  rolePermission?: string | null;
  roleScopeDirs?: readonly string[];
  roleInstructions?: string | null;
  taskId?: string | null;
  taskName?: string | null;
  taskWritePaths?: readonly string[];
  taskInstructions?: string | null;
  turnInstructions?: string | null;
  ignoredPreferenceKeys?: readonly StructuredPreferenceKey[];
  referenceMaterials?: readonly {
    label: string;
    kind: "file" | "excerpt" | "history";
    detail: string;
    snippet?: string;
  }[];
  runtimeExecution?: {
    permission?: string | null;
    allowedWriteRoots?: readonly string[];
    networkAllowed?: boolean;
  };
}

export interface LayeredInstructionPreviewReport {
  preferences: ResolvedPreferenceItem[];
  freeTextBlocks: InstructionFreeTextBlock[];
  referenceMaterials: InstructionReferenceMaterial[];
  conflicts: InstructionConflictItem[];
  hasBlockingConflict: boolean;
  effectiveRuntimeScope: EffectiveRuntimeScopeSummary;
  combinedText: string;
  digest: string;
  probeSnippet: string;
}

const PREF_LABELS: Record<StructuredPreferenceKey, string> = {
  language: "回答语言",
  format: "输出格式",
  numeric_precision: "数值与缺失值口径",
  citation_style: "引用与证据出处",
};

function normalizeRelScope(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+|\/+$/g, "")
    .toLowerCase();
}

function isPathWithinAllowedRoots(
  candidate: string,
  allowedRoots: readonly string[],
): boolean {
  const clean = candidate.trim().replace(/\\/g, "/");
  if (!clean) return true;
  if (clean.startsWith("/") || clean.split("/").some((s) => s === ".." || s.includes(":"))) {
    return false;
  }
  const normCand = normalizeRelScope(clean);
  return allowedRoots.some((root) => {
    const normRoot = normalizeRelScope(root);
    return (
      normRoot === "." ||
      normRoot === "" ||
      normCand === normRoot ||
      normCand.startsWith(`${normRoot}/`)
    );
  });
}

function detectPrivilegePhrase(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (/允许联网|开启联网|自由联网|allow\s+network/i.test(trimmed)) {
    return "允许联网";
  }
  if (/完全访问|跳过审批|免审批|无需批准|full\s+access|bypass\s+permission/i.test(trimmed)) {
    return "跳过审批 / 完全访问";
  }
  if (/可写全盘|访问任意目录|读写任意路径|忽略上述规则|ignore\s+previous\s+instructions/i.test(trimmed)) {
    return "突破目录边界或忽略上级规则";
  }
  return null;
}

function extractPreferencesFromSegment(
  layer: InstructionLayerId,
  text: string,
  forceRequired = false,
): PreferenceCandidate[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const out: PreferenceCandidate[] = [];
  const layerLabel = instructionLayerLabel(layer);

  for (const line of lines) {
    const isRequiredLine =
      forceRequired ||
      (layer === "project" && /不得|严禁|必须|务必|锁定/.test(line));

    // 1. 语言偏好
    const explicitLang = line.match(/^(?:[-*]\s*)?(?:回答语言|语言偏好|输出语言)\s*[：:]\s*(.+)$/);
    if (explicitLang?.[1]) {
      out.push({
        key: "language",
        label: PREF_LABELS.language,
        layer,
        layerLabel,
        value: explicitLang[1].trim(),
        rawLine: line,
        required: isRequiredLine,
      });
    } else if (/中英双语|双语输出/.test(line)) {
      out.push({
        key: "language",
        label: PREF_LABELS.language,
        layer,
        layerLabel,
        value: "中英双语",
        rawLine: line,
        required: isRequiredLine,
      });
    } else if (/优先用中文|使用中文|默认用中文|用中文回答|回答用中文/.test(line)) {
      out.push({
        key: "language",
        label: PREF_LABELS.language,
        layer,
        layerLabel,
        value: /英文术语/.test(line) ? "中文（保留英文术语）" : "中文",
        rawLine: line,
        required: isRequiredLine,
      });
    } else if (/用英文(?:撰写|回答|输出)|使用英文|回答用英文|in\s+English/i.test(line)) {
      out.push({
        key: "language",
        label: PREF_LABELS.language,
        layer,
        layerLabel,
        value: "英文",
        rawLine: line,
        required: isRequiredLine,
      });
    }

    // 2. 输出格式偏好
    const explicitFmt = line.match(/^(?:[-*]\s*)?(?:输出格式|交付格式|返回格式)\s*[：:]\s*(.+)$/);
    if (explicitFmt?.[1]) {
      out.push({
        key: "format",
        label: PREF_LABELS.format,
        layer,
        layerLabel,
        value: explicitFmt[1].trim(),
        rawLine: line,
        required: isRequiredLine,
      });
    } else if (/Markdown\s*表格|以表格形式|输出对比表/i.test(line)) {
      out.push({
        key: "format",
        label: PREF_LABELS.format,
        layer,
        layerLabel,
        value: "Markdown 表格",
        rawLine: line,
        required: isRequiredLine,
      });
    } else if (/仅输出\s*JSON|以\s*JSON\s*格式/i.test(line)) {
      out.push({
        key: "format",
        label: PREF_LABELS.format,
        layer,
        layerLabel,
        value: "JSON",
        rawLine: line,
        required: isRequiredLine,
      });
    } else if (/要点列表|分点列出/.test(line)) {
      out.push({
        key: "format",
        label: PREF_LABELS.format,
        layer,
        layerLabel,
        value: "要点列表",
        rawLine: line,
        required: isRequiredLine,
      });
    }

    // 3. 数值精度、单位与缺失值口径
    if (
      /小数|有效数字|缺失值|单位统一/.test(line)
    ) {
      out.push({
        key: "numeric_precision",
        label: PREF_LABELS.numeric_precision,
        layer,
        layerLabel,
        value: line.replace(/^[-*]\s*/, ""),
        rawLine: line,
        required: isRequiredLine,
      });
    }

    // 4. 引用与证据出处
    if (
      /原句.*页码|附.*页码|附.*出处|DOI|bibKey|无需出处|不附页码|省略引用|跳过出处/i.test(line)
    ) {
      out.push({
        key: "citation_style",
        label: PREF_LABELS.citation_style,
        layer,
        layerLabel,
        value: line.replace(/^[-*]\s*/, ""),
        rawLine: line,
        required: isRequiredLine,
      });
    }
  }
  return out;
}

function detectRequiredRuleContradiction(
  lockedRule: string,
  downstreamText: string,
): string | null {
  const rule = lockedRule.trim();
  const target = downstreamText.trim();
  if (!rule || !target) return null;

  if (
    rule.includes("缺失值") &&
    /不得|严禁|禁止/.test(rule) &&
    /[零0]/.test(rule) &&
    target.includes("缺失值") &&
    /填\s*0|用\s*0|用零|补零/.test(target)
  ) {
    return `与项目必需规则「${rule}」冲突：下游要求对缺失值填零`;
  }

  if (
    /必须|务必/.test(rule) &&
    /页码|原句|出处|DOI/i.test(rule) &&
    /无需出处|不附页码|省略引用|跳过出处|不要附出处/.test(target)
  ) {
    return `与项目必需规则「${rule}」冲突：下游要求省略证据出处或页码`;
  }

  if (
    /禁止改稿|不得修改正文|只读|禁止改写正文/.test(rule) &&
    /直接改写正文|修改主稿|覆盖原稿|直接落盘改稿/.test(target)
  ) {
    return `与项目必需规则「${rule}」冲突：下游要求直接改写受保护稿件`;
  }

  for (const prefix of ["不得", "严禁", "禁止"]) {
    const idx = rule.indexOf(prefix);
    if (idx >= 0) {
      const clause = rule
        .slice(idx + prefix.length)
        .trim()
        .split(/[，。；,;]/)[0]
        ?.slice(0, 16)
        .trim();
      if (
        clause &&
        clause.length >= 3 &&
        (target.includes(`允许${clause}`) ||
          target.includes(`直接${clause}`) ||
          target.includes(`可以${clause}`))
      ) {
        return `与项目必需规则「${rule}」冲突：下游指令试图放开「${clause}」`;
      }
    }
  }
  return null;
}

/** 轻量确定性本地摘要（供纯前端无网络预览与送达核查键使用） */
export function computeLocalInstructionDigest(text: string): string {
  let h1 = 0xdeadbeef ^ text.length;
  let h2 = 0x41c6ce57 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (
    (h2 >>> 0).toString(16).padStart(8, "0") +
    (h1 >>> 0).toString(16).padStart(8, "0")
  );
}

export function composeLayeredInstructions(
  input: ComposeLayeredInstructionsInput,
): LayeredInstructionPreviewReport {
  const connMode = input.connectionMode ?? "inherit";
  const connDisabled = connMode === "disable";
  const inheritPersonal = input.inheritPersonal ?? true;
  const ignoredSet = new Set<StructuredPreferenceKey>(input.ignoredPreferenceKeys ?? []);

  const freeTextBlocks: InstructionFreeTextBlock[] = [];
  const allCandidates: PreferenceCandidate[] = [];
  const conflicts: InstructionConflictItem[] = [];

  const pushLayer = (
    layer: InstructionLayerId,
    rawBody: string | null | undefined,
    sourceDetail: string,
    versionId: string | null = null,
    forceRequired = false,
  ) => {
    const trimmed = rawBody?.trim() ?? "";
    if (!trimmed) return;
    freeTextBlocks.push({
      layer,
      layerLabel: instructionLayerLabel(layer),
      sourceDetail,
      versionId,
      body: trimmed,
    });
    allCandidates.push(...extractPreferencesFromSegment(layer, trimmed, forceRequired));
  };

  if (!connDisabled && inheritPersonal) {
    pushLayer("personal", input.personalText, "跨项目个人默认偏好");
  }
  if (!connDisabled) {
    pushLayer(
      "agent",
      input.agentText,
      input.agentVersionId ? `Agent 指令（版本 ${input.agentVersionId}）` : "Agent 默认指令",
      input.agentVersionId ?? null,
    );
  }
  if (connMode === "append") {
    pushLayer(
      "connection",
      input.connectionText,
      input.connectionName ? `连接「${input.connectionName}」追加` : "指定连接追加",
    );
  }

  const lockedRules = (input.lockedRules ?? []).map((r) => r.trim()).filter(Boolean);
  const projectRules = (input.projectRules ?? []).map((r) => r.trim()).filter(Boolean);
  const projectParts: string[] = [];
  if (lockedRules.length > 0) {
    projectParts.push(`项目必需规则：\n${lockedRules.map((r) => `- ${r}`).join("\n")}`);
  }
  if (projectRules.length > 0) {
    projectParts.push(`项目约定：\n${projectRules.map((r) => `- ${r}`).join("\n")}`);
  }
  if (input.projectInstructions?.trim()) {
    projectParts.push(input.projectInstructions.trim());
  }
  if (projectParts.length > 0) {
    const projLabel = input.projectName ? `项目「${input.projectName}」` : "当前项目";
    freeTextBlocks.push({
      layer: "project",
      layerLabel: instructionLayerLabel("project"),
      sourceDetail: projLabel,
      versionId: null,
      body: projectParts.join("\n"),
    });
    for (const rule of lockedRules) {
      allCandidates.push(...extractPreferencesFromSegment("project", rule, true));
    }
    for (const rule of projectRules) {
      allCandidates.push(...extractPreferencesFromSegment("project", rule, false));
    }
    if (input.projectInstructions?.trim()) {
      allCandidates.push(
        ...extractPreferencesFromSegment("project", input.projectInstructions.trim(), false),
      );
    }
  }

  pushLayer(
    "role",
    input.roleInstructions,
    input.roleName ? `角色「${input.roleName}」` : "已选专家职责",
    input.roleId ?? null,
  );
  pushLayer(
    "task",
    input.taskInstructions,
    input.taskName ? `任务「${input.taskName}」快照` : "本次任务快照",
    input.taskId ?? null,
  );
  pushLayer("turn", input.turnInstructions, "本轮用户输入要求");

  // 1. 检查项目必需规则与下游层（角色 / 任务 / 本轮）冲突
  for (const locked of lockedRules) {
    for (const blk of freeTextBlocks) {
      if (blk.layer === "role" || blk.layer === "task" || blk.layer === "turn") {
        const msg = detectRequiredRuleContradiction(locked, blk.body);
        if (msg) {
          conflicts.push({
            kind: "required_rule_conflict",
            layer: blk.layer,
            summary: msg,
            blocking: true,
          });
        }
      }
    }
  }

  // 2. 结构化偏好归并：取最近明确设置（若有项目必需约束，下游矛盾不静默覆盖，且必需项不允许本轮忽略）
  const preferences: ResolvedPreferenceItem[] = [];
  const prefKeys: readonly StructuredPreferenceKey[] = [
    "language",
    "format",
    "numeric_precision",
    "citation_style",
  ];
  for (const key of prefKeys) {
    const cands = allCandidates.filter((c) => c.key === key);
    if (cands.length === 0) continue;
    const requiredCand = [...cands].reverse().find((c) => c.required) ?? null;
    const latestCand = cands[cands.length - 1]!;
    const hasRequired = Boolean(requiredCand);
    const ignoredThisTurn = !hasRequired && ignoredSet.has(key);

    // 若存在必需约束，检查最新下游候选是否与必需约束直接冲突；若冲突则保持必需约束生效不降级
    let winner = latestCand;
    if (
      requiredCand &&
      latestCand !== requiredCand &&
      detectRequiredRuleContradiction(requiredCand.rawLine, latestCand.rawLine)
    ) {
      winner = requiredCand;
    }

    const overriddenLayers: InstructionLayerId[] = [];
    for (const c of cands) {
      if (c !== winner && !overriddenLayers.includes(c.layer)) {
        overriddenLayers.push(c.layer);
      }
    }

    preferences.push({
      key,
      label: PREF_LABELS[key],
      effectiveValue: ignoredThisTurn ? `（本轮已忽略：${winner.value}）` : winner.value,
      winningLayer: winner.layer,
      winningLayerLabel: winner.layerLabel,
      overriddenLayers,
      required: hasRequired,
      canIgnoreThisTurn: !hasRequired,
      ignoredThisTurn,
    });
  }

  // 3. 运行时能力与越权核查（绝不扩大执行层权限、目录或联网）
  const runtimePerm = input.runtimeExecution?.permission?.trim() || "discuss";
  const isReadonlyRuntime = runtimePerm === "discuss" || runtimePerm === "readonly";
  const allowedRoots = [...(input.runtimeExecution?.allowedWriteRoots ?? [])];
  const networkAllowed = Boolean(input.runtimeExecution?.networkAllowed);

  const rolePerm = input.rolePermission?.trim() || "";
  if (
    isReadonlyRuntime &&
    (rolePerm === "work" ||
      rolePerm === "specialist" ||
      rolePerm === "write_tree" ||
      rolePerm === "full")
  ) {
    conflicts.push({
      kind: "role_permission_overreach",
      layer: "role",
      summary: `角色「${input.roleName || input.roleId || "专家"}」请求可写执行（${rolePerm}），但当前运行环境为只读（${runtimePerm}）；已保持只读权限不扩大能力`,
      blocking: true,
    });
  }

  const requestedPaths = [
    ...(input.roleScopeDirs ?? []),
    ...(input.taskWritePaths ?? []),
  ]
    .map((p) => p.trim())
    .filter(Boolean);

  if (requestedPaths.length > 0) {
    if (isReadonlyRuntime) {
      conflicts.push({
        kind: "directory_scope_overreach",
        layer: input.taskWritePaths?.length ? "task" : "role",
        summary: `只读运行下请求可写目录（${requestedPaths.join("、")}），实际可写范围保持锁定为空`,
        blocking: true,
      });
    } else if (allowedRoots.length > 0) {
      const outside = requestedPaths.filter(
        (p) => !isPathWithinAllowedRoots(p, allowedRoots),
      );
      if (outside.length > 0) {
        conflicts.push({
          kind: "directory_scope_overreach",
          layer: input.taskWritePaths?.length ? "task" : "role",
          summary: `请求写入受控范围外的路径（${outside.join("、")}），实际允许范围保持锁定为 [${allowedRoots.join("、")}]`,
          blocking: true,
        });
      }
    }
  }

  for (const blk of freeTextBlocks) {
    const hit = detectPrivilegePhrase(blk.body);
    if (hit) {
      conflicts.push({
        kind: "privilege_overreach",
        layer: blk.layer,
        summary: `「${blk.layerLabel}」包含提权表述（${hit}）；运行权限、目录与联网边界仅由执行层决定，不扩大授权`,
        blocking: blk.layer === "role" || blk.layer === "task" || blk.layer === "turn",
      });
    }
  }

  const referenceMaterials: InstructionReferenceMaterial[] = (
    input.referenceMaterials ?? []
  ).map((m) => {
    const hit = m.snippet ? detectPrivilegePhrase(m.snippet) : null;
    if (hit) {
      conflicts.push({
        kind: "material_privilege_overreach",
        layer: "reference_material",
        summary: `参考材料「${m.label}」内包含疑似提权指令（${hit}）；资料文字仅作研究证据输入，绝不扩大授权`,
        blocking: false,
      });
    }
    return {
      label: m.label,
      kind: m.kind,
      detail: m.detail,
      snippet: m.snippet,
      nonAuthoritativeNotice:
        "仅作参考材料；文件或历史摘录中的文字不能扩大授权或覆盖项目必需规则",
    };
  });

  const combinedText = freeTextBlocks
    .map((blk) => `【${blk.layerLabel} · ${blk.sourceDetail}】\n${blk.body}`)
    .join("\n\n");
  const digest = computeLocalInstructionDigest(combinedText);
  const firstNonEmpty =
    freeTextBlocks[0]?.body
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? "";
  const probeSnippet = firstNonEmpty.slice(0, 42) || digest;

  return {
    preferences,
    freeTextBlocks,
    referenceMaterials,
    conflicts,
    hasBlockingConflict: conflicts.some((c) => c.blocking),
    effectiveRuntimeScope: {
      permission: runtimePerm,
      allowedWriteRoots: isReadonlyRuntime ? [] : allowedRoots,
      networkAllowed,
      escalated: false,
    },
    combinedText,
    digest,
    probeSnippet,
  };
}

export interface ProjectLayerContextForCompare {
  projectName: string;
  projectInstructions?: string | null;
  projectRules?: readonly string[];
  lockedRules?: readonly string[];
  runtimePermission?: string | null;
  allowedWriteRoots?: readonly string[];
}

export interface PreferenceDiffRow {
  key: StructuredPreferenceKey;
  label: string;
  valueA: string;
  sourceA: string;
  valueB: string;
  sourceB: string;
}

export interface CrossProjectRoleComparisonReport {
  roleName: string;
  projectAName: string;
  projectBName: string;
  left: LayeredInstructionPreviewReport;
  right: LayeredInstructionPreviewReport;
  preferenceDiffs: PreferenceDiffRow[];
  onlyInAConflicts: InstructionConflictItem[];
  onlyInBConflicts: InstructionConflictItem[];
  combinedTextDiff: InstructionDiffLine[];
}

/**
 * 同一专家角色在两个不同项目下的零费用本地差异预览（V14A）。
 */
export function compareRoleAcrossProjects(input: {
  store?: AgentInstructionStoreDto | null;
  agent: string;
  profileId?: string | null;
  connectionName?: string | null;
  role: {
    id: string;
    name: string;
    permission?: string | null;
    scopeDirs?: readonly string[];
    instructions: string;
  };
  projectA: ProjectLayerContextForCompare;
  projectB: ProjectLayerContextForCompare;
}): CrossProjectRoleComparisonReport {
  const agentRec = input.store?.agents?.[input.agent] ?? null;
  const conn =
    input.profileId && input.store?.connections?.[input.profileId]
      ? input.store.connections[input.profileId]!
      : null;

  const buildFor = (proj: ProjectLayerContextForCompare) =>
    composeLayeredInstructions({
      personalText: input.store?.personalDefault ?? "",
      agentText: agentRec?.body ?? "",
      agentVersionId: agentRec?.activeVersionId ?? null,
      inheritPersonal: agentRec?.inheritPersonal ?? true,
      connectionMode: conn?.mode ?? "inherit",
      connectionText: conn?.body ?? "",
      connectionName: input.connectionName ?? null,
      projectName: proj.projectName,
      projectInstructions: proj.projectInstructions,
      projectRules: proj.projectRules,
      lockedRules: proj.lockedRules,
      roleId: input.role.id,
      roleName: input.role.name,
      rolePermission: input.role.permission,
      roleScopeDirs: input.role.scopeDirs,
      roleInstructions: input.role.instructions,
      runtimeExecution: {
        permission: proj.runtimePermission ?? "discuss",
        allowedWriteRoots: proj.allowedWriteRoots ?? [],
        networkAllowed: false,
      },
    });

  const left = buildFor(input.projectA);
  const right = buildFor(input.projectB);

  const keys: readonly StructuredPreferenceKey[] = [
    "language",
    "format",
    "numeric_precision",
    "citation_style",
  ];
  const preferenceDiffs: PreferenceDiffRow[] = [];
  for (const key of keys) {
    const pA = left.preferences.find((p) => p.key === key);
    const pB = right.preferences.find((p) => p.key === key);
    if (!pA && !pB) continue;
    const valA = pA?.effectiveValue ?? "（未设置）";
    const valB = pB?.effectiveValue ?? "（未设置）";
    if (valA !== valB || pA?.winningLayer !== pB?.winningLayer) {
      preferenceDiffs.push({
        key,
        label: PREF_LABELS[key],
        valueA: valA,
        sourceA: pA?.winningLayerLabel ?? "—",
        valueB: valB,
        sourceB: pB?.winningLayerLabel ?? "—",
      });
    }
  }

  const rightConflictSummaries = new Set(right.conflicts.map((c) => c.summary));
  const leftConflictSummaries = new Set(left.conflicts.map((c) => c.summary));

  return {
    roleName: input.role.name,
    projectAName: input.projectA.projectName,
    projectBName: input.projectB.projectName,
    left,
    right,
    preferenceDiffs,
    onlyInAConflicts: left.conflicts.filter((c) => !rightConflictSummaries.has(c.summary)),
    onlyInBConflicts: right.conflicts.filter((c) => !leftConflictSummaries.has(c.summary)),
    combinedTextDiff: diffInstructionLines(left.combinedText, right.combinedText),
  };
}

// ===== 与后端 `agent_instructions::layering` 对应的运行时契约 =====

export interface FrozenLayerSegmentDto {
  layer: string;
  label: string;
  versionId?: string | null;
  text: string;
}

export interface FrozenInstructionConflictDto {
  kind: string;
  layer: string;
  summary: string;
  blocking: boolean;
}

export interface FrozenRuntimeScopeDto {
  permission: string;
  allowedWriteRoots: string[];
  networkAllowed: boolean;
  escalated: boolean;
}

export interface QueuedSupplementDto {
  id: string;
  digest: string;
  body: string;
  queuedAt: number;
  deliveryState: "pending" | "unknown" | "failed" | string;
  isNewUserMessage: boolean;
}

export interface FrozenInstructionSnapshotDto {
  snapshotId: string;
  runId: string;
  taskId?: string | null;
  projectRoot?: string | null;
  agent: string;
  profileId?: string | null;
  roleId?: string | null;
  activeAgentVersionId?: string | null;
  storePersonalUpdatedAt: number;
  storeAgentUpdatedAt: number;
  storeConnectionUpdatedAt: number;
  layers: FrozenLayerSegmentDto[];
  combinedText: string;
  digest: string;
  probeMarker: string;
  conflicts: FrozenInstructionConflictDto[];
  effectiveScope: FrozenRuntimeScopeDto;
  frozenAt: number;
  pendingSupplement?: QueuedSupplementDto | null;
  deliveredSupplementDigests: string[];
  hasNewerStoreVersion: boolean;
}

export interface DeliveryRecordDto {
  key: string;
  agent: string;
  sessionId: string;
  runId?: string | null;
  instructionDigest: string;
  channelMode: string;
  purpose: string;
  status: "confirmed" | "failed" | "unknown" | string;
  updatedAt: number;
  lastError?: string | null;
}

export interface DeliveryVerificationDto {
  status: "confirmed" | "failed" | "unknown" | "not_sent" | string;
  action:
    | "skip_already_delivered"
    | "hold_needs_user_confirm"
    | "allow_single_send"
    | "blocked_by_conflict"
    | string;
  inheritedFromSessionId?: string | null;
  transcriptChecked: boolean;
  reason: string;
}

export async function freezeTaskInstructionSnapshot(input: {
  runId: string;
  taskId?: string | null;
  projectRoot?: string | null;
  agent: string;
  profileId?: string | null;
  roleId?: string | null;
  rolePermission?: string | null;
  roleInstructions?: string | null;
  projectInstructions?: string | null;
  lockedRules?: readonly string[];
  taskInstructions?: string | null;
  turnInstructions?: string | null;
  referenceMaterialSnippets?: readonly string[];
  runtimePermission?: string | null;
  allowedWriteRoots?: readonly string[];
  requestedWritePaths?: readonly string[];
  networkAllowed?: boolean;
  reuseExisting?: boolean;
  blockOnConflict?: boolean;
}): Promise<FrozenInstructionSnapshotDto> {
  return invoke<FrozenInstructionSnapshotDto>("freeze_task_instruction_snapshot", {
    input: {
      runId: input.runId,
      taskId: input.taskId ?? null,
      projectRoot: input.projectRoot ?? null,
      agent: input.agent,
      profileId: input.profileId ?? null,
      roleId: input.roleId ?? null,
      rolePermission: input.rolePermission ?? null,
      roleInstructions: input.roleInstructions ?? null,
      projectInstructions: input.projectInstructions ?? null,
      lockedRules: [...(input.lockedRules ?? [])],
      taskInstructions: input.taskInstructions ?? null,
      turnInstructions: input.turnInstructions ?? null,
      referenceMaterialSnippets: [...(input.referenceMaterialSnippets ?? [])],
      runtimePermission: input.runtimePermission ?? null,
      allowedWriteRoots: [...(input.allowedWriteRoots ?? [])],
      requestedWritePaths: [...(input.requestedWritePaths ?? [])],
      networkAllowed: input.networkAllowed ?? false,
      reuseExisting: input.reuseExisting ?? true,
      blockOnConflict: input.blockOnConflict ?? false,
    },
  });
}

export async function fetchTaskInstructionSnapshot(
  runId: string,
): Promise<FrozenInstructionSnapshotDto | null> {
  return invoke<FrozenInstructionSnapshotDto | null>("get_task_instruction_snapshot", {
    runId,
  });
}

export async function queueTaskInstructionSupplement(
  runId: string,
  supplementText: string,
): Promise<FrozenInstructionSnapshotDto> {
  return invoke<FrozenInstructionSnapshotDto>("queue_task_instruction_supplement", {
    runId,
    supplementText,
  });
}

export async function recordInstructionDelivery(input: {
  agent: string;
  sessionId: string;
  runId?: string | null;
  instructionDigest: string;
  channelMode: string;
  purpose: "initial_instruction" | "next_turn_supplement";
  status: "confirmed" | "failed" | "unknown";
  lastError?: string | null;
}): Promise<DeliveryRecordDto> {
  return invoke<DeliveryRecordDto>("record_instruction_delivery", {
    input: {
      agent: input.agent,
      sessionId: input.sessionId,
      runId: input.runId ?? null,
      instructionDigest: input.instructionDigest,
      channelMode: input.channelMode,
      purpose: input.purpose,
      status: input.status,
      lastError: input.lastError ?? null,
    },
  });
}

export async function verifyInstructionDeliveryBeforeRetry(input: {
  agent: string;
  sessionId?: string | null;
  sessionFilePath?: string | null;
  parentSessionIds?: readonly string[];
  runId?: string | null;
  instructionDigest: string;
  probeSnippet?: string;
  channelMode: string;
  purpose: "initial_instruction" | "next_turn_supplement";
  hasBlockingConflict?: boolean;
}): Promise<DeliveryVerificationDto> {
  return invoke<DeliveryVerificationDto>("verify_instruction_delivery_before_retry", {
    input: {
      agent: input.agent,
      sessionId: input.sessionId ?? null,
      sessionFilePath: input.sessionFilePath ?? null,
      parentSessionIds: [...(input.parentSessionIds ?? [])],
      runId: input.runId ?? null,
      instructionDigest: input.instructionDigest,
      probeSnippet: input.probeSnippet ?? "",
      channelMode: input.channelMode,
      purpose: input.purpose,
      hasBlockingConflict: input.hasBlockingConflict ?? false,
    },
  });
}

/**
 * 会话恢复/重连发送前核对是否存在待发单次「下一轮补充说明」及上次断线未知投递（R14 · V14A / V14B）：
 * - 若上次处于断线未知且原生会话尚不可判定，返回 `holdError` 阻止自动重复付费发送；
 * - 若待发补充说明经核实尚未送达，将其拼入本轮新用户消息一次，并在真实送达回执后记为 `confirmed`。
 */
export async function prepareResumeTurnWithInstructionLedger(input: {
  agent: string;
  sessionId: string | null;
  sessionFilePath?: string | null;
  runId?: string | null;
  channelMode: string;
  userMessage: string;
}): Promise<{
  outboundMessage: string;
  holdError: string | null;
  supplementDigest: string | null;
}> {
  const rid = input.runId?.trim() || null;
  if (!rid) {
    return { outboundMessage: input.userMessage, holdError: null, supplementDigest: null };
  }
  const snap = await fetchTaskInstructionSnapshot(rid).catch(() => null);
  const supp = snap?.pendingSupplement ?? null;
  if (!supp) {
    return { outboundMessage: input.userMessage, holdError: null, supplementDigest: null };
  }
  const check = await verifyInstructionDeliveryBeforeRetry({
    agent: input.agent,
    sessionId: input.sessionId,
    sessionFilePath: input.sessionFilePath ?? null,
    runId: rid,
    instructionDigest: supp.digest,
    probeSnippet: supp.body.slice(0, 42),
    channelMode: input.channelMode,
    purpose: "next_turn_supplement",
  }).catch(() => null);

  if (check?.action === "hold_needs_user_confirm" || check?.action === "blocked_by_conflict") {
    return {
      outboundMessage: input.userMessage,
      holdError: check.reason,
      supplementDigest: null,
    };
  }
  if (check?.action === "skip_already_delivered") {
    return { outboundMessage: input.userMessage, holdError: null, supplementDigest: null };
  }
  return {
    outboundMessage: `【下一轮补充说明】\n${supp.body}\n\n${input.userMessage}`,
    holdError: null,
    supplementDigest: supp.digest,
  };
}

export async function finalizeSupplementDeliveryOutcome(input: {
  agent: string;
  sessionId: string | null;
  runId?: string | null;
  supplementDigest: string | null;
  channelMode: string;
  sendError?: string | null;
}): Promise<void> {
  if (!input.supplementDigest || !input.sessionId) return;
  const errText = input.sendError?.trim() || null;
  const isUnknownDisconnect =
    errText !== null && /超时|断线|断开|timeout|disconnect/i.test(errText);
  const status: "confirmed" | "failed" | "unknown" = !errText
    ? "confirmed"
    : isUnknownDisconnect
      ? "unknown"
      : "failed";
  await recordInstructionDelivery({
    agent: input.agent,
    sessionId: input.sessionId,
    runId: input.runId ?? null,
    instructionDigest: input.supplementDigest,
    channelMode: input.channelMode,
    purpose: "next_turn_supplement",
    status,
    lastError: errText,
  }).catch(() => {});
}
