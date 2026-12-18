import { useEffect, useState } from "react";
import { draftCalibration, type DraftFeedback, type DraftMode } from "../writing-draft";
import { loadWritingDraftGate, saveWritingDraftGate, type WritingDraftGate } from "../writing-draft-gate";
import { InlineNotice, primaryActionClass, quietActionClass } from "./PageFrame";

const FEEDBACK: { id: DraftFeedback; label: string }[] = [
  { id: "claim", label: "论点需调整" },
  { id: "evidence", label: "证据不够" },
  { id: "expression", label: "只改表达" },
  { id: "style", label: "沿用这种写法" },
];

const MODES: { id: DraftMode; label: string }[] = [
  { id: "section", label: "逐节确认" },
  { id: "batch", label: "批量起草" },
];

const FEEDBACK_ADVICE: Partial<Record<DraftFeedback, string>> = {
  claim: "请调整学术论断并重新说明它与本节获准范围的关系。",
  evidence: "请列出证据缺口及其影响，保留待核实状态，必要时先补证。",
  expression: "本节论断已确认。请只调整表达，保留实验条件、范围、引用及语气强度。",
};

export default function WritingDraftGatePanel({ id, projectRoot, worktreeRoot, isWindows, revision, onFeedback }: {
  id: string;
  projectRoot: string;
  worktreeRoot: string;
  isWindows: boolean;
  revision: number;
  onFeedback?: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<WritingDraftGate | null>(null);
  const [loadCount, setLoadCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    setError("");
    void loadWritingDraftGate({ id, projectRoot, worktreeRoot, isWindows }).then(
      (gate) => { if (active) setSnapshot(gate); },
      (reason) => { if (active) { setSnapshot(null); setError(String(reason)); } },
    ).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [id, projectRoot, worktreeRoot, isWindows, revision, open, loadCount]);

  async function save(action: Parameters<typeof saveWritingDraftGate>[1], message: string, reviewNote?: string) {
    setStatus("");
    setError("");
    setSaving(true);
    try {
      await saveWritingDraftGate(id, action);
      if (reviewNote) onFeedback?.(reviewNote);
      setStatus(message);
      setLoadCount((count) => count + 1);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setSaving(false);
    }
  }

  const calibrated = snapshot?.rows.some((row) => row.ready && row.feedback === "style") ?? false;
  const workable = snapshot?.rows.filter((row) => row.sourcesReady && !row.stale && !row.approved
    && row.feedback !== "claim" && row.feedback !== "evidence") ?? [];
  const readyWithDraft = snapshot?.rows.some((row) => row.ready && row.approved) ?? false;
  const trial = snapshot?.trial;
  const next = !readyWithDraft && trial ? []
    : snapshot?.mode === "batch" ? workable : workable.slice(0, 1);
  const canEdit = Boolean(onFeedback) && !loading && !saving && snapshot?.blockers.length === 0;

  return (
    <section aria-label="试写校准与统稿" className="shrink-0 border-b border-hairline bg-surface">
      <div className="flex flex-wrap items-center gap-x-2 px-3 py-1">
        <button type="button" aria-label="试写校准与统稿" aria-expanded={open} className={quietActionClass}
          onClick={() => setOpen((current) => !current)}>试写校准与统稿</button>
        {!!snapshot && <span className="text-xs text-l3">{snapshot.rows.filter((row) => row.ready && row.approved).length} / {snapshot.rows.length} 节已确认论断</span>}
      </div>
      {open && <div aria-busy={loading || saving} className="max-h-[min(44vh,420px)] space-y-2 overflow-auto bg-canvas px-4 pb-3 pt-1 text-xs text-l2">
        {loading && <p role="status" className="text-l3">正在核对当前稿件、引文与原文版本…</p>}
        {error && <InlineNotice tone="err">{error}</InlineNotice>}
        {status && <p role="status">{status}</p>}
        <button type="button" aria-label="重新核对试写材料" className={quietActionClass} disabled={loading || saving}
          onClick={() => setLoadCount((count) => count + 1)}>重新核对材料</button>
        {snapshot && <>
          {snapshot.blockers.map((blocker) => <InlineNotice key={blocker} tone="warn">{blocker}</InlineNotice>)}
          {trial && !readyWithDraft && <p>建议先用「{trial.title}」校准。本节已有可定位的原文。</p>}
          {onFeedback && trial && !trial.text && !readyWithDraft && <button type="button"
            aria-label="将推荐试写加入总体意见" className={quietActionClass} disabled={loading || saving}
            onClick={() => {
              onFeedback(`请先只试写「${trial.title}」（${trial.id}）。按大纲与已核验全文起草，保留条件、引用与原文定位，完成后交作者校准。`);
              setStatus("已加入总体意见。");
            }}>将推荐试写加入总体意见</button>}
          <div role="group" aria-label="选择起草方式" className="flex flex-wrap items-center gap-1 rounded-md border border-field bg-inset p-1">
            {MODES.map(({ id: mode, label }) => <button key={mode} type="button" aria-label={label}
              aria-pressed={snapshot.mode === mode} className={snapshot.mode === mode ? primaryActionClass : quietActionClass}
              disabled={!canEdit || (mode === "batch" && !calibrated)}
              onClick={() => void save({ kind: "mode", mode }, "已保存起草方式。")}>{label}</button>)}
          </div>
          {!calibrated && <p className="text-l3">有一节的风格与论断均获确认后，可以批量起草。</p>}
          {snapshot.rows.map((row) => {
            const approval = row.feedback ? draftCalibration(row.feedback) : null;
            const evidenceText = row.evidence.map((source) =>
              `${source.citationKey}，${Object.values(source.conditions).join(" · ")}，${source.location}（版本 ${source.sourceVersion}）`);
            return (
              <details key={row.id} className="rounded-md border border-hairline bg-surface px-3 py-2">
                <summary aria-label={`${row.title}的试写状态`} className="cursor-pointer font-medium text-l1">
                  {row.title} · {row.stale ? "材料或稿件已换版" : row.approved ? "论断已确认" : row.ready ? "待作者校准" : "待补材料或候选"}
                </summary>
                <div className="mt-2 space-y-2">
                  {row.stale && <InlineNotice tone="warn">本节之前的批准已失效{row.central ? "，请同时复核摘要与结论中的中心论点。" : "。"}当前候选可重新核验和确认。</InlineNotice>}
                  {approval && <p>写法风格{approval.styleApproved ? "已确认" : "待确认"} · 学术论断{approval.claimsApproved ? "已确认" : "待确认"}</p>}
                  {row.reasons.length > 0 && <ul className="list-disc space-y-1 pl-4 text-l3">{row.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>}
                  {row.scope && <details className="text-l3"><summary aria-label={`${row.title}的批准范围`} className="cursor-pointer">大纲批准范围</summary><p className="mt-1 whitespace-pre-wrap break-words">{row.scope}</p></details>}
                  {row.text && <details className="text-l2"><summary aria-label={`${row.title}的试写候选`} className="cursor-pointer">查看试写候选</summary><p className="mt-1 whitespace-pre-wrap break-words">{row.text}</p></details>}
                  {evidenceText.length > 0 && <ul aria-label="原文条件与定位" className="list-disc space-y-1 break-words pl-4 text-l3">{evidenceText.map((item) => <li key={item}>{item}</li>)}</ul>}
                  {row.background.length > 0 && <ul aria-label="背景综述引用" className="list-disc space-y-1 break-words pl-4 text-l3">
                    {row.background.map((source) => <li key={source.citationKey}>{source.citationKey}，背景综述 · {source.location}（版本 {source.sourceVersion}）</li>)}
                  </ul>}
                  <div role="group" aria-label={`${row.title}的试写校准`} className="flex flex-wrap gap-1">
                    {FEEDBACK.map(({ id: feedback, label }) => <button key={feedback} type="button" aria-label={`${label} · ${row.title}`}
                      className={row.feedback === feedback ? primaryActionClass : quietActionClass}
                      aria-pressed={row.feedback === feedback}
                      disabled={!canEdit || (!row.ready && draftCalibration(feedback).claimsApproved)}
                      onClick={() => void save({ kind: "feedback", sectionId: row.id, fingerprint: row.fingerprint, feedback, sources: row.sources },
                        `已记录「${label}」。`, FEEDBACK_ADVICE[feedback] && `「${row.title}」${FEEDBACK_ADVICE[feedback]}`)}>{label}</button>)}
                  </div>
                  {onFeedback && evidenceText.length > 1 && <button type="button" aria-label={`收窄主张为条件并列 · ${row.title}`}
                    className={quietActionClass} disabled={loading || saving} onClick={() => {
                      onFeedback(`「${row.title}」请把主张收窄为按条件并列的观察。逐条保留原句对应的条件、引用键、来源版本与原文定位，避免单因素因果归因。\n${evidenceText.join("\n")}`);
                      setStatus("已加入总体意见。");
                    }}>收窄主张为条件并列</button>}
                </div>
              </details>
            );
          })}
          {onFeedback && next.length > 0 && <button type="button" aria-label="将起草安排加入总体意见" className={quietActionClass}
            disabled={!canEdit || (snapshot.mode === "batch" && !calibrated)} onClick={() => {
              onFeedback(`${snapshot.mode === "batch" ? "批量起草，各节先分别保留为候选" : "逐节起草，先回传一节候选"}：${next.map((row) => row.title).join("、")}。按当前大纲与通过核验的引文范围起草，证据不足处说明缺口。`);
              setStatus("已加入总体意见。");
            }}>将起草安排加入总体意见</button>}
        </>}
      </div>}
    </section>
  );
}
