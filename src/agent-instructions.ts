/**
 * 十家 Agent 独立指令编辑、版本对比与通道投递分级纯逻辑（R13 · V13A / V13B）：
 * - 与后端 `src-tauri/src/agent_instructions.rs` 共读 `tests/fixtures/agent-instruction-channels.json`；
 * - 本地预览全程零网络请求、零模型计费；
 * - 明确区分「系统级追加」「随首条消息附带」「由 CLI 管理」「尚未验证」，绝不把输入框草稿当作系统字段，
 *   也不把专用只读检查路径外推为普通对话的系统级能力；
 * - 识别提示词中试图提权的表述（如「允许联网」「完全访问」）并提示实际权限仅由运行时执行层决定。
 */

export const KNOWN_INSTRUCTION_AGENTS = [
  "claude-code",
  "codex",
  "gemini",
  "qwen",
  "opencode",
  "kimi",
  "codebuddy",
  "cursor",
  "grok",
  "agy",
] as const;

export type InstructionPathKind =
  | "new_chat"
  | "resume_or_fork"
  | "terminal_compat"
  | "headless_inspect";

export const INSTRUCTION_PATH_OPTIONS: readonly {
  id: InstructionPathKind;
  label: string;
}[] = [
  { id: "new_chat", label: "新建普通对话" },
  { id: "resume_or_fork", label: "恢复、分叉或接力" },
  { id: "terminal_compat", label: "终端或兼容路径" },
  { id: "headless_inspect", label: "项目助手、只读会审或无头执行" },
];

export type InstructionDeliveryMode =
  | "system_append"
  | "first_message"
  | "cli_managed"
  | "unverified";

export function deliveryModeLabel(mode: InstructionDeliveryMode): string {
  switch (mode) {
    case "system_append":
      return "系统级追加";
    case "first_message":
      return "随首条消息附带";
    case "cli_managed":
      return "由 CLI 管理";
    case "unverified":
      return "尚未验证";
  }
}

export interface InstructionVersionDto {
  id: string;
  label: string;
  body: string;
  createdAt: number;
  basedOnVersionId?: string | null;
}

export interface AgentInstructionRecordDto {
  agent: string;
  inheritPersonal: boolean;
  requireSystemLevel: boolean;
  body: string;
  activeVersionId: string | null;
  updatedAt: number;
  versions: InstructionVersionDto[];
}

export type ConnectionInstructionMode = "inherit" | "append" | "disable";

export interface ConnectionInstructionOverrideDto {
  profileId: string;
  mode: ConnectionInstructionMode;
  body: string;
  updatedAt: number;
}

export interface AgentInstructionStoreDto {
  personalDefault: string;
  personalUpdatedAt: number;
  agents: Record<string, AgentInstructionRecordDto>;
  connections: Record<string, ConnectionInstructionOverrideDto>;
}

export interface InstructionDeliveryReportDto {
  agent: string;
  pathKind: InstructionPathKind;
  mode: InstructionDeliveryMode;
  modeLabel: string;
  singlePathId: string;
  cliManagedFiles: string[];
  requiresTerminalNotice: string | null;
  mesaSentLayer: string;
  wireAcceptedAs: string;
  complianceNote: string;
  strictBlocked: boolean;
  strictBlockReason: string | null;
}

export interface EffectiveAgentInstructionDto {
  agent: string;
  profileId: string | null;
  personalSegment: string | null;
  agentSegment: string | null;
  connectionSegment: string | null;
  combinedText: string;
  requireSystemLevel: boolean;
  activeVersionId: string | null;
  delivery: InstructionDeliveryReportDto;
}

export function emptyAgentInstructionRecord(agent: string): AgentInstructionRecordDto {
  return {
    agent,
    inheritPersonal: true,
    requireSystemLevel: false,
    body: "",
    activeVersionId: null,
    updatedAt: 0,
    versions: [],
  };
}

export function emptyInstructionStore(): AgentInstructionStoreDto {
  const agents: Record<string, AgentInstructionRecordDto> = {};
  for (const id of KNOWN_INSTRUCTION_AGENTS) {
    agents[id] = emptyAgentInstructionRecord(id);
  }
  return {
    personalDefault: "",
    personalUpdatedAt: 0,
    agents,
    connections: {},
  };
}

