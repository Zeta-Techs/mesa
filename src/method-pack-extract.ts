/**
 * 沉淀与分享个人研究工作方法：从已完成步骤/会审记录抽取可复用方法模板、导出/执行前四类风险预检与在研项目版本锁定校验纯逻辑（R35 / V35A / V35B）。
 */
import {
  applyStepParams,
  nextParamKey,
  paramValueProblem,
  parameterize,
} from "./task-packs.ts";
import type {
  PackDeskDto,
  PackMemberDto,
  ProjectStepDto,
  StepParamDto,
  TaskPackDto,
} from "./types.ts";

export type MethodReuseIntentKind =
  | "single_prompt"
  | "writing_habit"
  | "project_decision"
  | "expert_roles"
  | "repeatable_step_or_check"
  | "full_stage_plan";

export type MethodSaveTargetKind =
  | "prompt_library"
  | "research_profile_or_agent_instruction"
  | "project_memory_or_rule"
  | "expert_team"
  | "task_pack"
  | "pipeline_template";

export interface MethodSaveRecommendation {
  intent: MethodReuseIntentKind;
  target: MethodSaveTargetKind;
  label: string;
  nextUseSummary: string;
}

/**
 * 按用户想复用的对象推荐最轻的保存方式（对应规格 §13「我的工作方法」对照表）。
 */
export function recommendMethodSaveTarget(
  intent: MethodReuseIntentKind,
): MethodSaveRecommendation {
  switch (intent) {
    case "single_prompt":
      return {
        intent,
        target: "prompt_library",
        label: "常用提示词库",
        nextUseSummary: "下次一键填入输入框草稿，确认后发送",
      };
    case "writing_habit":
      return {
        intent,
        target: "research_profile_or_agent_instruction",
        label: "研究档案偏好或指定 Agent 指令",
        nextUseSummary: "按范围标明来源附带，可随时临时停用",
      };
    case "project_decision":
      return {
        intent,
        target: "project_memory_or_rule",
        label: "项目长期知识或规则",
        nextUseSummary: "仅在本项目引用；跨项目复用前先改写为无私密内容的通用方法",
      };
    case "expert_roles":
      return {
        intent,
        target: "expert_team",
        label: "我的任务（岗位分工）",
        nextUseSummary: "临时调用或保存到新项目，在本机重新核对实际连接与模型权限",
      };
    case "repeatable_step_or_check":
      return {
        intent,
        target: "task_pack",
        label: "我的任务（方法包）",
        nextUseSummary: "跨项目重填材料路径与筛选阈值；带脚本时先核对来源与依赖",
      };
    case "full_stage_plan":
      return {
        intent,
        target: "pipeline_template",
        label: "项目研究模板",
        nextUseSummary: "新建项目选用，或在已有项目并排比较差异后按需合并",
      };
  }
}

