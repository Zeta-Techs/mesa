/**
 * 统一工具库筛选、修依赖返回原输入点上下文与聊天会话工具真实可用性分级（R18 · V18A / V18B）：
 * - 工具库（「技能 / MCP 服务」）共用搜索词、来源、目标 Agent、当前项目与需处理筛选；
 * - 从对话输入框跳去工具库修复依赖时记录 `ToolFixReturnContext`，点「返回刚才的对话」精准回到原标签及原输入文字、光标选区与附件；
 * - 聊天工具菜单严格区分：
 *   1. 当前会话确实可用（`callableSkills` / `callableMcps`，其中检测过期或未检测的 MCP 诚实标注 `检测已过期` / `检测未确认`，绝不冒充实时已连接）；
 *   2. 已修复或新开启、但运行中会话尚未重载（`pendingReloadItems`：确认重新加载前不列为可用）；
 *   3. 缺依赖、外部删除、仅项目推荐未分发、全局关闭（即使目标 Agent 仍被勾选也立即移出可调用项）；
 *   4. 目标 CLI 不支持会话级强制屏蔽的用户级全局 MCP 诚实提示「不支持会话级强制隔离」，绝不误示已隔离。
 */

import { invoke } from "@tauri-apps/api/core";
import type { McpStartupStatus } from "./chat-channel";
import type { McpServerDto, ProjectConfigReadDto, SkillDto } from "./types";

const HEALTH_FRESH_WINDOW_MS = 24 * 60 * 60 * 1000;

/** 支持在只读/受限会话启动时通过 CLI 参数或临时配置覆盖屏蔽用户级全局 MCP 的 Agent */
const SESSION_MCP_ISOLATABLE_AGENTS = new Set(["claude-code", "codex"]);

export interface ToolLibrarySharedFilter {
  query: string;
  targetAgent: string; // "all" | agentId
  sourceFilter: "all" | "builtin" | "self_created" | "imported" | "adopted";
  projectPath: string; // "all" | projectRoot
  attentionOnly: boolean;
}

const DEFAULT_SHARED_FILTER: ToolLibrarySharedFilter = {
  query: "",
  targetAgent: "all",
  sourceFilter: "all",
  projectPath: "all",
  attentionOnly: false,
};

let currentSharedFilter: ToolLibrarySharedFilter = { ...DEFAULT_SHARED_FILTER };
const filterListeners = new Set<(next: ToolLibrarySharedFilter) => void>();

export function getToolLibrarySharedFilter(): ToolLibrarySharedFilter {
  return { ...currentSharedFilter };
}

export function updateToolLibrarySharedFilter(
  patch: Partial<ToolLibrarySharedFilter>,
): ToolLibrarySharedFilter {
  currentSharedFilter = { ...currentSharedFilter, ...patch };
  const snap = { ...currentSharedFilter };
  for (const fn of filterListeners) fn(snap);
  return snap;
}

export function resetToolLibrarySharedFilter(): ToolLibrarySharedFilter {
  currentSharedFilter = { ...DEFAULT_SHARED_FILTER };
  const snap = { ...currentSharedFilter };
  for (const fn of filterListeners) fn(snap);
  return snap;
}

export function subscribeToolLibraryFilter(
  listener: (next: ToolLibrarySharedFilter) => void,
): () => void {
  filterListeners.add(listener);
  return () => {
    filterListeners.delete(listener);
  };
}

export interface ToolFixReturnContext {
  draftKey: string | null;
  textSnapshot: string;
  selectionStart: number;
  selectionEnd: number;
  attachmentPaths: string[];
  toolKind: "skill" | "mcp";
  toolName?: string | null;
  createdAt: number;
}

let activeReturnContext: ToolFixReturnContext | null = null;
const returnListeners = new Set<(ctx: ToolFixReturnContext | null) => void>();
let pageNavigator: ((page: "skills" | "mcp" | "terminal") => void) | null = null;

export function registerToolLibraryPageNavigator(
  fn: ((page: "skills" | "mcp" | "terminal") => void) | null,
): void {
  pageNavigator = fn;
}

export function getToolFixReturnContext(): ToolFixReturnContext | null {
  return activeReturnContext ? { ...activeReturnContext } : null;
}

