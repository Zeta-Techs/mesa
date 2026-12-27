/**
 * 科研项目主对话原生操作卡模型、动作白名单展示、确认规则与幂等防重纯逻辑
 * （T14a，对应 docs/design-research-main-chat.md §07 第 1–6 条、§09 T14、§11 A31/A32）：
 * - 只有后端受控提议通道产出、带 Mesa 签发 `mca-` 前缀 `cardId` 并通过 Rust 校验的 `MainChatActionCardDto` 才进入操作卡层；
 * - 模型消息气泡内的文字、代码块、JSON 或 Markdown 链接一律留在正文作为普通文本渲染，不解析、不触发任何操作；
 * - 受控动作白名单：查看（`view`）、起草（`draft`）、更新任务书（`update_task_book`）、导入（`import`）、
 *   启动（`start`）、回访（`revisit`）、协作（`collaborate`）、提出返工（`propose_rework`）、审阅（`review`）、定时草案（`schedule_draft`）、
 *   选用模板（`suggest_template`，2026-12-27：只打开设定卡，套不套由人在设定卡上点）；
 * - 不在白名单、越出项目范围或目标缺失的记录仅渲染为只读「Mesa 说明」卡（「这个操作 Mesa 不代办，请你自己在 … 处理」），0 个执行按钮；
 * - 过期卡片（`validationStatus === "stale"`）仅允许打开查看当前最新状态，旧动作绝不执行；
 * - 幂等键 = `项目规范化键::动作::目标::r轮次::批准版本`，在途并发点击按幂等键合并为单次执行。
 */

import { IS_WINDOWS } from "./hotkeys.ts";
import { pathKey } from "./path-utils.ts";

export const ALLOWED_MAIN_CHAT_ACTION_KINDS = [
  "view",
  "draft",
  "update_task_book",
  "import",
  "start",
  "revisit",
  "collaborate",
  "propose_rework",
  "review",
  "schedule_draft",
  "suggest_template",
] as const;

export type MainChatActionValidationStatus =
  | "valid"
  | "stale"
  | "rejected_not_whitelisted"
  | "rejected_out_of_scope"
  | "rejected_missing_target";

export type MainChatActionExecutionState = "pending" | "executed" | "dismissed";

export interface MainChatActionCardDto {
  /** Mesa 签发的唯一卡片 ID（必须以 `mca-` 开头） */
  cardId: string;
  /** 模型原始请求 kind */
  rawKind: string;
  /** 归一后的动作种类 */
  kind: string;
  /** 动作白名单中文名称 */
  kindLabel: string;
  /** 规范化项目根路径 */
  projectRef: string;
  /** 目标标识（步骤名 / workspaceName / 相对文件路径） */
  targetRef: string | null;
  /** 解析出的目标步骤序号（1-based） */
  targetStepIndex: number | null;
  /** 解析出的目标步骤名称 */
  targetStepName: string | null;
  /** 解析出的目标步骤工作区名 */
  targetWorkspaceName: string | null;
  /** 提议生成时的来源版本指纹 */
  sourceRevision: string | null;
  /** 当前项目实时读取到的目标版本指纹 */
  currentRevision: string | null;
  /** 卡片标题（已由 Rust 脱敏） */
  title: string;
  /** 拟议改动或操作说明（已由 Rust 脱敏） */
  proposedChanges: string;
  /** 卡上展示的明确动作范围（做什么、对哪一步或哪个文件、哪一版） */
  scopeSummary: string;
  /** 是否需要用户明确点击一次确认才执行（由 Rust 按 §07 第 3 条强制判定） */
  requiresConfirmation: boolean;
  /** Rust 权威校验状态 */
  validationStatus: MainChatActionValidationStatus;
  /** 拒绝或过期时的人话说明与手动处理指引 */
  rejectionGuidance: string | null;
  /** 所属轮次 */
  round: number;
  /** 幂等键 = `项目规范化键::动作::目标::r轮次::批准版本` */
  idempotencyKey: string;
  /** 执行状态 */
  executionState: MainChatActionExecutionState;
  /** 已执行结果摘要 */
  executedResult: string | null;
  /** 可选附加结构化参数（已由 Rust 脱敏） */
  payload?: Record<string, unknown> | null;
  createdAt: string;
}