const HOST_PRIVATE_PATH_RE =
  /(?:[A-Za-z]:\\[^\s"'`，。；）)]+|\\\\[A-Za-z0-9_.-]+\\[^\s"'`，。；）)]+|\/Users\/[^\s"'`，。；）)]+|\/home\/[^\s"'`，。；）)]+|~\/[^\s"'`，。；）)]+)/g;

const THRESHOLD_LITERAL_RE =
  /(?:\b\d+(?:\.\d+)?\s*(?:%|(?:h|hr|hrs|mV|mA|cycles)\b|小时|天|篇)|p\s*[<≤]\s*0\.\d+)/gi;

const REL_MATERIAL_PATH_RE =
  /\b(?:papers|data|notes|manuscript|figures|tables|analysis)\/[A-Za-z0-9_./-]+/g;

export interface CompletedMethodExtractionInput {
  methodName: string;
  author?: string;
  licenseNote?: string;
  sourceProjectName?: string;
  paperTitle?: string;
  targetJournal?: string;
  completedSteps: readonly ProjectStepDto[];
  desk?: PackDeskDto | null;
  members?: readonly PackMemberDto[];
  mcp?: readonly string[];
  /** 旧项目历史对话回答或运行产物摘要（必须彻底剔除，不进方法包） */
  historicalAnswers?: readonly string[];
  /** 旧项目绑定的个人登录连接 ID（必须彻底剔除，不进方法包） */
  personalProfileIds?: readonly string[];
}

export interface ExtractedReusableMethod {
  methodName: string;
  author: string;
  version: number;
  licenseNote: string;
  suggestedParams: StepParamDto[];
  steps: ProjectStepDto[];
  desk: PackDeskDto | undefined;
  members: PackMemberDto[];
  requiredSkills: string[];
  requiredMcp: string[];
  previewDiff: {
    kept: string[];
    parameterized: string[];
    stripped: string[];
  };
}

function scrubPrivatePathsInText(text: string, onStrip: (found: string) => void): string {
  return text.replace(HOST_PRIVATE_PATH_RE, (m) => {
    onStrip(`本机私人路径：${m}`);
    return "<项目相对路径>";
  });
}

/**
 * 从已完成的研究/核查记录抽取可复用的方法模板（R35 / V35A）：
 * - 自动将论文名、目标期刊、项目内材料路径与数值阈值抽取为可填写参数 `{param:键}`；
 * - 保留步骤验收标准、角色职责分工与技能/MCP 依赖说明；
 * - 强制剔除旧项目正文绑定（`resources`、`seedComplete`）、个人登录连接 `profileId`、本机绝对路径与历史回答。
 */
export function extractReusableMethodFromRecord(
  input: CompletedMethodExtractionInput,
): ExtractedReusableMethod {
  const strippedSet = new Set<string>();
  const keptSet = new Set<string>();
  const paramSummary: string[] = [];

  if ((input.historicalAnswers?.length ?? 0) > 0) {
    strippedSet.add(`旧项目历史模型回答（${input.historicalAnswers!.length} 条）`);
  }
  if ((input.personalProfileIds?.length ?? 0) > 0) {
    strippedSet.add(`个人登录与连接绑定（${input.personalProfileIds!.join("、")}）`);
  }
  if (input.sourceProjectName?.trim()) {
    strippedSet.add(`原项目身份与工作区状态（${input.sourceProjectName.trim()}）`);
  }

  const scrubbedSteps: ProjectStepDto[] = input.completedSteps.map((st) => {
    keptSet.add(`步骤「${st.name}」结构与验收标准`);
    if (st.resources && st.resources.length > 0) {
      strippedSet.add(`步骤「${st.name}」原项目资源绑定（${st.resources.join("、")}）`);
    }
    if (st.seedComplete) {
      strippedSet.add(`步骤「${st.name}」已完成标记`);
    }
    return {
      ...st,
      pack: "",
      seedComplete: false,
      resources: [],
      brief: scrubPrivatePathsInText(st.brief, (s) => strippedSet.add(s)),
      acceptanceCriteria: st.acceptanceCriteria?.map((c) =>
        c.trim().startsWith("machine:")
          ? c
          : scrubPrivatePathsInText(c, (s) => strippedSet.add(s)),
      ),
      discussionSeeds: st.discussionSeeds?.map((d) =>
        scrubPrivatePathsInText(d, (s) => strippedSet.add(s)),
      ),
      decisions: st.decisions?.map((d) => ({
        ...d,
        q: scrubPrivatePathsInText(d.q, (s) => strippedSet.add(s)),
      })),
      humanTasks: st.humanTasks?.map((h) => ({
        ...h,
        title: scrubPrivatePathsInText(h.title, (s) => strippedSet.add(s)),
        guidance: h.guidance
          ? scrubPrivatePathsInText(h.guidance, (s) => strippedSet.add(s))
          : h.guidance,
      })),
    };
  });

  const params: StepParamDto[] = [];
  const seenValues = new Set<string>();
  const addCandidateParam = (label: string, rawVal: string | undefined, kind = "") => {
    const val = (rawVal ?? "").trim();
    if (!val || seenValues.has(val)) return;
    seenValues.add(val);
    const key = nextParamKey(params);
    params.push({ key, label, value: val, help: "", options: [], ...(kind ? { kind } : {}) });
  };

  addCandidateParam("论文或课题名称", input.paperTitle);
  addCandidateParam("目标期刊", input.targetJournal);

  const combinedBriefs = scrubbedSteps
    .map((s) => [s.brief, ...(s.acceptanceCriteria ?? [])].join("\n"))
    .join("\n");

  for (const m of combinedBriefs.matchAll(REL_MATERIAL_PATH_RE)) {
    const rel = m[0].replace(/[.,;)\]}]+$/, "");
    const isFile = /\.[A-Za-z0-9]{1,6}$/.test(rel);
    addCandidateParam(isFile ? "输入材料文件" : "输入材料目录", rel, isFile ? "file" : "path");
    if (params.length >= 8) break;
  }

  let thresholdIdx = 1;
  for (const m of combinedBriefs.matchAll(THRESHOLD_LITERAL_RE)) {
    const lit = m[0].trim();
    addCandidateParam(thresholdIdx === 1 ? "筛选或核查阈值" : `阈值 ${thresholdIdx}`, lit);
    thresholdIdx += 1;
    if (params.length >= 10) break;
  }

  const { steps: parameterizedSteps, hits } = parameterize(scrubbedSteps, params);
  const activeParams = params.filter((p) => (hits[p.key] ?? 0) > 0);
  for (const p of activeParams) {
    paramSummary.push(`${p.label}（${p.value} → {param:${p.key}}）`);
  }

  const cleanedDesk: PackDeskDto | undefined = input.desk
    ? {
        mode: "confirm",
        allowAllCommand: false,
        slots: input.desk.slots.map((sl) => {
          keptSet.add(`协作岗位「${sl.alias || sl.agentId}」职责说明`);
          if (sl.profileId) {
            strippedSet.add(`岗位「${sl.alias || sl.agentId}」本机连接 ID（${sl.profileId}）`);
          }
          return {
            ...sl,
            profileId: "",
            roleInstruction: scrubPrivatePathsInText(sl.roleInstruction ?? "", (s) =>
              strippedSet.add(s),
            ),
          };
        }),
      }
    : undefined;

  const cleanedMembers: PackMemberDto[] = (input.members ?? []).map((m) => {
    keptSet.add(`角色「${m.name}」职责契约`);
    return {
      ...m,
      roleInstruction: scrubPrivatePathsInText(m.roleInstruction ?? "", (s) => strippedSet.add(s)),
    };
  });

  const requiredSkills = Array.from(
    new Set(
      parameterizedSteps.flatMap((s) => [
        ...(s.skills ?? []),
        ...(s.requiredSkills ?? []),
        ...(s.checks ?? []).map((c) => c.skill),
      ]),
    ),
  ).filter(Boolean);
  if (requiredSkills.length > 0) {
    keptSet.add(`技能依赖（${requiredSkills.join("、")}）`);
  }

  const requiredMcp = (input.mcp ?? [])
    .map((m) => m.split(/[：:]/)[0]?.trim() || m.trim())
    .filter(Boolean);
  if (requiredMcp.length > 0) {
    keptSet.add(`推荐 MCP 说明（${requiredMcp.join("、")}）`);
  }

  return {
    methodName: input.methodName.trim() || "未命名工作方法",
    author: input.author?.trim() || "本机研究者",
    version: 1,
    licenseNote: input.licenseNote?.trim() || "仅供课题组与受信任协作者复用",
    suggestedParams: activeParams,
    steps: parameterizedSteps,
    desk: cleanedDesk,
    members: cleanedMembers,
    requiredSkills,
    requiredMcp,
    previewDiff: {
      kept: Array.from(keptSet),
      parameterized: paramSummary,
      stripped: Array.from(strippedSet),
    },
  };
}

