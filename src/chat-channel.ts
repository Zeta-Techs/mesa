/**
 * 聊天层结构化旁路（docs/design-chat-structured-channels.md）的前端纯逻辑：后端 chat_channel.rs 把各家 CLI 自己吐的
 * 结构化事件统一成一份快照（`chat-channel-<tabId>` 事件），这里把它翻成聊天层要的东西——跟着换会话文件、
 * 回合状态 → 标签注意力、实时文字、「等你决定」卡的内容与按钮。
 *
 * 优先级：旁路说了算的事，读会话文件 / 读屏的推断只补空缺（旁路没接上的家照旧走原来那套）。
 */
import type { PlanQuotaWindowDto } from "./types.ts";
import { samePath } from "./path-utils.ts";
import { describeTurnFailure } from "./turn-failure.ts";
import { lineDiff, parsePatch, unwrapPowerShell, type DiffLine } from "./tool-activity.ts";

/** program-status = CLI 自己写进终端流的状态（OSC 7501 的 program_status.rs，或窗口标题的 title_status.rs）：没有别的旁路时用 */
export type ChannelKind = "hooks" | "qwen" | "opencode" | "codex" | "program-status" | "acp" | "claude-native";

/**
 * 这条旁路的审批只是「在等确认」的信号，答不了、也不带菜单（hooks、程序状态）：卡片按屏上菜单原文给按钮，
 * 答了没有由屏上输入框回来判断
 */
export function channelInfersApproval(snap: Pick<ChatChannelSnapshot, "kind"> | null | undefined): boolean {
  return snap?.kind === "hooks" || snap?.kind === "program-status";
}

export interface ChannelTurn {
  seq: number;
  status: "running" | "awaiting_approval" | "completed" | "failed" | "cancelled";
  stopReason: string | null;
  error?: string | null;
  startedAt: number;
  endedAt: number | null;
}

export interface ChannelApprovalChoice {
  id: string;
  label: string;
  kind: ChannelReplyDecision;
  persistent?: boolean;
  title?: string | null;
  receipt?: string | null;
  primary?: boolean;
}

export interface ChannelApproval {
  requestId: string | null;
  /** 可经 CLI 官方通道从聊天层答（Qwen / OpenCode / Codex）；false = 只能在终端菜单里答 */
  replyable: boolean;
  toolName: string | null;
  kind: "execute" | "edit" | "read" | "fetch" | "other";
  command: string | null;
  path: string | null;
  oldText: string | null;
  newText: string | null;
  diff: string | null;
  detail: string | null;
  alwaysLabel: string | null;
  /** 结构化审批选项（Codex 命令前缀 / 网络规则等）：非空时优先按它直接渲染并按精确 id 回传 */
  choices?: ChannelApprovalChoice[];
  /** Claude 计划模式出完方案、问要不要开工（ExitPlanMode）时的方案原文（Markdown）；旧版后端没有这个字段 */
  plan?: string | null;
  /** 原生模式 Claude 的提问表单（AskUserQuestion 的 questions 原样，native-ask.ts 解析） */
  questions?: unknown;
  /** 谁要的：子 Agent 时是「子 Agent「任务名」」，主对话自己要的没有 */
  origin?: string | null;
}

export interface ChannelFallback {
  kind: "auth" | "compat";
  reason: string;
}

/** 原生运行时在当前会话里通告的模型 / 思考档与原地热切能力（ACP / Claude 原生） */
export interface ChannelNativeConfig {
  model?: string | null;
  models?: string[];
  canSetModel: boolean;
  effort?: string | null;
  effortOptions?: string[];
  canSetEffort: boolean;
}

/** 原生协议上报的动态斜杠命令（ACP available_commands_update / Claude init） */
export interface ChannelCommand {
  name: string;
  description?: string | null;
  inputHint?: string | null;
}

/** 原生协议实时计划条目（ACP plan / plan_update） */
export interface ChannelPlanEntry {
  text: string;
  status: "pending" | "in_progress" | "completed";
  priority?: string | null;
}

/** 原生协议实时上下文用量（ACP usage_update） */
export interface ChannelUsage {
  used: number;
  size?: number | null;
}

/** 原生实时工具流里的结构化文件差异（ACP diff） */
export interface ChannelLiveToolDiff {
  path: string;
  oldText?: string | null;
  newText?: string | null;
}

/** 原生活跃回合实时工具调用条目（含流式输出尾段、文件 diff 与子 Agent 归属） */
export interface ChannelLiveTool {
  callId: string;
  parentId?: string | null;
  name: string;
  input: string;
  status: "running" | "completed" | "failed" | "cancelled";
  outputTail?: string | null;
  diff?: ChannelLiveToolDiff | null;
  startedAt: number;
  endedAt?: number | null;
}

/** 原生通道报的一个后台任务（命令 / 子 Agent），状态以它为准 */
export interface ChannelBackgroundTask {
  id: string;
  /** 起它的那次工具调用 */
  toolUseId?: string;
  kind: "command" | "agent";
  title: string;
  detail?: string;
  status: "running" | "completed" | "failed" | "cancelled";
  output?: string;
  /** false = 占着回合的前台那一步，只为给它一个停止按钮 */
  background: boolean;
  startedAt?: number;
  endedAt?: number;
}

