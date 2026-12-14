/** 项目群「问他们」的执行（纯逻辑在 group-ask.ts）：同时问被 @ 的步骤负责人与只读专家，经统一后端命令共用三处记忆，答上来的按顺序记进群记录 */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { AssistantTurn } from "./project-assistant-run";
import type { GroupMemberDto } from "./project-group";
import { projectAgentLaunch, resolveMemberTaskLaunchWithSource } from "./project-agents";
import { AGENTS, type ProjectDto } from "./types";
import {
  detectSingleHandoffTarget,
  formatHandoffHow,
  groupTranscript,
  type HandoffCandidate,
  type MemberReply,
} from "./group-ask";

export interface GroupOwnerStreamUpdate {
  key: string;
  stepIndex: number;
  shortName: string;
  step?: string;
  text?: string;
  thinkingTokens?: number;
  rateLimit?: { status?: string; resetsAt?: string; utilizationPct?: number; reason?: string };
}

export interface GroupAskCancelHandle {
  cancelled: boolean;
  streamIds: Set<string>;
}

export interface GroupExpertAskTarget {
  id: string;
  name: string;
}

interface GroupAskMemberResDto {
  text: string;
  how: string;
  costUsd?: number | null;
  responderAgent?: string | null;
  responderProfile?: string | null;
  responderModel?: string | null;
}

type AskItem =
  | { kind: "owner"; key: string; shortName: string; member: GroupMemberDto }
  | { kind: "expert"; key: string; shortName: string; expert: GroupExpertAskTarget };

function agentLabel(id: string): string {
  return AGENTS.find((a) => a.id === id)?.label ?? id;
}

function formatResponderLabel(res: GroupAskMemberResDto, fallbackAgent: string): string {
  const who =
    res.responderAgent === "direct-api"
      ? res.responderProfile || "直连网关"
      : agentLabel(res.responderAgent ?? fallbackAgent);
  return res.responderModel ? `${who} · ${res.responderModel}` : who;
}

function resolveAskItemConnection(
  item: AskItem,
  project: ProjectDto,
  profiles: readonly { id: string; agent: string; models?: readonly string[] }[],
  projectDefault: ReturnType<typeof projectAgentLaunch>,
): { profileId: string | null; model: string | null; effort: string | null; fallbackAgent: string } {
  if (item.kind === "owner") {
    const consultBinding = project.taskBindings?.[`step:${item.member.name}#consult`];
    const discussBinding = project.taskBindings?.[`step:${item.member.name}#discuss`];
    const gwBinding = [consultBinding, discussBinding].find((b) =>
      b?.profile?.startsWith("gw:"),
    );
    if (gwBinding) {
      return {
        profileId: gwBinding.profile,
        model: gwBinding.model ?? null,
        effort: gwBinding.effort ?? null,
        fallbackAgent: "direct-api",
      };
    }
    const launch = resolveMemberTaskLaunchWithSource(
      profiles,
      project.taskBindings,
      item.member.name,
      "consult",
      projectDefault,
      project.defaultPresets,
    ).launch;
    return {
      profileId: launch?.profileId ?? null,
      model: launch?.model || null,
      effort: launch?.effort ?? null,
      fallbackAgent: launch?.agentId ?? "claude-code",
    };
  }
  const slot = `expert:${item.expert.id}`;
  const bound = project.taskBindings?.[slot];
  if (bound?.profile) {
    const prof = profiles.find((p) => p.id === bound.profile);
    return {
      profileId: bound.profile,
      model: bound.model ?? null,
      effort: bound.effort ?? null,
      fallbackAgent: bound.profile.startsWith("gw:") ? "direct-api" : (prof?.agent ?? "claude-code"),
    };
  }
  if (projectDefault) {
    return {
      profileId: projectDefault.profileId,
      model: projectDefault.model || null,
      effort: projectDefault.effort ?? null,
      fallbackAgent: projectDefault.agentId,
    };
  }
  return { profileId: null, model: null, effort: null, fallbackAgent: "claude-code" };
}

