/**
 * 主对话来源明确的独立会审可编辑建议卡（R49，验收 V49A / V49B，夹具 I05–I07）：
 * - 标明建议来源（你的明确请求 / 主对话受控建议 / 本地核验发现分歧）；
 * - 支持在批准前原地替换席位连接/模型、勾选或剔除分享材料选段、查看实时刷新的 `revision` 修订号、预估费用与实际可读范围（全程 `extraExpertCalls = 0`）；
 * - 点「只用当前回答」立即收起并记入同回合免打扰门禁，重复收到相同工具事件不再弹出。
 */

import { useState } from "react";
import { AlertTriangle, Scale, Sparkles } from "lucide-react";
import { chatEligibleModelsForProfile, isProfileChatCandidate } from "../chat-model-eligibility";
import type { MainChatActionCardDto } from "../main-chat-actions";
import {
  applyReviewProposalAdjustment,
  buildReviewProposalFromActionCard,
  sharedMainChatReviewProposalGate,
  type EditableReviewProposalState,
} from "../main-chat-review-proposal";
import {
  COLLABORATION_MODES,
  collaborationModeHint,
  collaborationModeLabel,
  listActiveBoundedAutoActivities,
  revokeBoundedAutoActivity,
  stopBoundedAutoActivity,
  type BoundedAutoActivity,
  type CollaborationMode,
} from "../bounded-auto-collab";
import { selectHiddenProfiles, useAppStore } from "../store";
import { primaryActionClass, quietActionClass } from "./PageFrame";