/** 各家原生通道多给的东西（后端 chat_channel/extras.rs），没有的字段不带 */
export interface ChannelExtras {
  tasks?: ChannelBackgroundTask[];
  /** CLI 自己给的会话选项（模型、思考档、权限档之外的），怎么写见 session-options.ts */
  options?: ChannelSessionOption[];
  /** 模型 id → 附注（CodeBuddy 的积分倍率） */
  modelNotes?: Readonly<Record<string, string>>;
  /** CLI 猜的下一句（Qwen Code） */
  suggestion?: string;
  /** 正在盯的目标（Codex / Qwen Code）：CLI 会自己一轮接一轮做 */
  goal?: ChannelGoal;
  /** 生成中能插话（Kimi / Grok / CodeBuddy / Qwen；Claude、Codex、OpenCode 另有自己的通道，不看这项） */
  canSteer?: boolean;
  /** 这段对话退回过几次：变了就整份重读会话记录 */
  rewinds?: number;
  /** 对话进行中 CLI 推来的套餐额度（只有变了的窗口） */
  quota?: PlanQuotaWindowDto[];
  /** `!` 命令能经接口跑（Codex / OpenCode）；其余照旧交给终端 */
  canShell?: boolean;
  /** 这段对话的费用，CLI 按标价自己估的 */
  cost?: ChannelCost;
}

export interface ChannelCost {
  amount: number;
  currency: string;
}

/** 费用怎么写：不到一分写「不到」，不四舍五入成 0 */
export function formatCost(cost: ChannelCost): string {
  const unit = cost.currency === "USD" ? "$" : cost.currency === "CNY" ? "¥" : `${cost.currency} `;
  return cost.amount < 0.01 ? `不到 ${unit}0.01` : `${unit}${cost.amount.toFixed(2)}`;
}

export interface ChannelGoal {
  objective: string;
  status: "active" | "paused" | "blocked" | "limited" | "complete";
  tokensUsed?: number;
  tokenBudget?: number;
  seconds?: number;
  reason?: string;
}

export interface ChannelSessionOption {
  id: string;
  name: string;
  description?: string;
  value: string;
  choices: { value: string; name: string; description?: string }[];
}

export type McpStartupStatus = "starting" | "ready" | "failed" | "cancelled";

export interface ChatChannelSnapshot {
  tabId: string;
  agent: string;
  kind: ChannelKind;
  connection?: "connecting" | "connected" | "disconnected" | null;
  sessionId: string | null;
  transcriptPath: string | null;
  sessionSeq: number;
  sessionSource: string | null;
  turn: ChannelTurn | null;
  approval: ChannelApproval | null;
  liveText: string | null;
  notice: { seq: number; text: string } | null;
  /** 原生模式启动阶段失败时通知前端自动回落（auth 引去登录 / compat 自动改用兼容模式重开） */
  fallback?: ChannelFallback | null;
  /** 原生运行时会话内模型 / 思考档与可热切能力（旧版后端没有） */
  nativeConfig?: ChannelNativeConfig | null;
  /** 原生协议通告的动态斜杠命令清单（旧版后端没有） */
  commands?: ChannelCommand[];
  mcpStartup?: Readonly<Record<string, McpStartupStatus>>;
  /** 原生协议当前回合实时计划（旧版后端没有） */
  plan?: ChannelPlanEntry[];
  /** 此刻的权限档（ACP 家报的，在对话里用命令换了也跟得上）；没报、对不上 Mesa 哪一档时没有 */
  tier?: "discuss" | "ask" | "auto" | "full";
  /** 原生协议实时上下文用量（旧版后端没有） */
  usage?: ChannelUsage | null;
  /** 原生活跃回合实时工具时间线（旧版后端没有） */
  liveTools?: ChannelLiveTool[];
  /** 正在跑的工具（最近开始、还没结束的那个；input 是参数 JSON，已截断脱敏）；没有为 null */
  activity: { name: string; input: string; startedAt: number } | null;
  /** 当前并行在跑的全部工具（按开始先后，最多 8 条）；旧版后端没有该字段 */
  activities?: Array<{ name: string; input: string; startedAt: number }>;
  /** 这一段思考的摘要（Codex 推理摘要、Qwen / OpenCode 思考增量）；工具开始或正文开始写就清掉 */
  thinking: string | null;
  /** CLI 自己报的一句现状（程序状态旁路的 msg，如 Grok「Connection failed | Retrying (1/15)」）；回合开始 / 结束清掉 */
  statusLine?: string | null;
  retry?: string | null;
  /** 结构化通道（ACP / Claude 原生 / Codex / Qwen / OpenCode）这一段思考的实时原文（最近一截，已脱敏）：正文出来前照思考预览框流式显示；旧版后端没有 */
  thinkingLive?: string | null;
  /** 这个进程里起过几个后台任务（run_in_background 的命令 / 子 Agent、Claude 的 Monitor）；看不到工具参数的旁路为 0；旧版后端没有 */
  backgroundStarted?: number;
  /** 各家原生通道多给的：后台任务真实状态等；旧版后端没有 */
  extras?: ChannelExtras;
  /** 这条旁路能不能替聊天层发话（后端按家与版本定：Codex、Qwen、OpenCode 1.x、原生模式的 Kimi / Claude）；旧版后端没有这个字段 */
  canSend?: boolean;
}

export type ChannelReplyDecision = "allow" | "allow_always" | "deny";

export function channelTurnOpen(snap: ChatChannelSnapshot | null): boolean {
  if (snap?.connection === "disconnected") return false;
  const s = snap?.turn?.status;
  return s === "running" || s === "awaiting_approval";
}

/**
 * 原生模式切换（停下进程按会话接回）前确认框里的提醒：看得到工具参数的旁路按这个进程起过的后台任务说，一个没起过就不提；
 * 看不到的（程序状态、读屏）照旧泛泛提醒一句
 */
export function nativeSwitchWarning(snap: ChatChannelSnapshot | null | undefined): string | null {
  const knows = !!snap && (snap.kind === "acp" || snap.kind === "claude-native" || snap.kind === "hooks");
  const n = snap?.backgroundStarted ?? 0;
  if (knows && n === 0) return null;
  if (knows) return `注意：这段对话里起过 ${n} 个后台任务（后台命令或子 Agent），切换会一起停掉。`;
  return "注意：它在后台跑着的命令会一起停掉。";
}

