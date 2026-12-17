import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  autoCollabMaterialKey,
  evaluateBoundedAutoDispatch,
  type ProjectAutoCollabState,
} from "../bounded-auto-collab";
import type { MainChatActionCardDto } from "../main-chat-actions";
import { buildReviewProposalFromActionCard } from "../main-chat-review-proposal";
import { buildReviewLaunchApprovalFromProposal, type ReviewLaunchOutcomeDto } from "../review-launch-guard";
import { refreshProjectAutoCollab } from "./ProjectAutoCollabPanel";

export function isIndependentReviewProposal(card: MainChatActionCardDto) {
  return card.kind === "collaborate" && card.rawKind !== "propose_expert" &&
    card.validationStatus === "valid" && card.executionState === "pending";
}

export function useMainChatAutoCollab({ projectRoot, conversationId, cards, state, enabled, onPause }: {
  projectRoot: string | null;
  conversationId: string;
  cards: readonly MainChatActionCardDto[];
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
      return !attempted.current.has(`${projectRoot}::${candidate.cardId}::${authorization.authorizationId}`);
    });
    if (!card) return;
    const proposal = buildReviewProposalFromActionCard(card, conversationId);
    if (proposal.provenance === "user_explicit" || proposal.accessScope !== "selected_excerpts" || proposal.crossRounds !== 0) return;
    const approval = buildReviewLaunchApprovalFromProposal(proposal, { projectRoot });
    if (!approval.inputVersions.length || approval.seats.some((seat) => !seat.model || !seat.profileId)) return;
    const requestedMaterials: string[] = [];
    for (const material of approval.inputVersions) {
      const signed = authorization.materials.find((item) => item.path === material.path && (item.range ?? "") === (material.range ?? ""));
      if (!signed?.approvedSha256) return;
      const expectedRevision = material.approvedVersion;
      if (expectedRevision !== signed.approvedVersion && expectedRevision !== signed.approvedSha256) return;
      material.approvedSha256 = signed.approvedSha256;
      requestedMaterials.push(autoCollabMaterialKey(signed));
    }
    const precheck = evaluateBoundedAutoDispatch({
      mode: state.mode,
      authorization,
      requestedSeats: proposal.seats.map((seat) => seat.id),
      requestedProfileIds: proposal.seats.map((seat) => seat.profileId),
      requestedMaterials,
      requestedCalls: proposal.seats.length,
      requestedRound: 1,
      usedCalls: authorization.usedCalls,
      spentUsd: authorization.spentUsd + authorization.reservedUsd,
      purpose: approval.question,
      now: new Date().toISOString(),
    });
    if (!precheck.allowed) return;
    if (latest.current.projectRoot !== projectRoot || latest.current.conversationId !== conversationId || !latest.current.enabled) return;
    attempted.current.add(`${projectRoot}::${card.cardId}::${authorization.authorizationId}`);
    void invoke<ReviewLaunchOutcomeDto>("evaluate_and_record_auto_collab_dispatch", { input: approval, authorizationId: authorization.authorizationId })
      .then((result) => {
        if (result.blocked && latest.current.projectRoot === projectRoot) onPause(card.cardId, result.message);
      })
      .catch((error) => {
        if (latest.current.projectRoot === projectRoot) onPause(card.cardId, String(error));
      })
      .finally(() => refreshProjectAutoCollab(projectRoot));
  }, [projectRoot, conversationId, cards, state, enabled, onPause]);
}