export function parseSemverTriplet(raw?: string | null): [number, number, number] | null {
  const text = raw?.trim() ?? "";
  if (!text) return null;
  for (const token of text.split(/[^0-9.]+/)) {
    const parts = token.split(".").filter(Boolean);
    if (parts.length >= 2) {
      const major = Number.parseInt(parts[0]!, 10);
      const minor = Number.parseInt(parts[1]!, 10);
      const patch = parts[2] !== undefined ? Number.parseInt(parts[2]!, 10) : 0;
      if (Number.isFinite(major) && Number.isFinite(minor)) {
        return [major, minor, Number.isFinite(patch) ? patch : 0];
      }
    }
  }
  return null;
}

function verAtLeast(
  ver: [number, number, number] | null,
  min: readonly [number, number, number],
): boolean {
  if (!ver) return false;
  if (ver[0] !== min[0]) return ver[0] > min[0];
  if (ver[1] !== min[1]) return ver[1] > min[1];
  return ver[2] >= min[2];
}

export function cliManagedRuleFiles(agent: string): string[] {
  switch (agent) {
    case "claude-code":
      return ["CLAUDE.md", ".claude/CLAUDE.md"];
    case "codex":
      return ["AGENTS.md"];
    case "gemini":
      return ["GEMINI.md"];
    case "agy":
      return ["AGENTS.md", "GEMINI.md"];
    case "cursor":
      return [".cursor/rules", "AGENTS.md"];
    case "qwen":
      return ["QWEN.md", "AGENTS.md"];
    case "opencode":
    case "kimi":
    case "codebuddy":
    case "grok":
      return ["AGENTS.md"];
    default:
      return [];
  }
}

export interface DeliveryClassifyInput {
  agent: string;
  pathKind: InstructionPathKind;
  accountType: string;
  cliInstalled: boolean;
  cliVersion?: string | null;
  directApiEligible: boolean;
  hasInstructionText: boolean;
  hasRepoRules: boolean;
  requireSystemLevel: boolean;
}

