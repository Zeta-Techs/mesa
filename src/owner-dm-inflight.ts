/**
 * 负责人私聊在途问答托管（脱离 React 组件生命周期）：
 * - 按 (项目路径, 步骤名) 独立索引在途请求与实时流式文本，切换成员或切回群聊绝不串屏、不污染他人草稿；
 * - 即使私聊组件卸载后才返回结果，仍会把问答记录、自动落稿与提议卡片完整落盘，不会静默丢回复；
 * - 重新打开同一位负责人私聊时自动接回实时流式进度与取消按钮。
 */
import { useCallback, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "./hotkeys";
import { pathKey } from "./path-utils";
import { safeListen } from "./safe-listen";
import { toast } from "./toast";
import { AGENTS } from "./types";
import {
  parseOwnerAsideReply,
  type OwnerDmEntryDto,
  type OwnerDmEntryInput,
} from "./owner-dm";
import { readComposerDraft, writeComposerDraft } from "./composer-drafts";
import { autoApplyOwnerDraftPlan } from "./components/OwnerDmCards";

interface OwnerDmChatResDto {
  text: string;
  how: string;
  costUsd?: number | null;
  responderAgent?: string | null;
  responderProfile?: string | null;
  responderModel?: string | null;
  proposals?: {
    draftPlan?: {
      summary: string;
      decisions: Array<{ q: string; answer: string }>;
      additions: string;
    } | null;
    kickoffReady?: { summary: string } | null;
    proposedTask?: { title: string; task: string; doneCriteria: string } | null;
  } | null;
}

export interface OwnerDmInflightEntry {
  streamId: string;
  question: string;
  rawInput?: string;
  actorLabel: string;
  streamingText: string;
  streamingStep: string | null;
}

export interface OwnerDmInflightSnapshot {
  active: OwnerDmInflightEntry | null;
  completedVersion: number;
}

export interface StartOwnerDmAskParams {
  projectPath: string;
  stepName: string;
  memberShortName: string;
  question: string;
  /** 发送前输入框原文（含 @成员 前缀等），失败回填时优先用原文 */
  rawInput?: string;
  /** 发送前附带的截图路径列表，失败且草稿为空时一并回填到草稿槽 */
  attachedPaths?: string[];
  targetShortName: string;
  targetName: string;
  targetAvatar?: string;
  isAdvisor: boolean;
  profileId: string | null;
  model: string | null;
  effort: string | null;
  fallbackAgent: string;
  fallbackDraft: string;
  hasWorkspace: boolean;
}

const EMPTY_SNAPSHOT: OwnerDmInflightSnapshot = Object.freeze({
  active: null,
  completedVersion: 0,
});

const snapshots = new Map<string, OwnerDmInflightSnapshot>();
const listeners = new Map<string, Set<() => void>>();

function dmKey(projectPath: string, stepName: string): string {
  return `${pathKey(projectPath, IS_WINDOWS)}::${stepName}`;
}

/** 负责人私聊输入框按 `项目路径::步骤名` 隔离草稿的存储键 */
export function ownerDmDraftKey(
  projectPath: string | null | undefined,
  stepName: string | null | undefined,
): string | null {
  if (!projectPath || !stepName) return null;
  return `owner-dm:${dmKey(projectPath, stepName)}`;
}

function getSnapshot(key: string): OwnerDmInflightSnapshot {
  return snapshots.get(key) ?? EMPTY_SNAPSHOT;
}

function setSnapshot(key: string, next: OwnerDmInflightSnapshot) {
  snapshots.set(key, next);
  const subs = listeners.get(key);
  if (!subs) return;
  for (const fn of subs) fn();
}

function subscribeKey(key: string, listener: () => void): () => void {
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) listeners.delete(key);
  };
}

/** 订阅某项目某步骤负责人的私聊在途问答与落盘完成版本 */
export function useOwnerDmInflight(
  projectPath: string,
  stepName: string,
): OwnerDmInflightSnapshot {
  const key = projectPath && stepName ? dmKey(projectPath, stepName) : "";
  const subscribe = useCallback(
    (onStoreChange: () => void) => (key ? subscribeKey(key, onStoreChange) : () => {}),
    [key],
  );
  const read = useCallback(() => (key ? getSnapshot(key) : EMPTY_SNAPSHOT), [key]);
  return useSyncExternalStore(subscribe, read, read);
}