export function setToolFixReturnContext(ctx: ToolFixReturnContext | null): void {
  activeReturnContext = ctx ? { ...ctx, attachmentPaths: [...ctx.attachmentPaths] } : null;
  const snap = getToolFixReturnContext();
  for (const fn of returnListeners) fn(snap);
}

export function subscribeToolFixReturnContext(
  listener: (ctx: ToolFixReturnContext | null) => void,
): () => void {
  returnListeners.add(listener);
  return () => {
    returnListeners.delete(listener);
  };
}

export function openToolLibraryFromChat(
  targetPage: "skills" | "mcp",
  returnCtx?: ToolFixReturnContext | null,
): void {
  if (returnCtx !== undefined) {
    setToolFixReturnContext(returnCtx);
    if (returnCtx?.toolName) {
      updateToolLibrarySharedFilter({ query: returnCtx.toolName });
    }
  }
  pageNavigator?.(targetPage);
}

export function returnToChatFromToolLibrary(): ToolFixReturnContext | null {
  const ctx = getToolFixReturnContext();
  setToolFixReturnContext(null);
  pageNavigator?.("terminal");
  if (ctx && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("ccode:tool-fix-returned", { detail: ctx }));
  }
  return ctx;
}

function matchesSkillSourceFilter(
  skill: SkillDto,
  sourceFilter: ToolLibrarySharedFilter["sourceFilter"],
): boolean {
  switch (sourceFilter) {
    case "all":
      return true;
    case "builtin":
      return skill.source === "builtin";
    case "self_created":
      return skill.source === "ccode";
    case "adopted":
      return skill.source === "discovered";
    case "imported":
      return skill.source === "local" || skill.source === "zip" || skill.source === "github";
  }
}

function matchesMcpSourceFilter(
  mcp: McpServerDto,
  sourceFilter: ToolLibrarySharedFilter["sourceFilter"],
): boolean {
  switch (sourceFilter) {
    case "all":
      return true;
    case "builtin":
    case "self_created":
      return mcp.origin === "ccode";
    case "adopted":
      return mcp.origin.startsWith("imported:") && mcp.origin !== "imported:json";
    case "imported":
      return mcp.origin === "imported:json" || mcp.origin === "";
  }
}

export function filterSkillsBySharedScope(
  skills: readonly SkillDto[],
  filter: ToolLibrarySharedFilter,
  options?: {
    projectSkillNames?: ReadonlySet<string> | null;
    needsAttention?: (s: SkillDto) => boolean;
  },
): SkillDto[] {
  const q = filter.query.trim().toLowerCase();
  return skills.filter((sk) => {
    if (filter.targetAgent !== "all" && !sk.apps[filter.targetAgent]) return false;
    if (!matchesSkillSourceFilter(sk, filter.sourceFilter)) return false;
    if (
      filter.projectPath !== "all" &&
      options?.projectSkillNames &&
      !options.projectSkillNames.has(sk.name)
    ) {
      return false;
    }
    if (filter.attentionOnly && options?.needsAttention && !options.needsAttention(sk)) {
      return false;
    }
    if (!q) return true;
    return [sk.name, sk.description, sk.category ?? "", sk.source ?? ""]
      .join("\n")
      .toLowerCase()
      .includes(q);
  });
}

export function filterMcpsBySharedScope(
  servers: readonly McpServerDto[],
  filter: ToolLibrarySharedFilter,
  options?: {
    needsAttention?: (s: McpServerDto) => boolean;
  },
): McpServerDto[] {
  const q = filter.query.trim().toLowerCase();
  return servers.filter((s) => {
    if (filter.targetAgent !== "all" && !s.apps[filter.targetAgent]) return false;
    if (!matchesMcpSourceFilter(s, filter.sourceFilter)) return false;
    if (filter.attentionOnly && options?.needsAttention && !options.needsAttention(s)) {
      return false;
    }
    if (!q) return true;
    const cmdText = s.kind === "stdio" ? `${s.command} ${s.args.join(" ")}` : s.url;
    return (
      s.name.toLowerCase().includes(q) ||
      s.kind.toLowerCase().includes(q) ||
      cmdText.toLowerCase().includes(q)
    );
  });
}

export interface LoadedSessionToolSnapshot {
  skillIds?: string[] | null;
  mcpIds?: string[] | null;
}