export interface PrepareActionExecutionDto {
  status: "ready" | "already_executed" | "stale" | "rejected";
  card: MainChatActionCardDto;
  message?: string | null;
}

export type MainChatCliMcpMode =
  | "claude_temp_config"
  | "codex_config_flag"
  | "opencode_inline_env"
  | "acp_session_mcp"
  | "context_pack_fallback";

/** 十家 CLI 在科研项目主对话下的零污染 MCP 挂接分档（与 Rust `classify_main_chat_cli_mcp` 同口径）。 */
export function classifyMainChatCliMcp(
  agentId: string,
  acpNativeActive: boolean,
): MainChatCliMcpMode {
  const id = agentId.trim();
  if (id === "claude-code") return "claude_temp_config";
  if (id === "codex") return "codex_config_flag";
  if (id === "opencode") return "opencode_inline_env";
  if (
    acpNativeActive &&
    (id === "kimi" ||
      id === "agy" ||
      id === "gemini" ||
      id === "qwen" ||
      id === "codebuddy" ||
      id === "grok" ||
      id === "cursor")
  ) {
    return "acp_session_mcp";
  }
  return "context_pack_fallback";
}

const VALID_STATUSES = new Set<string>([
  "valid",
  "stale",
  "rejected_not_whitelisted",
  "rejected_out_of_scope",
  "rejected_missing_target",
]);

/**
 * 严格校验对象是否为经受控通道签发并通过 Rust 校验器生成的原生操作卡：
 * 缺少 `mca-` 签发前缀、缺少幂等键或状态非法的一律拒认（防前端侧任何伪造对象混入）。
 */
export function isMesaIssuedActionCard(
  candidate: unknown,
): candidate is MainChatActionCardDto {
  if (!candidate || typeof candidate !== "object") return false;
  const c = candidate as Partial<MainChatActionCardDto>;
  if (typeof c.cardId !== "string" || !c.cardId.startsWith("mca-") || c.cardId.length <= 4) {
    return false;
  }
  if (typeof c.idempotencyKey !== "string" || c.idempotencyKey.trim().length === 0) {
    return false;
  }
  if (typeof c.projectRef !== "string" || c.projectRef.trim().length === 0) {
    return false;
  }
  if (typeof c.validationStatus !== "string" || !VALID_STATUSES.has(c.validationStatus)) {
    return false;
  }
  return true;
}

/** 构造与后端 `build_action_idempotency_key` 一致的操作卡幂等键。 */
export function buildActionIdempotencyKey(
  projectRoot: string,
  kind: string,
  canonicalTarget: string,
  round: number,
  approvedRevision: string,
  isWindows = IS_WINDOWS,
): string {
  const projKey = pathKey(projectRoot, isWindows);
  const tgt = canonicalTarget.trim() || "project";
  const rev = approvedRevision.trim() || "unversioned";
  const r = Math.max(1, Math.floor(round || 1));
  return `${projKey}::${kind.trim()}::${tgt}::r${r}::${rev}`;
}

export interface ActionCardPresentation {
  badgeLabel: string;
  tone: "action" | "readonly" | "stale" | "rejected" | "executed";
  canExecute: boolean;
  canInspectCurrent: boolean;
  primaryButtonLabel: string | null;
  confirmationHint: string | null;
}