/** 发起并托管一轮只读私聊问答；组件卸载或切人后仍完整写盘并通知重挂视图刷新 */
export async function startOwnerDmAsk(params: StartOwnerDmAskParams): Promise<boolean> {
  const key = dmKey(params.projectPath, params.stepName);
  const cur = getSnapshot(key);
  if (cur.active) return false;

  const sid = `dm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const actorLabel = params.isAdvisor
    ? `${params.targetShortName}（被拉进来 · 只读）`
    : params.targetShortName;

  setSnapshot(key, {
    active: {
      streamId: sid,
      question: params.question,
      rawInput: params.rawInput,
      actorLabel,
      streamingText: "",
      streamingStep: null,
    },
    completedVersion: cur.completedVersion,
  });

  const stopStream = safeListen<{
    text?: string;
    chunk?: string;
    delta?: string;
    step?: string;
  }>(`owner-dm-stream-${sid}`, (ev) => {
    const snap = getSnapshot(key);
    if (!snap.active || snap.active.streamId !== sid) return;
    const payload = ev.payload;
    let nextStep = snap.active.streamingStep;
    let nextText = snap.active.streamingText;
    if (typeof payload?.step === "string" && payload.step) {
      nextStep = payload.step;
    }
    if (typeof payload?.text === "string") {
      nextText = payload.text;
    } else if (typeof payload?.delta === "string") {
      nextText += payload.delta;
    } else if (typeof payload?.chunk === "string") {
      nextText += payload.chunk;
    }
    if (nextStep === snap.active.streamingStep && nextText === snap.active.streamingText) return;
    setSnapshot(key, {
      active: {
        ...snap.active,
        streamingStep: nextStep,
        streamingText: nextText,
      },
      completedVersion: snap.completedVersion,
    });
  });

  let persisted = false;
  try {
    const answer = await invoke<OwnerDmChatResDto>("owner_dm_chat", {
      req: {
        projectRoot: params.projectPath,
        stepName: params.stepName,
        question: params.question,
        advisorStepName: params.isAdvisor ? params.targetName : null,
        profileId: params.profileId,
        model: params.model || null,
        effort: params.effort,
        streamId: sid,
      },
    });

    const respAgent = answer.responderAgent
      ? answer.responderAgent === "direct-api"
        ? answer.responderProfile || "直连网关"
        : (AGENTS.find((a) => a.id === answer.responderAgent)?.label ?? answer.responderAgent)
      : (AGENTS.find((a) => a.id === params.fallbackAgent)?.label ?? params.fallbackAgent);
    const modelLabel = answer.responderModel
      ? `${respAgent} · ${answer.responderModel}`
      : respAgent;

    const parsedFallback = params.isAdvisor
      ? { cleanText: answer.text, kickoffReady: null, proposedTask: null, draftPlan: null }
      : parseOwnerAsideReply(answer.text);
    const draftPlan = answer.proposals?.draftPlan ?? parsedFallback.draftPlan;
    const kickoffReady = answer.proposals?.kickoffReady ?? parsedFallback.kickoffReady;
    const proposedTask = answer.proposals?.proposedTask ?? parsedFallback.proposedTask;
    const cleanText = parsedFallback.cleanText;

    const entryInput: OwnerDmEntryInput = {
      kind: params.isAdvisor ? "advisor" : "qa",
      actorName: params.targetShortName,
      actorAvatar: params.targetAvatar,
      modelLabel,
      how: answer.how,
      question: params.question,
      text: cleanText,
    };
    await invoke<OwnerDmEntryDto>("owner_dm_append", {
      projectRoot: params.projectPath,
      stepName: params.stepName,
      entry: entryInput,
    });
    persisted = true;

    if (draftPlan) {
      const auto = await autoApplyOwnerDraftPlan({
        projectRoot: params.projectPath,
        stepName: params.stepName,
        fallbackDraft: params.fallbackDraft,
        decisions: draftPlan.decisions,
        additions: draftPlan.additions,
      });
      if (auto.applied) {
        toast(`已自动更新「${params.memberShortName}」任务书草稿`, "success");
      }
      await invoke<OwnerDmEntryDto>("owner_dm_append", {
        projectRoot: params.projectPath,
        stepName: params.stepName,
        entry: {
          kind: "draft_plan",
          actorName: params.targetShortName,
          actorAvatar: params.targetAvatar,
          text: draftPlan.summary,
          cardStatus: auto.applied ? "accepted" : "pending",
          payload: {
            decisions: draftPlan.decisions,
            additions: draftPlan.additions,
            ...(auto.applied ? { autoApplied: true, previousDraft: auto.previousDraft } : {}),
          },
        },
      }).catch(() => {});
    }
    if (kickoffReady && !params.hasWorkspace) {
      await invoke<OwnerDmEntryDto>("owner_dm_append", {
        projectRoot: params.projectPath,
        stepName: params.stepName,
        entry: {
          kind: "kickoff_ready",
          actorName: params.targetShortName,
          actorAvatar: params.targetAvatar,
          text: kickoffReady.summary,
          cardStatus: "pending",
        },
      }).catch(() => {});
    }
    if (proposedTask) {
      await invoke<OwnerDmEntryDto>("owner_dm_append", {
        projectRoot: params.projectPath,
        stepName: params.stepName,
        entry: {
          kind: "propose_task",
          actorName: params.targetShortName,
          actorAvatar: params.targetAvatar,
          text: proposedTask.task,
          cardStatus: "pending",
          payload: {
            title: proposedTask.title,
            task: proposedTask.task,
            doneCriteria: proposedTask.doneCriteria,
          },
        },
      }).catch(() => {});
    }
    return true;
  } catch (reason) {
    const msg = String(reason);
    const dKey = ownerDmDraftKey(params.projectPath, params.stepName);
    if (dKey && !readComposerDraft(dKey)) {
      writeComposerDraft(dKey, {
        text: params.rawInput ?? params.question,
        paths: params.attachedPaths ?? [],
      });
    }
    if (!msg.includes("OWNER_DM_CANCELLED") && !msg.includes("ASIDE_CANCELLED")) {
      toast(`只读提问失败：${msg}`, "error");
    }
    return false;
  } finally {
    stopStream();
    const latest = getSnapshot(key);
    const nextVersion = persisted ? latest.completedVersion + 1 : latest.completedVersion;
    if (latest.active?.streamId === sid || persisted) {
      setSnapshot(key, {
        active: latest.active?.streamId === sid ? null : latest.active,
        completedVersion: nextVersion,
      });
    }
  }
}

/** 取消当前步骤负责人的在途私聊提问，返回原问题文本供输入框回填 */
export async function cancelOwnerDmAsk(
  projectPath: string,
  stepName: string,
): Promise<string | null> {
  const key = dmKey(projectPath, stepName);
  const active = getSnapshot(key).active;
  if (!active) return null;
  await invoke("owner_dm_cancel", { streamId: active.streamId }).catch(() => {});
  return active.rawInput ?? active.question;
}
