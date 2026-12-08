/**
 * 项目群里 @ 负责人「问他们」（2026-12-03 用户「按这个做」，design-expert-roster §20.2 拉进来一起聊落到群里）：
 * 被 @ 的各位同时只读作答，各用自己的研讨连接（consult 槽 > 项目默认），带上群里最近几轮与这一步的情况；
 * 答案按流程顺序记成成员发言（assistant_log_append_member），不进负责人自己的工作对话。
 * 本文件只放纯逻辑（tests/group-ask.test.ts）；调后端的在 group-ask-run.ts。
 */

import type { AssistantTurn } from "./project-assistant-run.ts";

/** 成员发言是谁说的（Rust MemberReplyDto 镜像） */
export interface MemberReply {
  stepIndex: number;
  name: string;
  shortName: string;
  modelLabel: string;
  how: string;
  askId: string;
  /** 项目专家 id（群里 `@专家` 发言时有值；步骤负责人省略或为 null） */
  expertId?: string | null;
}

/** 群里带给负责人的最近几轮（字数有上限，出 Rust 前还会脱敏） */
const TAIL_TURNS = 6;
const TAIL_CHARS = 4000;

/** 群里最近几轮的文字版：项目助手的回答写「项目助手」，成员发言写负责人短名；派活回音不带 */
export function groupTranscript(turns: readonly AssistantTurn[], maxTurns = TAIL_TURNS, maxChars = TAIL_CHARS): string {
  const lines: string[] = [];
  let lastAsk: string | null = null;
  for (const t of turns.filter((x) => !x.echoOf).slice(-maxTurns)) {
    const askKey = t.member?.askId ?? null;
    // 同一次 @ 几位：问题只写一次
    if (!askKey || askKey !== lastAsk) lines.push(`用户：${t.question.trim()}`);
    lastAsk = askKey;
    const who = t.member
      ? t.member.expertId
        ? `「${t.member.shortName}」专家`
        : `「${t.member.shortName}」负责人`
      : "项目助手";
    lines.push(`${who}：${t.answer.trim()}`);
  }
  const text = lines.join("\n");
  return text.length > maxChars ? `（更早的略）\n${text.slice(text.length - maxChars)}` : text;
}

/** 输入框上的 @ 胶囊：全选写「所有负责人」，否则按流程顺序列短名 */
export function mentionLabel(selected: readonly number[], owners: readonly { stepIndex: number; shortName: string }[]): string {
  if (owners.length > 1 && owners.every((o) => selected.includes(o.stepIndex))) return "所有负责人";
  return owners
    .filter((o) => selected.includes(o.stepIndex))
    .map((o) => o.shortName)
    .join("、");
}

/** 多选里点一位：在就去掉，不在就加上，按流程顺序排 */
export function toggleOwner(selected: readonly number[], stepIndex: number): number[] {
  const next = selected.includes(stepIndex) ? selected.filter((i) => i !== stepIndex) : [...selected, stepIndex];
  return next.sort((a, b) => a - b);
}

/** 多选专家里点一位：在就去掉，不在就加上 */
export function toggleExpert(selected: readonly string[], expertId: string): string[] {
  return selected.includes(expertId)
    ? selected.filter((id) => id !== expertId)
    : [...selected, expertId];
}

/** 统一 @ 胶囊文字：同时包含选中的步骤负责人与只读专家 */
export function groupMentionLabel(
  selectedOwnerIdxs: readonly number[],
  owners: readonly { stepIndex: number; shortName: string }[],
  selectedExpertIds: readonly string[],
  experts: readonly { id: string; name: string }[],
): string {
  const parts: string[] = [];
  if (selectedOwnerIdxs.length > 0) {
    const ownerPart = mentionLabel(selectedOwnerIdxs, owners);
    if (ownerPart) parts.push(ownerPart);
  }
  for (const exp of experts) {
    if (selectedExpertIds.includes(exp.id)) parts.push(exp.name);
  }
  return parts.join("、");
}

/** 群里单跳接棒的候选同事（步骤负责人或岗位专家） */
export interface HandoffCandidate {
  key: string;
  kind: "owner" | "expert";
  shortName: string;
  fullName?: string;
  stepIndex?: number;
  expertId?: string;
}

const HANDOFF_HOW_PREFIX = "handoff:";

export function formatHandoffHow(fromShortName: string): string {
  return `${HANDOFF_HOW_PREFIX}${fromShortName.trim()}`;
}

export function parseHandoffSource(how: string | null | undefined): string | null {
  if (!how || !how.startsWith(HANDOFF_HOW_PREFIX)) return null;
  const from = how.slice(HANDOFF_HOW_PREFIX.length).trim();
  return from || null;
}

function stripCodeBlocks(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]+`/g, " ");
}

/**
 * 受控单跳点名识别（防循环、防误触）：
 * - 跳过围栏代码、行内代码、邮箱前缀里的 `@`；
 * - 按名称长度从长到短匹配群内候选同事（短名与全名均可命中）；
 * - 忽略 excludeKeys（发话人自己与本轮已被点名的成员）；
 * - 严格只返回第 1 位被点名的同事及所在句子的交接意图，绝不群发。
 */
export function detectSingleHandoffTarget(
  replyText: string,
  candidates: readonly HandoffCandidate[],
  excludeKeys: ReadonlySet<string>,
): { target: HandoffCandidate; prompt: string } | null {
  const cleaned = stripCodeBlocks(replyText);
  if (!cleaned.includes("@")) return null;

  const aliases: { label: string; candidate: HandoffCandidate }[] = [];
  for (const c of candidates) {
    if (excludeKeys.has(c.key)) continue;
    const s = c.shortName.trim();
    if (s) aliases.push({ label: s, candidate: c });
    const f = c.fullName?.trim();
    if (f && f !== s) aliases.push({ label: f, candidate: c });
  }
  if (aliases.length === 0) return null;
  aliases.sort((a, b) => b.label.length - a.label.length);

  for (let i = 0; i < cleaned.length; i += 1) {
    if (cleaned[i] !== "@") continue;
    // 跳过邮箱地址或英文标识中间的 @（如 user@domain）
    if (i > 0 && /[A-Za-z0-9._-]/.test(cleaned[i - 1])) continue;
    const tail = cleaned.slice(i + 1);
    for (const { label, candidate } of aliases) {
      if (!tail.startsWith(label)) continue;
      // 英文/数字名后面必须接边界，防止 @dev 误命中 @devops
      const lastChar = label[label.length - 1];
      const nextChar = tail[label.length];
      if (/[A-Za-z0-9_-]/.test(lastChar) && nextChar && /[A-Za-z0-9_-]/.test(nextChar)) {
        continue;
      }
      const lineStart = cleaned.lastIndexOf("\n", i) + 1;
      const lineEndRaw = cleaned.indexOf("\n", i);
      const lineEnd = lineEndRaw === -1 ? cleaned.length : lineEndRaw;
      const line = cleaned.slice(lineStart, lineEnd).trim().slice(0, 260);
      return {
        target: candidate,
        prompt: line || `@${candidate.shortName} 请顺手补充衔接口径`,
      };
    }
  }
  return null;
}
