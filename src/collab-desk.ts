/**
 * 多栏协作桌（真多输入框 + Agent 自主跨栏指挥）纯逻辑与后端协议镜像（设计稿 docs/design-collab-desk.md）。
 *
 * 与 `src-tauri/src/desk_broker.rs` 共用同一套 camelCase DTO 字段。
 */

import type { ExpertTeamViewModel } from "./expert-teams.ts";
import type { ChatMessageDto, Profile } from "./types.ts";

export const MAX_DESK_PANES = 4;
export const DEFAULT_DESK_MAX_ROUNDS = 6;
export const DESK_ROUND_INCREMENT = 6;
export const DESK_OPEN_PRESET_EVENT = "mesa:open-collab-desk-preset";
const DESK_SAVED_PRESETS_KEY = "ccode.collabDesk.savedPresets.v1";
const MAX_SAVED_DESK_PRESETS = 6;

export type DeskMode = "confirm" | "auto";

export interface DeskPaneConfig {
  tabId: string;
  alias: string;
  canCommand: boolean;
  branch?: string | null;
  /** 可选：来自专家团预设的该栏岗位职责说明（首句自动带入一次） */
  roleInstruction?: string | null;
}

export interface DeskPaneSnapshot {
  tabId: string;
  alias: string;
  canCommand: boolean;
  agentId: string;
  model: string;
  cwd: string;
  branch: string | null;
  running: boolean;
  busy: boolean;
  awaitingConfirm: boolean;
  lastReply: string;
}

export interface DeskStateSnapshot {
  active: boolean;
  deskId: string;
  mode: DeskMode;
  allowAllCommand: boolean;
  paused: boolean;
  roundCount: number;
  maxRounds: number;
  panes: DeskPaneSnapshot[];
}

export interface DeskPendingDelivery {
  deliveryId: string;
  deskId: string;
  fromTabId: string;
  fromAlias: string;
  targetTabId: string;
  targetAlias: string;
  message: string;
  roundNumber: number;
  maxRounds: number;
  wait: boolean;
}

export interface DeskActiveDelivery {
  deliveryId: string;
  fromTabId: string;
  fromAlias: string;
  targetTabId: string;
  targetAlias: string;
  roundNumber: number;
  maxRounds: number;
  startedAt: number;
  baselineMsgCount: number;
  seenWorking: boolean;
}

export type DeskHistoryStatus =
  | "completed"
  | "dispatched"
  | "rejected"
  | "paused"
  | "error"
  | "timeout";

export interface DeskHistoryEntry {
  deliveryId: string;
  deskId: string;
  roundNumber: number;
  fromTabId: string;
  fromAlias: string;
  targetTabId: string;
  targetAlias: string;
  status: DeskHistoryStatus;
  messagePreview: string;
  replyPreview: string;
  changedFiles: string;
  error?: string | null;
  elapsedMs: number;
  finishedAt: number;
}

/** 将跨栏耗时毫秒格式化为简洁中文读数（如 0.4s / 12.3s / 1m 8s） */
export function formatDeskElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "<1s";
  if (ms < 1000) return `${Math.max(0.1, ms / 1000).toFixed(1)}s`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const m = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
}

const AGENT_SHORT_ALIASES: Record<string, string> = {
  agy: "Agy",
  "claude-code": "Claude",
  codex: "Codex",
  gemini: "Gemini",
  kimi: "Kimi",
  qwen: "Qwen",
  grok: "Grok",
  opencode: "OpenCode",
  codebuddy: "CodeBuddy",
  cursor: "Cursor",
};

/** 为协作桌栏位生成简短不重复的默认昵称（如 Agy / Claude / Codex） */
export function defaultPaneAlias(
  agentId: string | null | undefined,
  fallbackTitle: string | null | undefined,
  existingAliases: readonly string[],
): string {
  const base =
    (agentId && AGENT_SHORT_ALIASES[agentId]) ||
    (fallbackTitle?.trim().replace(/\s+/g, "-").slice(0, 12) || "对话");
  const used = new Set(existingAliases.map((s) => s.trim().toLowerCase()));
  if (!used.has(base.toLowerCase())) return base;
  for (let i = 2; i <= 20; i += 1) {
    const cand = `${base}-${i}`;
    if (!used.has(cand.toLowerCase())) return cand;
  }
  return `${base}-${Date.now().toString().slice(-3)}`;
}