export interface MethodPackPreflightReport {
  privatePaths: string[];
  executableScripts: string[];
  missingParams: string[];
  elevatedPermissions: string[];
  hasHazards: boolean;
  /** 存在任一私人路径、脚本、缺参数或新权限时恒为 false，阻止无确认直接执行 */
  canExecuteWithoutConfirmation: boolean;
  /** 硬性阻断原因（缺必填参数或残留私人绝对路径，即使点确认也必须先补齐/清理） */
  hardBlockReasons: string[];
  /** 待人工显式确认项（可执行脚本与新增写/命令/自动运行权限） */
  confirmationRequiredReasons: string[];
}

function findReferencedParamKeys(steps: readonly ProjectStepDto[]): string[] {
  const keys = new Set<string>();
  const re = /\{param:([A-Za-z0-9_-]+)\}/g;
  for (const s of steps) {
    const texts = [
      s.brief,
      ...(s.acceptanceCriteria ?? []),
      ...(s.discussionSeeds ?? []),
      ...(s.decisions ?? []).map((d) => d.q),
      ...(s.humanTasks ?? []).flatMap((h) => [h.title, h.guidance ?? ""]),
    ];
    for (const t of texts) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(t)) !== null) {
        keys.add(m[1]);
      }
    }
  }
  return Array.from(keys);
}