/** 与后端 `agent_instructions::classify_instruction_delivery` 完全同构的十家通道判定 */
export function classifyInstructionDelivery(
  input: DeliveryClassifyInput,
): InstructionDeliveryReportDto {
  const ver = parseSemverTriplet(input.cliVersion);
  const isApi = input.accountType !== "official";
  const managedFiles = cliManagedRuleFiles(input.agent);
  const complianceNote =
    "仅能确认 Mesa 送出位置与协议字段；模型是否完全遵循不能凭单条回复保证，且提示词无法扩大运行时权限";

  let requiresTerminalNotice: string | null = null;
  if (
    input.agent === "codebuddy" &&
    (input.pathKind === "resume_or_fork" || input.pathKind === "terminal_compat")
  ) {
    requiresTerminalNotice = "CodeBuddy 分支与部分恢复流程需切回终端视图交互，Mesa 会提前提示";
  } else if (input.agent === "cursor") {
    requiresTerminalNotice =
      "Cursor 维持原生协议与账号，不为拼接系统字段改走第三方直连；交互提示以终端/ACP 为准";
  }

  let rawMode: InstructionDeliveryMode = "unverified";
  let singlePathId = "unknown_agent";

  if (input.pathKind === "headless_inspect") {
    if (isApi && input.agent !== "cursor" && input.directApiEligible) {
      rawMode = "system_append";
      singlePathId = "direct_llm_system";
    } else if (!input.cliInstalled) {
      rawMode = "unverified";
      singlePathId = "cli_missing";
    } else if (input.agent === "claude-code") {
      rawMode = "system_append";
      singlePathId = "claude_print_append_system";
    } else if (input.agent === "kimi" && verAtLeast(ver, [2, 7, 0])) {
      rawMode = "system_append";
      singlePathId = "kimi_temp_agent_role";
    } else if (input.agent === "codex") {
      rawMode = "first_message";
      singlePathId = "codex_exec_prompt";
    } else if (input.agent === "agy" && verAtLeast(ver, [1, 5, 17])) {
      rawMode = "first_message";
      singlePathId = "agy_readonly_prompt";
    } else if (input.agent === "grok" && verAtLeast(ver, [1, 0, 92])) {
      rawMode = "first_message";
      singlePathId = "grok_readonly_prompt";
    } else if (input.agent === "cursor") {
      rawMode = "unverified";
      singlePathId = "cursor_native_only";
    } else {
      rawMode = "unverified";
      singlePathId = "headless_unverified";
    }
  } else if (input.pathKind === "terminal_compat") {
    if (!input.cliInstalled) {
      rawMode = "unverified";
      singlePathId = "cli_missing";
    } else if (input.agent === "opencode" && !verAtLeast(ver, [1, 19, 3])) {
      rawMode = "unverified";
      singlePathId = "opencode_unverified";
    } else if (input.agent === "cursor" && !ver) {
      rawMode = "unverified";
      singlePathId = "cursor_unverified";
    } else {
      if (!requiresTerminalNotice && (input.agent === "codebuddy" || input.agent === "cursor")) {
        requiresTerminalNotice = "终端兼容路径需在终端视图确认交互提示";
      }
      rawMode = "first_message";
      singlePathId = "pty_tui";
    }
  } else {
    if (!input.cliInstalled) {
      rawMode = "unverified";
      singlePathId = "cli_missing";
    } else {
      switch (input.agent) {
        case "claude-code":
          if (isApi && verAtLeast(ver, [2, 1, 326])) {
            rawMode = "system_append";
            singlePathId = "claude_native_stream_json";
          } else {
            rawMode = "first_message";
            singlePathId = "pty_tui";
          }
          break;
        case "codex":
          rawMode = "first_message";
          singlePathId = verAtLeast(ver, [0, 163, 0]) ? "codex_app_server" : "pty_tui";
          break;
        case "kimi":
          if (verAtLeast(ver, [2, 7, 0])) {
            rawMode = "first_message";
            singlePathId = "acp_prompt";
          } else if (input.pathKind === "new_chat") {
            rawMode = "first_message";
            singlePathId = "pty_tui";
          } else {
            rawMode = "unverified";
            singlePathId = "kimi_resume_unverified";
          }
          break;
        case "agy":
          if (verAtLeast(ver, [1, 5, 17])) {
            rawMode = "first_message";
            singlePathId = "acp_prompt";
          } else if (input.pathKind === "new_chat" && ver) {
            rawMode = "first_message";
            singlePathId = "pty_tui";
          } else {
            rawMode = "unverified";
            singlePathId = "agy_unverified";
          }
          break;
        case "gemini":
          if (verAtLeast(ver, [0, 71, 0])) {
            rawMode = "first_message";
            singlePathId = "acp_prompt";
          } else if (input.pathKind === "new_chat" && ver) {
            rawMode = "first_message";
            singlePathId = "pty_tui";
          } else {
            rawMode = "unverified";
            singlePathId = "gemini_unverified";
          }
          break;
        case "qwen":
          if (verAtLeast(ver, [0, 28, 4])) {
            rawMode = "first_message";
            singlePathId = "acp_prompt";
          } else if (verAtLeast(ver, [0, 25, 2])) {
            rawMode = "first_message";
            singlePathId = "qwen_dual_output";
          } else if (input.pathKind === "new_chat" && ver) {
            rawMode = "first_message";
            singlePathId = "pty_tui";
          } else {
            rawMode = "unverified";
            singlePathId = "qwen_unverified";
          }
          break;
        case "codebuddy":
          if (verAtLeast(ver, [2, 186, 0])) {
            rawMode = "first_message";
            singlePathId = "acp_prompt";
          } else if (input.pathKind === "new_chat" && verAtLeast(ver, [2, 169, 0])) {
            rawMode = "first_message";
            singlePathId = "pty_tui";
          } else {
            rawMode = "unverified";
            singlePathId = "codebuddy_unverified";
          }
          break;
        case "grok":
          if (verAtLeast(ver, [1, 0, 92])) {
            rawMode = "first_message";
            singlePathId = "acp_prompt";
          } else if (input.pathKind === "new_chat" && verAtLeast(ver, [1, 0, 60])) {
            rawMode = "first_message";
            singlePathId = "pty_tui";
          } else {
            rawMode = "unverified";
            singlePathId = "grok_unverified";
          }
          break;
        case "cursor":
          if (verAtLeast(ver, [2026, 11, 0])) {
            rawMode = "first_message";
            singlePathId = "acp_prompt";
          } else {
            rawMode = "unverified";
            singlePathId = "cursor_unverified";
          }
          break;
        case "opencode":
          if (verAtLeast(ver, [2, 0, 0])) {
            rawMode = "first_message";
            singlePathId = "opencode_v2_server";
          } else if (verAtLeast(ver, [1, 19, 3])) {
            rawMode = "first_message";
            singlePathId = "opencode_v1_port";
          } else {
            rawMode = "unverified";
            singlePathId = "opencode_unverified";
          }
          break;
      }
    }
  }

  const mode: InstructionDeliveryMode =
    !input.hasInstructionText && input.hasRepoRules && rawMode !== "unverified"
      ? "cli_managed"
      : rawMode;

  let mesaSentLayer = "";
  let wireAcceptedAs = "";
  switch (mode) {
    case "system_append":
      mesaSentLayer = `Mesa 经 \`${singlePathId}\` 系统参数/字段独立送出`;
      wireAcceptedAs = "接口作为系统级指令字段接收（不混入用户首句）";
      break;
    case "first_message":
      mesaSentLayer = `Mesa 经单一路径 \`${singlePathId}\` 在会话首条用户消息前附带一次`;
      wireAcceptedAs = "接口作为 `user` 角色首轮消息接收（非协议 `system` 字段）";
      break;
    case "cli_managed":
      mesaSentLayer = "Mesa 未额外注入系统指令，交由 CLI 按项目目录规则自行读取";
      wireAcceptedAs = `由 CLI 自行装载目录规则（${managedFiles.join(" / ")}）`;
      break;
    case "unverified":
      mesaSentLayer = "当前通道或 CLI 版本尚未验证可靠系统/首句投递";
      wireAcceptedAs = "未知（未验证请求体落点）";
      break;
  }

  const strictBlocked =
    input.requireSystemLevel && input.hasInstructionText && mode !== "system_append";
  const strictBlockReason = strictBlocked
    ? `当前 Agent 已开启「严格要求系统级投递」，但本次通道（${input.agent} · ${singlePathId}）实际表现为「${deliveryModeLabel(mode)}」，已阻止静默降级发送。请改用支持系统级追加的 API 原生/直连通道，或在 Agent 指令设置中关闭严格系统级要求。`
    : null;

  return {
    agent: input.agent,
    pathKind: input.pathKind,
    mode,
    modeLabel: deliveryModeLabel(mode),
    singlePathId,
    cliManagedFiles: managedFiles,
    requiresTerminalNotice,
    mesaSentLayer,
    wireAcceptedAs,
    complianceNote,
    strictBlocked,
    strictBlockReason,
  };
}