/** 抽取某栏对话流中最新一条助手正文回复（供跨栏回传与 read 接口） */
export function extractLatestAssistantReply(messages: readonly ChatMessageDto[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m.role !== "assistant" || m.queued) continue;
    const text = m.blocks
      .filter((b) => b.kind === "text")
      .map((b) => b.text.trim())
      .filter(Boolean)
      .join("\n\n")
      .trim();
    if (text) return text;
  }
  return "";
}

/** 计算对话消息流中已落盘的助手回复条数（判断目标栏是否产出了新一轮回答） */
export function countAssistantReplies(messages: readonly ChatMessageDto[]): number {
  let n = 0;
  for (const m of messages) {
    if (m.role !== "assistant" || m.queued) continue;
    if (m.blocks.some((b) => b.kind === "text" && b.text.trim().length > 0)) {
      n += 1;
    }
  }
  return n;
}

/**
 * 为具备跨栏指挥权的栏位拼接首句协作简报（仅在当前协作桌首次发话时自动附带一次），
 * 让 Agent 立刻清楚同桌有哪些栏位以及如何用 `$MESA_DESK_TOOL desk send` 指挥同伴并同步拿到结果。
 */
export function buildDeskBriefingPrompt(
  me: DeskPaneConfig,
  allPanes: readonly DeskPaneSnapshot[],
  mode: DeskMode,
  allowAllCommand: boolean,
  isWindows = false,
): string {
  if (!allowAllCommand && !me.canCommand) return "";
  const peers = allPanes.filter((p) => p.tabId !== me.tabId);
  if (peers.length === 0) return "";
  const peerLines = peers.map((p) => {
    const modelPart = p.model ? `/${p.model}` : "";
    const branchPart = p.branch ? `，分支 ${p.branch}` : "";
    const rolePart = allowAllCommand || p.canCommand ? "可指挥" : "同伴";
    return `- 「${p.alias}」（${p.agentId}${modelPart}${branchPart} · ${rolePart}）`;
  });
  const toolCmd = isWindows ? `& $env:MESA_DESK_TOOL` : `"$MESA_DESK_TOOL"`;
  const modeHint = mode === "auto" ? "自动指挥" : "派活先由用户点放行";
  const dutyLine = me.roleInstruction?.trim()
    ? `你的本栏岗位职责：${me.roleInstruction.trim()}\n`
    : "";
  return (
    `[Mesa 多栏协作桌环境：你当前位于「${me.alias}」栏，拥有跨栏指挥权，当前模式：${modeHint}]\n` +
    dutyLine +
    `同桌同伴栏位（各自都是独立完整会话）：\n` +
    `${peerLines.join("\n")}\n` +
    `你可以直接运行以下命令与同伴实时联动，无需让用户手动复制粘贴：\n` +
    `- 查看同桌实时状态：${toolCmd} desk list\n` +
    `- 只读查看对方最新结论与改动：${toolCmd} desk read <对方昵称>\n` +
    `- 向对方提问、讨论方案或分派开发/测试任务并同步等待其完成后的真实回复与改动摘要：${toolCmd} desk send <对方昵称> "<消息内容>"\n` +
    `若需要跨栏商讨或派活，请直接调用上述命令推进；拿到结果后如测试失败或有遗漏可继续发指令纠偏，完成后向用户汇总。\n` +
    `[协作桌环境说明结束]\n\n`
  );
}

/** 为带有专家团岗位说明的非指挥栏在首句附带简洁职责声明（仅附带一次） */
export function buildPaneRoleBriefing(alias: string, roleInstruction?: string | null): string {
  const duty = roleInstruction?.trim();
  if (!duty) return "";
  return `[Mesa 多栏协作桌 · 你当前负责「${alias}」岗位：${duty}]\n\n`;
}

/** 包装跨栏送达目标栏的消息抬头，让用户与目标 Agent 一眼看清来源和轮次 */
export function formatIncomingDeskMessage(
  fromAlias: string,
  roundNumber: number,
  maxRounds: number,
  message: string,
): string {
  return `[来自同桌「${fromAlias}」的跨栏指令 · 第 ${roundNumber}/${maxRounds} 轮]\n${message.trim()}`;
}