/** 纯协议运行时的旁路（原生模式的 Kimi ACP、Claude -p 双向 stream-json）：没有终端界面，发话只能经通道 */
export function nativeRuntimeKind(kind: ChannelKind | null | undefined): boolean {
  return kind === "acp" || kind === "claude-native";
}

/** 原生模式启动阶段自动回落的单次护栏：每个标签一次启动最多自动回落一次，避免失败死循环 */
export function decideNativeFallback(
  snap: Pick<ChatChannelSnapshot, "fallback"> | null | undefined,
  alreadyUsed: boolean,
): ChannelFallback | null {
  if (alreadyUsed || !snap?.fallback) return null;
  return snap.fallback;
}

/**
 * 原生模式下能经官方协议「原地热切、不重启进程」的权限档（与 switch-strategy InSessionPermission 同形）：
 * - Kimi ACP（2.8.0 实测）：session/set_mode 支持 default / auto / yolo 三档原地热切
 * - Claude 原生（2.1.326 实测）：set_permission_mode 支持 default / auto 原地热切；
 *   bypassPermissions 未带 --dangerously-skip-permissions 启动会被拒（bypass_not_launched），切完全访问照旧走重开
 */
export function nativeInlinePermissionSpec(
  kind: ChannelKind | null | undefined,
  agentId: string | null | undefined,
): { command: string; args: Partial<Record<"ask" | "auto" | "full", string>>; midTurn: "now" } | null {
  if (kind === "acp" && agentId === "kimi") {
    return { command: "", args: { ask: "default", auto: "auto", full: "yolo" }, midTurn: "now" };
  }
  if (kind === "acp" && agentId === "codebuddy") {
    return { command: "", args: { ask: "default", auto: "auto", full: "bypassPermissions" }, midTurn: "now" };
  }
  if (kind === "acp" && agentId === "gemini") {
    return { command: "", args: { ask: "default", full: "yolo" }, midTurn: "now" };
  }
  if (kind === "acp" && agentId === "agy") {
    return { command: "", args: { ask: "default" }, midTurn: "now" };
  }
  // qwen 0.28.4 ACP：default / auto（AI 分类器）/ yolo 都能 session/set_mode 原地切（plan 另由只讨论档走）
  if (kind === "acp" && agentId === "qwen") {
    return { command: "", args: { ask: "default", auto: "auto", full: "yolo" }, midTurn: "now" };
  }
  if (kind === "claude-native") {
    return { command: "", args: { ask: "default", auto: "auto" }, midTurn: "now" };
  }
  // Codex app-server（0.172 实测）：thread/settings/update 支持 ask / auto / full 三档原地热切，无需启动或操控后台 TUI
  if (kind === "codex") {
    return { command: "", args: { ask: "ask", auto: "auto", full: "full" }, midTurn: "now" };
  }
  return null;
}

/**
 * 原生模式能不能经官方协议「原地热切模型、不重启进程」：
 * - ACP：会话在 `configOptions` 或 v1 `models` 里给出了可选模型列表且目标模型在表内（或未指定目标时表非空）
 * - Claude 原生 / Codex app-server：`set_model` / `thread/settings/update` 不限白名单（models 为空），连着就能热切
 */
export function nativeCanInlineModel(
  snap: Pick<ChatChannelSnapshot, "connection" | "nativeConfig"> | null | undefined,
  targetModel?: string | null,
): boolean {
  if (!snap || snap.connection !== "connected" || !snap.nativeConfig?.canSetModel) return false;
  const offered = snap.nativeConfig.models ?? [];
  if (!targetModel || offered.length === 0) return true;
  const want = targetModel.trim().toLowerCase();
  if (!want) return false;
  return offered.some((m) => m.toLowerCase() === want);
}

/**
 * 原生模式能不能经官方协议「原地热切思考档、不重启进程」（ACP thinking / thought_level / reasoning_effort，Codex thread/settings/update，Claude apply_flag_settings，OpenCode 按句带 variant）
 */
export function nativeCanInlineEffort(
  snap: (Pick<ChatChannelSnapshot, "connection" | "nativeConfig"> & { kind?: ChannelKind | null }) | null | undefined,
  targetEffort?: string | null,
): boolean {
  if (!snap || snap.connection !== "connected" || !snap.nativeConfig?.canSetEffort) return false;
  const offered = snap.nativeConfig.effortOptions ?? [];
  // Codex app-server 不下发思考档白名单，档表由 combo_surface 按模型提供，连着就能热切
  if (offered.length === 0) return snap.kind === "codex";
  if (targetEffort == null) return true;
  const want = targetEffort.trim().toLowerCase();
  const has = (v: string) => offered.some((o) => o.toLowerCase() === v);
  if (want === "") return has("default");
  if (has(want)) return true;
  if (want === "off" || want === "none") return has("none") || has("off");
  if (has("on") && has("off") && ["low", "medium", "high", "xhigh", "max", "minimal", "on"].includes(want)) {
    return true;
  }
  return false;
}

/** 原生通道自身上报的思考档列表（当 combo_surface 没给原生档表时作为补充，过滤占位默认） */
export function nativeEffortLevels(
  snap: Pick<ChatChannelSnapshot, "nativeConfig"> | null | undefined,
): string[] {
  const opts = snap?.nativeConfig?.effortOptions ?? [];
  return opts
    .map((o) => (o.toLowerCase() === "none" ? "off" : o))
    .filter((o, i, arr) => o.toLowerCase() !== "default" && arr.indexOf(o) === i);
}

