import type { ReactNode } from "react";
import type { PostApplyInviteState } from "../research-onboarding";
import { startPlace, type StartPoint } from "../start-points";
import { NoticeBar, primaryActionClass, quietActionClass, secondaryActionClass } from "./PageFrame";

/** 套好模板后的第一张邀请卡：先聊清楚，或直接开始第一步。 */
export default function ResearchInviteCard({ invitation, stepIndex, stepCount, startPoint = null, busy, starting, choosing = false, error, onDiscuss, onStart, onPreview, onLater, children }: {
  invitation: PostApplyInviteState;
  /** 这一步在整条流程里排第几（0 起）；找不到给 -1 */
  stepIndex: number;
  stepCount: number;
  /** 人选了从这一步做起：提醒先把手上的材料放进来 */
  startPoint?: StartPoint | null;
  busy: boolean;
  starting: boolean;
  /** 点了「直接开始」、正在选在哪里做：原来那排按钮先收起，一张卡只留一个主按钮 */
  choosing?: boolean;
  error: string | null;
  onDiscuss: () => void;
  onStart: () => void;
  onPreview: () => void;
  onLater: () => void;
  children?: ReactNode;
}) {
  const step = invitation.firstStep?.name?.trim();
  return (
    <section data-research-main-invite="1" aria-label="研究任务讨论邀请" className="w-full rounded-2xl ccode-well px-4 py-3.5">
      <p className="text-sm font-medium text-l1">{choosing ? `「${step || "第一步"}」在哪里做？` : invitation.question}</p>
      <p className="mt-0.5 text-xs text-l3">
        {invitation.templateName}{stepCount > 0 && stepIndex >= 0 ? ` · 第 ${stepIndex + 1} 步，共 ${stepCount} 步` : ""}{step ? ` · ${step}` : ""}
      </p>
      {startPoint && !choosing && (
        <p data-invite-materials="1" className="mt-1 text-xs text-l2">
          开工前把{startPoint.have}放到 {startPlace(startPoint)}。
        </p>
      )}
      {error && (
        <NoticeBar tone="err" className="mt-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{error}</span>
            <button type="button" disabled={busy} onClick={onDiscuss} className={quietActionClass}>重试</button>
          </div>
        </NoticeBar>
      )}
      {!choosing && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button type="button" disabled={busy} onClick={onDiscuss} className={primaryActionClass}>{busy ? "准备中…" : "一起讨论"}</button>
          <button type="button" disabled={busy || starting} onClick={onStart} className={secondaryActionClass}>直接开始</button>
          <button type="button" disabled={busy} onClick={onPreview} className={quietActionClass}>预览任务书</button>
          <button type="button" disabled={busy} onClick={onLater} title="收起；下次打开空的主对话还会出现" className={`${quietActionClass} ml-auto`}>稍后</button>
        </div>
      )}
      {children}
    </section>
  );
}