async function runSingleGroupAsk(params: {
  item: AskItem;
  project: ProjectDto;
  question: string;
  otherNames: string[];
  peerNames: string[];
  allowHandoff: boolean;
  transcript: string;
  profiles: readonly { id: string; agent: string; models?: readonly string[] }[];
  projectDefault: ReturnType<typeof projectAgentLaunch>;
  streamId: string;
  cancelHandle?: GroupAskCancelHandle;
  onStream?: (update: GroupOwnerStreamUpdate) => void;
}): Promise<{ item: AskItem; answer: GroupAskMemberResDto; modelLabel: string }> {
  const {
    item,
    project,
    question,
    otherNames,
    peerNames,
    allowHandoff,
    transcript,
    profiles,
    projectDefault,
    streamId,
    cancelHandle,
    onStream,
  } = params;
  if (cancelHandle?.cancelled) throw new Error("OWNER_DM_CANCELLED");
  cancelHandle?.streamIds.add(streamId);
  const conn = resolveAskItemConnection(item, project, profiles, projectDefault);
  const unlisten = onStream
    ? await listen<{ text?: string; step?: string }>(`group-ask-stream-${streamId}`, (event) => {
        if (cancelHandle?.cancelled) return;
        const p = event.payload;
        if (!p) return;
        onStream({
          key: item.key,
          stepIndex: item.kind === "owner" ? item.member.stepIndex : -1,
          shortName: item.shortName,
          step: p.step,
          text: p.text,
        });
      }).catch(() => null)
    : null;
  if (cancelHandle?.cancelled) {
    unlisten?.();
    cancelHandle.streamIds.delete(streamId);
    throw new Error("OWNER_DM_CANCELLED");
  }
  try {
    const answer = await invoke<GroupAskMemberResDto>("group_ask_member", {
      req: {
        projectRoot: project.path,
        question,
        stepName: item.kind === "owner" ? item.member.name : null,
        expertId: item.kind === "expert" ? item.expert.id : null,
        otherNames,
        peerNames,
        allowHandoff,
        groupTranscript: transcript,
        profileId: conn.profileId,
        model: conn.model,
        effort: conn.effort,
        streamId,
      },
    });
    return {
      item,
      answer,
      modelLabel: formatResponderLabel(answer, conn.fallbackAgent),
    };
  } finally {
    cancelHandle?.streamIds.delete(streamId);
    unlisten?.();
  }
}

