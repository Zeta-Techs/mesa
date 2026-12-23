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
import type { CollaborationMode } from "../bounded-auto-collab";
import type { ManualReviewPreviewDto } from "../review-launch-guard";
import { selectHiddenProfiles, useAppStore } from "../store";
import AutoCollabAuthorizationForm from "./AutoCollabAuthorizationForm";
import { InlineNotice, primaryActionClass, quietActionClass } from "./PageFrame";
import Select from "./Select";

export default function MainChatReviewProposalCard({
  card,
  conversationId,
  projectRoot,
  collaborationMode,
  busy = false,
  errorText,
  noticeText,
  launchPreview,
  onConfirm,
  onOnlyUseCurrentAnswer,
}: {
  card: MainChatActionCardDto;
  conversationId: string;
  projectRoot: string;
  collaborationMode: CollaborationMode;
  busy?: boolean;
  errorText?: string;
  noticeText?: string;
  launchPreview?: { revision: number; value: ManualReviewPreviewDto };
  onConfirm: (proposal: EditableReviewProposalState) => void;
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
  const reviewed = launchPreview?.revision === proposal.revision ? launchPreview.value : null;

  function handleSeatProfileChange(seatId: string, profileId: string, model?: string) {
    const picked = usableProfiles.find((p) => p.id === profileId);
    if (!picked) return;
    const models = chatEligibleModelsForProfile(picked).models;
    const selectedModel = model && models.includes(model) ? model : models[0] ?? "";
    const res = applyReviewProposalAdjustment(proposal, {
      replaceSeat: {
        seatId,
        profileId: picked.id,
        agentId: picked.agent,
        model: selectedModel,
        estimatedCallUsd: null,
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

  const needsControlledAdjust =
    proposal.accessScope !== "selected_excerpts" ||
    proposal.crossRounds !== 0 ||
    proposal.seats.length !== 2;

  function handleNormalizeControlledReview() {
    let next = proposal;
    const adjusted = applyReviewProposalAdjustment(next, {
      accessScope: "selected_excerpts",
      crossRounds: 0,
    });
    if (adjusted.changed) next = adjusted.next;
    if (next.seats.length !== 2) {
      const defaults = [
        {
          id: "s1",
          role: "source-check",
          alias: "原文核查席",
          profileId: usableProfiles[0]?.id ?? "",
          agentId: usableProfiles[0]?.agent ?? "",
          model: usableProfiles[0] ? chatEligibleModelsForProfile(usableProfiles[0]).models[0] ?? "" : "",
          canReadWholeProject: false,
          supportsExcerptIsolation: false,
          estimatedCallUsd: null,
        },
        {
          id: "s2",
          role: "reasoning-review",
          alias: "论证评审席",
          profileId: usableProfiles[1]?.id ?? usableProfiles[0]?.id ?? "",
          agentId: usableProfiles[1]?.agent ?? usableProfiles[0]?.agent ?? "",
          model: (usableProfiles[1] ?? usableProfiles[0])
            ? chatEligibleModelsForProfile(usableProfiles[1] ?? usableProfiles[0]).models[0] ?? ""
            : "",
          canReadWholeProject: false,
          supportsExcerptIsolation: false,
          estimatedCallUsd: null,
        },
      ];
      const seats = [next.seats[0] ?? defaults[0], next.seats[1] ?? defaults[1]];
      next = {
        ...next,
        revision: next.revision + (adjusted.changed ? 0 : 1),
        seats,
        costSummary: { ...next.costSummary, maxCalls: 2 },
      };
    }
    setProposal(next);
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
      className="rounded-lg border border-hairline bg-strip px-3 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 rounded bg-cta-pill px-1.5 py-0.5 text-micro font-medium text-cta-pill-text">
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
          aria-label="只用当前回答"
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
        {proposal.seats.map((seat) => {
          const profile = usableProfiles.find((item) => item.id === seat.profileId);
          const models = profile ? chatEligibleModelsForProfile(profile).models : [];
          return (
          <div
            key={seat.id}
            data-review-proposal-seat={seat.id}
            className="flex items-center justify-between gap-2 rounded-md border border-hairline bg-inset/35 px-2 py-1 text-micro"
          >
            <span className="truncate font-medium text-l1">{seat.alias}</span>
            {usableProfiles.length > 0 ? (
              <Select
                aria-label={`选择 ${seat.alias} 连接`}
                value={profile ? profile.id : ""}
                onChange={(e) => handleSeatProfileChange(seat.id, e.target.value)}
                className="max-w-[11rem] truncate rounded border border-field bg-canvas px-1.5 py-0.5 text-micro text-l2 outline-none"
              >
                <option value="" disabled>选择连接</option>
                {usableProfiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
            ) : (
              <span className="truncate font-mono text-l3">
                待选择连接
              </span>
            )}
            {profile && models.length > 0 && (
              <Select aria-label={`选择 ${seat.alias} 模型`} value={models.includes(seat.model) ? seat.model : ""}
                onChange={(event) => handleSeatProfileChange(seat.id, profile.id, event.target.value)}
                className="max-w-[10rem] truncate rounded border border-field bg-canvas px-1.5 py-0.5 text-micro text-l2 outline-none">
                <option value="" disabled>选择模型</option>
                {models.map((model) => <option key={model} value={model}>{model}</option>)}
              </Select>
            )}
          </div>
          );
        })}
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
                aria-label={`分享材料 ${mat.path}${mat.range ? `:${mat.range}` : ""}`}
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
          · 最多 {proposal.costSummary.maxCalls} 次调用{reviewed ? "" : " · 费用待核对"}
        </span>
      </div>

      {needsControlledAdjust && (
        <div
          data-testid="review-proposal-controlled-adjust"
          className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-md bg-warn/35 px-2.5 py-1.5 text-micro text-warn-text"
        >
          <span>
            主对话受控快评仅支持「已选摘录 · 单轮 · 2 席独立复核」；当前提议为
            {proposal.crossRounds > 0 ? `交叉 ${proposal.crossRounds} 轮` : "单轮"} / {proposal.seats.length} 席 / {proposal.effectiveReadableScopeSummary}。
          </span>
          <button
            type="button"
            onClick={handleNormalizeControlledReview}
            className="shrink-0 rounded border border-field bg-canvas px-2 py-0.5 text-micro text-l1 hover:bg-hover"
          >
            切为单轮已选摘录（2 席）
          </button>
        </div>
      )}

      {proposal.hasScopeIsolationMismatch && !reviewed && (
        <div className="mt-1.5 flex items-start gap-1.5 rounded-md bg-warn/35 px-2.5 py-1.5 text-micro text-warn-text">
          <AlertTriangle size={12} className="mt-0.5 shrink-0" />
          <span>
            启动前会验证所选连接能否隔离项目文件。
          </span>
        </div>
      )}

      {reviewed && (
        <div className="mt-2 space-y-1 rounded-md border border-hairline p-2 text-micro text-l2">
          <div>{reviewed.materials.length ? "已核对材料版本与可读范围" : "本次只发送会审问题"}</div>
          {reviewed.materials.map((item) => (
            <div key={`${item.path}:${item.range ?? ""}`} className="break-all font-mono">
              {item.path}{item.range ? ` · ${item.range}` : " · 全文"} · {item.approvedSha256?.slice(0, 12)}
            </div>
          ))}
          {reviewed.connections.map((seat) => (
            <div key={seat.seatId}>
              {seat.model} · {seat.official ? "订阅连接，额度以供应商为准" : seat.quotedUsdPerCall == null ? "费用未知" : `按量，单次上限估算 $${seat.quotedUsdPerCall.toFixed(4)}`}
            </div>
          ))}
        </div>
      )}

      {collaborationMode === "bounded_auto" && (
        <AutoCollabAuthorizationForm projectRoot={projectRoot} proposal={proposal} profiles={usableProfiles} />
      )}

      {noticeText && !errorText && (
        <div
          data-testid="review-proposal-notice"
          className="mt-2 rounded-md bg-ok/25 px-2.5 py-1.5 text-xs text-ok-text"
        >
          {noticeText}
        </div>
      )}

      {errorText && (
        <InlineNotice className="mt-2">{errorText}</InlineNotice>
      )}

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1 text-micro text-l4">
          <Sparkles size={11} />
          <span>确认前额外专家调用为 0 次</span>
        </span>
        <button
          type="button"
          aria-label={reviewed ? "确认启动独立会审" : "核对并发起独立会审"}
          disabled={busy}
          data-testid="mesa-action-card-confirm"
          onClick={() => onConfirm(proposal)}
          className={primaryActionClass}
        >
          {busy ? "正在核对并准备…" : reviewed ? "确认启动独立会审" : "核对并发起独立会审"}
        </button>
      </div>
    </div>
  );
}
