import {
  goalDisplayName,
  taskStatusLabel,
  visibleDeclaredTasks,
} from "./project-tasks.ts";
import { goalReviewCopy } from "./goal-review.ts";
import { samePath } from "./path-utils.ts";
import {
  DIRECT_API_AGENT_ID,
  DIRECT_GATEWAY_PREFIX,
  directGatewaySlotProfiles,
  type AiGatewayChoiceSource,
} from "./ai-profile-choice.ts";
import {
  chatEligibleModelsForProfile,
  isProfileAutoDefaultEligible,
} from "./chat-model-eligibility.ts";

export type AgentCatalogItem = { id: string; label: string };

export type ProjectAgentProfile = {
  id: string;
  agent: string;
  name: string;
  models: readonly string[];
};

export type ProjectAgentTaskRef = {
  id: string;
  name: string;
  status: string;
  kind: string;
  agent: string | null;
  inputPaths: readonly string[];
  description?: string | null;
  declared?: boolean;
};

export type ProjectAgentWork = {
  id: string;
  name: string;
  status: string;
  statusLabel: string;
};

export type ProjectAgentChoice = {
  id: string;
  name: string;
  /** 连接名单里的模型 id；空串 = 这条连接没有指定模型（CLI 默认） */
  modelId: string;
  model: string;
  modelLine: string;
};

export type ProjectAgentRow = {
  agentId: string;
  label: string;
  isProjectDefault: boolean;
  defaultProfileId: string;
  /** 本项目点选过的模型；空 = 用这条连接的第一个 */
  defaultModelId: string;
  profiles: ProjectAgentChoice[];
  works: ProjectAgentWork[];
};

function choiceFor(profile: ProjectAgentProfile, modelId: string): ProjectAgentChoice {
  const model = modelId || "CLI 默认";
  return {
    id: profile.id,
    name: profile.name,
    modelId,
    model,
    modelLine: `${profile.name} · ${model}`,
  };
}

function asWork(
  task: ProjectAgentTaskRef,
  workMode?: string | null,
): ProjectAgentWork {
  const copy = goalReviewCopy(workMode);
  const statusLabel =
    task.status === "pending_review" ? copy.bucketReview : taskStatusLabel(task.status);
  return {
    id: task.id,
    name: goalDisplayName(task),
    status: task.status,
    statusLabel,
  };
}

export function resolvedTaskAgentId(
  task: { agent: string | null },
  projectDefault: string | null | undefined,
): string {
  const assigned = task.agent?.trim() ?? "";
  if (assigned) return assigned;
  return projectDefault?.trim() ?? "";
}

export function buildProjectAgentRoster(input: {
  catalog: readonly AgentCatalogItem[];
  profiles: readonly ProjectAgentProfile[];
  hiddenProfileIds: readonly string[];
  defaultAgent: string | null | undefined;
  defaultProfiles: Record<string, string> | null | undefined;
  defaultModels?: Record<string, string> | null;
  tasks: readonly ProjectAgentTaskRef[];
  taskKinds: ReadonlySet<string>;
  workMode?: string | null;
}): { rows: ProjectAgentRow[]; unassigned: ProjectAgentWork[] } {
  const defaults = input.defaultProfiles ?? {};
  const modelDefaults = input.defaultModels ?? {};
  const projectDefault = input.defaultAgent?.trim() || "";
  const hidden = new Set(input.hiddenProfileIds);
  const visibleProfiles = input.profiles.filter(
    (profile) => !hidden.has(profile.id) || Object.values(defaults).includes(profile.id),
  );
  const declared = visibleDeclaredTasks(input.tasks, input.taskKinds);
  const labelById = new Map(input.catalog.map((agent) => [agent.id, agent.label]));
  const catalogIndex = new Map(input.catalog.map((agent, index) => [agent.id, index]));

  const agentIds: string[] = [];
  const seen = new Set<string>();
  function addAgent(id: string) {
    if (!id || seen.has(id)) return;
    seen.add(id);
    agentIds.push(id);
  }
  if (projectDefault) addAgent(projectDefault);
  for (const agent of input.catalog) {
    if (visibleProfiles.some((profile) => profile.agent === agent.id)) addAgent(agent.id);
  }
  for (const task of declared) {
    const id = task.agent?.trim() ?? "";
    if (id) addAgent(id);
  }

  agentIds.sort((a, b) => {
    if (a === projectDefault) return -1;
    if (b === projectDefault) return 1;
    return (catalogIndex.get(a) ?? 99) - (catalogIndex.get(b) ?? 99);
  });

  const unassigned: ProjectAgentWork[] = [];
  const worksByAgent = new Map<string, ProjectAgentWork[]>();
  for (const task of declared) {
    const agentId = resolvedTaskAgentId(task, projectDefault);
    if (!agentId) {
      unassigned.push(asWork(task, input.workMode));
      continue;
    }
    const list = worksByAgent.get(agentId) ?? [];
    list.push(asWork(task, input.workMode));
    worksByAgent.set(agentId, list);
  }

  const rows: ProjectAgentRow[] = agentIds.map((agentId) => {
    const profiles = visibleProfiles
      .filter((profile) => profile.agent === agentId)
      .flatMap((profile) => {
        const elig = chatEligibleModelsForProfile(profile);
        if (elig.hasOnlyNonChatModels) return [];
        const models = elig.usesDefaultModel ? [""] : elig.models;
        return models.map((modelId) => choiceFor(profile, modelId));
      });
    const boundId = defaults[agentId] ?? "";
    const boundModel = modelDefaults[agentId]?.trim() ?? "";
    const modelStillThere =
      !!boundModel &&
      profiles.some((profile) => profile.id === boundId && profile.modelId === boundModel);
    return {
      agentId,
      label: labelById.get(agentId) ?? agentId,
      isProjectDefault: agentId === projectDefault,
      defaultProfileId: boundId,
      defaultModelId: modelStillThere ? boundModel : "",
      profiles,
      works: worksByAgent.get(agentId) ?? [],
    };
  });

  return { rows, unassigned };
}

