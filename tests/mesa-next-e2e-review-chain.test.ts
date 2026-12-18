import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { autoCollabMaterialKey, evaluateBoundedAutoDispatch, type BoundedAutoAuthorization } from "../src/bounded-auto-collab.ts";
import { appendOpinionToMainComposerDraft, draftKeyFor, readComposerDraft, writeComposerDraft, type StorageLike } from "../src/composer-drafts.ts";
import { buildEditableReviewProposal, ReviewProposalTurnGate } from "../src/main-chat-review-proposal.ts";
import { classifyMainChatCliMcp } from "../src/main-chat-actions.ts";
import { compareIncludedRecords, parseNormalizedIncludedRecords } from "../src/research-impact.ts";
import { citedKeys } from "../src/outline-check.ts";
import { buildReviewLaunchApprovalFromProposal, createReviewLaunchCoordinator } from "../src/review-launch-guard.ts";
import { createReviewExecutionReconciler } from "../src/review-reconciliation.ts";
import { createReviewOriginReturnRouter } from "../src/review-return-routing.ts";

const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const isWindows = process.platform === "win32";
const projectName = "电流密度与稳定性";
const originConversationId = "main-i21";
const question = "不同电流密度的报告能否支持单因素因果结论？";
const now = "2026-12-17T00:00:00Z";

function diskDrafts(file: string): StorageLike {
  const read = () => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  return {
    getItem: (key) => read()[key] ?? null,
    setItem: (key, value) => writeFileSync(file, JSON.stringify({ ...read(), [key]: value })),
  };
}