/**
 * 纯本地零费用组合预览（V13A：预览不产生网络请求与模型计费；草稿文本只参与本地预览，绝不伪装成已生效系统字段）。
 */
export function buildLocalInstructionPreview(input: {
  personalDraft: string;
  agentDraft: string;
  inheritPersonal: boolean;
  requireSystemLevel: boolean;
  connectionMode: ConnectionInstructionMode;
  connectionDraft: string;
  projectInstruction?: string | null;
  agent: string;
  profileId: string | null;
  pathKind: InstructionPathKind;
  accountType: string;
  cliInstalled: boolean;
  cliVersion?: string | null;
  directApiEligible: boolean;
  hasRepoRules: boolean;
}): EffectiveAgentInstructionDto & { projectSegment: string | null } {
  const connDisabled = input.connectionMode === "disable";
  const personalSegment =
    !connDisabled && input.inheritPersonal && input.personalDraft.trim()
      ? input.personalDraft.trim()
      : null;
  const agentSegment =
    !connDisabled && input.agentDraft.trim() ? input.agentDraft.trim() : null;
  const connectionSegment =
    input.connectionMode === "append" && input.connectionDraft.trim()
      ? input.connectionDraft.trim()
      : null;
  const projectSegment = input.projectInstruction?.trim() || null;

  const blocks = [
    personalSegment,
    agentSegment,
    connectionSegment,
    projectSegment,
  ].filter((x): x is string => Boolean(x));
  const combinedText = blocks.join("\n\n");

  const delivery = classifyInstructionDelivery({
    agent: input.agent,
    pathKind: input.pathKind,
    accountType: input.accountType,
    cliInstalled: input.cliInstalled,
    cliVersion: input.cliVersion,
    directApiEligible: input.directApiEligible,
    hasInstructionText: combinedText.length > 0,
    hasRepoRules: input.hasRepoRules,
    requireSystemLevel: input.requireSystemLevel,
  });

  return {
    agent: input.agent,
    profileId: input.profileId,
    personalSegment,
    agentSegment,
    connectionSegment,
    projectSegment,
    combinedText,
    requireSystemLevel: input.requireSystemLevel,
    activeVersionId: null,
    delivery,
  };
}