/** 刚添加的项目还没指定默认 Agent。提示只在这一次出现。 */
export function projectNeedsDefaultAgent(
  project: { defaultAgent?: string | null } | null | undefined,
): boolean {
  return !project?.defaultAgent?.trim();
}

/** 名册上不逐家重复空状态；整页没有目标时才说一次。 */
export function projectAgentsEmptyWorkHint(
  workMode: string | null | undefined,
): string {
  if (workMode === "coding") return "在工作树里选谁开工。";
  if (workMode === "office") return "新建目标时指定谁写文档。";
  return "新建目标或开始步骤时再选由谁来做。";
}

export function selectedProjectAgentProfile<T extends { id: string; modelId?: string }>(
  row: {
    defaultProfileId: string;
    defaultModelId?: string;
    profiles: readonly T[];
  },
): T | undefined {
  const wanted = row.defaultModelId?.trim() ?? "";
  return (
    (wanted
      ? row.profiles.find(
          (profile) => profile.id === row.defaultProfileId && profile.modelId === wanted,
        )
      : undefined) ??
    row.profiles.find((profile) => profile.id === row.defaultProfileId) ??
    row.profiles[0]
  );
}

export function currentProfileLine(
  row: Pick<ProjectAgentRow, "defaultProfileId" | "profiles"> & {
    defaultModelId?: string;
  },
): string | null {
  return selectedProjectAgentProfile(row)?.modelLine ?? null;
}

/** 记下的模型还在这条连接的可对话名单里就用它，否则用名单首个可对话模型（绝不回退出图/向量等非对话模型：V12B / M09）。 */
export function resolveProfileModel(
  models: readonly string[] | null | undefined,
  wanted?: string | null,
): string {
  const elig = chatEligibleModelsForProfile({ models });
  if (elig.hasOnlyNonChatModels) return "";
  const model = wanted?.trim() ?? "";
  if (model) {
    const check = chatEligibleModelsForProfile({ models: [model] });
    if (!check.hasOnlyNonChatModels && (elig.usesDefaultModel || elig.models.includes(model))) {
      return model;
    }
  }
  return elig.models[0] ?? "";
}

/** 项目 Agents 页为这家绑定的配置；空 = 未绑定，继续会话走原 Run / 上次使用。 */
export function projectBoundProfileId(
  defaultProfiles: Record<string, string> | null | undefined,
  agentId: string,
): string | undefined {
  const id = defaultProfiles?.[agentId]?.trim();
  return id || undefined;
}

/** 项目默认的预设（思考强度 / 权限，2026-11-20）。按 Agent 存；权限只认写树三档，坏值当没设 */
export type ProjectDefaultPresets = Record<
  string,
  { effort?: string | null; permissionTier?: string | null }
>;

/** 专属绑定里留空的思考强度 / 权限（弹层上的「跟随默认」「按默认」）按项目默认给这家 Agent 的预设补上 */
export function withProjectPreset(
  launch: ResolvedTaskBindingLaunch | null,
  presets: ProjectDefaultPresets | null | undefined,
): ResolvedTaskBindingLaunch | null {
  if (!launch) return null;
  const preset = projectDefaultPreset(presets, launch.agentId);
  return {
    ...launch,
    ...(!launch.effort && preset.effort ? { effort: preset.effort } : {}),
    ...(!launch.permissionTier && preset.permissionTier ? { permissionTier: preset.permissionTier } : {}),
  };
}