/**
 * 导出、导入与跨项目执行前的四类风险预检（R35 / V35B）：
 * 逐项列出私人路径、可执行脚本、缺失/非法参数与新增权限，阻止任何无确认执行。
 */
export function auditMethodPackPreflight(input: {
  pack: Pick<TaskPackDto, "name" | "description" | "params" | "steps"> &
    Partial<
      Pick<
        TaskPackDto,
        "scripts" | "projectSettings" | "mcp" | "trigger" | "desk" | "members"
      >
    >;
  /** 跨项目应用时用户填入的参数值（传入时按实际填入值核验；不传则按包内默认值核验） */
  parameterValues?: Readonly<Record<string, string>>;
  /** 是否强制要求用户在目标项目重新显式填入参数（不沿用旧项目默认值） */
  requireExplicitParamFill?: boolean;
}): MethodPackPreflightReport {
  const { pack } = input;
  const privatePaths = new Set<string>();
  const executableScripts = new Set<string>();
  const missingParams = new Set<string>();
  const elevatedPermissions = new Set<string>();

  const scanPrivatePaths = (label: string, text: string | undefined | null) => {
    if (!text) return;
    HOST_PRIVATE_PATH_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = HOST_PRIVATE_PATH_RE.exec(text)) !== null) {
      privatePaths.add(`${label}包含私人路径：${m[0]}`);
    }
  };

  scanPrivatePaths("方法说明", pack.description);
  for (const ps of pack.projectSettings ?? []) scanPrivatePaths("项目设定", ps);
  for (const st of pack.steps) {
    scanPrivatePaths(`步骤「${st.name}」简报`, st.brief);
    for (const p of [...(st.inputs ?? []), ...(st.expectedArtifacts ?? [])]) {
      scanPrivatePaths(`步骤「${st.name}」路径`, p);
    }
    for (const r of st.run ?? []) {
      executableScripts.add(`步骤「${st.name}」运行命令：${r.command}`);
      scanPrivatePaths(`步骤「${st.name}」运行命令`, r.command);
    }
    for (const ck of st.checks ?? []) {
      executableScripts.add(`步骤「${st.name}」核验脚本：${ck.skill}/${ck.script}`);
    }
  }
  for (const sc of pack.scripts ?? []) {
    executableScripts.add(`随包脚本文件：${sc}`);
  }

  // 参数完整性与类型检查
  const refKeys = new Set([
    ...pack.params.map((p) => p.key),
    ...findReferencedParamKeys(pack.steps),
  ]);
  for (const key of refKeys) {
    const def = pack.params.find((p) => p.key === key);
    const label = def?.label || key;
    const explicit = input.parameterValues?.[key];
    const effective =
      explicit !== undefined
        ? explicit.trim()
        : input.requireExplicitParamFill
          ? ""
          : (def?.value ?? "").trim();
    if (!effective) {
      missingParams.add(`缺少必填参数「${label}」（{param:${key}}）`);
      continue;
    }
    scanPrivatePaths(`参数「${label}」`, effective);
    const problem = paramValueProblem(def?.kind, effective);
    if (problem) {
      missingParams.add(`参数「${label}」取值不合法（${effective}）：${problem}`);
    }
  }

  // 新增权限检查
  if (pack.desk) {
    if (pack.desk.allowAllCommand) {
      elevatedPermissions.add("协作桌请求全局执行终端命令权限（allowAllCommand）");
    }
    for (const sl of pack.desk.slots) {
      if (!sl.readonly) {
        elevatedPermissions.add(`岗位「${sl.alias || sl.agentId}」请求目录写入权限`);
      }
      if (sl.canCommand) {
        elevatedPermissions.add(`岗位「${sl.alias || sl.agentId}」请求运行命令权限`);
      }
    }
  }
  for (const m of pack.members ?? []) {
    if (!m.readonly) {
      elevatedPermissions.add(`成员「${m.name}」请求写入权限`);
    }
    if (m.canCommand) {
      elevatedPermissions.add(`成员「${m.name}」请求运行命令权限`);
    }
  }
  if (pack.trigger && (pack.trigger.kind === "schedule" || pack.trigger.mode === "run")) {
    elevatedPermissions.add(`后台自动运行触发器（${pack.trigger.name || pack.trigger.kind}）`);
  }
  for (const mcp of pack.mcp ?? []) {
    if (mcp.trim()) {
      elevatedPermissions.add(`外部 MCP 服务依赖：${mcp.trim()}`);
    }
  }

  const privList = Array.from(privatePaths);
  const scriptList = Array.from(executableScripts);
  const missingList = Array.from(missingParams);
  const permList = Array.from(elevatedPermissions);
  const hardBlockReasons = [...privList, ...missingList];
  const confirmationRequiredReasons = [...scriptList, ...permList];
  const hasHazards =
    hardBlockReasons.length > 0 || confirmationRequiredReasons.length > 0;

  return {
    privatePaths: privList,
    executableScripts: scriptList,
    missingParams: missingList,
    elevatedPermissions: permList,
    hasHazards,
    canExecuteWithoutConfirmation: !hasHazards,
    hardBlockReasons,
    confirmationRequiredReasons,
  };
}

