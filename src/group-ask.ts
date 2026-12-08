/**
 * 项目群里 @ 负责人「问他们」（2026-12-03 用户「按这个做」，design-expert-roster §20.2 拉进来一起聊落到群里）：
 * 被 @ 的各位同时只读作答，各用自己的研讨连接（consult 槽 > 项目默认），带上群里最近几轮与这一步的情况；
 * 答案按流程顺序记成成员发言（assistant_log_append_member），不进负责人自己的工作对话。
 * 本文件只放纯逻辑（tests/group-ask.test.ts）；调后端的在 group-ask-run.ts。
 */

import type { AssistantTurn } from "./project-assistant-run.ts";
import type { GroupMemberDto } from "./project-group.ts";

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

/** 给每位负责人的那一问：说清在哪、以什么身份、答多长 */
export function groupAskPrompt(memberName: string, question: string, others: readonly string[]): string {
  const along = others.length > 0 ? `同时被问到的还有：${others.join("、")}。` : "";
  return `（你是本项目「${memberName}」这一步的负责人。用户在项目群里点名问你，${along}请只从你这一步的角度、以只读身份简短作答，几句话即可，第一句先给结论；不动任何文件，不清楚的直说。）\n${question.trim()}`;
}

/** 这位负责人这一步的情况（会话副本缺席时的兜底材料） */
export function memberContext(member: Pick<GroupMemberDto, "name" | "workspaceName" | "stateLabel" | "expectedArtifacts">, transcript: string): string {
  const parts = [`步骤：${member.name}（工作区：${member.workspaceName}）`, `现在：${member.stateLabel}`];
  if (member.expectedArtifacts.length > 0) parts.push(`预期产物：${member.expectedArtifacts.join("、")}`);
  if (transcript.trim()) parts.push(`项目群最近记录：\n${transcript}`);
  return parts.join("\n\n");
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