export function projectDefaultPreset(
  presets: ProjectDefaultPresets | null | undefined,
  agentId: string | null | undefined,
): { effort?: string; permissionTier?: "ask" | "auto" | "full" } {
  const raw = agentId ? presets?.[agentId] : undefined;
  if (!raw) return {};
  const effort = raw.effort?.trim() || undefined;
  const tier = normalizeBindingPermissionTier(raw.permissionTier);
  return {
    ...(effort ? { effort } : {}),
    ...(tier && tier !== "discuss" ? { permissionTier: tier } : {}),
  };
}

/** 项目 Agents 名册 → 新会话启动。有项目默认 Agent 且这家有可用连接才返回；
 *  绑定已删则回落该 Agent 第一条。未设项目默认返回 null，由调用方去弹层选。
 *  传了 defaultPresets 时一并带上这家的思考强度与权限预设 */
export function projectAgentLaunch(
  profiles: readonly {
    id: string;
    agent: string;
    models?: readonly string[];
    accountType?: "api" | "official" | string;
    hasKey?: boolean;
    noAuth?: boolean;
    slotMissing?: boolean;
    connectionStatus?: string;
    modelSyncStatus?: string;
  }[],
  defaultAgent?: string | null,
  defaultProfiles?: Record<string, string> | null,
  defaultModels?: Record<string, string> | null,
  defaultPresets?: ProjectDefaultPresets | null,
): ResolvedTaskBindingLaunch | null {
  const agent = defaultAgent?.trim() ?? "";
  if (!agent) return null;
  const forAgent = profiles.filter((p) => p.agent === agent);
  if (forAgent.length === 0) return null;
  const bound = defaultProfiles?.[agent]?.trim() ?? "";
  const explicitBound = bound ? forAgent.find((p) => p.id === bound) : undefined;
  const autoFallback = forAgent.find((p) => isProfileAutoDefaultEligible(p));
  const profile = explicitBound || autoFallback;
  if (!profile) return null;
  if (chatEligibleModelsForProfile(profile).hasOnlyNonChatModels) return null;
  return {
    agentId: agent,
    profileId: profile.id,
    model: resolveProfileModel(profile.models, defaultModels?.[agent]),
    ...projectDefaultPreset(defaultPresets, agent),
  };
}

/** 项目默认 Agent、连接、这条连接里点选的模型，以及项目默认的思考强度预设。没设项目默认时都空。
 *  权限预设不在这里：用它的问 AI / 聊想法是只读入口 */
export function projectAgentPrefs(project?: {
  defaultAgent?: string | null;
  defaultProfiles?: Record<string, string> | null;
  defaultModels?: Record<string, string> | null;
  defaultPresets?: ProjectDefaultPresets | null;
} | null): {
  preferredAgent?: string;
  preferredProfile?: string;
  preferredModel?: string;
  preferredEffort?: string;
} {
  const preferredAgent = project?.defaultAgent?.trim() || undefined;
  if (!preferredAgent) return {};
  const preferredProfile = project?.defaultProfiles?.[preferredAgent]?.trim() || undefined;
  const preferredModel = project?.defaultModels?.[preferredAgent]?.trim() || undefined;
  const preferredEffort = projectDefaultPreset(project?.defaultPresets, preferredAgent).effort;
  return {
    preferredAgent,
    ...(preferredProfile ? { preferredProfile } : {}),
    ...(preferredModel ? { preferredModel } : {}),
    ...(preferredEffort ? { preferredEffort } : {}),
  };
}

// ===== 槽位专属绑定（project.taskBindings）：固定用途不吃项目默认，单独指一条连接+模型 =====

/** 槽位 key（与后端 PROJECT_AGENT_BINDING_SLOTS 白名单同源；reader = 沉浸阅读会话） */
export const READER_BINDING_SLOT = "reader";

/** 槽位预设权限档位（与聊天层 PERMISSION_TIERS 同源；步骤槽不含 discuss） */
export type BindingPermissionTier = "discuss" | "ask" | "auto" | "full";
const VALID_BINDING_TIERS: readonly BindingPermissionTier[] = ["discuss", "ask", "auto", "full"];

export function normalizeBindingPermissionTier(
  raw: string | null | undefined,
): BindingPermissionTier | null {
  const t = raw?.trim();
  return t && (VALID_BINDING_TIERS as readonly string[]).includes(t)
    ? (t as BindingPermissionTier)
    : null;
}