/** 栏头「把最新回复转给同伴」的一键包装文案 */
export function buildManualForwardText(
  fromAlias: string,
  replyText: string,
  intent: "review" | "work" | "plain",
): string {
  const body = replyText.trim();
  if (!body) return "";
  if (intent === "review") {
    return `以下是同桌「${fromAlias}」刚给出的内容，请你审阅并指出风险、漏洞或改进建议：\n\n${body}`;
  }
  if (intent === "work") {
    return `以下是同桌「${fromAlias}」定下的方案，请你按此落实修改并跑对应验证，完成后汇报改动与结果：\n\n${body}`;
  }
  return `[转自同桌「${fromAlias}」]\n${body}`;
}

export interface DeskLaunchSlotDraft {
  id: string;
  alias: string;
  roleLabel: string;
  /** 可选：来自专家团预设的该栏岗位职责说明 */
  roleInstruction?: string;
  canCommand: boolean;
  permission: "discuss" | "ask" | "auto";
  agentId: string;
  profileId: string;
  model: string;
  /** 可选：为动手栏新建独立 Git 分支工作树 */
  isolateWorktree: boolean;
  /** 若选择直接拉入已打开的标签则填 tabId，否则新开标签 */
  existingTabId: string | null;
}

export interface SavedDeskPreset {
  id: string;
  name: string;
  mode: DeskMode;
  allowAllCommand: boolean;
  slots: Array<{
    alias: string;
    roleLabel: string;
    roleInstruction?: string;
    canCommand: boolean;
    permission: "discuss" | "ask" | "auto";
    agentId: string;
    profileId: string;
    model: string;
    isolateWorktree: boolean;
  }>;
  savedAt: number;
}

/**
 * 为「一键开协作桌」自动预填推荐的三栏（或两栏）配置：
 * 优先按 Agy（指挥）→ Claude（审稿只读）→ Codex（独立分支动手）配齐，缺哪家自动顺延到已有连接。
 */
export function buildPresetDeskSlots(
  profiles: readonly Profile[],
  count: 2 | 3,
): DeskLaunchSlotDraft[] {
  const usable = profiles.filter((p) => !p.slotMissing);
  const pickFor = (preferredAgents: string[], fallbackIdx: number): Profile | null => {
    for (const ag of preferredAgents) {
      const hit = usable.find((p) => p.agent === ag);
      if (hit) return hit;
    }
    return usable[fallbackIdx % Math.max(1, usable.length)] ?? null;
  };

  const p1 = pickFor(["agy", "claude-code", "codex", "gemini"], 0);
  const p2 = pickFor(["claude-code", "gemini", "kimi", "codex"], 1);
  const p3 = pickFor(["codex", "claude-code", "opencode", "qwen"], 2);

  const aliases: string[] = [];
  const makeSlot = (
    id: string,
    prof: Profile | null,
    roleLabel: string,
    canCommand: boolean,
    permission: "discuss" | "ask" | "auto",
    isolateWorktree: boolean,
  ): DeskLaunchSlotDraft => {
    const agentId = prof?.agent ?? "claude-code";
    const alias = defaultPaneAlias(agentId, roleLabel, aliases);
    aliases.push(alias);
    return {
      id,
      alias,
      roleLabel,
      canCommand,
      permission,
      agentId,
      profileId: prof?.id ?? "",
      model: prof?.models?.[0] ?? "",
      isolateWorktree,
      existingTabId: null,
    };
  };

  if (count === 2) {
    return [
      makeSlot("s1", p1, "主指挥", true, "auto", false),
      makeSlot("s2", p2, "商讨审稿", false, "discuss", false),
    ];
  }
  return [
    makeSlot("s1", p1, "主指挥", true, "auto", false),
    makeSlot("s2", p2, "审稿把关", false, "discuss", false),
    makeSlot("s3", p3, "动手施工", false, "auto", true),
  ];
}

/** 校验并裁剪协作桌栏位列表（保留 1..MAX_DESK_PANES 个有效且不重复的 tabId） */
export function sanitizeDeskPaneIds(
  activeId: string,
  extraTabIds: readonly string[],
  openTabIds: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (id: string) => {
    if (!id || seen.has(id) || !openTabIds.has(id) || out.length >= MAX_DESK_PANES) return;
    seen.add(id);
    out.push(id);
  };
  push(activeId);
  for (const id of extraTabIds) push(id);
  return out;
}