export type McpHealthFreshness = "verified" | "stale_check" | "unverified" | "last_failed";

export interface SessionCallableSkillItem {
  skill: SkillDto;
  configLayerLabel: string;
  reloadTimingLabel: string;
  copyStaleWarning: string | null;
}

export interface SessionCallableMcpItem {
  mcp: McpServerDto;
  configLayerLabel: string;
  reloadTimingLabel: string;
  healthFreshness: McpHealthFreshness;
  healthBadge: string | null;
}

export interface SessionPendingReloadToolItem {
  kind: "skill" | "mcp";
  id: string;
  name: string;
  configLayerLabel: string;
  reason: string;
}

export type UnavailableToolReasonKind =
  | "global_disabled"
  | "target_only_checked_global_off"
  | "not_distributed"
  | "project_recommended_only"
  | "missing_dependency"
  | "target_missing_or_disabled"
  | "readonly_blocked"
  | "runtime_start_failed";

export interface SessionUnavailableToolItem {
  kind: "skill" | "mcp";
  id: string;
  name: string;
  reasonKind: UnavailableToolReasonKind;
  configLayerLabel: string;
  reasonLabel: string;
  canJumpToFix: boolean;
}

export interface SessionIsolationNoticeItem {
  mcpId: string;
  mcpName: string;
  agentId: string;
  notice: string;
}

export interface ClassifySessionToolsInput {
  agentId: string;
  sessionRunning: boolean;
  isReadOnlySession?: boolean;
  skills: readonly SkillDto[];
  mcps: readonly McpServerDto[];
  loadedAtSessionStart?: LoadedSessionToolSnapshot | null;
  mcpStartup?: Readonly<Record<string, McpStartupStatus>>;
  mcpDistStatus?: Record<string, Record<string, string>>;
  mcpCmdPathStatus?: Record<string, string>;
  mcpMissingEnvByServer?: Record<string, readonly string[]>;
  skillMissingDepsById?: Record<string, readonly string[]>;
  projectRecommendedSkills?: readonly string[];
  nowMs?: number;
}

export interface SessionToolsClassification {
  callableSkills: SessionCallableSkillItem[];
  callableMcps: SessionCallableMcpItem[];
  pendingReloadItems: SessionPendingReloadToolItem[];
  runtimeUnverifiedItems: SessionPendingReloadToolItem[];
  unavailableItems: SessionUnavailableToolItem[];
  unisolatableGlobalNotices: SessionIsolationNoticeItem[];
}

function evaluateMcpHealthFreshness(
  mcp: McpServerDto,
  nowMs: number,
): { freshness: McpHealthFreshness; badge: string | null } {
  const last = mcp.lastCheck;
  if (!last) {
    return { freshness: "unverified", badge: "检测未确认" };
  }
  if (!last.ok) {
    return { freshness: "last_failed", badge: "上次检测失败" };
  }
  const checkedMs = Date.parse(last.at);
  if (!Number.isFinite(checkedMs) || nowMs - checkedMs > HEALTH_FRESH_WINDOW_MS) {
    return { freshness: "stale_check", badge: "检测已过期" };
  }
  return { freshness: "verified", badge: null };
}

/**
 * 判定当前聊天会话中每个技能与 MCP 服务的真实可用性（V18A / V18B）。
 */