/** 槽位专属绑定（agent 跟随 profile 所属 CLI，不单存） */
export type ProjectAgentBinding = {
  profile: string;
  model?: string | null;
  effort?: string | null;
  permissionTier?: string | null;
};

export type ResolvedTaskBindingLaunch = {
  agentId: string;
  profileId: string;
  model: string;
  effort?: string | null;
  permissionTier?: BindingPermissionTier | null;
};

/** 槽位专属绑定 → 启动五元组。绑定缺失/连接被删返回 null（调用方回落项目默认
 *  或启动栏自动链）；显式绑定尊重停用项；模型不在名单里回落名单第一个；
 *  只读岗位支持直连网关（`gw:<gatewayId>`），需传入 gateways 解析。 */
export function taskBindingLaunch(
  profiles: readonly { id: string; agent: string; models?: readonly string[] }[],
  binding: ProjectAgentBinding | null | undefined,
  gateways?: readonly AiGatewayChoiceSource[] | null,
): ResolvedTaskBindingLaunch | null {
  const id = binding?.profile?.trim();
  if (!id) return null;
  if (id.startsWith(DIRECT_GATEWAY_PREFIX)) {
    const gw = directGatewaySlotProfiles(gateways).find((g) => g.id === id);
    if (!gw) return null;
    const effort = binding?.effort?.trim() || null;
    return {
      agentId: DIRECT_API_AGENT_ID,
      profileId: gw.id,
      model: resolveProfileModel(gw.models, binding?.model ?? undefined),
      ...(effort ? { effort } : {}),
    };
  }
  const profile = profiles.find((p) => p.id === id);
  if (!profile) return null;
  const effort = binding?.effort?.trim() || null;
  const permissionTier = normalizeBindingPermissionTier(binding?.permissionTier);
  return {
    agentId: profile.agent,
    profileId: profile.id,
    model: resolveProfileModel(profile.models, binding?.model ?? undefined),
    ...(effort ? { effort } : {}),
    ...(permissionTier ? { permissionTier } : {}),
  };
}

// ===== discuss 槽（B4）：问 AI 与聊想法的统一偏好层 =====

/** discuss 槽键（与后端白名单同源） */
export const DISCUSS_BINDING_SLOT = "discuss";

/** 项目「对话」槽：只给项目里的「＋ 新对话」，不和问 AI / 聊想法混用 */
export const CHAT_BINDING_SLOT = "chat";

/**
 * 聊天输入框开聊前选了这个项目：用谁开聊（2026-10-22）。与项目里「＋ 新对话」同一条塔：
 * chat 槽专属绑定 > 项目默认（名册，连同项目默认的思考强度与权限预设）；都没有返回 null（不动当前选择）。
 */
export function projectChatLaunch(
  profiles: readonly { id: string; agent: string; models?: readonly string[] }[],
  project: {
    defaultAgent?: string | null;
    defaultProfiles?: Record<string, string> | null;
    defaultModels?: Record<string, string> | null;
    defaultPresets?: ProjectDefaultPresets | null;
    taskBindings?: Record<string, ProjectAgentBinding> | null;
  } | null | undefined,
): ResolvedTaskBindingLaunch | null {
  if (!project) return null;
  return (
    withProjectPreset(
      taskBindingLaunch(profiles, project.taskBindings?.[CHAT_BINDING_SLOT]),
      project.defaultPresets,
    ) ??
    projectAgentLaunch(
      profiles,
      project.defaultAgent,
      project.defaultProfiles,
      project.defaultModels,
      project.defaultPresets,
    )
  );
}

/** 项目助手槽（2026-11-04）：只做无头问答、不启动 CLI 会话，开工弹层与步骤解析塔都不读它 */
export const ASSISTANT_BINDING_SLOT = "assistant";
/** 审稿人只读槽（P3 §9）：群里唯一不挂步骤的只读成员，仅限进程级只读四家 INSPECT_AGENTS */
export const REVIEWER_BINDING_SLOT = "reviewer";

/** 项目助手用谁答：assistant 槽专属绑定（含直连网关 `gw:*`）> 项目默认（名册，连同思考强度预设）；都没有返回 null（交给设置里「AI 功能」的连接） */
export function projectAssistantLaunch(
  profiles: readonly { id: string; agent: string; models?: readonly string[] }[],
  project: Parameters<typeof projectChatLaunch>[1],
  gateways?: readonly AiGatewayChoiceSource[] | null,
): { agentId: string; profileId: string; model: string; effort?: string | null; bound: boolean } | null {
  if (!project) return null;
  const bound = withProjectPreset(
    taskBindingLaunch(profiles, project.taskBindings?.[ASSISTANT_BINDING_SLOT], gateways),
    project.defaultPresets,
  );
  if (bound) return { ...bound, bound: true };
  const fallback = projectAgentLaunch(
    profiles,
    project.defaultAgent,
    project.defaultProfiles,
    project.defaultModels,
    project.defaultPresets,
  );
  return fallback ? { ...fallback, bound: false } : null;
}