export function applyMethodPackToTargetProject(input: {
  pack: Pick<TaskPackDto, "id" | "name" | "description" | "params" | "steps"> &
    Partial<
      Pick<
        TaskPackDto,
        "scripts" | "projectSettings" | "mcp" | "trigger" | "desk" | "members"
      >
    >;
  parameterValues: Readonly<Record<string, string>>;
  userConfirmedRisks: boolean;
}):
  | {
      ok: true;
      appliedSteps: ProjectStepDto[];
      preflight: MethodPackPreflightReport;
    }
  | {
      ok: false;
      blockedBy: string[];
      preflight: MethodPackPreflightReport;
    } {
  const preflight = auditMethodPackPreflight({
    pack: input.pack,
    parameterValues: input.parameterValues,
    requireExplicitParamFill: true,
  });

  if (preflight.hardBlockReasons.length > 0) {
    return {
      ok: false,
      blockedBy: preflight.hardBlockReasons,
      preflight,
    };
  }
  if (preflight.confirmationRequiredReasons.length > 0 && !input.userConfirmedRisks) {
    return {
      ok: false,
      blockedBy: preflight.confirmationRequiredReasons,
      preflight,
    };
  }

  const boundParams: StepParamDto[] = input.pack.params.map((p) => ({
    ...p,
    value: (input.parameterValues[p.key] ?? "").trim(),
  }));

  const appliedSteps: ProjectStepDto[] = input.pack.steps.map((s) =>
    applyStepParams({
      ...s,
      pack: input.pack.id,
      seedComplete: false,
      resources: [],
      params: boundParams,
    }),
  );

  return {
    ok: true,
    appliedSteps,
    preflight,
  };
}
