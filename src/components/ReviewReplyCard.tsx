import { useCallback, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { IndependentReviewRecordDto } from "../independent-review";
import { readComposerDraft, writeComposerDraft } from "../composer-drafts";
import { projectMainReuseKey } from "../quick-chat";
import { pathKey } from "../path-utils";
import { IS_WINDOWS } from "../hotkeys";
import { confirmDialog } from "./ConfirmDialog";

export interface ReviewFollowupTarget {
  reviewId: string;
  slotId: string;
  alias: string;
  priorFollowupCount?: number;
}

export function useReviewFollowupRecipient(cwd: string | null | undefined, sessionId: string | null | undefined,
  active: boolean, clearTaskRecipient: () => void, focusComposer?: () => void) {
  const scope = active && cwd && sessionId ? JSON.stringify([pathKey(cwd, IS_WINDOWS), sessionId]) : null;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const [selection, setSelection] = useState<{ scope: string; target: ReviewFollowupTarget } | null>(null);
  const [includePriorFollowups, setIncludePriorFollowups] = useState(false);
  const target = selection?.scope === scope ? selection.target : null;
  const attempt = useRef<{ key: string; id: string } | null>(null);
  const select = useCallback((next: ReviewFollowupTarget) => {
    if (!scope) return;
    clearTaskRecipient();
    setIncludePriorFollowups(false);
    setSelection({ scope, target: next });
    focusComposer?.();
  }, [scope, clearTaskRecipient, focusComposer]);
  const clear = useCallback(() => {
    setIncludePriorFollowups(false);
    setSelection(null);
  }, []);
  return {
    target,
    select: active ? select : undefined,
    clear,
    bar: target && <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-cta-bd/60 bg-inset/80 px-3 py-1.5 text-xs text-l2" aria-label="追问收件人">
      <div className="flex flex-wrap items-center gap-3">
        <span className="font-medium text-l1">发给 · {target.alias}</span>
        {(target.priorFollowupCount ?? 0) > 0 && (
          <label className="inline-flex cursor-pointer items-center gap-1 text-micro text-l2">
            <input
              type="checkbox"
              aria-label="带上该席上次问答"
              checked={includePriorFollowups}
              onChange={(e) => setIncludePriorFollowups(e.target.checked)}
            />
            <span>带上该席上次问答（{target.priorFollowupCount} 条）</span>
          </label>
        )}
      </div>
      <button type="button" className="hover:text-l1" onClick={() => { setIncludePriorFollowups(false); setSelection(null); focusComposer?.(); }}>回到主对话</button>
    </div>,
    draftKey: target ? `review-followup:${scope}:${JSON.stringify([target.reviewId, target.slotId])}` : null,
    async send(question: string): Promise<string | null> {
      if (!target || !scope || !cwd || !sessionId || !question.trim()) return "请选择评审席并填写追问";
      const usePrior = Boolean(includePriorFollowups && (target.priorFollowupCount ?? 0) > 0);
      const key = JSON.stringify([scope, target.reviewId, target.slotId, question, usePrior]);
      if (attempt.current?.key !== key) attempt.current = { key, id: crypto.randomUUID() };
      const input = { projectRoot: cwd, originConversationId: sessionId, reviewId: target.reviewId,
        slotId: target.slotId, question, id: attempt.current.id, includePriorFollowups: usePrior };
      const preview = await invoke<{ approvalDigest: string; connectionName: string; model: string; maxCostUsd: number | null }>(
        "preview_independent_review_followup", { input },
      );
      if (scopeRef.current !== scope) return "";
      const quote = preview.maxCostUsd == null ? "本次订阅额度和费用无法估算" : `本次费用上限估算 US$${preview.maxCostUsd.toPrecision(3)}`;
      const scopeHint = usePrior
        ? "本次只发送原先允许的资料、此席首轮意见、该席此前问答（不含其他席位）及所写追问。"
        : "本次只发送原先允许的资料、此席首轮意见及所写追问（不含此前追问）。";
      const approved = await confirmDialog(
        `将追问发给 ${target.alias}（${preview.connectionName} · ${preview.model}）。${quote}。${scopeHint}\n\n${question.trim()}`,
        { confirmText: "发送给此席", cancelText: "继续编辑", focusCancel: true },
      );
      if (!approved || scopeRef.current !== scope) return "";
      await invoke("send_independent_review_followup", { input, expectedApprovalDigest: preview.approvalDigest });
      attempt.current = null;
      // 延后一微拍切回主对话：先让 ChatComposer 清空当前席位草稿，再恢复主对话原草稿
      queueMicrotask(() => setSelection((cur) => (cur?.scope === scope ? null : cur)));
      return null;
    },
  };
}

export async function resolvePendingReviewFollowup(projectRoot: string, reviewId: string, followupId: string): Promise<IndependentReviewRecordDto | null> {
  const ok = await confirmDialog(
    "确认已核对原连接或账单且未收到该条追问回执？确认后只标记为未完成以解锁后续追问，不会自动重发请求。",
    { confirmText: "确认未收到", cancelText: "暂不处理", focusCancel: true },
  );
  if (!ok) return null;
  return invoke<IndependentReviewRecordDto>("resolve_independent_review_followup", {
    projectRoot,
    reviewId,
    followupId,
  });
}

export function ReviewReplyCard({ record, onFollowup }: {
  record: IndependentReviewRecordDto;
  onFollowup?: (target: ReviewFollowupTarget) => void;
}) {
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [resolveError, setResolveError] = useState<string | null>(null);
  const [adoptedSlots, setAdoptedSlots] = useState<Record<string, boolean>>({});
  const canFollowupStage = record.stage !== "round1_blind";

  function bringOpinionToMainDraft(slotId: string, alias: string, model: string, opinion: string) {
    const trimmed = opinion.trim();
    if (!trimmed || !record.projectRoot) return;
    const draftKey = projectMainReuseKey(record.projectRoot, IS_WINDOWS);
    const prev = readComposerDraft(draftKey);
    const snippet = `【参考独立会审 · ${alias}（${model}）】\n${trimmed}`;
    const nextText = prev?.text?.trim() ? `${prev.text.trimEnd()}\n\n${snippet}` : snippet;
    writeComposerDraft(draftKey, {
      ...(prev ?? { paths: [] }),
      text: nextText,
    });
    setAdoptedSlots((cur) => ({ ...cur, [slotId]: true }));
  }

  return <details className="rounded border border-hairline bg-surface px-2.5 py-1.5 text-xs text-l2">
    <summary className="cursor-pointer">独立会审 · {record.ledger.filter((seat) => seat.status === "submitted").length}/{record.ledger.length} 席已回</summary>
    {resolveError && <div className="mt-1 break-words text-micro text-warn-text">{resolveError}</div>}
    {record.ledger.map((seat) => {
      const followups = record.followups?.filter((entry) => entry.slotId === seat.slotId) ?? [];
      const opinionBody = seat.opinionText || seat.lateText || "";
      return <div key={seat.slotId} className="mt-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-l1">{seat.alias} · {seat.model}</span>
          {onFollowup && canFollowupStage && seat.status === "submitted" && !followups.some((item) => item.status === "pending_verify") &&
            <button type="button" className="rounded border border-hairline px-2 py-0.5 hover:bg-hover hover:text-l1"
              onClick={() => onFollowup({
                reviewId: record.reviewId,
                slotId: seat.slotId,
                alias: seat.alias,
                priorFollowupCount: followups.filter((item) => item.status === "submitted" && Boolean(item.reply?.trim())).length,
              })}>追问此席</button>}
          {seat.status === "submitted" && opinionBody.trim() && record.projectRoot && (
            <button
              type="button"
              className="rounded border border-hairline px-2 py-0.5 hover:bg-hover hover:text-l1"
              onClick={() => bringOpinionToMainDraft(seat.slotId, seat.alias, seat.model, opinionBody)}
            >
              {adoptedSlots[seat.slotId] ? "已带回草稿" : "带回草稿"}
            </button>
          )}
        </div>
        <div className="whitespace-pre-wrap break-words">{seat.opinionText || seat.lateText || seat.absentReason || "等待回执"}</div>
        {followups.map((item) => <div key={item.id} className="mt-1.5 border-l border-hairline pl-2">
          <div className="whitespace-pre-wrap break-words text-l1">{item.question}</div>
          <div className="whitespace-pre-wrap break-words">{item.reply || (item.status === "pending_verify" ? "结果待核对" : "追问未完成")}</div>
          {item.reason && <div className="break-words text-micro text-l3">{item.reason}</div>}
          {item.status === "pending_verify" && record.projectRoot && (
            <button
              type="button"
              disabled={resolvingId === item.id}
              className="mt-1 rounded border border-hairline px-2 py-0.5 text-micro hover:bg-hover hover:text-l1 disabled:opacity-45"
              onClick={async () => {
                setResolveError(null);
                setResolvingId(item.id);
                try {
                  await resolvePendingReviewFollowup(record.projectRoot, record.reviewId, item.id);
                } catch (e) {
                  setResolveError(String(e));
                } finally {
                  setResolvingId(null);
                }
              }}
            >
              标为未收到
            </button>
          )}
        </div>)}
      </div>;
    })}
    {record.outcome?.evidences.map((item, index) => <p key={index} className="mt-1 break-words text-micro text-l3">{item.file} · {item.location} · {item.excerpt}</p>)}
  </details>;
}