/**
 * 问 AI / ＋新对话 / 聊想法的 preferred 三件套（B4）：discuss 槽绑定命中即用它
 * （agent 跟随绑定连接），否则原样回落项目默认（projectAgentPrefs）。签名带
 * profiles——绑定→agent 需解析。产出与 projectAgentPrefs 同形，直接展开进
 * AskAiFile / TaskCardsSection 的 preferred 位。
 */
export function slotPrefs(
  profiles: readonly { id: string; agent: string; models?: readonly string[] }[],
  project: {
    defaultAgent?: string | null;
    defaultProfiles?: Record<string, string> | null;
    defaultModels?: Record<string, string> | null;
    defaultPresets?: ProjectDefaultPresets | null;
    taskBindings?: Record<string, ProjectAgentBinding> | null;
  } | null | undefined,
  slot: string,
): {
  preferredAgent?: string;
  preferredProfile?: string;
  preferredModel?: string;
  preferredEffort?: string;
} {
  const binding = project?.taskBindings?.[slot];
  const launch = withProjectPreset(taskBindingLaunch(profiles, binding), project?.defaultPresets);
  if (launch) {
    return {
      preferredAgent: launch.agentId,
      preferredProfile: launch.profileId,
      ...(launch.model ? { preferredModel: launch.model } : {}),
      ...(launch.effort ? { preferredEffort: launch.effort } : {}),
    };
  }
  return projectAgentPrefs(project);
}

/** 接着聊项目里的一段旧对话用哪条连接（侧栏项目树点对话；原项目页「对话」页签「继续」同口径）：
 *  项目「对话」槽绑的正是这家就用那条，否则用项目给这家设的默认连接；都没有返回 undefined，交给原会话那条 */
export function projectResumeProfileId(
  profiles: readonly { id: string; agent: string; models?: readonly string[] }[],
  project: Parameters<typeof slotPrefs>[1],
  agentId: string,
): string | undefined {
  const chat = slotPrefs(profiles, project, CHAT_BINDING_SLOT);
  const fromChat = chat.preferredAgent === agentId ? chat.preferredProfile : undefined;
  return fromChat || projectBoundProfileId(project?.defaultProfiles, agentId);
}

/** 接回一段旧对话时，按它所属的项目给连接预填（2026-10-24 用户问会不会和项目绑定错乱）：侧栏、工作台「最近对话」、
 *  对话页「继续」都走这里，同一段对话从哪儿点开都一样。会话目录就是某个项目的根才算（工作区会话扫描时已归并回仓库）；
 *  随手聊与别的目录不算。只是预填：这段对话自己上次用的连接还在就用它（resumeProfileChoice） */
export function sessionProjectResumeProfileId(
  profiles: readonly { id: string; agent: string; models?: readonly string[] }[],
  projects: readonly (NonNullable<Parameters<typeof slotPrefs>[1]> & { path: string })[],
  session: { agent: string; projectPath: string },
  isWindows = false,
): string | undefined {
  const project = projects.find((p) => samePath(p.path, session.projectPath, isWindows));
  return project ? projectResumeProfileId(profiles, project, session.agent) : undefined;
}

// ===== 成员（步骤负责人）槽位与子任务覆盖（§20.5 拍板第 38 条）=====
// 槽位键：`step:<步骤名>`（干活默认）与 `step:<步骤名>#discuss | #lane | #schedule | #consult`。
// 2026-12-02 推翻 2026-10-15：步骤内商量与负责人私聊改为按成员走（`step:<名>#discuss > step:<名> > 项目默认`），
// 卡片「继续」不再经 `discuss` 中间层（`step:<名> > 项目默认`）；`discuss` 槽只留给自由聊想法 / 问 AI。

export const MEMBER_TASK_KINDS = ["discuss", "lane", "schedule", "consult"] as const;
export type MemberTaskKind = (typeof MEMBER_TASK_KINDS)[number];

export const MEMBER_TASK_LABELS: Record<MemberTaskKind, string> = {
  discuss: "商量（只读）",
  lane: "分路执行",
  schedule: "定时职责",
  consult: "研讨与拉进来聊（只读）",
};

/** 步骤槽键（与后端 STEP_SLOT_PREFIX 同源） */
export function stepSlotKey(stepName: string): string {
  return `step:${stepName}`;
}

