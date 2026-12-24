import { useEffect, useRef, useState } from "react";
import {
  DECISION_STATUS,
  DECISION_STATUS_ASK,
  decisionAsk,
  decisionPlaceholder,
  formatDecisionAnswer,
  parseDecisionRecords,
  setDecisionAnswer,
  type DecisionStatus,
} from "../step-decisions";
import type { StepDecisionDto } from "../types";
import { InlineNotice } from "./PageFrame";
import Select from "./Select";
import { settingChoiceClass } from "./TemplateSettingFieldRow";

const STATUSES = Object.keys(DECISION_STATUS) as DecisionStatus[];

type Draft = { status: DecisionStatus | ""; note: string; legacy: boolean };

function draftsFrom(text: string, decisions: StepDecisionDto[]): Record<string, Draft> {
  const records = parseDecisionRecords(text);
  return Object.fromEntries(decisions.map((d) => {
    const q = d.q.trim();
    const record = records.get(q);
    return [q, {
      status: record && record.status !== "legacy" ? record.status : "",
      note: record?.note ?? "",
      legacy: record?.status === "legacy",
    }];
  }));
}

/** 模板给了选项的是选择题（选哪个文档类、数据敏不敏感），点一下就是答案；没给选项的才是「批不批准、批到哪」。 */
function hasChoices(decision: StepDecisionDto): boolean {
  return decision.options.length > 0;
}

function DecisionChoices({ question, options, answer, ownOpen, onOwnOpen, onAnswer }: {
  question: string; options: string[]; answer: string; ownOpen: boolean; onOwnOpen: (open: boolean) => void; onAnswer: (answer: string) => void;
}) {
  const own = ownOpen || Boolean(answer && !options.includes(answer));
  return <>
    <div className="flex flex-wrap gap-1.5" role="group" aria-label={question}>
      {options.map((option) => <button key={option} type="button" aria-pressed={!own && answer === option}
        onClick={() => { onOwnOpen(false); onAnswer(!own && answer === option ? "" : option); }}
        className={`${settingChoiceClass(!own && answer === option)} px-2.5 py-1 text-xs text-l1`}>{option}</button>)}
      <button type="button" aria-pressed={own} onClick={() => { onOwnOpen(!own); onAnswer(""); }}
        className={`${settingChoiceClass(own)} px-2.5 py-1 text-xs text-l1`}>其他…</button>
    </div>
    {own && <input value={answer} onChange={(e) => onAnswer(e.target.value)} aria-label={`${question}：自己写`} placeholder="写下你的决定"
      className="mt-1 w-full rounded border border-field bg-canvas px-2 py-1 text-xs text-l1 disabled:opacity-50" />}
  </>;
}

export default function ResearchDecisionFields({ decisions, text, disabled, evidenceRevision = null, onChange }: {
  decisions: StepDecisionDto[]; text: string; disabled?: boolean; evidenceRevision?: string | null; onChange: (text: string) => void;
}) {
  const [drafts, setDrafts] = useState(() => draftsFrom(text, decisions));
  const [ownOpen, setOwnOpen] = useState<Record<string, boolean>>({});
  const sent = useRef(text);
  useEffect(() => {
    if (text !== sent.current) {
      sent.current = text;
      setDrafts(draftsFrom(text, decisions));
    }
  }, [text, decisions]);
  if (!decisions.length) return null;
  function commit(question: string, status: DecisionStatus | "", note: string, legacy = false) {
    const q = question.trim();
    setDrafts((old) => ({ ...old, [q]: { status, note, legacy } }));
    const value = status && note.trim() ? formatDecisionAnswer(status, note.trim(), evidenceRevision) : "";
    sent.current = setDecisionAnswer(sent.current, question, value);
    onChange(sent.current);
  }
  return <fieldset disabled={disabled} className="mb-3 space-y-2 rounded-md ccode-well p-3 text-xs">
    <legend className="px-1 font-medium text-l1">你的决定</legend>
    {decisions.map((decision) => {
      const q = decision.q.trim();
      const draft = drafts[q] ?? { status: "" as const, note: "", legacy: false };
      const records = parseDecisionRecords(sent.current);
      const record = records.get(q);
      const stale = draft.legacy || (evidenceRevision && record && (record.status === "approve" || record.status === "prepare") && record.boundRevision !== evidenceRevision);
      return <div key={decision.q} className="space-y-1 text-l2">
        <span className="mb-1 block" title={decision.q}>{decisionAsk(decision.q)}</span>
        {hasChoices(decision) ? <DecisionChoices
          question={decisionAsk(decision.q)} options={decision.options} answer={draft.status === "approve" ? draft.note : ""}
          ownOpen={Boolean(ownOpen[q])} onOwnOpen={(open) => setOwnOpen((old) => ({ ...old, [q]: open }))}
          onAnswer={(answer) => commit(decision.q, answer.trim() ? "approve" : "", answer)}
        /> : <div className="flex gap-1.5">
          <Select value={draft.status} aria-label={`${decisionAsk(decision.q)}：决定`} onChange={(e) => commit(decision.q, e.target.value as DecisionStatus | "", draft.note)}
            className="w-36 shrink-0 rounded border border-field bg-canvas px-2 py-1 text-xs text-l1 disabled:opacity-50">
            <option value="">选一个</option>
            {STATUSES.map((key) => <option key={key} value={key}>{DECISION_STATUS_ASK[key]}</option>)}
          </Select>
          <input value={draft.note} onChange={(e) => commit(decision.q, draft.status, e.target.value, false)}
            aria-label={`${decisionAsk(decision.q)}：范围`} placeholder={decisionPlaceholder(decision.q)}
            className="min-w-0 flex-1 rounded border border-field bg-canvas px-2 py-1 text-xs text-l1 disabled:opacity-50" />
        </div>}
        {stale && <InlineNotice tone="warn" size="micro">{draft.legacy ? "这是以前写的一句话，请重新选一次。" : "依据的报告变了，请重新确认。"}</InlineNotice>}
      </div>;
    })}
  </fieldset>;
}