/** 原生通道上报的实时上下文用量（供不写用量进会话文件的 ACP 家显示上下文圆环） */
export function channelContextUsage(
  snap: Pick<ChatChannelSnapshot, "connection" | "usage"> | null | undefined,
): { used: number; window: number | null } | null {
  if (!snap || snap.connection === "disconnected" || !snap.usage) return null;
  const used = Number(snap.usage.used ?? 0);
  const win = snap.usage.size && snap.usage.size > 0 ? snap.usage.size : null;
  if (used <= 0 && !win) return null;
  return { used, window: win };
}

/** 原生通道上报的当前回合实时计划（断连时清零） */
export function channelLivePlan(
  snap: Pick<ChatChannelSnapshot, "connection" | "plan"> | null | undefined,
): ChannelPlanEntry[] {
  if (!snap || snap.connection === "disconnected" || !snap.plan || snap.plan.length === 0) return [];
  return snap.plan;
}

export interface InterruptRoute {
  viaChannel: boolean;
  sessionId: string | null;
}

/**
 * 点「停止」时走官方停止接口还是往终端发 Esc：必须按**当前进程的实际形态**判，不能只看开关——
 * 回合中翻完原生开关还没空闲重开时，开关与实际进程暂时不一致。
 * Claude 原生首句还没报出 sessionId 时给空串，后端同样放行 interrupt。
 */
export function interruptRoute(opts: {
  agentId: string | null | undefined;
  nativeMode: boolean;
  actualNativeRuntime: boolean;
  splitRuntimeAgent: boolean;
  stopViaChannel: boolean;
  channel: ChatChannelSnapshot | null | undefined;
}): InterruptRoute {
  const snap = opts.channel;
  if (opts.actualNativeRuntime || nativeRuntimeKind(snap?.kind)) {
    return {
      viaChannel: true,
      sessionId: snap?.kind === "claude-native" ? (snap.sessionId ?? "") : (snap?.sessionId ?? null),
    };
  }
  if (opts.agentId === "opencode") {
    return { viaChannel: true, sessionId: snap?.sessionId ?? null };
  }
  if (opts.splitRuntimeAgent) {
    return { viaChannel: false, sessionId: null };
  }
  if (opts.nativeMode && opts.stopViaChannel) {
    return { viaChannel: true, sessionId: snap?.sessionId ?? null };
  }
  return { viaChannel: false, sessionId: null };
}

/** 能连对话一起退回的家（后端 chat_channel/rewind.rs 同一份名单） */
export function supportsConversationRewind(snap: ChatChannelSnapshot | null | undefined, native: boolean): boolean {
  return (
    native &&
    snap?.connection === "connected" &&
    Boolean(snap.transcriptPath) &&
    ["claude-code", "codex", "grok", "qwen", "codebuddy"].includes(snap.agent)
  );
}

type CommandSource = Pick<ChatChannelSnapshot, "commands" | "extras">;

/**
 * Codex / OpenCode 能经接口执行的命令（后端 native_commands.rs）：Codex 的 /goal、/review 与技能，OpenCode 的命令与技能，
 * 两家的 `!` 命令。不必拉起终端；也不画用户气泡——会话文件里记的是展开后的原文，画了就会变成两条
 */
export function isChannelCommand(message: string, kind?: ChannelKind | null, snap?: CommandSource | null): boolean {
  if (kind !== "codex" && kind !== "opencode") return false;
  const text = message.trim();
  if (/^!\s*\S/.test(text)) return snap?.extras?.canShell === true;
  const name = /^\/(\S+)/.exec(text)?.[1];
  if (!name) return false;
  if (kind === "codex" && (name === "goal" || name === "review")) return true;
  return Boolean(snap?.commands?.some((c) => c.name === name));
}

/** 原生模式下这句该不该经通道发：斜杠 / ! 命令有接口的走接口（isChannelCommand 与 /compact），其余交给终端 */
export function wantsChannelSend(
  native: boolean,
  message: string,
  kind?: ChannelKind | null,
  snap?: CommandSource | null,
): boolean {
  if (!native) return false;
  const trimmed = message.trim();
  if ((kind === "codex" || kind === "opencode") && trimmed === "/compact") return true;
  if (isChannelCommand(message, kind, snap)) return true;
  return !/^[/!]/.test(trimmed);
}

/**
 * 原生模式这句能不能经通道发出（chat_channel_send）：Codex 的私有服务连着、已认出这段对话。
 * 这一轮还在跑也走通道：后端改发 turn/steer 插进这一轮（同终端里回合中按回车）。
 * 不行就照旧打进终端（还没认出对话的第一句、通道断了），不丢这句
 */
export function canSendViaChannel(snap: ChatChannelSnapshot | null | undefined): boolean {
  if (!snap?.canSend || snap.connection === "disconnected") return false;
  // Qwen 是命令文件，没有连接状态；Claude 的会话 id 在第一句之后才报（没带 --session-id 时），连着就能发
  if (snap.kind === "qwen") return true;
  if (snap.connection !== "connected") return false;
  if (snap.kind === "claude-native") return true;
  return !!snap.sessionId;
}

/** 旁路的回合状态 → 标签注意力（working / confirm / done）；旁路没说过就 null（交回原来的推断） */
export function channelAttention(snap: ChatChannelSnapshot | null): "working" | "confirm" | "done" | null {
  if (snap?.connection === "disconnected") return null;
  const t = snap?.turn;
  if (!t) return null;
  if (t.status === "running") return "working";
  if (t.status === "awaiting_approval") return "confirm";
  return "done";
}

