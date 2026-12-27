/**
 * 离开一段时间后回到科研主对话时的接续小结（纯逻辑，tests/main-chat-return.test.ts）：
 * 上次停在哪、离开这段时间变了什么、下一步是什么。只用已有的保存记录、任务回执和步骤状态，
 * 不调模型；没有记录就写没有记录，不推断、不评价结果。
 */
import type { MainChatReceiptDto } from "./main-chat-followup.ts";
import { pathKey, samePath } from "./path-utils.ts";
import type { AcceptanceLogEntryDto, ProjectStepDto, WorkspaceDto } from "./types.ts";
import { isStepCompleted } from "./flow-resume.ts";
import { coveredByStart } from "./start-points.ts";

/** 离开不到这么久不出小结：同一个半天里切来切去不需要提醒 */
export const RETURN_GAP_MS = 4 * 60 * 60_000;
const MAX_CHANGES = 4;

export interface ReturnNote {
  since: string;
  last: string;
  changes: string[];
  moreChanges: number;
  next: string;
}

interface Happened {
  at: number;
  /** 同一任务只留最后一条 */
  key: string;
  text: string;
}

function stepLabel(raw: string, steps: readonly ProjectStepDto[]): string {
  const name = raw.split(" / ")[0]!.trim();
  return steps.find((s) => s.workspaceName === name)?.name ?? name;
}

function happenedList(input: ReturnNoteInput): Happened[] {
  const out: Happened[] = [];
  for (const e of input.acceptanceLog) {
    const at = Date.parse(e.decidedAt);
    if (!Number.isFinite(at)) continue;
    const label = stepLabel(e.goalName, input.steps) || e.paths[0] || "成果";
    out.push({ at, key: label, text: `「${label}」存进了项目${e.paths.length ? `（${e.paths.length} 个文件）` : ""}` });
  }
  for (const r of input.receipts) {
    const at = Date.parse(r.occurredAt);
    // 「已保存」的回执和保存记录说的是同一件事，只用保存记录
    if (!Number.isFinite(at) || r.kind === "adopted") continue;
    const label = r.taskLabel.split(/[\\/]+/).filter(Boolean).pop() ?? r.taskLabel;
    out.push({ at, key: stepLabel(label, input.steps), text: r.title.trim() });
  }
  return out.sort((a, b) => a.at - b.at);
}

function nextLine(input: ReturnNoteInput): string {
  if (input.steps.length === 0) return "还没有排步骤";
  const covered = coveredByStart(input.steps, input.settings);
  const step = input.steps.find((s, i) => {
    const open = input.workspaces.some((w) => w.name === s.workspaceName && w.status === "active" && !w.mergedAt);
    return open || !covered.has(i) && !isStepCompleted(s.name, s.workspaceName, input.workspaces, input.acceptanceLog);
  });
  if (!step) return "已排的步骤都存进了项目";
  const ws = input.workspaces.find((w) => w.name === step.workspaceName && w.status === "active" && !w.mergedAt);
  if (!ws) return `可以开始「${step.name}」`;
  const last = [...input.receipts]
    .filter((r) => r.worktreePath && samePath(r.worktreePath, ws.worktreePath, input.isWindows))
    .sort((a, b) => a.seq - b.seq)
    .pop();
  switch (last?.kind) {
    case "awaiting_answer":
      return `「${step.name}」在等你回答`;
    case "review_ready":
    case "completed":
      return `审阅「${step.name}」的结果`;
    case "conflict":
      return `「${step.name}」和项目里的版本有冲突，需要处理`;
    case "failed":
    case "adopt_failed":
      return `「${step.name}」上次没有做完，看一下原因`;
    case "unknown_status":
      return `「${step.name}」状态不明，先核对`;
    default:
      return `继续「${step.name}」`;
  }
}

export interface ReturnNoteInput {
  /** 上次离开这个主对话的时间；没有记录时不出小结 */
  lastSeenAt: string | null;
  now: Date;
  steps: readonly ProjectStepDto[];
  settings?: readonly string[];
  /** 只传本项目的工作区 */
  workspaces: readonly WorkspaceDto[];
  acceptanceLog: readonly AcceptanceLogEntryDto[];
  receipts: readonly MainChatReceiptDto[];
  isWindows: boolean;
}

export function isReturnAfterGap(lastSeenAt: string | null, now: Date): boolean {
  const seen = lastSeenAt ? Date.parse(lastSeenAt) : Number.NaN;
  return Number.isFinite(seen) && now.getTime() - seen >= RETURN_GAP_MS;
}

export function buildReturnNote(input: ReturnNoteInput): ReturnNote | null {
  if (!isReturnAfterGap(input.lastSeenAt, input.now)) return null;
  const seen = Date.parse(input.lastSeenAt!);
  const all = happenedList(input);
  const before = all.filter((h) => h.at <= seen).pop();
  const latest = new Map<string, Happened>();
  for (const h of all) if (h.at > seen) latest.set(h.key, h);
  const changes = [...latest.values()].sort((a, b) => b.at - a.at);
  return {
    since: input.lastSeenAt!,
    last: before?.text ?? "没有保存或任务记录",
    changes: changes.length ? changes.slice(0, MAX_CHANGES).map((h) => h.text) : ["没有新的保存或任务记录"],
    moreChanges: Math.max(0, changes.length - MAX_CHANGES),
    next: nextLine(input),
  };
}

const seenKey = (root: string, isWindows: boolean) => `ccode.mainChatLastSeen:${pathKey(root, isWindows)}`;

export function readMainChatLastSeen(root: string, isWindows: boolean): string | null {
  try {
    return localStorage.getItem(seenKey(root, isWindows));
  } catch {
    return null;
  }
}

export function writeMainChatLastSeen(root: string, isWindows: boolean, at: Date): void {
  try {
    localStorage.setItem(seenKey(root, isWindows), at.toISOString());
  } catch {
    /* localStorage 受限时不出小结即可 */
  }
}
