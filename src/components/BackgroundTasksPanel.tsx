import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AGENTS, type RunDto } from "../types";
import { InlineNotice, paneOutlineButtonClass } from "./PageFrame";
import { usePolling } from "../polling";
import {
  applySourceQueryError,
  applySourceQuerySuccess,
  createSourceQuerySnapshot,
  formatLastSuccessTime,
  type SourceQuerySnapshot,
} from "../background-tasks-state";

/** 低频诊断区提供无头任务停止入口，避免只能等待超时。
 *  外形统一对齐设置页分组卡（SubHeading + .ccode-well rounded-xl）。 */
export default function BackgroundTasksPanel() {
  const [snap, setSnap] = useState<SourceQuerySnapshot<RunDto>>(() =>
    createSourceQuerySnapshot<RunDto>(),
  );
  const [actionErr, setActionErr] = useState<string | null>(null);
  const [stopping, setStopping] = useState<string | null>(null);
  const reqSeqRef = useRef(0);

  const reload = useCallback(async (alive: () => boolean = () => true) => {
    const seq = ++reqSeqRef.current;
    try {
      const rows = await invoke<RunDto[]>("active_background_runs");
      if (!alive() || seq < reqSeqRef.current) return;
      setSnap((prev) => applySourceQuerySuccess(prev, Array.isArray(rows) ? rows : [], Date.now()));
    } catch (reason) {
      if (!alive() || seq < reqSeqRef.current) return;
      setSnap((prev) => applySourceQueryError(prev, String(reason)));
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    void reload(() => !disposed);
    return () => {
      disposed = true;
    };
  }, [reload]);

  usePolling(reload, 2000);

  const runs = snap.items;
  const staleAt = snap.error ? formatLastSuccessTime(snap.lastSuccessAt) : null;
  const queryNotice = snap.error
    ? `后台任务查询失败${staleAt ? `（保留 ${staleAt} 最后成功结果）` : ""}：${snap.error}`
    : null;
  const displayError = actionErr ?? queryNotice;
  const showEmpty = snap.hasSucceeded && !snap.error && !actionErr && runs.length === 0;
  const agentLabel = (id: string) => AGENTS.find((a) => a.id === id)?.label ?? id;
  return (
    <div className="mt-6">
      <div className="mb-2 px-0.5">
        <h3 className="text-xs font-semibold tracking-wide text-l2">后台任务</h3>
      </div>
      <div className="ccode-well divide-y divide-hairline overflow-hidden rounded-xl border border-hairline px-4 py-1.5">
        {displayError && (
          <div className="flex items-center justify-between gap-2 py-1.5">
            <div className="min-w-0 flex-1">
              <InlineNotice tone="err">{displayError}</InlineNotice>
            </div>
            <button
              type="button"
              className={`${paneOutlineButtonClass} shrink-0`}
              onClick={() => {
                setActionErr(null);
                void reload();
              }}
            >
              重试
            </button>
          </div>
        )}
        {showEmpty && <p className="py-2 text-xs text-l4">现在没有在后台跑的任务</p>}
        {runs.map((run) => (
          <div key={run.id} className="flex items-center gap-3 py-2 text-xs">
            <span className="min-w-0 flex-1 truncate text-sm text-l2">
              {agentLabel(run.agent)} · {run.taskRef || run.projectRoot || "AI 辅助任务"}
            </span>
            <button
              type="button"
              disabled={stopping === run.id}
              className={`${paneOutlineButtonClass} shrink-0`}
              onClick={() => {
                setStopping(run.id);
                setActionErr(null);
                void invoke("run_cancel", { id: run.id })
                  .then(() => reload())
                  .catch((reason) => setActionErr(String(reason)))
                  .finally(() => setStopping(null));
              }}
            >
              {stopping === run.id ? "请求停止…" : "停止"}
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