/**
 * 「终端静了、屏上认不出输入框」能不能当成在等人（「终端在等你」通用卡）。CLI 自己报过这一轮已结束（hooks 的 Stop、
 * 程序状态 OSC 7501 的 idle / done、Codex / Qwen / OpenCode 旁路的回合结束）就不能：它真停在要人处理的画面上会报等确认，读屏猜的不比它准。
 * 2026-11-25 用户实测：Claude 答完、输入框好好在屏底，读屏没认出来，一从终端切回聊天层就弹卡，卡上是回复正文。
 * 旁路没报过回合（还没开聊：配色、登录、启动菜单）、断了、回合还开着时照旧按读屏判断。
 * 回合结束后又从聊天层发过东西（sentAt 晚于 endedAt）也照旧读屏：/config、/mcp 这类斜杠命令在终端里开全屏画面，
 * 不算新的一轮、旁路一直停在「已结束」
 */
export function quietScreenMayBeWaiting(snap: ChatChannelSnapshot | null | undefined, sentAt = 0): boolean {
  if (!snap || snap.connection === "disconnected") return true;
  const t = snap.turn;
  if (!t || !(t.status === "completed" || t.status === "failed" || t.status === "cancelled")) return true;
  return sentAt > (t.endedAt ?? 0);
}

/**
 * hooks 家（Claude Code）的审批答完了没有：CLI 不报「答了」，旁路要等那个工具跑完（PostToolUse）才撤卡，
 * 批准后工具跑多久「等你确认」就挂多久——卡片从终端菜单的英文原文换成一张中文的「要访问网络」，
 * 标签黄点也一直亮着（2026-10-20 用户 Windows 实测：WebFetch 批准后又挂了 14 秒；Windows 上 hooks 在后台跑，
 * 快命令也要多挂约 1 秒，Mac 上慢命令同样如此）。
 * promptIdle = 最近一次扫屏看见这家的输入框、没有菜单：终端里已经不在等这一问（在聊天层点的、在终端里答的都算）。
 * 读屏认不出输入框的家（CodeBuddy）promptIdle 恒为 false，照旧等旁路撤卡；能从聊天层答的（Qwen / Codex）不经这里
 */
export function hooksApprovalAnswered(snap: ChatChannelSnapshot | null, promptIdle: boolean): boolean {
  return Boolean(
    promptIdle &&
      channelInfersApproval(snap) &&
      snap?.turn?.status === "awaiting_approval" &&
      !snap.approval?.replyable,
  );
}

/**
 * 旁路告诉的会话与聊天层现在盯的文件对不上时怎么办：
 * - lock：还没认出会话文件，旁路直接给了路径 → 按它锁定（不再按目录排队猜）
 * - retarget：仍是同一段会话，但底层换了文件（如 Codex 接回压缩旧会话时原地把 .jsonl.zst 解压为 .jsonl）
 *   → 静默改盯新路径，不清空对话、不插「已接回另一段对话」提示
 * - switch：已经盯着一个文件，CLI 换了会话（/clear、恢复别的会话）→ 改盯新文件
 * - hint：只给了会话 id（Qwen / OpenCode）→ 交给按 id 找文件
 */
export function channelRelink(
  snap: ChatChannelSnapshot | null,
  current: { filePath: string | null; hint: string | null; seenSeq: number; sessionId?: string | null },
  isWindows: boolean,
):
  | { kind: "none" }
  | { kind: "lock" | "retarget" | "switch"; path: string; sessionId: string | null }
  | { kind: "hint"; sessionId: string } {
  if (!snap || snap.connection === "disconnected") return { kind: "none" };
  if (snap.transcriptPath) {
    if (!current.filePath) return { kind: "lock", path: snap.transcriptPath, sessionId: snap.sessionId };
    if (!samePath(snap.transcriptPath, current.filePath, isWindows)) {
      const curSid = current.sessionId ?? current.hint;
      if (snap.sessionId && curSid && snap.sessionId === curSid) {
        return { kind: "retarget", path: snap.transcriptPath, sessionId: snap.sessionId };
      }
      if (snap.sessionSeq > current.seenSeq) {
        return { kind: "switch", path: snap.transcriptPath, sessionId: snap.sessionId };
      }
    }
    return { kind: "none" };
  }
  if (snap.sessionId && (
    (!current.filePath && current.hint !== snap.sessionId) ||
    (current.filePath && snap.sessionSeq > current.seenSeq && snap.sessionId !== (current.sessionId ?? current.hint))
  )) {
    return { kind: "hint", sessionId: snap.sessionId };
  }
  return { kind: "none" };
}

/** 换会话时对话流里插的一行说明 */
export function sessionSwitchNote(source: string | null): string {
  if (source === "clear") return "已开始新对话（/clear）";
  if (source === "resume") return "已接回另一段对话";
  if (source === "compact") return "上下文已压缩，接着这段对话";
  return "已切到新的会话";
}

/** 旁路本身直接推送流式回复正文的家（Qwen / OpenCode / Codex / 原生 ACP / Claude 原生）；hooks 与 program-status 只报回合/工具/审批状态，正文仍靠读屏实时预览 */
export function channelDeliversLiveText(
  snap: Pick<ChatChannelSnapshot, "kind" | "connection"> | null | undefined,
): boolean {
  if (!snap || snap.connection === "disconnected") return false;
  return (
    snap.kind === "qwen" ||
    snap.kind === "opencode" ||
    snap.kind === "codex" ||
    snap.kind === "acp" ||
    snap.kind === "claude-native"
  );
}

/** 旁路送来的这一轮实时文字（Qwen / OpenCode / Codex / ACP / Claude 原生）；保留首行缩进（缩进代码块 / 嵌套列表），只去掉开头空行与尾部空白 */
export function channelLiveLines(snap: ChatChannelSnapshot | null): string[] | null {
  if (!snap?.liveText || !snap.turn || snap.connection === "disconnected") return null;
  if (!snap.liveText.trim()) return null;
  const text = snap.liveText.replace(/^(?:[ \t]*\r?\n)+/, "").replace(/\s+$/, "");
  return text ? text.split(/\r?\n/) : null;
}