export function classifySessionTools(
  input: ClassifySessionToolsInput,
): SessionToolsClassification {
  const nowMs = input.nowMs ?? Date.now();
  const agentId = input.agentId.trim();
  const recommendedSet = new Set(input.projectRecommendedSkills ?? []);
  const loadedSkills = input.loadedAtSessionStart?.skillIds
    ? new Set(input.loadedAtSessionStart.skillIds)
    : null;
  const loadedMcps = input.loadedAtSessionStart?.mcpIds
    ? new Set(input.loadedAtSessionStart.mcpIds)
    : null;
  const isolatable = SESSION_MCP_ISOLATABLE_AGENTS.has(agentId);

  const callableSkills: SessionCallableSkillItem[] = [];
  const callableMcps: SessionCallableMcpItem[] = [];
  const pendingReloadItems: SessionPendingReloadToolItem[] = [];
  const runtimeUnverifiedItems: SessionPendingReloadToolItem[] = [];
  const unavailableItems: SessionUnavailableToolItem[] = [];
  const unisolatableGlobalNotices: SessionIsolationNoticeItem[] = [];

  for (const skill of input.skills) {
    const distributed = Boolean(skill.apps[agentId]);
    const missingDeps = input.skillMissingDepsById?.[skill.id] ?? [];
    if (!distributed) {
      if (recommendedSet.has(skill.name)) {
        unavailableItems.push({
          kind: "skill",
          id: skill.id,
          name: skill.name,
          reasonKind: "project_recommended_only",
          configLayerLabel: "项目配置仅推荐",
          reasonLabel: "项目步骤推荐，但尚未分发安装到当前 Agent",
          canJumpToFix: true,
        });
      }
      continue;
    }

    if (missingDeps.length > 0) {
      unavailableItems.push({
        kind: "skill",
        id: skill.id,
        name: skill.name,
        reasonKind: "missing_dependency",
        configLayerLabel: "Agent 技能目录",
        reasonLabel: `缺少运行依赖：${missingDeps.join("、")}`,
        canJumpToFix: true,
      });
      continue;
    }

    if (input.sessionRunning && !loadedSkills) {
      runtimeUnverifiedItems.push({ kind: "skill", id: skill.id, name: skill.name,
        configLayerLabel: "Agent 技能目录", reason: "已配置，当前会话未返回加载回执" });
      continue;
    }
    if (input.sessionRunning && loadedSkills && !loadedSkills.has(skill.id)) {
      pendingReloadItems.push({
        kind: "skill",
        id: skill.id,
        name: skill.name,
        configLayerLabel: "Agent 技能目录",
        reason: "已在当前会话启动后启用或修好依赖，需确认重新加载会话后生效",
      });
      continue;
    }

    const isStaleCopy = (skill.staleCopies ?? []).includes(agentId);
    callableSkills.push({
      skill,
      configLayerLabel:
        (skill.appModes ?? {})[agentId] === "copy"
          ? "Agent 独立副本"
          : "Agent 符号链接",
      reloadTimingLabel: input.sessionRunning ? "当前会话已加载" : "首条消息启动即生效",
      copyStaleWarning: isStaleCopy ? "副本落后于技能库最新版" : null,
    });
  }

  for (const mcp of input.mcps) {
    const targetChecked = Boolean(mcp.apps[agentId]);
    if (!mcp.enabled) {
      if (targetChecked) {
        unavailableItems.push({
          kind: "mcp",
          id: mcp.id,
          name: mcp.name,
          reasonKind: "target_only_checked_global_off",
          configLayerLabel: "Mesa 清单总开关已关闭",
          reasonLabel: "目标 Agent 已勾选，但服务总开关已关闭（已从配置文件撤下）",
          canJumpToFix: true,
        });
      }
      continue;
    }

    if (!targetChecked) {
      continue;
    }

    const distState = input.mcpDistStatus?.[mcp.id]?.[agentId];
    if (distState === "missing" || distState === "disabled_externally") {
      unavailableItems.push({
        kind: "mcp",
        id: mcp.id,
        name: mcp.name,
        reasonKind: "target_missing_or_disabled",
        configLayerLabel: "用户级 CLI 配置",
        reasonLabel:
          distState === "missing"
            ? "目标配置文件中的条目已被外部删除"
            : "目标配置文件中的条目已被外部禁用",
        canJumpToFix: true,
      });
      continue;
    }

    const cmdState = input.mcpCmdPathStatus?.[mcp.id];
    const missingEnvs = input.mcpMissingEnvByServer?.[mcp.id] ?? [];
    if (cmdState === "missing" || missingEnvs.length > 0) {
      const reasons: string[] = [];
      if (cmdState === "missing") reasons.push("启动命令路径不存在");
      if (missingEnvs.length > 0) reasons.push(`缺少密钥变量 ${missingEnvs.join("、")}`);
      unavailableItems.push({
        kind: "mcp",
        id: mcp.id,
        name: mcp.name,
        reasonKind: "missing_dependency",
        configLayerLabel: "用户级 CLI 配置",
        reasonLabel: reasons.join("；"),
        canJumpToFix: true,
      });
      continue;
    }

    if (input.isReadOnlySession && !mcp.readonly) {
      if (isolatable) {
        unavailableItems.push({
          kind: "mcp",
          id: mcp.id,
          name: mcp.name,
          reasonKind: "readonly_blocked",
          configLayerLabel: "只读会话策略",
          reasonLabel: "未勾选「只读会话可用」，已在当前只读会话屏蔽",
          canJumpToFix: true,
        });
        continue;
      }
      unisolatableGlobalNotices.push({
        mcpId: mcp.id,
        mcpName: mcp.name,
        agentId,
        notice: `「${mcp.name}」在用户级全局配置中处于启用状态；当前 CLI 不支持会话级强制屏蔽，不能承诺已在只读会话强隔离`,
      });
    }

    const startup = input.sessionRunning && Object.prototype.hasOwnProperty.call(input.mcpStartup ?? {}, mcp.name)
      ? input.mcpStartup?.[mcp.name] : undefined;
    if (startup === "failed" || startup === "cancelled") {
      unavailableItems.push({ kind: "mcp", id: mcp.id, name: mcp.name,
        reasonKind: "runtime_start_failed", configLayerLabel: "当前会话",
        reasonLabel: startup === "failed" ? "会话报告启动失败" : "会话报告启动已取消", canJumpToFix: true });
      continue;
    }
    if (startup === "starting" || (input.sessionRunning && !loadedMcps && startup !== "ready")) {
      runtimeUnverifiedItems.push({ kind: "mcp", id: mcp.id, name: mcp.name,
        configLayerLabel: "用户级 CLI 配置", reason: startup === "starting" ? "当前会话正在启动服务" : "已配置，当前会话未返回加载回执" });
      continue;
    }
    if (input.sessionRunning && loadedMcps && !loadedMcps.has(mcp.id) && startup !== "ready") {
      pendingReloadItems.push({
        kind: "mcp",
        id: mcp.id,
        name: mcp.name,
        configLayerLabel: "用户级 CLI 配置",
        reason: "配置已更新或依赖已修复，需确认重新加载会话后才可调用",
      });
      continue;
    }

    const health = evaluateMcpHealthFreshness(mcp, nowMs);
    callableMcps.push({
      mcp,
      configLayerLabel: "用户级 CLI 配置",
      reloadTimingLabel: input.sessionRunning ? "当前会话已加载" : "新会话启动加载",
      healthFreshness: health.freshness,
      healthBadge: health.badge,
    });
  }

  return {
    callableSkills,
    callableMcps,
    pendingReloadItems,
    runtimeUnverifiedItems,
    unavailableItems,
    unisolatableGlobalNotices,
  };
}