function resolvePrimaryButtonLabel(card: MainChatActionCardDto): string {
  const stepShort = card.targetStepName ? `「${card.targetStepName}」` : "";
  switch (card.kind) {
    case "view":
      return "打开查看";
    case "review":
      return `打开${stepShort || ""}审阅`;
    case "revisit":
      return card.requiresConfirmation ? "确认并继续任务" : `查看${stepShort || "任务"}`;
    case "draft":
      if (
        card.rawKind === "propose_memory" ||
        card.rawKind === "memory" ||
        card.payload?.subKind === "memory"
      ) {
        return "确认记进项目知识";
      }
      return `起草${stepShort || "任务书"}`;
    case "update_task_book":
      return "确认更新任务书";
    case "import":
      return "打开资料导入";
    case "start":
      return stepShort ? `确认启动${stepShort}` : "确认启动";
    case "collaborate":
      return card.rawKind === "propose_expert" ? "去成员页确认添加" : "打开发起协作";
    case "propose_rework":
      return stepShort ? `去退回${stepShort}补充` : "确认提出返工";
    case "schedule_draft":
      return "查看并确认定时草案";
    case "suggest_template":
      return "打开设定";
    default:
      return card.requiresConfirmation ? "确认执行" : "打开";
  }
}

/** 根据 Rust 校验结果与执行状态派生原生操作卡的视觉状态与按钮可用性（前端只展示校验结果，不自行提权）。 */
export function deriveActionCardPresentation(
  card: MainChatActionCardDto,
): ActionCardPresentation {
  if (card.executionState === "executed") {
    return {
      badgeLabel: "Mesa 操作 · 已执行",
      tone: "executed",
      canExecute: false,
      canInspectCurrent: false,
      primaryButtonLabel: null,
      confirmationHint: null,
    };
  }
  if (card.validationStatus === "stale") {
    return {
      badgeLabel: "Mesa 提议 · 已过期",
      tone: "stale",
      canExecute: false,
      canInspectCurrent: true,
      primaryButtonLabel: null,
      confirmationHint: "目标版本已变化，旧动作不再执行",
    };
  }
  if (card.validationStatus !== "valid") {
    return {
      badgeLabel: "Mesa 说明 · 不代办",
      tone: "rejected",
      canExecute: false,
      canInspectCurrent: false,
      primaryButtonLabel: null,
      confirmationHint: null,
    };
  }
  return {
    badgeLabel: card.requiresConfirmation ? "Mesa 提议 · 待你确认" : "Mesa 操作 · 直达查看",
    tone: card.requiresConfirmation ? "action" : "readonly",
    canExecute: true,
    canInspectCurrent: false,
    primaryButtonLabel: resolvePrimaryButtonLabel(card),
    confirmationHint: card.requiresConfirmation
      ? "点击一次即批准本卡列明的范围，不会影响其他步骤或文件"
      : card.kind === "suggest_template"
        ? "先填几项再决定，现在不会改项目"
        : "只读打开现有入口，不直接改动项目文件",
  };
}

// ===== 模块级按幂等键合并在途执行（防双击 / 连点二次触发） =====

const inFlightActionExecutions = new Map<string, Promise<unknown>>();

export function coalesceMainChatActionExecution<T>(
  idempotencyKey: string,
  runner: () => Promise<T>,
): Promise<T> {
  const key = idempotencyKey.trim();
  if (key) {
    const existing = inFlightActionExecutions.get(key) as Promise<T> | undefined;
    if (existing) return existing;
  }
  const task = runner().finally(() => {
    if (key && inFlightActionExecutions.get(key) === task) {
      inFlightActionExecutions.delete(key);
    }
  });
  if (key) {
    inFlightActionExecutions.set(key, task);
  }
  return task;
}

// ===== 按项目订阅与确定性刷新总线（零墙钟测试与跨组件同步） =====

const actionRefreshListeners = new Map<string, Set<() => Promise<void>>>();

export function subscribeMainChatActionCards(
  projectRoot: string,
  listener: () => Promise<void>,
): () => void {
  const key = pathKey(projectRoot, IS_WINDOWS);
  if (!key) return () => {};
  let set = actionRefreshListeners.get(key);
  if (!set) {
    set = new Set();
    actionRefreshListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    const cur = actionRefreshListeners.get(key);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) actionRefreshListeners.delete(key);
  };
}

export async function triggerMainChatActionCardsRefresh(projectRoot: string): Promise<void> {
  const key = pathKey(projectRoot, IS_WINDOWS);
  if (!key) return;
  const set = actionRefreshListeners.get(key);
  if (!set || set.size === 0) return;
  await Promise.all([...set].map((fn) => fn().catch(() => {})));
}
