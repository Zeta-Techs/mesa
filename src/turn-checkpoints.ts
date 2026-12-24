/**
 * 聊天回合工作区检查点（Checkpoint / Rewind，Topic 7 / P2-C）纯逻辑与 DTO 类型：
 * - 与后端 `src-tauri/src/turn_checkpoints.rs` 字段保持 camelCase 一致；
 * - 按非命令用户回合序号匹配检查点，并支持分页长对话按标题兜底匹配。
 */
import type { ChatMessageDto } from "./types.ts";

/** M1a（R03）：发送前同步快照等待预算（800ms–1s 折中取 900ms） */
export const PRE_SEND_SNAPSHOT_BUDGET_MS = 900;

/** terminal_typed = 在终端里直接按回车发出的：不知道原话，按时间对到会话记录里那句提问（typedCheckpointAt） */
export type CheckpointCaptureMode = "native_pre_send" | "session_segment" | "terminal_typed" | "timeout_discarded";

export interface CheckpointEntry {
  id: string;
  sessionKey: string;
  turnIndex: number;
  label: string;
  cwd: string;
  kind: "git" | "fs" | string;
  createdAtMs: number;
  fileCount: number;
  /** 发送前基线是否在同步预算内完成（false 时整轮归入来源不明，迟到快照永久作废） */
  snapshotBeforeSend?: boolean;
  captureMode?: CheckpointCaptureMode | string;
  discardedLate?: boolean;
}

/** 仅当快照在发送前成功完成且未被超时作废时，才可作为本轮可信基线/回退点 */
export function isUsablePreSendCheckpoint(cp: CheckpointEntry): boolean {
  return cp.snapshotBeforeSend !== false && !cp.discardedLate && cp.captureMode !== "timeout_discarded";
}

export interface CheckpointDiffFile {
  path: string;
  action: "restore" | "create" | "delete" | string;
  diskFingerprint?: string;
}

export interface CheckpointPreview {
  id: string;
  cwd: string;
  kind: "git" | "fs" | string;
  files: CheckpointDiffFile[];
  unchangedCount: number;
  previewToken?: string;
}

export interface CheckpointFailedFile {
  path: string;
  action: string;
  error: string;
}

export interface CheckpointRestoreOptions {
  expectedPreview?: CheckpointPreview;
  selectedPaths?: string[];
}

export interface CheckpointRestoreResult {
  restored: number;
  deleted: number;
  backupId?: string | null;
  backupDir?: string | null;
  processedPaths?: string[];
  failedPaths?: CheckpointFailedFile[];
}

/** 计算检查点归属会话键：`session:<id>` 优先，未锁定会话前用 `tab:<id>` */
export function checkpointSessionKey(opts: {
  sessionId?: string | null;
  tabId?: string | null;
}): string | null {
  const sid = opts.sessionId?.trim();
  if (sid) return `session:${sid}`;
  const tid = opts.tabId?.trim();
  if (tid) return `tab:${tid}`;
  return null;
}

/** 判断某条用户消息是否计入对话回合（跳过斜杠 / ! 本地命令块与尚未发出的排队消息） */
export function isCheckpointUserMessage(msg: ChatMessageDto): boolean {
  if (msg.role !== "user" || msg.queued) return false;
  if (msg.blocks.length === 0) return false;
  const allCommand = msg.blocks.every((b) => b.kind === "command" || b.kind === "command_output");
  return !allCommand;
}

/** 计算当前消息列表中已存在的有效用户回合数（供新发送消息前作为 turnIndex） */
export function countCheckpointUserTurns(messages: readonly ChatMessageDto[]): number {
  let count = 0;
  for (const m of messages) {
    if (isCheckpointUserMessage(m)) count += 1;
  }
  return count;
}

/** 为消息列表构造 `消息下标 -> 0 基用户回合序号` 映射 */
export function userTurnIndexMap(messages: readonly ChatMessageDto[]): Map<number, number> {
  const map = new Map<number, number>();
  let turn = 0;
  for (let i = 0; i < messages.length; i++) {
    if (isCheckpointUserMessage(messages[i])) {
      map.set(i, turn);
      turn += 1;
    }
  }
  return map;
}

function normalizeLabel(text: string): string {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" ")
    .slice(0, 80);
}

/**
 * 为指定用户气泡匹配最合适的检查点：
 * - 完整历史（`paginated = false`）：按 `turnIndex` 精确匹配，多条同序号取最新一条；
 * - 分页裁剪历史（`paginated = true`）：下标不再从 0 起算，仅在 label 唯一命中时匹配，避免错位；
 * - 都没有时，看是不是在终端里直接打字发出的（按这句的时间 `at` 找）。
 */