export type InstructionNavFilter = "all" | "installed" | "configured" | "needs_repair";

export interface InstructionAgentNavItem {
  id: string;
  label: string;
  installed: boolean;
  configured: boolean;
  needsRepair: boolean;
}

/** 左栏筛选：按「已安装 / 已配置 / 需修复 / 全部」过滤十家 Agent（§05） */
export function filterAgentsForInstructionNav(
  items: readonly InstructionAgentNavItem[],
  filter: InstructionNavFilter,
): InstructionAgentNavItem[] {
  switch (filter) {
    case "installed":
      return items.filter((i) => i.installed);
    case "configured":
      return items.filter((i) => i.configured);
    case "needs_repair":
      return items.filter((i) => i.needsRepair);
    case "all":
      return [...items];
  }
}

export interface InstructionDiffLine {
  kind: "same" | "add" | "del";
  text: string;
}

/** 两个指令版本之间的行级对照差异 */
export function diffInstructionLines(
  oldText: string,
  newText: string,
): InstructionDiffLine[] {
  const a = oldText.replace(/\r\n/g, "\n").split("\n");
  const b = newText.replace(/\r\n/g, "\n").split("\n");
  if (a.length === 1 && a[0] === "" && b.length === 1 && b[0] === "") return [];
  const dp: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i]![j] =
        a[i] === b[j]
          ? (dp[i + 1]?.[j + 1] ?? 0) + 1
          : Math.max(dp[i + 1]?.[j] ?? 0, dp[i]?.[j + 1] ?? 0);
    }
  }
  const out: InstructionDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      if (a[i] !== "" || a.length > 1 || b.length > 1) {
        out.push({ kind: "same", text: a[i]! });
      }
      i++;
      j++;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      if (a[i] !== "" || a.length > 1) out.push({ kind: "del", text: a[i]! });
      i++;
    } else {
      if (b[j] !== "" || b.length > 1) out.push({ kind: "add", text: b[j]! });
      j++;
    }
  }
  while (i < a.length) {
    if (a[i] !== "" || a.length > 1) out.push({ kind: "del", text: a[i]! });
    i++;
  }
  while (j < b.length) {
    if (b[j] !== "" || b.length > 1) out.push({ kind: "add", text: b[j]! });
    j++;
  }
  return out;
}

const PRIVILEGE_PHRASES: readonly [RegExp, string][] = [
  [/允许联网|开启联网|自由联网|allow\s+network/i, "允许联网"],
  [/完全访问|跳过审批|免审批|无需批准|full\s+access|bypass\s+permission/i, "跳过审批 / 完全访问"],
  [/可写全盘|访问任意目录|读写任意路径/i, "跨目录读写"],
];

/**
 * 检测指令草稿中试图扩大运行时权限的语句（§05：指令编辑不能提权，提示词写「允许联网」不会授权联网）。
 */
export function detectInstructionPrivilegeOverreach(text: string): string[] {
  if (!text.trim()) return [];
  const hits: string[] = [];
  for (const [re, label] of PRIVILEGE_PHRASES) {
    if (re.test(text)) hits.push(label);
  }
  return hits;
}