/** 同时问被 @ 的各位负责人和/或只读专家；答上来的按顺序记进群记录并返回，若答复明确 @ 了某位同事则执行受控单跳补充（严格封顶 1 跳 1 人） */
export async function askOwnersInGroup(params: {
  project: ProjectDto;
  members: readonly GroupMemberDto[];
  stepIndexes: readonly number[];
  experts?: readonly GroupExpertAskTarget[];
  expertIds?: readonly string[];
  question: string;
  recentTurns: readonly AssistantTurn[];
  profiles: readonly { id: string; agent: string; models?: readonly string[] }[];
  allowHandoff?: boolean;
  cancelHandle?: GroupAskCancelHandle;
  onStream?: (update: GroupOwnerStreamUpdate) => void;
}): Promise<{ turns: AssistantTurn[]; failures: { shortName: string; reason: string }[] }> {
  const { project, members, question, recentTurns, profiles, cancelHandle, onStream } = params;
  const allowHandoff = params.allowHandoff !== false;
  const ownerTargets = members
    .filter((m) => params.stepIndexes.includes(m.stepIndex))
    .sort((a, b) => a.stepIndex - b.stepIndex);
  const expertTargets = (params.experts ?? []).filter((e) =>
    (params.expertIds ?? []).includes(e.id),
  );
  const askId = `ask-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const transcript = groupTranscript(recentTurns);
  const projectDefault = projectAgentLaunch(
    profiles as Parameters<typeof projectAgentLaunch>[0],
    project.defaultAgent,
    project.defaultProfiles,
    project.defaultModels,
    project.defaultPresets,
  );
  const allNames = [
    ...ownerTargets.map((m) => m.shortName),
    ...expertTargets.map((e) => e.name),
  ];

  const items: AskItem[] = [
    ...ownerTargets.map((member) => ({
      kind: "owner" as const,
      key: `owner:${member.stepIndex}`,
      shortName: member.shortName,
      member,
    })),
    ...expertTargets.map((expert) => ({
      kind: "expert" as const,
      key: `expert:${expert.id}`,
      shortName: expert.name,
      expert,
    })),
  ];

  const allCandidates: HandoffCandidate[] = [
    ...members.map((m) => ({
      key: `owner:${m.stepIndex}`,
      kind: "owner" as const,
      shortName: m.shortName,
      fullName: m.name,
      stepIndex: m.stepIndex,
    })),
    ...(params.experts ?? []).map((e) => ({
      key: `expert:${e.id}`,
      kind: "expert" as const,
      shortName: e.name,
      expertId: e.id,
    })),
  ];
  const askedKeys = new Set(items.map((i) => i.key));
  const roomPeerNames = allCandidates
    .filter((c) => !askedKeys.has(c.key))
    .map((c) => c.shortName);

  const settled = await Promise.allSettled(
    items.map((item, idx) =>
      runSingleGroupAsk({
        item,
        project,
        question,
        otherNames: allNames.filter((n) => n !== item.shortName),
        peerNames: roomPeerNames,
        allowHandoff: allowHandoff && roomPeerNames.length > 0,
        transcript,
        profiles,
        projectDefault,
        streamId: `${askId}-${idx}`,
        cancelHandle,
        onStream,
      }),
    ),
  );

  if (cancelHandle?.cancelled) return { turns: [], failures: [] };

  const turns: AssistantTurn[] = [];
  const failures: { shortName: string; reason: string }[] = [];
  for (let i = 0; i < settled.length; i += 1) {
    const r = settled[i];
    const item = items[i];
    if (r.status === "rejected") {
      const msg = String(r.reason);
      if (!msg.includes("OWNER_DM_CANCELLED") && !msg.includes("ASIDE_CANCELLED")) {
        failures.push({ shortName: item.shortName, reason: msg });
      }
      continue;
    }
    const member: MemberReply =
      item.kind === "owner"
        ? {
            stepIndex: item.member.stepIndex,
            name: item.member.name,
            shortName: item.member.shortName,
            modelLabel: r.value.modelLabel,
            how: r.value.answer.how,
            askId,
          }
        : {
            stepIndex: 0,
            name: item.expert.name,
            shortName: item.expert.name,
            modelLabel: r.value.modelLabel,
            how: r.value.answer.how,
            askId,
            expertId: item.expert.id,
          };
    try {
      turns.push(
        await invoke<AssistantTurn>("assistant_log_append_member", {
          projectRoot: project.path,
          question: question.trim(),
          answer: r.value.answer.text,
          member,
          costUsd: r.value.answer.costUsd ?? null,
        }),
      );
    } catch (reason) {
      failures.push({ shortName: item.shortName, reason: String(reason) });
    }
  }

  // 受控单跳同事补充：仅在允许接棒且 Wave 0 确有成员在正文中明确 @ 了另一位未发言同事时触发，严格封顶 1 跳 1 人
  if (!cancelHandle?.cancelled && allowHandoff && turns.length > 0 && roomPeerNames.length > 0) {
    for (const wave0Turn of turns) {
      if (cancelHandle?.cancelled) break;
      const fromShortName = wave0Turn.member?.shortName;
      if (!fromShortName) continue;
      const hit = detectSingleHandoffTarget(wave0Turn.answer, allCandidates, askedKeys);
      if (!hit) continue;

      let hopItem: AskItem | null = null;
      if (hit.target.kind === "owner" && typeof hit.target.stepIndex === "number") {
        const member = members.find((m) => m.stepIndex === hit.target.stepIndex);
        if (member) {
          hopItem = { kind: "owner", key: hit.target.key, shortName: member.shortName, member };
        }
      } else if (hit.target.kind === "expert" && hit.target.expertId) {
        const expert = (params.experts ?? []).find((e) => e.id === hit.target.expertId);
        if (expert) {
          hopItem = { kind: "expert", key: hit.target.key, shortName: expert.name, expert };
        }
      }
      if (!hopItem) break;

      const hopTranscript = groupTranscript([...recentTurns, ...turns]);
      const hopQuestion = `「${fromShortName}」刚才在群里点名请你顺手补充口径：${hit.prompt}\n（原问题：${question.trim()}）`;
      try {
        const hopRes = await runSingleGroupAsk({
          item: hopItem,
          project,
          question: hopQuestion,
          otherNames: [],
          peerNames: [],
          allowHandoff: false,
          transcript: hopTranscript,
          profiles,
          projectDefault,
          streamId: `${askId}-hop1`,
          cancelHandle,
          onStream,
        });
        if (cancelHandle?.cancelled) break;
        const hopMember: MemberReply =
          hopItem.kind === "owner"
            ? {
                stepIndex: hopItem.member.stepIndex,
                name: hopItem.member.name,
                shortName: hopItem.member.shortName,
                modelLabel: hopRes.modelLabel,
                how: formatHandoffHow(fromShortName),
                askId,
              }
            : {
                stepIndex: 0,
                name: hopItem.expert.name,
                shortName: hopItem.expert.name,
                modelLabel: hopRes.modelLabel,
                how: formatHandoffHow(fromShortName),
                askId,
                expertId: hopItem.expert.id,
              };
        turns.push(
          await invoke<AssistantTurn>("assistant_log_append_member", {
            projectRoot: project.path,
            question: question.trim(),
            answer: hopRes.answer.text,
            member: hopMember,
            costUsd: hopRes.answer.costUsd ?? null,
          }),
        );
      } catch (reason) {
        const msg = String(reason);
        if (!cancelHandle?.cancelled && !msg.includes("OWNER_DM_CANCELLED") && !msg.includes("ASIDE_CANCELLED")) {
          failures.push({ shortName: hopItem.shortName, reason: msg });
        }
      }
      // 严格封顶 1 跳 1 位，命中并执行一次即停
      break;
    }
  }

  return { turns, failures };
}
