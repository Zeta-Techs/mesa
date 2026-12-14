/**
 * 项目助手与项目群 `@负责人/@专家` 群问的在途状态与缓存托管（脱离 React 组件生命周期）：
 * - 按项目路径（`pathKey(projectPath, IS_WINDOWS)`）独立索引在途请求、流式正文、失败回执与问答缓存；
 * - 项目 A 提问途中切到项目 B 时绝不锁死项目 B 的输入框，回包只写进项目 A 的缓存与历史；
 * - 从项目群点进负责人私聊或线程页导致 `<ProjectAssistantPanel embedded />` 卸载后再返回时，无缝接回流式进度与停止钮；
 * - 支持取消统筹提问（`project_assistant_cancel`）。
 */
import { useCallback, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "./hotkeys";
import { pathKey } from "./path-utils";
import { assistantErrorText, type AssistantIntent } from "./project-assistant";
import {
  askProjectAssistant,
  ASSISTANT_CANCELLED,
  type AssistantFocus,
  type AssistantTurn,
} from "./project-assistant-run";
import { readComposerDraft, writeComposerDraft } from "./composer-drafts";
import { resolveTeamImagesForSend, type TeamImageItem } from "./components/TeamComposerTools";
import type { ProjectDto } from "./types";

export interface AssistantOrchestratorInflight {
  streamId: string;
  question: string;
  rawQuestion: string;
  focus: AssistantFocus | null;
  images: TeamImageItem[];
  intent: AssistantIntent;
  inspecting: boolean;
  startedAt: number;
  liveText: string;
  liveStep: string | null;
}

export interface AssistantFailedState {
  error: string;
  question: string;
  focus: AssistantFocus | null;
  images: TeamImageItem[];
}

export interface ProjectAssistantInflightSnapshot {
  activeAsk: AssistantOrchestratorInflight | null;
  failed: AssistantFailedState | null;
  freshAt: string | null;
  completedVersion: number;
}

const EMPTY_SNAPSHOT: ProjectAssistantInflightSnapshot = Object.freeze({
  activeAsk: null,
  failed: null,
  freshAt: null,
  completedVersion: 0,
});

const snapshots = new Map<string, ProjectAssistantInflightSnapshot>();
const listeners = new Map<string, Set<() => void>>();
const cancelledOrchestratorStreams = new Set<string>();

const turnsCache = new Map<string, AssistantTurn[]>();
const memoryCountCache = new Map<string, number | null>();

function projKey(projectPath: string | null | undefined): string {
  return projectPath ? pathKey(projectPath, IS_WINDOWS) : "";
}

/** 项目助手/项目群输入框按项目路径隔离草稿与暂存箱的统一存储键 */
export function assistantDraftKey(projectPath: string | null | undefined): string | null {
  const k = projKey(projectPath);
  return k ? `assistant:${k}` : null;
}

export function getCachedAssistantTurns(projectPath: string | null | undefined): AssistantTurn[] | undefined {
  const k = projKey(projectPath);
  return k ? turnsCache.get(k) : undefined;
}

export function setCachedAssistantTurns(projectPath: string | null | undefined, list: AssistantTurn[]): void {
  const k = projKey(projectPath);
  if (!k) return;
  turnsCache.set(k, list);
  if (turnsCache.size > 24) {
    const oldest = turnsCache.keys().next().value;
    if (oldest !== undefined && oldest !== k) {
      turnsCache.delete(oldest);
      memoryCountCache.delete(oldest);
    }
  }
}

export function updateCachedAssistantTurns(
  projectPath: string | null | undefined,
  updater: (prev: AssistantTurn[]) => AssistantTurn[],
): AssistantTurn[] {
  const cur = getCachedAssistantTurns(projectPath) ?? [];
  const next = updater(cur);
  setCachedAssistantTurns(projectPath, next);
  return next;
}

export function getCachedAssistantMemoryCount(projectPath: string | null | undefined): number | null {
  const k = projKey(projectPath);
  return k ? (memoryCountCache.get(k) ?? null) : null;
}

export function setCachedAssistantMemoryCount(
  projectPath: string | null | undefined,
  count: number | null,
): void {
  const k = projKey(projectPath);
  if (k) memoryCountCache.set(k, count);
}

function getSnapshot(key: string): ProjectAssistantInflightSnapshot {
  return snapshots.get(key) ?? EMPTY_SNAPSHOT;
}

function setSnapshot(key: string, next: ProjectAssistantInflightSnapshot) {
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

/** 订阅某项目的项目助手与 `@成员` 群问在途状态（跨项目天然隔离） */
export function useProjectAssistantInflight(
  projectPath: string | null | undefined,
): ProjectAssistantInflightSnapshot {
  const key = projKey(projectPath);
  const subscribe = useCallback(
    (onStoreChange: () => void) => (key ? subscribeKey(key, onStoreChange) : () => {}),
    [key],
  );
  const read = useCallback(() => (key ? getSnapshot(key) : EMPTY_SNAPSHOT), [key]);
  return useSyncExternalStore(subscribe, read, read);
}

export function clearProjectAssistantFailed(projectPath: string | null | undefined): void {
  const key = projKey(projectPath);
  if (!key) return;
  const cur = getSnapshot(key);
  if (!cur.failed) return;
  setSnapshot(key, { ...cur, failed: null });
}

function restoreDraftIfSlotEmpty(
  projectPath: string,
  text: string,
  paths: string[] = [],
) {
  const dKey = assistantDraftKey(projectPath);
  if (!dKey) return;
  if (!readComposerDraft(dKey) && (text.trim() || paths.length > 0)) {
    writeComposerDraft(dKey, { text, paths });
  }
}

export interface StartProjectAssistantAskParams {
  projectPath: string;
  project: ProjectDto | null;
  question: string;
  rawQuestion: string;
  history: readonly AssistantTurn[];
  focus: AssistantFocus | null;
  intent: AssistantIntent;
  inspecting: boolean;
  attached: TeamImageItem[];
  where?: string;
  overrideConnection?: { profileId: string; model: string | null; line: string } | null;
  onSettingsChanged?: () => void;
  onReleaseImages?: (attached: TeamImageItem[]) => void;
}

/** 发起并托管一轮项目助手统筹提问；切项目或卸载面板后仍只写回原项目缓存与历史 */
export async function startProjectAssistantAsk(
  params: StartProjectAssistantAskParams,
): Promise<{ ok: boolean; cancelled: boolean }> {
  const key = projKey(params.projectPath);
  if (!key) return { ok: false, cancelled: false };
  const cur = getSnapshot(key);
  if (cur.activeAsk) return { ok: false, cancelled: false };

  const streamId = crypto.randomUUID();
  setSnapshot(key, {
    ...cur,
    activeAsk: {
      streamId,
      question: params.question,
      rawQuestion: params.rawQuestion,
      focus: params.focus,
      images: params.attached,
      intent: params.intent,
      inspecting: params.inspecting,
      startedAt: Date.now(),
      liveText: "",
      liveStep: null,
    },
    failed: null,
  });

  try {
    const resolvedImagePaths =
      params.attached.length > 0 ? await resolveTeamImagesForSend(params.attached) : [];
    if (cancelledOrchestratorStreams.has(streamId)) {
      throw new Error(ASSISTANT_CANCELLED);
    }
    const turn = await askProjectAssistant({
      projectPath: params.projectPath,
      project: params.project,
      question: params.question,
      history: params.history,
      focus: params.focus,
      intent: params.intent,
      inspect: params.inspecting,
      images: resolvedImagePaths,
      where: params.where,
      streamId,
      overrideConnection: params.overrideConnection,
      onStream: (update) => {
        if (cancelledOrchestratorStreams.has(streamId)) return;
        const snap = getSnapshot(key);
        if (!snap.activeAsk || snap.activeAsk.streamId !== streamId) return;
        const nextText = update.text !== undefined ? update.text : snap.activeAsk.liveText;
        const nextStep = update.step ? update.step : snap.activeAsk.liveStep;
        if (nextText === snap.activeAsk.liveText && nextStep === snap.activeAsk.liveStep) return;
        setSnapshot(key, {
          ...snap,
          activeAsk: {
            ...snap.activeAsk,
            liveText: nextText,
            liveStep: nextStep,
          },
        });
      },
    });
    if (cancelledOrchestratorStreams.has(streamId)) {
      throw new Error(ASSISTANT_CANCELLED);
    }
    params.onReleaseImages?.(params.attached);
    updateCachedAssistantTurns(params.projectPath, (list) => [...list, turn]);
    if (turn.proposals?.settingsApplied?.items?.length) {
      params.onSettingsChanged?.();
    }
    const latest = getSnapshot(key);
    setSnapshot(key, {
      ...latest,
      activeAsk: latest.activeAsk?.streamId === streamId ? null : latest.activeAsk,
      failed: null,
      freshAt: turn.at,
      completedVersion: latest.completedVersion + 1,
    });
    return { ok: true, cancelled: false };
  } catch (reason) {
    const wasCancelled =
      cancelledOrchestratorStreams.has(streamId) || String(reason).includes(ASSISTANT_CANCELLED);
    const latest = getSnapshot(key);
    if (wasCancelled) {
      restoreDraftIfSlotEmpty(
        params.projectPath,
        params.rawQuestion.trim() ? params.rawQuestion : "",
        params.attached.map((x) => x.path),
      );
      if (latest.activeAsk?.streamId === streamId) {
        setSnapshot(key, { ...latest, activeAsk: null });
      }
      return { ok: false, cancelled: true };
    }
    setSnapshot(key, {
      ...latest,
      activeAsk: latest.activeAsk?.streamId === streamId ? null : latest.activeAsk,
      failed: {
        error: assistantErrorText(String(reason)),
        question: params.question,
        focus: params.focus,
        images: params.attached,
      },
    });
    return { ok: false, cancelled: false };
  } finally {
    cancelledOrchestratorStreams.delete(streamId);
  }
}

/** 停止某项目在途的项目助手统筹提问，返回原问题与附图供当前空输入框即时回填 */
export function cancelProjectAssistantAsk(projectPath: string | null | undefined): {
  rawQuestion: string;
  focus: AssistantFocus | null;
  images: TeamImageItem[];
} | null {
  const key = projKey(projectPath);
  if (!key) return null;
  const snap = getSnapshot(key);
  const active = snap.activeAsk;
  if (!active) return null;
  cancelledOrchestratorStreams.add(active.streamId);
  setSnapshot(key, { ...snap, activeAsk: null });
  restoreDraftIfSlotEmpty(
    projectPath!,
    active.rawQuestion.trim() ? active.rawQuestion : "",
    active.images.map((x) => x.path),
  );
  void invoke("project_assistant_cancel", { streamId: active.streamId }).catch(() => {});
  return {
    rawQuestion: active.rawQuestion,
    focus: active.focus,
    images: active.images,
  };
}