export interface LoadedSessionToolRawCatalog {
  skills: SkillDto[];
  mcps: McpServerDto[];
  mcpDistStatus: Record<string, Record<string, string>>;
  mcpCmdPathStatus: Record<string, string>;
  projectRecommendedSkills: string[];
}

export async function fetchSessionToolRawCatalog(
  projectRoot?: string | null,
): Promise<LoadedSessionToolRawCatalog> {
  const [skills, mcps, mcpDistStatus, mcpCmdPathStatus, projCfg] = await Promise.all([
    invoke<SkillDto[]>("list_skills").catch(() => [] as SkillDto[]),
    invoke<McpServerDto[]>("list_mcp_servers").catch(() => [] as McpServerDto[]),
    invoke<Record<string, Record<string, string>>>("mcp_distribution_status").catch(
      () => ({}) as Record<string, Record<string, string>>,
    ),
    invoke<Record<string, string>>("mcp_command_path_status").catch(
      () => ({}) as Record<string, string>,
    ),
    projectRoot
      ? invoke<ProjectConfigReadDto>("read_project_config", { path: projectRoot }).catch(
          () => null,
        )
      : Promise.resolve(null),
  ]);

  const recSet = new Set<string>();
  if (projCfg?.config) {
    for (const s of projCfg.config.skills ?? []) recSet.add(s);
    for (const st of projCfg.config.steps ?? []) {
      for (const s of st.skills ?? []) recSet.add(s);
    }
  }

  return {
    skills,
    mcps,
    mcpDistStatus,
    mcpCmdPathStatus,
    projectRecommendedSkills: [...recSet],
  };
}
