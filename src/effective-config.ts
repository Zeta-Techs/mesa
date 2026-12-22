/**
 * 一位成员（步骤负责人 / 专家）实际会用的设置，写成给人看的几句（tests/effective-config.test.ts）。
 * 解析口径不另造：绑定走 taskBindingLaunch + 项目预设，项目默认走 projectAgentLaunch。
 * 没设的写「没设」或「按 CLI 默认」，不替用户猜。
 */
import {
  projectAgentLaunch,
  resolveStepLaunch,
  stepSlotKey,
  taskBindingLaunch,
  withProjectPreset,
  type ProjectAgentBinding,
  type ProjectDefaultPresets,
  type ResolvedTaskBindingLaunch,
} from "./project-agents.ts";
import { expertSlotKey } from "./experts.ts";
import type { AiGatewayChoiceSource } from "./ai-profile-choice.ts";
import { AGENTS, type RunDto } from "./types.ts";

type ProfileLike = { id: string; agent: string; name: string; models?: readonly string[] };

export interface ConfigProject {
  defaultAgent?: string | null;
  defaultProfiles?: Record<string, string> | null;
  defaultModels?: Record<string, string> | null;
  defaultPresets?: ProjectDefaultPresets | null;
  taskBindings?: Record<string, ProjectAgentBinding> | null;
}

export type ConfigMember = { kind: "step"; name: string } | { kind: "advisor" | "specialist"; id: string };

export interface EffectiveConfig {
  launch: ResolvedTaskBindingLaunch | null;
  /** own = 给这位单独指定的；project = 跟随项目默认；auto = 用的时候自动挑；unset = 项目还没设 */
  source: "own" | "project" | "auto" | "unset";
  /** 单独指定过，但那条连接已经不在了 */
  broken: boolean;
}

export function resolveEffectiveConfig(
  member: ConfigMember,
  project: ConfigProject,
  profiles: readonly ProfileLike[],
  gateways?: readonly AiGatewayChoiceSource[] | null,
): EffectiveConfig {
  const slot = member.kind === "step" ? stepSlotKey(member.name) : expertSlotKey(member.id);
  const binding = project.taskBindings?.[slot];
  const own = withProjectPreset(
    taskBindingLaunch(profiles, binding, member.kind === "advisor" ? gateways : undefined),
    project.defaultPresets,
  );
  if (own) return { launch: own, source: "own", broken: false };
  const broken = Boolean(binding?.profile?.trim());
  // 只读专家没单独指定时，用的时候挑一条和别人错开的连接，不跟项目默认
  if (member.kind === "advisor") return { launch: null, source: "auto", broken };
  const fallback = projectAgentLaunch(
    profiles, project.defaultAgent, project.defaultProfiles, project.defaultModels, project.defaultPresets,
  );
  const launch = member.kind === "step"
    ? resolveStepLaunch(profiles, project.taskBindings, member.name, fallback, project.defaultPresets)
    : fallback;
  return { launch, source: launch ? "project" : "unset", broken };
}

const agentLabel = (id: string) => AGENTS.find((a) => a.id === id)?.label ?? id;

/** 「Claude Code · 官方订阅 · opus」 */
export function configWho(cfg: EffectiveConfig, profiles: readonly ProfileLike[], gateways?: readonly { id: string; name: string }[] | null): string {
  const launch = cfg.launch;
  if (!launch) return cfg.source === "auto" ? "用的时候自动挑一条连接" : "项目还没设默认 AI，开始时再选";
  const direct = launch.profileId.startsWith("gw:") ? gateways?.find((g) => `gw:${g.id}` === launch.profileId) : undefined;
  if (direct) return `直连 ${direct.name} · ${launch.model || "默认模型"}`;
  const profile = profiles.find((p) => p.id === launch.profileId);
  return `${agentLabel(launch.agentId)} · ${profile?.name ?? "连接"} · ${launch.model || "CLI 默认模型"}`;
}

/** 「思考 high · 权限 请求批准 · 技能 lit-notes」 */
export function configExtras(cfg: EffectiveConfig, input: {
  readonly: boolean;
  skills: readonly string[];
  tierLabel: (id: string) => string | undefined;
}): string {
  const tier = cfg.launch?.permissionTier;
  const permission = input.readonly ? "只读" : tier ? (input.tierLabel(tier) ?? tier) : "没设，开工时定";
  return [
    `思考 ${cfg.launch?.effort || "按 CLI 默认"}`,
    `权限 ${permission}`,
    ...(input.skills.length ? [`技能 ${input.skills.join("、")}`] : []),
  ].join(" · ");
}

export function configSource(cfg: EffectiveConfig): string {
  if (cfg.broken) return "单独指定的连接已经不在，现在按默认走";
  return { own: "单独指定", project: "跟随项目默认", auto: "没有单独指定", unset: "" }[cfg.source];
}

/** 这一步最近一次真正跑起来时用的是谁；运行记录里没有模型和思考档，不写 */
export function lastRunLine(
  runs: readonly Pick<RunDto, "agent" | "profileId" | "createdAt" | "isolationPath" | "internal">[],
  worktrees: readonly string[],
  profiles: readonly ProfileLike[],
  same: (a: string, b: string) => boolean,
): string | null {
  const last = runs
    .filter((r) => !r.internal && worktrees.some((w) => same(w, r.isolationPath)))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .pop();
  if (!last) return null;
  const profile = last.profileId ? (profiles.find((p) => p.id === last.profileId)?.name ?? "连接已删") : null;
  return `上次运行（${last.createdAt.slice(0, 10)}）：${[agentLabel(last.agent), profile].filter(Boolean).join(" · ")}`;
}