/** 成员子任务覆盖槽键：`step:<步骤名>#<任务>` */
export function memberTaskSlotKey(stepName: string, task: MemberTaskKind): string {
  return `step:${stepName}#${task}`;
}

/** 解析 `step:<步骤名>` 或 `step:<步骤名>#<任务>`；非 step 槽返回 null */
export function parseStepSlotKey(
  slot: string,
): { stepName: string; task: MemberTaskKind | null } | null {
  if (!slot.startsWith("step:")) return null;
  const rest = slot.slice("step:".length);
  const hashIdx = rest.indexOf("#");
  if (hashIdx < 0) {
    const stepName = rest.trim();
    return stepName ? { stepName, task: null } : null;
  }
  const stepName = rest.slice(0, hashIdx).trim();
  const taskRaw = rest.slice(hashIdx + 1);
  if (
    !stepName ||
    stepName.includes("#") ||
    !(MEMBER_TASK_KINDS as readonly string[]).includes(taskRaw)
  ) {
    return null;
  }
  return { stepName, task: taskRaw as MemberTaskKind };
}

/** 成员子任务解析来源：用于开工卡、私聊底栏与成员页标注 */
export type MemberLaunchSource = "task" | "member" | "project";

/** 步骤启动三元组：step 槽绑定命中即用（显式绑定尊重停用项、模型不在名单回落
 *  名单第一）；绑定里留空的思考强度 / 权限按项目默认预设补上；未绑/失效回落传入的项目默认三元组。 */
export function resolveStepLaunch(
  profiles: readonly { id: string; agent: string; models?: readonly string[] }[],
  taskBindings: Record<string, ProjectAgentBinding> | null | undefined,
  stepName: string,
  projectDefaultLaunch: ResolvedTaskBindingLaunch | null,
  defaultPresets?: ProjectDefaultPresets | null,
): ResolvedTaskBindingLaunch | null {
  return (
    withProjectPreset(
      taskBindingLaunch(profiles, taskBindings?.[stepSlotKey(stepName)]),
      defaultPresets,
    ) ?? projectDefaultLaunch
  );
}

/** 按成员子任务解析启动配置（§20.5）：`step:<名>#<任务>` > `step:<名>` > 项目默认 */
export function resolveMemberTaskLaunch(
  profiles: readonly { id: string; agent: string; models?: readonly string[] }[],
  taskBindings: Record<string, ProjectAgentBinding> | null | undefined,
  stepName: string,
  task: MemberTaskKind,
  projectDefaultLaunch: ResolvedTaskBindingLaunch | null,
  defaultPresets?: ProjectDefaultPresets | null,
): ResolvedTaskBindingLaunch | null {
  return resolveMemberTaskLaunchWithSource(
    profiles,
    taskBindings,
    stepName,
    task,
    projectDefaultLaunch,
    defaultPresets,
  ).launch;
}

export function resolveMemberTaskLaunchWithSource(
  profiles: readonly { id: string; agent: string; models?: readonly string[] }[],
  taskBindings: Record<string, ProjectAgentBinding> | null | undefined,
  stepName: string,
  task: MemberTaskKind,
  projectDefaultLaunch: ResolvedTaskBindingLaunch | null,
  defaultPresets?: ProjectDefaultPresets | null,
  gateways?: readonly AiGatewayChoiceSource[] | null,
): { launch: ResolvedTaskBindingLaunch | null; source: MemberLaunchSource } {
  const allowGw = task === "discuss" || task === "consult";
  const sub = withProjectPreset(
    taskBindingLaunch(
      profiles,
      taskBindings?.[memberTaskSlotKey(stepName, task)],
      allowGw ? gateways : undefined,
    ),
    defaultPresets,
  );
  if (sub) return { launch: sub, source: "task" };
  const member = withProjectPreset(
    taskBindingLaunch(profiles, taskBindings?.[stepSlotKey(stepName)]),
    defaultPresets,
  );
  if (member) return { launch: member, source: "member" };
  return { launch: projectDefaultLaunch, source: "project" };
}

/** 「商量任务书」需要改 `.ccode/drafts/<步骤>.md`（可写，commit ab71155a），
 *  把已解析的启动配置（含项目默认预设或 discuss 槽绑定）转成 PendingTerminal 写入字段。
 *  permissionTier 为 ask/auto/full 时显式带上 permission: "write_tree" + permissionMode；
 *  discuss（只读）或未设时不覆盖，交给终端页既有口径。 */