/** 重新挂载 / 接回已有进程时，超过该时长前就已结束的旧回合不再当成刚收尾的流式正文 */
const STALE_CLOSED_TURN_MS = 5000;

/**
 * 这一帧旁路快照里的 liveText 该不该更新进聊天层实时预览：
 * - 回合仍开着（running / awaiting_approval）：收；
 * - 这一帧是首次观测到本轮结束（endedAt !== lastHandledEndAt）：即使极短回合在后端 150ms 合并推送内
 *   一次走完 TurnStart → TextDelta → TurnEnd（prev.turn.seq !== snap.turn.seq），同样收进 settling 展示，
 *   但重挂时已结束很久的旧回合（prev === null 且超过 STALE_CLOSED_TURN_MS）不误收；
 * - 已处理过的旧回合后续再收到无关快照（如发新消息前）：绝不把上一轮的 liveText 重新写回。
 */
export function shouldAcceptChannelLiveText(
  snap: ChatChannelSnapshot | null | undefined,
  prev: ChatChannelSnapshot | null | undefined,
  lastHandledEndAt: number | null,
  now = Date.now(),
): boolean {
  if (!snap || !channelDeliversLiveText(snap)) return false;
  if (channelTurnOpen(snap)) return true;
  const endedAt = snap.turn?.endedAt;
  if (!endedAt || endedAt === lastHandledEndAt) return false;
  if (!prev && now - endedAt > STALE_CLOSED_TURN_MS) return false;
  return true;
}

export type DecisionPreview =
  | { kind: "command"; text: string }
  | { kind: "diff"; path: string | null; lines: DiffLine[] }
  | { kind: "text"; text: string };

/** 审批卡上画什么：命令原文 / 要改的差异 / 参数原文 */
export function approvalPreview(a: ChannelApproval | null): DecisionPreview | null {
  if (!a) return null;
  if (a.command) return { kind: "command", text: displayCommand(a.command) };
  if (a.diff) {
    const files = parsePatch(a.diff);
    const lines = files.length ? files.flatMap((f) => f.lines) : diffTextLines(a.diff);
    return { kind: "diff", path: a.path, lines };
  }
  if (a.oldText !== null || a.newText !== null) {
    return { kind: "diff", path: a.path, lines: lineDiff(a.oldText ?? "", a.newText ?? "") };
  }
  if (a.plan) return { kind: "text", text: a.plan };
  if (a.kind === "other" && a.detail) return { kind: "text", text: a.detail };
  return null;
}

/** 旁路给的提示够短、只有一行（「Auto mode setup is ready for review」）才能当卡片标题；否则 null */
export function shortNotice(text: string): string | null {
  const t = text.trim();
  return t && !t.includes("\n") && [...t].length <= 100 ? t : null;
}

/**
 * 命令去掉外层 shell 包装再给人看：Codex 把模型的命令再包一层登录 shell，审批里是
 * `/bin/zsh -lc "/bin/zsh -lc 'printf …'"`（2026-10-20 用户截图）。只剥「整条就是 sh -c 加一个引号串」的；
 * 双引号串里有没转义的 $ 或反引号就不剥（那要外层 shell 先展开，剥了含义会变）。
 * Windows 上包的是 PowerShell：`"D:\…\pwsh.exe" -Command 'echo …'`（同日 Windows 端到端实测），同样剥掉
 */
export function displayCommand(command: string): string {
  let cur = command.trim();
  for (let i = 0; i < 3; i++) {
    const m = /^(?:\/\S*\/)?(?:ba|z)?sh\s+-l?c\s+(?:'([^']*)'|"((?:[^"\\]|\\.)*)")$/.exec(cur);
    if (!m) {
      const ps = unwrapPowerShell(cur);
      if (ps === null) break;
      cur = ps;
      continue;
    }
    if (m[1] !== undefined) {
      cur = m[1].trim();
    } else {
      if (/(^|[^\\])[$`]/.test(m[2])) break;
      cur = m[2].replace(/\\(["\\$`])/g, "$1").trim();
    }
  }
  return cur;
}

/** 统一差异文本 → 行（没有补丁头的裸差异：+ / - / 空格开头；改多个文件时后端每段前加「*** 路径」，画成分隔） */
function diffTextLines(diff: string): DiffLine[] {
  return diff
    .split("\n")
    .filter((l) => !l.startsWith("@@") && !l.startsWith("+++") && !l.startsWith("---"))
    .map((l) =>
      l.startsWith("*** ")
        ? { op: "~" as const, text: l.slice(4) }
        : l.startsWith("+")
        ? { op: "+" as const, text: l.slice(1) }
        : l.startsWith("-")
          ? { op: "-" as const, text: l.slice(1) }
          : { op: " " as const, text: l.startsWith(" ") ? l.slice(1) : l },
    );
}

const KIND_TITLE: Record<ChannelApproval["kind"], string> = {
  execute: "要运行一条命令",
  edit: "要改文件",
  read: "要读文件",
  fetch: "要访问网络",
  other: "要用一个工具",
};

/** 卡片标题：「Codex 要运行一条命令」「Claude Code 要改文件 · a.ts」 */
export function approvalTitle(a: ChannelApproval, agent: string): string {
  const agentLabel = a.origin ? `${agent} 的${a.origin}` : agent;
  if (isQuestionApproval(a)) return `${agentLabel} 在等你回答`;
  const name = a.path ? a.path.split(/[\\/]/).pop() : null;
  const base = `${agentLabel} ${KIND_TITLE[a.kind]}`;
  if (a.kind === "edit" && name) return `${base} · ${name}`;
  if (a.toolName === "ExitPlanMode" || a.toolName === "exit_plan_mode" || a.toolName === "plan_exit") return `${agentLabel} 写好了方案，等你决定要不要开工`;
  if (a.toolName === "request_permissions") return `${agentLabel} 要更多权限`;
  if (a.kind === "other" && a.toolName) return `${agentLabel} 要用 ${a.toolName}`;
  return base;
}

