import { useCallback, useEffect, useRef, useState } from "react";
import { IS_WINDOWS } from "../hotkeys";
import {
  resolveSignoffStep,
  signoffTargetLabel,
  subscribeResearchSignoffRequest,
  takeResearchSignoffRequest,
  type ResearchSignoffTarget,
} from "../research-signoff-request";
import { toast } from "../toast";
import type { ProjectStepDto, WorkspaceDto } from "../types";
import { secondaryActionClass } from "./PageFrame";

/**
 * 签字台接「去审阅」请求：收到后重读步骤与工作区，读完再锁定到指定步骤。
 * `hold` 为真时签字台不能自动锁第一步；`missing` 是没找到的对象名。
 */
export function useSignoffRequest(input: {
  projectRoot: string;
  /** 每成功读完一次步骤与工作区加一 */
  loadTick: number;
  steps: readonly ProjectStepDto[];
  workspaces: readonly WorkspaceDto[];
  /** 正在保存或补记验收 */
  busy: boolean;
  lockedStepName: string | null;
  reload: () => void;
  showSignoff: () => void;
  relockToStep: (stepName: string) => void;
  clearLock: () => void;
}): { hold: boolean; missing: string | null; clearMissing: () => void } {
  const latest = useRef(input);
  latest.current = input;
  const [request, setRequest] = useState<{ target: ResearchSignoffTarget; since: number } | null>(null);
  const [missing, setMissing] = useState<string | null>(null);
  const { projectRoot, loadTick } = input;

  const refuseWhileBusy = (target: ResearchSignoffTarget) => {
    const cur = latest.current;
    if (!cur.busy) return false;
    toast(
      `「${cur.lockedStepName ?? "当前步骤"}」正在保存，没有切换到「${signoffTargetLabel(target)}」。保存完成后再点一次`,
      "warning",
    );
    return true;
  };

  useEffect(() => {
    setRequest(null);
    setMissing(null);
    const pick = () => {
      const target = takeResearchSignoffRequest(projectRoot, IS_WINDOWS);
      if (!target) return;
      const cur = latest.current;
      cur.showSignoff();
      if (refuseWhileBusy(target)) return;
      setMissing(null);
      setRequest({ target, since: cur.loadTick });
      cur.reload();
    };
    pick();
    return subscribeResearchSignoffRequest(pick);
  }, [projectRoot]);

  useEffect(() => {
    if (!request || loadTick <= request.since) return;
    setRequest(null);
    const cur = latest.current;
    if (refuseWhileBusy(request.target)) return;
    const step = resolveSignoffStep(request.target, cur.steps, cur.workspaces, IS_WINDOWS);
    if (step) {
      cur.relockToStep(step.name);
    } else {
      cur.clearLock();
      setMissing(signoffTargetLabel(request.target));
    }
  }, [request, loadTick]);

  const clearMissing = useCallback(() => setMissing(null), []);
  return { hold: request !== null || missing !== null, missing, clearMissing };
}

/** 要审阅的步骤找不到（改名、删除或不在流程里）：让人重新选，不替人选 */
export function SignoffTargetMissing({ label, steps, onPick }: {
  label: string;
  steps: readonly ProjectStepDto[];
  onPick: (stepName: string) => void;
}) {
  return (
    <div data-signoff-target-missing="1" className="space-y-2 p-3 text-xs">
      <p className="text-warn-text">没有找到「{label}」对应的步骤，可能已改名或不在流程里。请重新选择要审阅的步骤。</p>
      <div className="flex flex-wrap gap-1.5">
        {steps.map((s) => (
          <button key={s.name} type="button" onClick={() => onPick(s.name)} className={secondaryActionClass}>
            {s.name}
          </button>
        ))}
      </div>
    </div>
  );
}