test("R54 I21 锁住真实 A/B 文件，两席单次对账，选中意见进草稿，补 C 仅复核关联主张", (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), "mesa-i21-"));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const root = join(sandbox, "original");
  const otherRoot = join(sandbox, "another");
  const papers = join(root, "papers");
  const local = join(root, ".ccode", "local");
  mkdirSync(papers, { recursive: true });
  mkdirSync(local, { recursive: true });
  mkdirSync(otherRoot);
  const manuscript = join(root, "manuscript.md");
  const outline = join(root, "outline.md");
  const included = join(papers, "included.json");
  const a = join(papers, "A.md");
  const b = join(papers, "B.md");
  writeFileSync(a, "A · 10 mA/cm² · 100 h · p. 8");
  writeFileSync(b, "B · 100 mA/cm² · 20 h · Fig. 2");
  writeFileSync(outline, "- C1 | stability | 对照条件差异 [@A2024; @B2024; @C2025]\n- C2 | methods | 回顾 A 的试验 [@A2024]\n");
  writeFileSync(manuscript, "# 稳定性稿件\n两项研究的条件分别描述。\n");
  const sources = [
    { id: "a", bibKey: "A2024", title: "A 条件试验", decision: "included", hasFulltext: true },
    { id: "b", bibKey: "B2024", title: "B 条件试验", decision: "included", hasFulltext: true },
  ];
  writeFileSync(included, JSON.stringify(sources, null, 2));
  const before = readFileSync(included, "utf8");
  const v1 = sha(included);
  const protectedHashes = [a, b, manuscript, outline].map(sha);

  const seats = [
    { id: "evidence", role: "source-check" as const, alias: "证据席", profileId: "evidence-text", agentId: "codex", model: "gpt-5.4", canReadWholeProject: false, supportsExcerptIsolation: true, estimatedCallUsd: 0.04 },
    { id: "argument", role: "reasoning-review" as const, alias: "论证席", profileId: "argument-text", agentId: "claude-code", model: "claude-sonnet-4-5", canReadWholeProject: false, supportsExcerptIsolation: true, estimatedCallUsd: 0.06 },
  ];
  const materialPaths = ["papers/A.md", "papers/B.md"];
  const proposal = buildEditableReviewProposal({
    proposalId: "i21-first", provenance: "local_verification_anomaly", originConversationId, originTurnId: "disagreement-1",
    question, reason: "测试时长同时变化", seats,
    materials: materialPaths.map((path, n) => ({ id: String(n), path, version: sha(join(root, path)), range: "1", selected: true })),
  });
  const turn = new ReviewProposalTurnGate().evaluateTurnProposal({
    userPrompt: question, assistantReplyText: "现有两组数据适合并列描述。", streamComplete: true, candidateProposal: proposal,
  });
  assert.equal(turn.showCard, true);
  assert.equal(turn.extraExpertCalls, 0);
  const approval = buildReviewLaunchApprovalFromProposal(proposal, {
    projectRoot: root, currentMaterialVersions: Object.fromEntries(materialPaths.map((path) => [path, sha(join(root, path))])),
    budgetEnabled: true, budgetUsd: 0.1,
  });
  approval.inputVersions = approval.inputVersions.map((material) => ({ ...material, approvedSha256: sha(join(root, material.path)) }));
  const readableMaterials = approval.inputVersions.map(autoCollabMaterialKey);
  const authorization: BoundedAutoAuthorization = {
    authorizationId: "i21-grant", selectedSeats: seats.map((seat) => seat.id),
    connections: seats.map((seat) => ({ seatId: seat.id, profileId: seat.profileId, agentId: seat.agentId, model: seat.model, official: false, quotedUsdPerCall: seat.estimatedCallUsd })),
    readableMaterials, maxCalls: 2, maxRounds: 1, budgetUsd: 0.1, expiresAt: "2027-01-01T00:00:00Z", allowedPurpose: question, source: "作者批准",
  };
  const dispatch = { authorization, requestedSeats: authorization.selectedSeats, requestedMaterials: readableMaterials,
    requestedProfileIds: authorization.connections.map((connection) => connection.profileId), requestedCalls: 2, requestedRound: 1, purpose: question, now };
  assert.equal(evaluateBoundedAutoDispatch({ ...dispatch, mode: "suggest" }).allowed, false);
  assert.equal(evaluateBoundedAutoDispatch({ ...dispatch, mode: "bounded_auto" }).allowed, true);
  const ledger = join(local, "review-launch-associations.json");
  const coordinator = createReviewLaunchCoordinator();
  const launch = coordinator.submitApproval(approval, { persistAssociation: (row) => writeFileSync(ledger, JSON.stringify(row)) });
  assert.equal(launch.acquired, true);
  assert.equal(launch.firstRoundCallsToDispatch, 2);
  const association = JSON.parse(readFileSync(ledger, "utf8"));
  assert.deepEqual(association.approvedMaterials.map((material: { approvedSha256: string }) => material.approvedSha256), protectedHashes.slice(0, 2));

  const approvedSeats = approval.seats.map((seat) => ({ slotId: seat.slotId, alias: seat.alias }));
  const options = { reviewId: association.reviewId, originConversationId, seats: approvedSeats };
  const reconciler = createReviewExecutionReconciler(options);
  assert.equal(reconciler.dispatchRound1().round1BlindIsolated, true);
  assert.equal(reconciler.canSeatReadPeerDuringRound1("evidence", "argument"), false);
  const receiptFile = join(local, "seat-results.jsonl");
  const receipts = [
    { id: "opinion-1", slotId: "evidence", attempt: 1, kind: "reply" as const, text: "保留 A 页码与 B 图表。" },
    { id: "opinion-2", slotId: "argument", attempt: 1, kind: "reply" as const, text: "按 A/B 条件并列描述。" },
  ];
  for (const receipt of receipts) {
    assert.equal(reconciler.receiveSeatEvent(receipt).verdict, "accepted");
    appendFileSync(receiptFile, JSON.stringify(receipt) + "\n");
  }
  const records = readFileSync(receiptFile, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as typeof receipts[number]);
  const restarted = createReviewExecutionReconciler(options);
  const router = createReviewOriginReturnRouter();
  const target = { projectId: "i21-A", projectName, projectRoot: root, originConversationId, reviewId: association.reviewId, isWindows };
  router.registerOriginCard(target, approvedSeats.map((seat) => seat.slotId));
  router.switchActiveView({ projectId: "i21-B", projectName, projectRoot: otherRoot,
    conversationId: "other-i21", draftText: "另一项目的草稿", autoSubmittedCount: 0, injectedTextCount: 0 });
  for (const record of records) {
    assert.equal(restarted.receiveSeatEvent(record).verdict, "accepted");
    const event = { ...target, eventId: record.id, seatId: record.slotId, replyText: record.text };
    assert.equal(router.deliverSeatReplyEvent(event).targetConversationId, originConversationId);
    assert.equal(router.deliverSeatReplyEvent(event).duplicateIgnored, true);
  }
  assert.equal(restarted.simulateRestart().overallState, "awaiting_judgment");
  assert.equal(router.getCardSnapshot(target)?.unreadReceiptCount, 1);
  assert.equal(router.listCardsForProject("i21-A").length, 1);
  assert.equal(router.listCardsForProject("i21-B").length, 0);
  assert.equal(router.getActiveView()?.draftText, "另一项目的草稿");

  const storagePath = join(local, "composer-storage.json");
  const storage = diskDrafts(storagePath);
  const draftKey = draftKeyFor({ sessionId: originConversationId })!;
  writeComposerDraft(draftKey, { text: "原草稿：保持实验条件。", paths: [a, b], projectRoot: root }, storage);
  appendOpinionToMainComposerDraft({ draftKey, sourceLabel: "论证席", opinionText: router.getCardSnapshot(target)!.repliesBySeat.argument, projectRoot: root }, storage);
  const reloaded = readComposerDraft(draftKey, diskDrafts(storagePath));
  assert.match(reloaded?.text ?? "", /原草稿.*条件并列描述/s);
  assert.doesNotMatch(reloaded?.text ?? "", /保留 A 页码/);
  assert.deepEqual(reloaded?.paths, [a, b]);

  writeFileSync(join(papers, "C.md"), "C · 长期稳定性补充原文 · p. 11");
  writeFileSync(included, JSON.stringify([...sources, { id: "c", bibKey: "C2025", title: "C 长期补证", decision: "included", hasFulltext: true }], null, 2));
  const v2 = sha(included);
  assert.notEqual(v1, v2);
  const diff = compareIncludedRecords(parseNormalizedIncludedRecords(before)!, parseNormalizedIncludedRecords(readFileSync(included, "utf8"))!);
  const added = diff.added.map((record) => record.bibKey);
  assert.deepEqual(added, ["C2025"]);
  assert.equal(diff.unchangedCount, 2);
  const affected = readFileSync(outline, "utf8").split("\n").flatMap((text, index) => {
    const citationKeys = citedKeys(text).filter((key) => added.includes(key));
    return citationKeys.length ? [{ line: index + 1, text, citationKeys }] : [];
  });
  assert.deepEqual(affected, [{ line: 1, text: "- C1 | stability | 对照条件差异 [@A2024; @B2024; @C2025]", citationKeys: ["C2025"] }]);
  assert.equal(restarted.getTotalExpertCalls(), 0);
  assert.equal(reconciler.getTotalExpertCalls(), 2);
  assert.deepEqual([a, b, manuscript, outline].map(sha), protectedHashes);

  const revoked = evaluateBoundedAutoDispatch({ ...dispatch, mode: "bounded_auto", usedCalls: 1, requestedCalls: 1, revoked: true });
  assert.equal(revoked.allowed, false);
  assert.equal(revoked.extraExpertCalls, 1);
  const recoveredActive = createReviewExecutionReconciler(options);
  recoveredActive.receiveSeatEvent({ ...records[0], kind: "timeout" });
  const retry = recoveredActive.approveSingleSeatRetry("evidence");
  assert.equal(retry.newAttempt, 2);
  assert.equal(recoveredActive.receiveSeatEvent(records[0]).verdict, "stale_attempt_ignored");
  appendFileSync(receiptFile, "{broken receipt\n");
  const malformed = readFileSync(receiptFile, "utf8").trimEnd().split("\n").some((line) => {
    try { JSON.parse(line); return false; } catch { return true; }
  });
  assert.equal(restarted.reconcile("restarted", { simulateCorruptedRecord: malformed }).overallState, "pending_verify");
  assert.equal(classifyMainChatCliMcp("kimi", false), "context_pack_fallback");
  const fallback = new ReviewProposalTurnGate().evaluateTurnProposal({
    userPrompt: question, assistantReplyText: "先并列描述。", streamComplete: true,
    hasControlledChannelToken: false, candidateProposal: { ...proposal, provenance: "controlled_tool_proposal" },
  });
  assert.equal(fallback.showCard, false);
  assert.equal(fallback.extraExpertCalls, 0);
  const explicit = new ReviewProposalTurnGate().evaluateTurnProposal({
    userPrompt: "我要手动发起独立会审，先让我复核材料。", streamComplete: true,
    hasControlledChannelToken: false, candidateProposal: { ...proposal, provenance: "user_explicit" },
  });
  assert.equal(explicit.showCard, true);
  assert.equal(explicit.extraExpertCalls, 0);
  assert.equal(router.getCardSnapshot(target)?.repliesBySeat.evidence, receipts[0].text);
});