/** 眼下这一问聊天层卡上就能答（Codex / Qwen / OpenCode 经官方通道，或原生结构化提问表单）：不必再把终端拉出来 */
export function channelCanAnswer(snap: ChatChannelSnapshot | null, agent: string | null): boolean {
  if (!snap || snap.connection === "disconnected" || !snap.approval) return false;
  if (
    snap.approval.replyable &&
    snap.approval.requestId &&
    Array.isArray(snap.approval.questions) &&
    snap.approval.questions.length > 0
  ) {
    return true;
  }
  return approvalChoices(snap.approval, agent).length > 0;
}

/**
 * 终端菜单的选项比旁路能回的多：旁路的卡会少选项，改用照终端原文的菜单卡（按键答，tui-menu.ts）。
 * Qwen 的官方通道只收「允许 / 拒绝」（dual-output confirmation_response 只有 allowed 布尔），终端里却还有
 * 「总是允许…」「Switch to Default Mode and allow once (recommended)」（自动模式分类器不可用时插在拒绝前面）这些——
 * 2026-10-26 用户截图：终端三项、聊天卡只有允许 / 拒绝
 */
export function menuOutgrowsChannel(
  snap: ChatChannelSnapshot | null,
  agent: string | null,
  menuOptions: number,
): boolean {
  if (!snap?.approval) return false;
  const choices = approvalChoices(snap.approval, agent).length;
  if (choices === 0) return false;
  // Codex 通道已给出完整结构化选项（命令前缀 / 网络规则等）时直接由原生卡接管，不再退回扫后台 TUI 菜单；
  // 仅旧版后端或遇到未知决策变体导致 choices 为空时保留按终端菜单优先的兜底。
  if (agent === "codex") {
    return snap.approval.choices?.length ? false : menuOptions > 0;
  }
  return menuOptions > choices;
}

export interface ApprovalChoice {
  decision: ChannelReplyDecision;
  /** 后端要求精确回传的选项标识（如 Codex 的 "codex:1"）；缺省则传 decision */
  choiceId?: string;
  label: string;
  primary?: boolean;
  persistent?: boolean;
  title?: string | null;
  receipt?: string | null;
}

/** 可从聊天层答的审批给哪几个按钮（只摆 CLI 支持的，不替用户选）；提问表单由 AskCard 接管，不生成允许/拒绝按钮 */
export function approvalChoices(
  a: ChannelApproval,
  agent: string | null,
): ApprovalChoice[] {
  if (!a.replyable || !a.requestId) return [];
  if (isQuestionApproval(a) || (Array.isArray(a.questions) && a.questions.length > 0)) return [];
  if (a.choices && a.choices.length > 0) {
    return a.choices.map((c) => ({
      decision: c.kind,
      choiceId: c.id,
      label: c.label,
      primary: c.primary,
      persistent: c.persistent,
      title: c.title,
      receipt: c.receipt,
    }));
  }
  // 后端给了说法（原生模式 ACP 的「本会话都允许」）就用它；OpenCode 另有固定说法
  const always = a.alwaysLabel ?? (agent === "opencode" ? "总是允许这类操作" : null);
  return [
    { decision: "allow", label: "允许", primary: true },
    ...(always ? [{ decision: "allow_always" as const, label: always }] : []),
    { decision: "deny", label: "拒绝" },
  ];
}


/**
 * 审批按钮的悬停说明：写清楚这一下的范围（成熟客户端都把「以后都允许」的范围写明，2026-11-29）。
 * 「本会话都允许」= 这段对话里同类操作不再问，关掉对话就失效，不写进 CLI 的设置文件
 */
export function approvalChoiceTitle(
  decision: ChannelReplyDecision,
  denyWithText = false,
  /** 后端给的「总是允许」说法：不是「本会话都允许」时（如 Qwen 的「这个项目里都允许：…」）它会写进 CLI 的设置 */
  alwaysLabel?: string | null,
): string {
  if (decision === "allow") return "只允许这一次，下次同类操作还会问你";
  if (decision === "allow_always" && alwaysLabel && !alwaysLabel.includes("本会话")) {
    return "以后在这个项目里同类操作都不再问你：会写进这家 CLI 的项目设置，关掉对话、在终端里用也一样生效";
  }
  if (decision === "allow_always") return "这段对话里同类操作不再问你；关掉这段对话后失效，不改 CLI 的设置";
  return denyWithText
    ? "不让它做，它会换个办法接着做；想告诉它怎么做，直接在下面的输入框里写"
    : "不让它做，它会接着想别的办法";
}

/** 点了之后卡上留的一行回执（等通道把这一问收掉之前） */
export function approvalReceipt(decision: ChannelReplyDecision, alwaysLabel?: string | null): string {
  if (decision === "allow") return "已允许这一次，等它接着做";
  if (decision === "allow_always" && alwaysLabel && !alwaysLabel.includes("本会话")) {
    return "已允许，这个项目里同类操作以后不再问";
  }
  if (decision === "allow_always") return "已允许，这段对话里同类操作不再问";
  return "已拒绝，它会换个办法";
}

