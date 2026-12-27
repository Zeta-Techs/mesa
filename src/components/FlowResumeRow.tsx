import type { ReactNode } from "react";
import type { FlowPosition, FlowStepRef } from "../flow-resume";
import { primaryActionClass, secondaryActionClass } from "./PageFrame";

/** 主对话空态的接续提示：这条流程做到第几步，回到在做的那步，或看看下一步 */
export default function FlowResumeRow({ position, busy, onContinue, onNext, children }: {
  position: FlowPosition;
  busy: boolean;
  onContinue: (target: FlowStepRef) => void;
  onNext: (target: FlowStepRef) => void;
  children?: ReactNode;
}) {
  const line = "flex flex-wrap items-center justify-between gap-x-3 gap-y-2";
  return (
    <section data-flow-resume="1" aria-label="接着做" className="w-full space-y-2 rounded-2xl ccode-well px-4 py-3.5 text-xs text-l2">
      {position.active.map((target, i) => (
        <div key={target.step.name} className={line}>
          <span className="min-w-0">第 {target.index + 1} 步「{target.step.name}」做到一半，还没保存进项目</span>
          <button type="button" disabled={busy} onClick={() => onContinue(target)} className={i === 0 ? primaryActionClass : secondaryActionClass}>
            回到这一步
          </button>
        </div>
      ))}
      {position.next && (
        <div className={line}>
          <span className="min-w-0">
            {position.saved > 0 ? `${position.saved} / ${position.total} 步已保存，` : ""}接着是第 {position.next.index + 1} 步「{position.next.step.name}」
          </span>
          <button type="button" disabled={busy} onClick={() => onNext(position.next!)} className={primaryActionClass}>准备这一步</button>
        </div>
      )}
      {children}
    </section>
  );
}
