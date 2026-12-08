/** 项目群「问他们」的执行（纯逻辑在 group-ask.ts）：同时问被 @ 的步骤负责人与只读专家，经统一后端命令共用三处记忆，答上来的按顺序记进群记录 */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { AssistantTurn } from "./project-assistant-run";
import type { GroupMemberDto } from "./project-group";
import { projectAgentLaunch, resolveMemberTaskLaunchWithSource } from "./project-agents";
import { AGENTS, type ProjectDto } from "./types";
import { groupTranscript, type MemberReply } from "./group-ask";

export interface GroupOwnerStreamUpdate {
  key: string;
  stepIndex: number;
  shortName: string;
  step?: string;
  text?: string;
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

/** 同时问被 @ 的各位负责人和/或只读专家；答上来的按顺序记进群记录并返回，没答上的进 failures（不记） */
export async function askOwnersInGroup(params: {
  project: ProjectDto;
  members: readonly GroupMemberDto[];
  stepIndexes: readonly number[];
  experts?: readonly GroupExpertAskTarget[];
  expertIds?: readonly string[];
  question: string;
  recentTurns: readonly AssistantTurn[];
  profiles: readonly { id: string; agent: string; models?: readonly string[] }[];
  onStream?: (update: GroupOwnerStreamUpdate) => void;
}): Promise<{ turns: AssistantTurn[]; failures: { shortName: string; reason: string }[] }> {
  const { project, members, question, recentTurns, profiles, onStream } = params;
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

  type AskItem =
    | { kind: "owner"; key: string; shortName: string; member: GroupMemberDto }
    | { kind: "expert"; key: string; shortName: string; expert: GroupExpertAskTarget };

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

  const settled = await Promise.allSettled(
    items.map(async (item, idx) => {
      const others = allNames.filter((n) => n !== item.shortName);
      let profileId: string | null = null;
      let model: string | null = null;
      let effort: string | null = null;
      let fallbackAgent = "claude-code";

      if (item.kind === "owner") {
        const consultBinding = project.taskBindings?.[`step:${item.member.name}#consult`];
        const discussBinding = project.taskBindings?.[`step:${item.member.name}#discuss`];
        const gwBinding = [consultBinding, discussBinding].find((b) =>
          b?.profile?.startsWith("gw:"),
        );
        if (gwBinding) {
          profileId = gwBinding.profile;
          model = gwBinding.model ?? null;
          effort = gwBinding.effort ?? null;
          fallbackAgent = "direct-api";
        } else {
          const launch = resolveMemberTaskLaunchWithSource(
            profiles,
            project.taskBindings,
            item.member.name,
            "consult",
            projectDefault,
            project.defaultPresets,
          ).launch;
          profileId = launch?.profileId ?? null;
          model = launch?.model || null;
          effort = launch?.effort ?? null;
          fallbackAgent = launch?.agentId ?? "claude-code";
        }
      } else {
        const slot = `expert:${item.expert.id}`;
        const bound = project.taskBindings?.[slot];
        if (bound?.profile) {
          profileId = bound.profile;
          model = bound.model ?? null;
          effort = bound.effort ?? null;
          const prof = profiles.find((p) => p.id === bound.profile);
          fallbackAgent = bound.profile.startsWith("gw:")
            ? "direct-api"
            : (prof?.agent ?? "claude-code");
        } else if (projectDefault) {
          profileId = projectDefault.profileId;
          model = projectDefault.model || null;
          effort = projectDefault.effort ?? null;
          fallbackAgent = projectDefault.agentId;
        }
      }

      const streamId = onStream ? `${askId}-${idx}` : null;
      const unlisten = streamId
        ? await listen<{ text?: string; step?: string }>(`group-ask-stream-${streamId}`, (event) => {
            const p = event.payload;
            if (!p) return;
            onStream?.({
              key: item.key,
              stepIndex: item.kind === "owner" ? item.member.stepIndex : -1,
              shortName: item.shortName,
              step: p.step,
              text: p.text,
            });
          }).catch(() => null)
        : null;
      try {
        const answer = await invoke<GroupAskMemberResDto>("group_ask_member", {
          req: {
            projectRoot: project.path,
            question,
            stepName: item.kind === "owner" ? item.member.name : null,
            expertId: item.kind === "expert" ? item.expert.id : null,
            otherNames: others,
            groupTranscript: transcript,
            profileId,
            model,
            effort,
            streamId,
          },
        });
        return {
          item,
          answer,
          modelLabel: formatResponderLabel(answer, fallbackAgent),
        };
      } finally {
        unlisten?.();
      }
    }),
  );

  const turns: AssistantTurn[] = [];
  const failures: { shortName: string; reason: string }[] = [];
  for (let i = 0; i < settled.length; i += 1) {
    const r = settled[i];
    const item = items[i];
    if (r.status === "rejected") {
      failures.push({ shortName: item.shortName, reason: String(r.reason) });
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
  return { turns, failures };
}