/** 本次实际取数来源；能力表描述通常支持什么，不能代替连接状态。 */
export function channelSourceNote(snap: ChatChannelSnapshot | null | undefined): string {
  if (snap?.connection === "disconnected") return "实时通道已断开，当前按会话文件和终端画面更新；实时状态可能延迟，可切到终端继续。";
  if (snap?.connection === "connecting") return "正在连接实时通道，当前按会话文件和终端画面更新。";
  if (!snap) return "本次未接入实时通道，当前按会话文件和终端画面更新。";
  if (nativeRuntimeKind(snap.kind)) return "本次是原生模式：对话、停止和确认都经 CLI 官方协议在聊天里完成；要用终端，在 ⋯ 里改用终端模式打开。";
  if (snap.kind === "hooks") return "本次通过 CLI 事件与会话文件更新；确认选项仍以终端菜单为准。";
  if (snap.kind === "program-status") return "本次通过 CLI 自己报的状态与会话文件更新。";
  return "本次已接入 CLI 实时通道。";
}


export function isQuestionApproval(a: ChannelApproval | null): boolean {
  return !!a?.toolName && ["requestUserInput", "question", "elicitation"].includes(a.toolName);
}

export function channelOutcome(snap: ChatChannelSnapshot | null | undefined): string | null {
  if (snap?.connection === "disconnected") return null;
  if (snap?.turn?.status === "failed") return `这一轮未完成：${describeTurnFailure(snap.turn.error).text}`;
  if (snap?.turn?.status === "cancelled") return "这一轮已中断，可以继续输入。";
  return null;
}

/** 这一轮怎么没做完：failed 带中文原因，cancelled 是人停的；正常或通道断开为 null */
export function channelTurnBroken(
  snap: ChatChannelSnapshot | null | undefined,
): { kind: "failed" | "cancelled"; reason: string } | null {
  if (snap?.connection === "disconnected") return null;
  if (snap?.turn?.status === "failed") return { kind: "failed", reason: describeTurnFailure(snap.turn.error).text };
  if (snap?.turn?.status === "cancelled") return { kind: "cancelled", reason: "" };
  return null;
}

/** Agent 退出（含换权限 / 换模型 / 切原生模式重开）时决定接回哪段会话：
 *  已锁盘直接用；尚未锁盘但通道已找到文件、或本段本就是接回的 / 已经聊过一轮，就回退到通道会话 id 或启动 hint，
 *  避免「刚接回 / 刚发完就重开」把会话清成空白；一句没发的新会话退出仍返回 null，不误亮恢复按钮 */
export function resolveExitResumeSessionId(input: {
  lockedSessionId?: string | null;
  channelSessionId?: string | null;
  channelHasFile?: boolean;
  hint?: string | null;
  resumed?: boolean;
  hadActivity?: boolean;
}): string | null {
  const locked = input.lockedSessionId?.trim();
  if (locked) return locked;
  const chId = input.channelSessionId?.trim();
  const hint = input.hint?.trim();
  if (chId && (input.channelHasFile || input.resumed || input.hadActivity)) return chId;
  if (hint && (input.resumed || input.hadActivity)) return hint;
  return null;
}

const RETIRED_BUILTIN_ACTIONS = new Set(["delegate", "run_own"]);
const RESERVED_BUILTIN_SERVER_NAMES = new Set(["mesa", "mesa-assistant"]);

export interface ToolCallOriginClassification {
  origin: "mesa_builtin" | "retired_builtin" | "external_mcp" | "unqualified";
  serverName: string | null;
  bareToolName: string;
  canEnterBuiltinProposalChannel: boolean;
}

/**
 * 区分当前会话中的工具调用归属（R48 · V48B）：
 * - 只有宿主注入的 `mesa` / `mesa-assistant` 内置服务允许进入内置只读/提案通道（且退役的 delegate / run_own 一律拦截）；
 * - 外部用户 MCP 即使声明同名工具（如 `mcp__other__propose_work_order`），也严格标记为 `external_mcp` 且 `canEnterBuiltinProposalChannel = false`。
 */
export function classifyBuiltinVsExternalToolOrigin(
  rawToolName: string,
  knownBuiltinNames?: ReadonlySet<string>,
): ToolCallOriginClassification {
  const trimmed = rawToolName.trim();
  let serverName: string | null = null;
  let bare = trimmed;

  if (trimmed.startsWith("mcp__")) {
    const rest = trimmed.slice("mcp__".length);
    const sep = rest.indexOf("__");
    if (sep > 0) {
      serverName = rest.slice(0, sep);
      bare = rest.slice(sep + 2);
    }
  } else if (trimmed.includes(":")) {
    const idx = trimmed.indexOf(":");
    serverName = trimmed.slice(0, idx).trim();
    bare = trimmed.slice(idx + 1).trim();
  } else if (trimmed.includes(".")) {
    const idx = trimmed.indexOf(".");
    serverName = trimmed.slice(0, idx).trim();
    bare = trimmed.slice(idx + 1).trim();
  }

  if (serverName && !RESERVED_BUILTIN_SERVER_NAMES.has(serverName.toLowerCase())) {
    return {
      origin: "external_mcp",
      serverName,
      bareToolName: bare,
      canEnterBuiltinProposalChannel: false,
    };
  }

  if (RETIRED_BUILTIN_ACTIONS.has(bare)) {
    return {
      origin: "retired_builtin",
      serverName: serverName ?? "mesa",
      bareToolName: bare,
      canEnterBuiltinProposalChannel: false,
    };
  }

  if (
    (serverName && RESERVED_BUILTIN_SERVER_NAMES.has(serverName.toLowerCase())) ||
    knownBuiltinNames?.has(bare)
  ) {
    return {
      origin: "mesa_builtin",
      serverName: serverName ?? "mesa",
      bareToolName: bare,
      canEnterBuiltinProposalChannel: true,
    };
  }

  return {
    origin: "unqualified",
    serverName: null,
    bareToolName: bare,
    canEnterBuiltinProposalChannel: false,
  };
}

