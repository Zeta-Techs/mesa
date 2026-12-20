import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  autoCollabMaterialKey,
  evaluateBoundedAutoDispatch,
  type ProjectAutoCollabState,
} from "../bounded-auto-collab";
import type { MainChatActionCardDto } from "../main-chat-actions";
import {
  buildReviewProposalFromActionCard,
  resolveReviewProposalOrigin,
} from "../main-chat-review-proposal";
import { buildReviewLaunchApprovalFromProposal, type ReviewLaunchOutcomeDto } from "../review-launch-guard";
import { refreshProjectAutoCollab } from "./ProjectAutoCollabPanel";

export function isIndependentReviewProposal(card: MainChatActionCardDto) {
  return card.kind === "collaborate" && card.rawKind !== "propose_expert" &&
    card.validationStatus === "valid" && card.executionState === "pending";
}

export function useMainChatAutoCollab({ projectRoot, conversationId, cards, messages, state, enabled, onPause }: {
  projectRoot: string | null;
  conversationId: string;
  cards: readonly MainChatActionCardDto[];
  messages?: readonly { id?: string | null; role?: string; timestamp?: string | null }[] | null;
  state: ProjectAutoCollabState | null;
  enabled: boolean;
  onPause: (cardId: string, message: string) => void;
}) {
  const attempted = useRef(new Set<string>());
  const latest = useRef({ projectRoot, conversationId, enabled });
  latest.current = { projectRoot, conversationId, enabled };
  useEffect(() => {
    const authorization = state?.authorization;
    if (!enabled || !projectRoot || state?.mode !== "bounded_auto" || !authorization || authorization.revoked) return;
    const card = cards.find((candidate) => {
      if (!isIndependentReviewProposal(candidate) || state.activities.some((activity) => activity.proposalId === candidate.cardId)) return false;
      return !attempted.current.has(`${projectRoot}::${conversationId}::${candidate.cardId}::${authorization.authorizationId}`) &&
        (candidate.proposedChanges || candidate.title).trim() === authorization.allowedPurpose.trim();
    });
    if (!card) return;
    const proposal = buildReviewProposalFromActionCard(card, conversationId);
    if (proposal.provenance === "user_explicit") return;
    const attemptKey = `${projectRoot}::${conversationId}::${card.cardId}::${authorization.authorizationId}`;
    if (proposal.accessScope !== "selected_excerpts" || proposal.crossRounds !== 0) {
      attempted.current.add(attemptKey);
      onPause(
        card.cardId,
        "受限自动复核仅支持「已选摘录」且单轮独立复核，当前建议超出范围，已暂停等待人工调整或确认。",
      );
      return;
    }
    const origin = resolveReviewProposalOrigin(card, conversationId, messages);
    if (!origin.allowAutoDispatch) {
      attempted.current.add(attemptKey);
      onPause(
        card.cardId,
        origin.reason ?? "该会审建议缺少原会话或原消息归属，已暂停自动复核，等待人工认领。",
      );
      return;
    }
    const approval = buildReviewLaunchApprovalFromProposal(proposal, { projectRoot });
    approval.originConversationId = origin.originConversationId;
    approval.originTurnId = origin.originTurnId;
    if (!approval.inputVersions.length) {
      onPause(card.cardId, "建议未列出可核对的材料，已暂停自动复核。");
      return;
    }
    const supplied = Array.isArray(card.payload?.seats) ? card.payload.seats : [];
    if (approval.seats.length !== authorization.connections.length) {
      onPause(card.cardId, "建议席位数量与授权不一致，已暂停自动复核。");
      return;
    }
    for (const [index, seat] of approval.seats.entries()) {
      const signed = authorization.connections[index];
      const requested = supplied[index] as Record<string, unknown> | null | undefined;
      const connection = requested?.profileId || requested?.connectionRef;
      if (signed.seatId !== seat.slotId ||
        (connection && connection !== signed.profileId) ||
        (requested?.agentId && requested.agentId !== signed.agentId) ||
        (requested?.model && requested.model !== signed.model)) {
        onPause(card.cardId, "席位、连接或模型与授权不一致，已暂停自动复核。");
        return;
      }
      seat.profileId = signed.profileId;
      seat.agentId = signed.agentId;
      seat.model = signed.model;
    }
    const requestedMaterials: string[] = [];
    for (const material of approval.inputVersions) {
      const signed = authorization.materials.find((item) => item.path === material.path && (item.range ?? "") === (material.range ?? ""));
      if (!signed?.approvedSha256) {
        onPause(card.cardId, "材料路径或选段超出授权范围，已暂停自动复核。");
        return;
      }
      const expectedRevision = material.approvedVersion;
      if (expectedRevision !== signed.approvedVersion && expectedRevision !== signed.approvedSha256) {
        onPause(card.cardId, "提议材料版本与授权不一致，已暂停自动复核。");
        return;
      }
      material.approvedSha256 = signed.approvedSha256;
      requestedMaterials.push(autoCollabMaterialKey(signed));
    }
    const precheck = evaluateBoundedAutoDispatch({
      mode: state.mode,
      authorization,
      requestedSeats: approval.seats.map((seat) => seat.slotId),
      requestedProfileIds: approval.seats.map((seat) => seat.profileId ?? ""),
      requestedMaterials,
      requestedCalls: proposal.seats.length,
      requestedRound: 1,
      usedCalls: authorization.usedCalls,
      spentUsd: authorization.spentUsd + authorization.reservedUsd,
      purpose: approval.question,
      now: new Date().toISOString(),
    });
    if (!precheck.allowed) {
      onPause(card.cardId, precheck.message);
      return;
    }
    if (latest.current.projectRoot !== projectRoot || latest.current.conversationId !== conversationId || !latest.current.enabled) return;
    attempted.current.add(attemptKey);
    void invoke<ReviewLaunchOutcomeDto>("evaluate_and_record_auto_collab_dispatch", { input: approval, authorizationId: authorization.authorizationId })
      .then((result) => {
        if (result.blocked && latest.current.projectRoot === projectRoot) onPause(card.cardId, result.message);
      })
      .catch((error) => {
        if (latest.current.projectRoot === projectRoot) onPause(card.cardId, String(error));
      })
      .finally(() => refreshProjectAutoCollab(projectRoot));
  }, [projectRoot, conversationId, cards, messages, state, enabled, onPause]);
}