export function checkpointForUserTurn(
  checkpoints: readonly CheckpointEntry[] | null | undefined,
  turnIndex: number | undefined,
  userText: string,
  paginated = false,
  at: string | null = null,
): CheckpointEntry | null {
  if (!checkpoints || checkpoints.length === 0) return null;
  const typed = () => typedCheckpointAt(checkpoints, at, paginated ? undefined : turnIndex);
  const usable = checkpoints.filter((cp) => cp.captureMode !== "terminal_typed" && isUsablePreSendCheckpoint(cp));
  if (usable.length === 0) return typed();
  if (!paginated && turnIndex !== undefined && turnIndex >= 0) {
    let best: CheckpointEntry | null = null;
    for (const cp of usable) {
      if (cp.turnIndex !== turnIndex) continue;
      if (!best || cp.createdAtMs >= best.createdAtMs) best = cp;
    }
    if (best) return best;
  }
  const needle = normalizeLabel(userText);
  if (!needle) return typed();
  const matches = usable.filter((cp) => cp.label && cp.label === needle);
  if (matches.length === 1) return matches[0];
  return matches.length === 0 ? typed() : null;
}

/** CLI 记这句的时间与按回车时那份快照完成的时间差：早于这句最多 5 秒，晚于最多 2.5 秒（快照自己最多用 0.9 秒，有的家只记到秒） */
const TYPED_BEFORE_MS = 5000;
const TYPED_AFTER_MS = 2500;

/**
 * 终端里直接打字发出的那句对应哪份快照。按时间认、不按序号：选菜单、补全列表里的回车偶尔也会留一份，
 * 会话记录落盘又比回车晚一两秒，按序号会把一轮中途的状态当成这一轮之前。
 * 这句没带时间的家（Cursor）取同序号里最早的一份。
 */
function typedCheckpointAt(
  checkpoints: readonly CheckpointEntry[],
  at: string | null,
  turnIndex: number | undefined,
): CheckpointEntry | null {
  const typed = checkpoints.filter((cp) => cp.captureMode === "terminal_typed" && isUsablePreSendCheckpoint(cp));
  const said = at ? Date.parse(at) : Number.NaN;
  if (Number.isNaN(said)) {
    const same = typed.filter((cp) => turnIndex !== undefined && cp.turnIndex === turnIndex);
    return same.reduce<CheckpointEntry | null>((a, b) => (!a || b.createdAtMs < a.createdAtMs ? b : a), null);
  }
  let best: CheckpointEntry | null = null;
  for (const cp of typed) {
    const late = cp.createdAtMs - said;
    if (late < -TYPED_BEFORE_MS || late > TYPED_AFTER_MS) continue;
    if (!best || Math.abs(late) < Math.abs(best.createdAtMs - said)) best = cp;
  }
  return best;
}

/** 终端里「回退到某一步」的一行 */
export interface RewindTurn {
  checkpoint: CheckpointEntry;
  text: string;
  message: ChatMessageDto;
}

/** 有快照可退的提问，最新的在前 */
export function rewindTurns(
  messages: readonly ChatMessageDto[],
  checkpoints: readonly CheckpointEntry[],
  paginated: boolean,
): RewindTurn[] {
  const turns = userTurnIndexMap(messages);
  const out: RewindTurn[] = [];
  messages.forEach((message, i) => {
    const turn = turns.get(i);
    if (turn === undefined) return;
    const text = message.blocks.filter((b) => b.kind === "text").map((b) => b.text).join("\n").trim();
    const checkpoint = checkpointForUserTurn(checkpoints, turn, text, paginated, message.timestamp);
    if (checkpoint) out.push({ checkpoint, text, message });
  });
  return out.reverse();
}

/** 合并后端读回的会话检查点与本标签早期捕获的检查点（按 id 去重，按时间升序） */
export function mergeCheckpoints(
  existing: readonly CheckpointEntry[],
  incoming: readonly CheckpointEntry[],
): CheckpointEntry[] {
  const byId = new Map<string, CheckpointEntry>();
  for (const cp of existing) byId.set(cp.id, cp);
  for (const cp of incoming) byId.set(cp.id, cp);
  return Array.from(byId.values()).sort((a, b) => a.createdAtMs - b.createdAtMs);
}

/** 判断即将发送的文本是否应自动拍摄工作区检查点（跳过空消息与斜杠/感叹号本地命令） */
export function shouldCaptureCheckpointForPrompt(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/^[/!]\S/.test(trimmed)) return false;
  return true;
}

/** 预览对话框里的动作徽标文案与视觉语义 */
export function checkpointActionMeta(action: string): { label: string; tone: "restore" | "create" | "delete" } {
  switch (action) {
    case "create":
      return { label: "找回已删", tone: "create" };
    case "delete":
      return { label: "删除新增", tone: "delete" };
    default:
      return { label: "恢复修改", tone: "restore" };
  }
}

/** 回退完成后的紧凑摘要提示（包含备份回执与部分失败明细） */
export function formatRestoreSummary(result: CheckpointRestoreResult): string {
  const parts: string[] = [];
  if (result.restored > 0) parts.push(`已恢复 ${result.restored} 个文件`);
  if (result.deleted > 0) parts.push(`删除 ${result.deleted} 个新增文件`);
  const failedCount = result.failedPaths?.length ?? 0;
  if (failedCount > 0) parts.push(`${failedCount} 个文件未完成`);
  const base =
    parts.length > 0 ? parts.join("，") : "工作区文件已是该检查点状态";
  return result.backupId ? `${base}（备份回执 ${result.backupId}）` : base;
}