export function discussTerminalLaunchFields(
  launch: ResolvedTaskBindingLaunch | null | undefined,
): {
  agentId?: string;
  profileId?: string;
  model?: string;
  effort?: string;
  permission?: "write_tree";
  permissionMode?: "ask" | "auto" | "full";
} {
  if (!launch) return {};
  const tier = launch.permissionTier;
  return {
    agentId: launch.agentId,
    profileId: launch.profileId,
    model: launch.model,
    ...(launch.effort ? { effort: launch.effort } : {}),
    ...(tier && tier !== "discuss"
      ? { permission: "write_tree" as const, permissionMode: tier }
      : {}),
  };
}

/** 接回同一家 Agent 的任务书商量会话时，沿用商量槽 / 项目默认里设的思考强度与写树权限档（CLI `--resume` 仍需权限参数） */
export function discussResumePresetFields(
  launch: ResolvedTaskBindingLaunch | null | undefined,
  resumeAgentId: string,
): {
  effort?: string;
  permission?: "write_tree";
  permissionMode?: "ask" | "auto" | "full";
} {
  if (!launch || launch.agentId !== resumeAgentId) return {};
  const tier = launch.permissionTier;
  return {
    ...(launch.effort ? { effort: launch.effort } : {}),
    ...(tier && tier !== "discuss"
      ? { permission: "write_tree" as const, permissionMode: tier }
      : {}),
  };
}

/** 工作区终端的配置三链（buildWorkspaceTerminalRequest 抽出的纯链，供
 *  organizePdfExcerpt 等手搓 setPendingTerminal 的调用方复用，免两处顺序漂移）：
 *  本次手选（开工弹层）> 步骤绑定（显式声明 L4）> 该目录上次使用（wsLast，L1）。
 *  resume 短路在调用方先判——命中 resume 时以会话为准，不走本链。 */
export function workspaceLaunchChain(
  launch: { agentId?: string; profileId?: string; model?: string } | null | undefined,
  stepLaunch: { agentId?: string; profileId?: string; model?: string } | null | undefined,
  last: Partial<{ agentId: string; profileId: string; model: string }> | null | undefined,
): { agentId?: string; profileId?: string; model?: string } {
  return {
    agentId: launch?.agentId ?? stepLaunch?.agentId ?? last?.agentId,
    profileId: launch?.profileId ?? stepLaunch?.profileId ?? last?.profileId,
    model: launch?.model ?? stepLaunch?.model ?? last?.model,
  };
}

/** 目标显式绑定的启动解析（W1，2026-10-15 拍板①A）。
 *  显式绑定（tasks.profileId）在全量 profiles 里找——停用照用（「显式绑定尊重
 *  停用项」与 Agents 页换绑侧同向），只有连接真被删才 fail-loud 引导重绑；
 *  模型不在名单回落名单第一（换档不换家）。返回 null = 无显式绑定（调用方走
 *  既有回落链：项目默认 → 同家第一条可见 → …）。notes 是启动时的披露行。 */
export type GoalBoundLaunch =
  | {
      kind: "bound";
      profileId: string;
      agent: string;
      model: string;
      notes: string[];
    }
  | { kind: "missing"; deadId: string };

export function goalBoundLaunch(input: {
  profiles: { id: string; agent: string; models: string[] }[];
  hiddenProfiles: string[];
  profileId: string | null | undefined;
  model?: string | null;
}): GoalBoundLaunch | null {
  if (!input.profileId) return null;
  const profile = input.profiles.find((p) => p.id === input.profileId);
  if (!profile) return { kind: "missing", deadId: input.profileId };
  const wanted = input.model?.trim() ?? "";
  const modelOk = wanted && profile.models.includes(wanted);
  const notes: string[] = [];
  if (input.hiddenProfiles.includes(profile.id)) {
    notes.push(`这条目标绑定的连接（${profile.id}）已停用，按绑定照常使用`);
  }
  if (wanted && !modelOk && profile.models.length > 0) {
    notes.push(`绑定的模型 ${wanted} 不在这条连接的名单里，本次用名单第一`);
  }
  return {
    kind: "bound",
    profileId: profile.id,
    agent: profile.agent,
    model: modelOk ? wanted : (profile.models[0] ?? ""),
    notes,
  };
}

/** 目标启动的模型三档回落（B2，从 ProjectUserTasksView 内联抽出）：
 *  目标绑定模型（还在该连接名单里）> 命中项目默认连接时项目点选的模型 > 名单第一。
 *  taskModel 与 defaultModel 都是「点过才非空」；都不适用时空串（CLI 默认/名单第一由
 *  resolveProfileModel 收口） */
/** 没绑连接的目标开工用哪条：项目给这家定的连接 > 这家第一条 > Claude Code 第一条 > 任意第一条。
 * 新建目标弹层「跟随项目默认」的摘要与开工（ProjectUserTasksView.startTask）共用，显示的就是会用的。 */
