import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  COLLABORATION_MODES,
  collaborationModeHint,
  collaborationModeLabel,
  listActiveBoundedAutoActivities,
  type CollaborationMode,
  type ProjectAutoCollabState,
} from "../bounded-auto-collab";
import { IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import { safeListen } from "../safe-listen";
import { compactFieldClass, InlineNotice, quietActionClass } from "./PageFrame";

const stateChanged = new Set<(projectRoot: string) => void>();
const activityLabels: Record<ProjectAutoCollabState["activities"][number]["state"], string> = {
  queued: "待发出",
  running: "复核中",
  paused: "已暂停",
  revoked: "已撤销",
  stopped: "已请求停止",
  stop_requested: "已请求停止",
  completed: "已完成",
  pending_verify: "结果待核对",
};

export function refreshProjectAutoCollab(projectRoot: string) {
  for (const refresh of stateChanged) refresh(projectRoot);
}

export function useProjectAutoCollab(projectRoot: string | null) {
  const [snapshot, setSnapshot] = useState<{
    root: string;
    state: ProjectAutoCollabState | null;
    error: string | null;
  } | null>(null);
  useEffect(() => {
    if (!projectRoot) return;
    let sequence = 0;
    const root = projectRoot;
    const load = async () => {
      const request = ++sequence;
      try {
        const state = await invoke<ProjectAutoCollabState>("get_project_auto_collab_state", { projectRoot: root });
        if (sequence === request) setSnapshot({ root, state, error: state ? null : "项目协作状态未返回" });
      } catch (error) {
        if (sequence === request) setSnapshot({ root, state: null, error: String(error) });
      }
    };
    const sync = (changed: string | undefined) => {
      if (!changed || samePath(root, changed, IS_WINDOWS)) void load();
    };
    stateChanged.add(sync);
    const unlisten = safeListen<string>("project-auto-collab-updated", (event) => sync(event.payload));
    void load();
    return () => {
      sequence++;
      stateChanged.delete(sync);
      unlisten();
    };
  }, [projectRoot]);
  return snapshot?.root === projectRoot ? snapshot : null;
}

export default function ProjectAutoCollabPanel({ projectRoot, snapshot }: {
  projectRoot: string;
  snapshot: ReturnType<typeof useProjectAutoCollab>;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const state = snapshot?.state;
  const authorization = state?.authorization;
  const active = listActiveBoundedAutoActivities(state?.activities ?? []);
  async function change(command: string, args: Record<string, unknown>) {
    setPending(true);
    setError(null);
    try {
      await invoke(command, { projectRoot, ...args });
      refreshProjectAutoCollab(projectRoot);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setPending(false);
    }
  }

  function stopOrRevoke(action: "stop" | "revoke", activityId: string | null) {
    void change("revoke_or_stop_auto_collab_activity", { revoke: action === "revoke", activityId });
  }

  return (
    <div className="ccode-well grid gap-2 rounded-xl border border-hairline px-4 py-3 text-xs text-l2">
      <label className="flex items-center justify-between gap-3">
        <span className="min-w-0">
          <span className="block text-sm font-medium text-l1">项目协作模式</span>
          {state && <span className="mt-0.5 block text-l3">{collaborationModeHint(state.mode)}</span>}
        </span>
        <select aria-label="项目协作模式" className={compactFieldClass} value={state?.mode ?? "suggest"}
          disabled={!state} aria-disabled={pending || undefined}
          onChange={(event) => {
            if (!pending) void change("set_project_collaboration_mode", { mode: event.target.value as CollaborationMode });
          }}>
          {COLLABORATION_MODES.map((mode) => <option key={mode} value={mode}>{collaborationModeLabel(mode)}</option>)}
        </select>
      </label>
      {!snapshot && <p role="status" className="text-l3">正在读取协作状态…</p>}
      {snapshot?.error && <InlineNotice>{snapshot.error}</InlineNotice>}
      {error && <InlineNotice>{error}</InlineNotice>}
      {authorization ? (
        <div className="grid gap-1 rounded border border-hairline bg-inset p-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-l1">{authorization.revoked ? "授权已撤销" : "项目授权"} · {authorization.source}</span>
            {!authorization.revoked && <button type="button" aria-label="撤销项目授权" className={quietActionClass}
              disabled={pending} onClick={() => stopOrRevoke("revoke", null)}>撤销授权</button>}
          </div>
          <p className="break-words">{authorization.allowedPurpose} · 到期 {new Date(authorization.expiresAt).toLocaleString()}</p>
          <p className="text-l3">剩余 {Math.max(0, authorization.maxCalls - authorization.usedCalls)} 次 / {authorization.maxRounds} 轮 · 预算余量 $ {Math.max(0, (authorization.budgetUsd ?? 0) - authorization.spentUsd - authorization.reservedUsd).toFixed(4)}</p>
          <details>
            <summary className="cursor-pointer text-l2" aria-label="展开授权范围">授权范围</summary>
            <ul className="mt-1 space-y-1 break-all text-l3">
              {authorization.connections.map((connection) => <li key={connection.seatId}>{connection.seatId} · {connection.model} · {connection.profileId}</li>)}
              {authorization.readableMaterials.map((material) => <li key={material}>{material}</li>)}
            </ul>
          </details>
        </div>
      ) : state?.mode === "bounded_auto" && <InlineNotice tone="info">可在主对话会审建议中选定席位与材料，核对后保存项目授权。</InlineNotice>}
      {!!state?.activities.length && (
        <details open={active.length > 0 || undefined}>
          <summary className="cursor-pointer font-medium text-l1" aria-label="展开协作活动记录">协作活动记录</summary>
          <ul className="mt-1 grid gap-1">
            {state.activities.map((activity) => (
              <li key={activity.activityId} className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded border border-hairline bg-inset px-2 py-1">
                <span className="grow break-words">{activity.source} · {activityLabels[activity.state] ?? "状态待核对"} · 已发 {activity.dispatchedCalls}/{activity.requestedCalls} 次</span>
                {active.includes(activity) && <>
                  <button type="button" aria-label={"停止本次协作"} disabled={pending} className={quietActionClass} onClick={() => stopOrRevoke("stop", activity.activityId)}>停止</button>
                  <button type="button" aria-label={"撤销本次活动的授权"} disabled={pending} className={quietActionClass} onClick={() => stopOrRevoke("revoke", activity.activityId)}>撤销</button>
                </>}
                {activity.message && <p className="basis-full text-l3">{activity.message}</p>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