export default function MainChatReviewProposalCard({
  card,
  conversationId,
  busy = false,
  errorText,
  onConfirm,
  onOnlyUseCurrentAnswer,
}: {
  card: MainChatActionCardDto;
  conversationId: string;
  busy?: boolean;
  errorText?: string;
  onConfirm: (proposal: EditableReviewProposalState & { collaborationMode?: CollaborationMode }) => void;
  onOnlyUseCurrentAnswer: (proposal: EditableReviewProposalState) => void;
}) {
  const allProfiles = useAppStore((s) => s.profiles);
  const hiddenIds = useAppStore(selectHiddenProfiles);
  const usableProfiles = allProfiles.filter(
    (p) => !hiddenIds.includes(p.id) && isProfileChatCandidate(p),
  );

  const [proposal, setProposal] = useState<EditableReviewProposalState>(() =>
    buildReviewProposalFromActionCard(card, conversationId),
  );
  const [collaborationMode, setCollaborationMode] = useState<CollaborationMode>("suggest");
  const [activities, setActivities] = useState<BoundedAutoActivity[]>(() => {
    const raw = (card.payload as Record<string, unknown> | null | undefined)?.activities;
    return Array.isArray(raw) ? (raw as BoundedAutoActivity[]) : [];
  });
  const activeActivities = listActiveBoundedAutoActivities(activities);

  function handleSeatProfileChange(seatId: string, profileId: string) {
    const picked = usableProfiles.find((p) => p.id === profileId);
    if (!picked) return;
    const firstModel = chatEligibleModelsForProfile(picked).models[0] ?? "";
    const res = applyReviewProposalAdjustment(proposal, {
      replaceSeat: {
        seatId,
        profileId: picked.id,
        agentId: picked.agent,
        model: firstModel,
      },
    });
    if (res.changed) setProposal(res.next);
  }

  function handleToggleMaterial(materialId: string) {
    const res = applyReviewProposalAdjustment(proposal, {
      toggleMaterialId: materialId,
    });
    if (res.changed) setProposal(res.next);
  }

  function handleReject() {
    sharedMainChatReviewProposalGate.recordRejectedOnlyUseCurrentAnswer(proposal);
    onOnlyUseCurrentAnswer(proposal);
  }

  return (
    <div
      data-testid={`mesa-action-card-${card.cardId}`}
      data-review-proposal-card={proposal.proposalId}
      data-review-proposal-revision={String(proposal.revision)}
      data-collaboration-mode={collaborationMode}
      data-action-kind={card.kind}
      data-validation-status={card.validationStatus}
      data-execution-state={card.executionState}
      className="rounded-lg border border-hairline bg-card px-3 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 rounded bg-accent/15 px-1.5 py-0.5 text-micro font-medium text-accent">
            <Scale size={12} />
            <span>Mesa 会审建议 · 修订 r{proposal.revision}</span>
          </span>
          <span
            data-testid="review-proposal-provenance"
            className="rounded bg-inset px-1.5 py-0.5 text-micro text-l3"
          >
            {proposal.provenanceLabel}
          </span>
          <span className="text-xs font-medium text-l1">{card.title}</span>
        </div>
        <button
          type="button"
          data-testid="review-proposal-reject-only-answer"
          onClick={handleReject}
          className={quietActionClass}
        >
          只用当前回答
        </button>
      </div>

      <p className="mt-1 text-xs leading-relaxed text-l2">{proposal.question}</p>
      {proposal.reason && (
        <p className="mt-0.5 text-micro text-l3">建议理由：{proposal.reason}</p>
      )}

      {/* 席位选择预览 */}
      <div className="mt-2 grid gap-1.5 sm:grid-cols-2">
        {proposal.seats.map((seat) => (
          <div
            key={seat.id}
            data-review-proposal-seat={seat.id}
            className="flex items-center justify-between gap-2 rounded-md border border-hairline bg-inset/35 px-2 py-1 text-micro"
          >
            <span className="truncate font-medium text-l1">{seat.alias}</span>
            {usableProfiles.length > 0 ? (
              <select
                aria-label={`选择 ${seat.alias} 连接`}
                value={
                  usableProfiles.some((p) => p.id === seat.profileId)
                    ? seat.profileId
                    : usableProfiles[0]!.id
                }
                onChange={(e) => handleSeatProfileChange(seat.id, e.target.value)}
                className="max-w-[11rem] truncate rounded border border-field bg-canvas px-1.5 py-0.5 text-micro text-l2 outline-none"
              >
                {usableProfiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} · {chatEligibleModelsForProfile(p).models[0] || p.agent}
                  </option>
                ))}
              </select>
            ) : (
              <span className="truncate font-mono text-l3">
                {seat.model || seat.agentId}
              </span>
            )}
          </div>
        ))}
      </div>

      {/* 可勾选/剔除的分享材料选段 */}
      {proposal.materials.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-micro">
          <span className="text-l3">分享材料：</span>
          {proposal.materials.map((mat) => (
            <label
              key={mat.id}
              className="inline-flex cursor-pointer items-center gap-1 rounded border border-hairline bg-canvas px-1.5 py-0.5 text-l2"
            >
              <input
                type="checkbox"
                checked={mat.selected}
                onChange={() => handleToggleMaterial(mat.id)}
                className="accent-cta"
              />
              <span className="font-mono">
                {mat.path}
                {mat.range ? `:${mat.range}` : ""}
              </span>
            </label>
          ))}
        </div>
      )}

      {/* 实际可读范围与预估费用 */}
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-micro text-l3">
        <span data-testid="mesa-action-card-scope">
          实际可读范围：{proposal.effectiveReadableScopeSummary}
        </span>
        <span data-testid="review-proposal-cost">
          · {proposal.costSummary.displayLabel}
        </span>
      </div>

      {proposal.hasScopeIsolationMismatch && (
        <div className="mt-1.5 flex items-start gap-1.5 rounded-md bg-warn-bg/35 px-2.5 py-1.5 text-micro text-warn-text">
          <AlertTriangle size={12} className="mt-0.5 shrink-0" />
          <span>
            存在席位连接会读取整项目且无法隔离为仅摘录；请切换支持仅摘录的连接或显式放宽范围后再启动。
          </span>
        </div>
      )}

      <div className="mt-2 rounded-md border border-hairline bg-inset/35 px-2.5 py-2" data-bounded-auto-controls="1">
        <div className="flex flex-wrap items-center gap-2 text-micro">
          <span className="font-medium text-l2">项目协作模式</span>
          <select
            aria-label="项目协作模式"
            value={collaborationMode}
            onChange={(event) => setCollaborationMode(event.target.value as CollaborationMode)}
            className="rounded border border-field bg-canvas px-1.5 py-0.5 text-micro text-l2 outline-none"
          >
            {COLLABORATION_MODES.map((mode) => (
              <option key={mode} value={mode}>
                {collaborationModeLabel(mode)}
              </option>
            ))}
          </select>
          <span className="text-l3">{collaborationModeHint(collaborationMode)}</span>
        </div>
        {collaborationMode === "bounded_auto" && (
          <p className="mt-1 text-micro text-warn-text">
            受限自动只接受完整七要素授权单。缺少固定连接、材料范围、次数、预算、到期时间或用途时会安全暂停。
          </p>
        )}
        {activeActivities.length > 0 && (
          <div className="mt-1.5 space-y-1 text-micro text-l3" data-bounded-auto-activities="1">
            <span>活动记录</span>
            {activeActivities.map((activity) => (
              <div key={activity.activityId} className="flex items-center justify-between gap-2 rounded border border-hairline px-1.5 py-1">
                <span className="truncate">{activity.source} · 已发 {activity.dispatchedCalls}/{activity.requestedCalls} 次</span>
                <span className="flex shrink-0 gap-1">
                  <button type="button" className="text-warn-text" onClick={() => setActivities((prev) => {
                    const next = prev.map((entry) => ({ ...entry }));
                    revokeBoundedAutoActivity(next, activity.activityId);
                    return next;
                  })}>撤销</button>
                  <button type="button" className="text-l2" onClick={() => setActivities((prev) => {
                    const next = prev.map((entry) => ({ ...entry }));
                    stopBoundedAutoActivity(next, activity.activityId);
                    return next;
                  })}>停止</button>
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {errorText && (
        <div className="mt-2 rounded-md bg-err-bg/35 px-2.5 py-1.5 text-xs text-err-text">
          {errorText}
        </div>
      )}

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1 text-micro text-l4">
          <Sparkles size={11} />
          <span>确认前额外专家调用为 0 次</span>
        </span>
        <button
          type="button"
          disabled={busy || proposal.hasScopeIsolationMismatch}
          data-testid="mesa-action-card-confirm"
          onClick={() => onConfirm({ ...proposal, collaborationMode })}
          className={primaryActionClass}
        >
          {busy ? "正在核对并准备…" : "确认并发起独立会审"}
        </button>
      </div>
    </div>
  );
}