export function goalDefaultProfile<P extends { id: string; agent: string }>(
  profiles: readonly P[],
  agent: string | null | undefined,
  defaultProfiles?: Record<string, string> | null,
): P | undefined {
  const pinned = agent ? defaultProfiles?.[agent] : undefined;
  return (
    profiles.find((item) => item.id === pinned) ??
    profiles.find((item) => item.agent === agent) ??
    profiles.find((item) => item.agent === "claude-code") ??
    profiles[0]
  );
}

export function resolveTaskModel(input: {
  models: readonly string[];
  taskModel?: string | null;
  /** 本次实际用的连接 id */
  profileId: string;
  /** 项目给该 Agent 绑的连接 id（命中才取项目模型） */
  defaultProfileId?: string | null;
  defaultModel?: string | null;
}): string {
  const wanted = input.taskModel?.trim() ?? "";
  if (wanted && input.models.includes(wanted)) return wanted;
  const hitProjectDefault = input.defaultProfileId === input.profileId;
  return resolveProfileModel(
    input.models,
    hitProjectDefault ? input.defaultModel : undefined,
  );
}

export interface ProjectRolePinRecord {
  roleId: string;
  roleName: string;
  selectedDigest: string;
  declaredSteps: readonly string[];
  pinnedAt: string;
}

export interface ProjectRolePinStatus {
  roleId: string;
  roleName: string;
  selectedDigest: string;
  latestPresetDigest: string | null;
  hasNewerPresetVersion: boolean;
  declaredSteps: string[];
}

/**
 * 项目按版本选用职责（R19）：将项目当前锁定的职责版本与全局可复用预设最新摘要对照；
 * 预设演进后只标记 `hasNewerPresetVersion`，绝不自动篡改旧项目或活动任务的职责设定。
 */
export function summarizeProjectRolePins(
  pins: readonly ProjectRolePinRecord[],
  latestPresetDigestsById?: Readonly<Record<string, string>>,
): ProjectRolePinStatus[] {
  return pins.map((pin) => {
    const latest = latestPresetDigestsById?.[pin.roleId]?.trim() || null;
    return {
      roleId: pin.roleId,
      roleName: pin.roleName,
      selectedDigest: pin.selectedDigest,
      latestPresetDigest: latest,
      hasNewerPresetVersion: Boolean(latest && latest !== pin.selectedDigest),
      declaredSteps: [...pin.declaredSteps],
    };
  });
}

export interface ImportedSlotRebindSummary {
  reboundBindings: Record<string, ProjectAgentBinding>;
  strippedForeignSlots: string[];
  requiresLocalPickSlots: string[];
}

/**
 * 导入角色或协作预设后的本机连接重绑（R23 · V23A）：
 * - 外来预设里的 `profile`（原机器连接 ID）与 `permissionTier`（写授权）一律不继承；
 * - 仅当用户显式在本机连接列表中重新指定了 `localSelections[slot]` 且该连接真实存在时才写入新绑定。
 */
export function rebindImportedExpertConnections(input: {
  importedSlots: readonly string[];
  foreignBindings?: Readonly<Record<string, Partial<ProjectAgentBinding>>> | null;
  localProfiles: readonly { id: string; agent: string; models: readonly string[] }[];
  localSelections?: Readonly<Record<string, { profileId: string; model?: string | null }>> | null;
}): ImportedSlotRebindSummary {
  const reboundBindings: Record<string, ProjectAgentBinding> = {};
  const strippedForeignSlots: string[] = [];
  const requiresLocalPickSlots: string[] = [];

  for (const slot of input.importedSlots) {
    const cleanSlot = slot.trim();
    if (!cleanSlot) continue;
    const foreign = input.foreignBindings?.[cleanSlot];
    if (foreign && (foreign.profile || foreign.permissionTier)) {
      strippedForeignSlots.push(cleanSlot);
    }
    const chosen = input.localSelections?.[cleanSlot];
    const hit = chosen?.profileId
      ? input.localProfiles.find((p) => p.id === chosen.profileId)
      : undefined;
    if (!hit) {
      requiresLocalPickSlots.push(cleanSlot);
      continue;
    }
    const resolvedModel = resolveProfileModel(hit.models, chosen?.model ?? null);
    reboundBindings[cleanSlot] = {
      profile: hit.id,
      model: resolvedModel || null,
      effort: null,
      permissionTier: null,
    };
  }

  return {
    reboundBindings,
    strippedForeignSlots,
    requiresLocalPickSlots,
  };
}
