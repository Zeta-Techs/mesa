import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { alignOutlineClaimsAcrossRevisions, buildEvidenceQuestionGroup, outlineClaimIdentity, type OutlineClaim, type OutlineEvidence } from "../evidence-question-matrix";
import { InlineNotice, quietActionClass, SegTabs } from "./PageFrame";

const VIEWS = [{ id: "section", label: "按章节看" }, { id: "question", label: "按问题看" }, { id: "paper", label: "按论文看" }] as const;
const RELATIONS = { supports: "支持", counterexample: "反例", "not-comparable": "条件不可比", insufficient: "信息不足" };
const ACTIONS = { preserve_disagreement: "保留分歧", narrow_claim: "收窄论断", request_fulltext: "去补全文", rewrite_manually: "手工改写", approve: "确认论断" } as const;
type Action = keyof typeof ACTIONS;
type Decisions = Record<string, { action: Action; decidedAt: string }>;

async function signature(claim: OutlineClaim) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(outlineClaimIdentity(claim)));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export default function OutlineQuestionMatrixPanel({ claims, projectRoot, outlineRoot, outlineRevision, onJump, onFetch }: {
  claims: readonly OutlineClaim[];
  projectRoot: string;
  outlineRoot: string;
  outlineRevision: string | null;
  onJump: (line: number) => void;
  onFetch: () => void;
}) {
  const [view, setView] = useState<(typeof VIEWS)[number]["id"]>("section");
  const [snapshot, setSnapshot] = useState<{ claims: readonly OutlineClaim[]; revision: string; fingerprints: string[]; decisions: Decisions } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const current = snapshot?.claims === claims && snapshot.revision === outlineRevision ? snapshot : null;
  useEffect(() => {
    if (!outlineRevision || !claims.length) return;
    let active = true;
    setError("");
    void Promise.all([
      Promise.all(alignOutlineClaimsAcrossRevisions(claims, claims).map(({ previous }) => previous ? signature(previous) : "")),
      invoke<Decisions>("outline_claim_decisions_read", { projectRoot, outlineRoot, outlineRevision }),
    ]).then(([fingerprints, decisions]) => {
      if (active) setSnapshot({ claims, revision: outlineRevision, fingerprints, decisions });
    }).catch((reason) => { if (active) setError(String(reason)); });
    return () => { active = false; };
  }, [claims, projectRoot, outlineRoot, outlineRevision]);

  async function decide(index: number, action: Action) {
    const fingerprint = current?.fingerprints[index];
    if (!fingerprint || !current || !outlineRevision || saving) return;
    setSaving(true);
    setError("");
    try {
      const claim = claims[index];
      const decisions = await invoke<Decisions>("outline_claim_decision_save", {
        projectRoot, outlineRoot, outlineRevision, fingerprint, action, claimIdentity: outlineClaimIdentity(claim), line: claim.line,
      });
      setSnapshot({ ...current, decisions });
    } catch (reason) { setError(String(reason)); }
    finally { setSaving(false); }
  }

  if (!claims.length) return null;
  const groups = new Map<string, { index: number; evidence: OutlineEvidence[] }[]>();
  claims.forEach((claim, index) => {
    const add = (key: string, evidence: OutlineEvidence[]) => groups.set(key, [...(groups.get(key) ?? []), { index, evidence }]);
    if (view === "paper") claim.evidence.forEach((row) => add(row.key + " · " + row.title, [row]));
    else add(view === "section" ? claim.section : claim.question, claim.evidence);
  });
  return <section aria-label="大纲证据矩阵" className="mb-2 space-y-2 rounded-md border border-hairline bg-surface p-2 text-xs">
    <SegTabs items={VIEWS} value={view} onChange={setView} size="sm" wrap />
    {error && <InlineNotice tone="warn">{error}</InlineNotice>}
    {[...groups].map(([label, rows]) => {
      const all = rows.flatMap(({ evidence }) => evidence);
      const papers = [...new Map(all.filter((row) => row.strength === "fulltext" && !row.review).map((row) => [row.key, { ...row, questionId: label }])).values()];
      const group = buildEvidenceQuestionGroup(label, papers);
      return <details key={view + label} open={view === "question"} className="rounded border border-field bg-canvas p-2">
        <summary className="cursor-pointer break-words font-medium text-l1">{label}</summary>
        <p className="my-1 text-l3">{group.independentEvidenceIds.length} 份独立一手全文 · {new Set(all.filter((row) => row.review).map((row) => row.key)).size} 篇综述</p>
        {group.notes.map((note) => <p key={note} className="text-l3">{note}</p>)}
        {rows.map(({ index, evidence }) => {
          const claim = claims[index];
          const fingerprint = current?.fingerprints[index];
          const decision = fingerprint && current?.decisions[fingerprint];
          const canApprove = claim.evidence.every((row) => row.relation !== "insufficient" && row.strength === "fulltext" && !row.review && row.version);
          return <div key={index} className="mt-2 space-y-1 border-t border-hairline pt-2">
            <button type="button" className={quietActionClass + " max-w-full whitespace-normal text-left"} aria-label={"跳到论断第 " + claim.line + " 行"} onClick={() => onJump(claim.line)}>{claim.label} {claim.text}</button>
            <p className="text-l3" role="status">{decision ? "作者已裁决 · " + ACTIONS[decision.action] : "待作者重新裁决"}</p>
            <ul className="space-y-1">
              {evidence.map((row) => <li key={row.key} className="break-words rounded bg-inset px-2 py-1 text-l2">
                <span className="font-medium text-l1">{RELATIONS[row.relation]} · @{row.key}</span>
                {row.review ? " · 综述卡" : row.strength === "fulltext" ? " · 一手全文" : " · 缺全文"}
                {!!row.sourceLocation && " · " + row.sourceLocation}
                {Object.entries(row.conditions).map(([key, value]) => <span key={key}> · {key} {value ?? "未报告"}</span>)}
                {row.followupPath && <button type="button" aria-label={"回到补全文 · " + row.key} className={quietActionClass} onClick={onFetch}>回到补全文</button>}
              </li>)}
            </ul>
            {!!claim.evidence.some((row) => row.relation === "not-comparable") && <p className="text-l3">条件并列呈现，不作单因素因果归因。</p>}
            <div className="flex flex-wrap gap-1" role="group" aria-label="作者裁决">
              {(Object.keys(ACTIONS) as Action[]).map((action) => <button key={action} type="button" aria-label={ACTIONS[action] + " · " + (claim.label || claim.line)} className={quietActionClass}
                disabled={!current || saving || (action === "approve" && !canApprove)} onClick={() => void decide(index, action)}>{ACTIONS[action]}</button>)}
            </div>
          </div>;
        })}
      </details>;
    })}
  </section>;
}