/**
 * 将「专家团」模板一键映射为 2～4 栏协作桌配置：
 * - 岗位并行团（如软件研发专家团 / 项目策划与交付团）：逐岗映射，只读顾问走 discuss，代码动手岗位默认勾独立 Git 分支；
 * - 科研流程团：取关键主线步骤（最多 3 栏）+ 只读审稿把关（共 ≤4 栏），首栏默认持指挥权。
 */
export function buildDeskSlotsFromExpertTeam(
  team: Pick<ExpertTeamViewModel, "id" | "source" | "workMode" | "name" | "members" | "roleExperts">,
  profiles: readonly Profile[],
): DeskLaunchSlotDraft[] {
  const usable = profiles.filter((p) => !p.slotMissing);
  const pickFor = (preferred: string[], idx: number): Profile | null => {
    for (const ag of preferred) {
      const hit = usable.find((p) => p.agent === ag);
      if (hit) return hit;
    }
    return usable[idx % Math.max(1, usable.length)] ?? null;
  };
  const prefByIndex: string[][] = [
    ["agy", "claude-code", "codex", "gemini"],
    ["codex", "claude-code", "opencode", "qwen"],
    ["claude-code", "gemini", "kimi", "codex"],
    ["codex", "qwen", "claude-code", "agy"],
  ];

  const usedAliases: string[] = [];
  const nextAlias = (raw: string) => {
    const clean = raw.trim().slice(0, 12) || "成员";
    const low = clean.toLowerCase();
    if (!usedAliases.some((x) => x.toLowerCase() === low)) {
      usedAliases.push(clean);
      return clean;
    }
    let k = 2;
    while (usedAliases.some((x) => x.toLowerCase() === `${low}-${k}`)) k += 1;
    const cand = `${clean}-${k}`;
    usedAliases.push(cand);
    return cand;
  };

  if (team.source === "role" && team.roleExperts && team.roleExperts.length >= 2) {
    return team.roleExperts.slice(0, MAX_DESK_PANES).map((exp, idx) => {
      const isAdvisor = exp.role !== "specialist" || exp.permission === "discuss";
      const prof = pickFor(
        isAdvisor ? ["claude-code", "agy", "gemini", "kimi"] : prefByIndex[idx % prefByIndex.length],
        idx,
      );
      return {
        id: `team-${exp.id}-${idx}`,
        alias: nextAlias(exp.name),
        roleLabel: isAdvisor ? `${exp.name} · 只读` : `${exp.name} · 动手`,
        roleInstruction: (exp.instructions || exp.summary || "").trim().slice(0, 260),
        canCommand: idx === 0,
        permission: isAdvisor ? "discuss" : "auto",
        agentId: prof?.agent ?? "claude-code",
        profileId: prof?.id ?? "",
        model: prof?.models?.[0] ?? "",
        isolateWorktree: !isAdvisor && team.workMode === "coding",
        existingTabId: null,
      };
    });
  }

  const members = team.members.slice(0, MAX_DESK_PANES - 1);
  const out: DeskLaunchSlotDraft[] = members.map((m, idx) => {
    const prof = pickFor(prefByIndex[idx % prefByIndex.length], idx);
    return {
      id: `step-${idx}`,
      alias: nextAlias(m.shortName || m.name),
      roleLabel: m.name,
      roleInstruction: (m.roleSummary || m.briefOneLine || "").trim().slice(0, 240),
      canCommand: idx === 0,
      permission: "auto",
      agentId: prof?.agent ?? "claude-code",
      profileId: prof?.id ?? "",
      model: prof?.models?.[0] ?? "",
      isolateWorktree: false,
      existingTabId: null,
    };
  });
  // 科研流程团末尾补一位只读审稿把关栏，形成「推进 + 审稿」闭环
  if (out.length < MAX_DESK_PANES) {
    const revProf = pickFor(["claude-code", "gemini", "agy", "kimi"], out.length);
    out.push({
      id: "step-reviewer",
      alias: nextAlias("审稿把关"),
      roleLabel: "审稿人 · 只读",
      roleInstruction: "只读审阅同桌产出的方案、文献依据、逻辑与格式，按严重度提出可操作修改意见，绝不改文件。",
      canCommand: false,
      permission: "discuss",
      agentId: revProf?.agent ?? "claude-code",
      profileId: revProf?.id ?? "",
      model: revProf?.models?.[0] ?? "",
      isolateWorktree: false,
      existingTabId: null,
    });
  }
  return out;
}

