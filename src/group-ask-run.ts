/** 项目群「问他们」的执行（纯逻辑在 group-ask.ts）：同时问被 @ 的几位，答上来的按流程顺序记进群记录 */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { AssistantTurn } from "./project-assistant-run";
import type { GroupMemberDto } from "./project-group";
import { projectAgentLaunch, resolveMemberTaskLaunchWithSource } from "./project-agents";
import { AGENTS, type ProjectDto } from "./types";
import { groupAskPrompt, groupTranscript, memberContext, type MemberReply } from "./group-ask";

export interface GroupOwnerStreamUpdate {
  stepIndex: number;
  shortName: string;
  step?: string;
  text?: string;
}

interface AsideAnswerDto {
  text: string;
  how: string;
  costUsd?: number | null;
  responderAgent?: string | null;
  responderModel?: string | null;
}

function agentLabel(id: string): string {
  return AGENTS.find((a) => a.id === id)?.label ?? id;
}

/** 同时问被 @ 的几位；答上来的按流程顺序记进群记录并返回，没答上的进 failures（不记） */
export async function askOwnersInGroup(params: {
  project: ProjectDto;
  members: readonly GroupMemberDto[];
  stepIndexes: readonly number[];
  question: string;
  recentTurns: readonly AssistantTurn[];
  profiles: readonly { id: string; agent: string; models?: readonly string[] }[];
  onStream?: (update: GroupOwnerStreamUpdate) => void;
}): Promise<{ turns: AssistantTurn[]; failures: { shortName: string; reason: string }[] }> {
  const { project, members, question, recentTurns, profiles, onStream } = params;
  const targets = members.filter((m) => params.stepIndexes.includes(m.stepIndex)).sort((a, b) => a.stepIndex - b.stepIndex);
  const askId = `ask-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const transcript = groupTranscript(recentTurns);
  const projectDefault = projectAgentLaunch(
    profiles as Parameters<typeof projectAgentLaunch>[0],
    project.defaultAgent,
    project.defaultProfiles,
    project.defaultModels,
    project.defaultPresets,
  );
  const settled = await Promise.allSettled(
    targets.map(async (m) => {
      const launch = resolveMemberTaskLaunchWithSource(
        profiles,
        project.taskBindings,
        m.name,
        "consult",
        projectDefault,
        project.defaultPresets,
      ).launch;
      const streamId = onStream
        ? `${askId}-s${m.stepIndex}`
        : null;
      const unlisten = streamId
        ? await listen<{ text?: string; step?: string }>(`aside-stream-${streamId}`, (event) => {
            const p = event.payload;
            if (!p) return;
            onStream?.({
              stepIndex: m.stepIndex,
              shortName: m.shortName,
              step: p.step,
              text: p.text,
            });
          }).catch(() => null)
        : null;
      try {
        const answer = await invoke<AsideAnswerDto>("chat_ask_aside", {
          req: {
            agent: launch?.agentId ?? "claude-code",
            sessionId: null,
            filePath: null,
            profileId: launch?.profileId ?? null,
            model: launch?.model || null,
            overrideProfileId: launch?.profileId ?? null,
            overrideModel: launch?.model || null,
            cwd: m.worktreePath ?? project.path,
            question: groupAskPrompt(
              m.name,
              question,
              targets.filter((o) => o.stepIndex !== m.stepIndex).map((o) => o.shortName),
            ),
            history: [],
            fallbackTranscript: memberContext(m, transcript),
            streamId,
          },
        });
        const who = agentLabel(answer.responderAgent ?? launch?.agentId ?? "claude-code");
        return { m, answer, modelLabel: answer.responderModel ? `${who} · ${answer.responderModel}` : who };
      } finally {
        unlisten?.();
      }
    }),
  );
  const turns: AssistantTurn[] = [];
  const failures: { shortName: string; reason: string }[] = [];
  for (let i = 0; i < settled.length; i += 1) {
    const r = settled[i];
    const m = targets[i];
    if (r.status === "rejected") {
      failures.push({ shortName: m.shortName, reason: String(r.reason) });
      continue;
    }
    const member: MemberReply = {
      stepIndex: m.stepIndex,
      name: m.name,
      shortName: m.shortName,
      modelLabel: r.value.modelLabel,
      how: r.value.answer.how,
      askId,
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
      failures.push({ shortName: m.shortName, reason: String(reason) });
    }
  }
  return { turns, failures };
}