/** 读取用户保存在本机的常用协作桌配置（不含任何密钥） */
export function loadSavedDeskPresets(): SavedDeskPreset[] {
  try {
    const raw = localStorage.getItem(DESK_SAVED_PRESETS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (x): x is SavedDeskPreset =>
          Boolean(x && typeof x.id === "string" && typeof x.name === "string" && Array.isArray(x.slots) && x.slots.length >= 2),
      )
      .slice(0, MAX_SAVED_DESK_PRESETS);
  } catch {
    return [];
  }
}

/** 新增或按名称覆盖保存一套常用协作桌配置 */
export function saveDeskPreset(
  name: string,
  mode: DeskMode,
  allowAllCommand: boolean,
  slots: readonly DeskLaunchSlotDraft[],
): SavedDeskPreset[] {
  const cleanName = name.trim().slice(0, 24);
  if (!cleanName || slots.length < 2) return loadSavedDeskPresets();
  const existing = loadSavedDeskPresets();
  const nextEntry: SavedDeskPreset = {
    id: `preset-${Date.now().toString(36)}`,
    name: cleanName,
    mode,
    allowAllCommand,
    slots: slots.slice(0, MAX_DESK_PANES).map((s) => ({
      alias: s.alias.trim() || "对话",
      roleLabel: s.roleLabel,
      roleInstruction: s.roleInstruction,
      canCommand: s.canCommand,
      permission: s.permission,
      agentId: s.agentId,
      profileId: s.profileId,
      model: s.model,
      isolateWorktree: s.isolateWorktree,
    })),
    savedAt: Date.now(),
  };
  const deduped = existing.filter((p) => p.name.toLowerCase() !== cleanName.toLowerCase());
  const next = [nextEntry, ...deduped].slice(0, MAX_SAVED_DESK_PRESETS);
  try {
    localStorage.setItem(DESK_SAVED_PRESETS_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
  return next;
}

/** 删除一套已保存的常用协作桌 */
export function deleteSavedDeskPreset(presetId: string): SavedDeskPreset[] {
  const next = loadSavedDeskPresets().filter((p) => p.id !== presetId);
  try {
    localStorage.setItem(DESK_SAVED_PRESETS_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
  return next;
}

/** 将已保存的常用桌还原为可编辑的栏位草稿（自动兼容已删连接的平滑回落） */
export function applySavedPresetToSlots(
  preset: SavedDeskPreset,
  profiles: readonly Profile[],
): DeskLaunchSlotDraft[] {
  const usable = profiles.filter((p) => !p.slotMissing);
  return preset.slots.slice(0, MAX_DESK_PANES).map((s, idx) => {
    const matched =
      usable.find((p) => p.id === s.profileId) ??
      usable.find((p) => p.agent === s.agentId) ??
      usable[idx % Math.max(1, usable.length)] ??
      null;
    const model =
      matched && s.model && matched.models.includes(s.model)
        ? s.model
        : s.model || matched?.models?.[0] || "";
    return {
      id: `saved-${idx}-${Date.now().toString(36)}`,
      alias: s.alias,
      roleLabel: s.roleLabel,
      roleInstruction: s.roleInstruction,
      canCommand: s.canCommand,
      permission: s.permission,
      agentId: matched?.agent ?? s.agentId,
      profileId: matched?.id ?? "",
      model,
      isolateWorktree: s.isolateWorktree,
      existingTabId: null,
    };
  });
}

let pendingDeskTeamId: string | null = null;

/** 跨页请求：从专家团页点击「摆上多栏协作桌」后通知运行页打开并预填该团 */
export function requestOpenCollabDeskWithTeam(teamId: string): void {
  pendingDeskTeamId = teamId;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(DESK_OPEN_PRESET_EVENT, { detail: { teamId } }));
  }
}

export function consumePendingDeskTeamId(): string | null {
  const val = pendingDeskTeamId;
  pendingDeskTeamId = null;
  return val;
}
