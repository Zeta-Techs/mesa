import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { readResearchFile } from "../research-report-load";
import { researchRelativePath } from "../research-report";
import { relativeUnder } from "../path-utils";
import type { SpotCheckItemDto, SpotCheckSession } from "../spot-check";
import {
  buildStructuredFieldReview, extractStructuredReadingFields, fieldDisplayState, readingEvidenceKind,
  READING_FIELDS, READING_SOURCE_LABEL, type ReadingField, type ReadingFieldName,
} from "../structured-reading-review";
import { InlineNotice, MenuSelect, primaryActionClass, quietActionClass, surfaceFieldClass } from "./PageFrame";
import type { SpotCheckState } from "./SpotCheckPanel";

const UNIT = {
  "mA/cm²": { kind: "density", scale: 0.001 }, "A/cm²": { kind: "density", scale: 1 },
  min: { kind: "time", scale: 60 }, h: { kind: "time", scale: 3600 }, s: { kind: "time", scale: 1 },
};
type Unit = keyof typeof UNIT;

function knownUnit(value: string): Unit | null {
  const unit = value.trim().replace(/cm(?:\^2|2)/, "cm²");
  return Object.prototype.hasOwnProperty.call(UNIT, unit) ? unit as Unit : null;
}

async function readBatch(session: SpotCheckSession, active: SpotCheckItemDto, activeIndex: number) {
  return Promise.all(session.items.map(async (entry, index) => {
    try {
      const item = index === activeIndex ? active : await invoke<SpotCheckItemDto>("spot_check_item", {
        projectRoot: session.projectRoot, base: session.base, notePath: entry.notePath, id: entry.id,
      });
      const isWindows = /^[A-Za-z]:|^\\\\/.test(item.notePath);
      const rel = researchRelativePath(relativeUnder(item.notePath, session.base, isWindows));
      if (!rel?.startsWith("notes/")) throw new Error("笔记路径不在本次抽查范围。");
      const document = await readResearchFile(session.base, rel);
      if (document.truncated) throw new Error("笔记过长，未完整读取。");
      const source = readingEvidenceKind(entry.fulltext, !!item.pdfPath, item.evidenceKind);
      const fields = extractStructuredReadingFields(document.text, {
        candidateId: entry.notePath,
        source,
        sourceVersion: item.sourceVersion,
        indexedVersion: item.indexedVersion,
        sourceVersionChanged: item.sourceVersionChanged,
      });
      return { path: entry.notePath, fields, error: null };
    } catch (error) {
      return { path: entry.notePath, fields: [] as ReadingField[], error: String(error) };
    }
  }));
}

export function SpotReadingFieldPanel({ session, spot, item }: { session: SpotCheckSession; spot: SpotCheckState; item: SpotCheckItemDto }) {
  const [expanded, setExpanded] = useState(false);
  const [batch, setBatch] = useState<Awaited<ReturnType<typeof readBatch>> | null>(null);
  const [field, setField] = useState<ReadingFieldName>("核心发现");
  const [edit, setEdit] = useState("");
  const [targetUnit, setTargetUnit] = useState<Unit | "">("");
  const [showPreview, setShowPreview] = useState(false);
  const activeIndex = spot.index;
  useEffect(() => {
    if (!expanded) return;
    let current = true;
    void readBatch(session, item, activeIndex).then((result) => { if (current) setBatch(result); });
    return () => { current = false; };
  }, [activeIndex, expanded, item, session]);

  const selected = batch?.[activeIndex]?.fields.find((row) => row.field === field);
  const unit = selected?.unit ? knownUnit(selected.unit) : null;
  const options = unit ? (Object.keys(UNIT) as Unit[]).filter((key) => key !== unit && UNIT[key].kind === UNIT[unit].kind) : [];
  const conversion = unit && targetUnit && options.includes(targetUnit)
    ? { targetUnit, factor: UNIT[unit].scale / UNIT[targetUnit].scale } : undefined;
  const review = showPreview && batch && selected ? buildStructuredFieldReview(batch.flatMap((row) => row.fields), {
    ...selected, value: edit.trim() || selected.value, state: "pending",
  }, conversion) : null;
  const candidates = review?.preview.candidateIds ?? [];
  const addIssue = () => {
    if (!selected || !review || !candidates.includes(selected.candidateId)) return;
    const converted = review.converted;
    if (!edit.trim() && !converted) return;
    const action = [edit.trim(), converted ? "换算候选 " + converted.value + " " + converted.unit : "",
      selected.sourceVersion ? "原文版本 " + selected.sourceVersion : "",
      selected.location ? "原文位置 " + selected.location : ""]
      .filter(Boolean).join("。 ");
    spot.addIssue({
      source: "note", page: null, quote: field + " · " + fieldDisplayState(selected),
      comment: action, fieldCandidates: candidates,
    });
    setShowPreview(false);
    setEdit("");
    setTargetUnit("");
  };

  return <details className="mb-3 rounded-md border border-hairline bg-surface" onToggle={(event) => setExpanded(event.currentTarget.open)}>
    <summary aria-label="精读字段与纠偏" className="cursor-pointer px-2 py-1.5 text-xs font-medium text-l1 focus-visible:outline-2">
      精读字段与纠偏
    </summary>
    {expanded && !batch && <p className="px-2 pb-2 text-xs text-l3" role="status">正在读取本批抽查笔记…</p>}
    {expanded && batch && <div className="space-y-2 px-2 pb-2 text-xs">
      {item.sourceVersionChanged && <InlineNotice tone="warn">当前配对 PDF 的磁盘内容已较精读索引版本发生变化，请核对原文后更新精读笔记。</InlineNotice>}
      {batch.filter((row) => row.error).map((row) => <InlineNotice key={row.path} tone="warn">{row.path} · {row.error}</InlineNotice>)}
      {batch[activeIndex].fields.length > 0 && <>
        <dl className="divide-y divide-hairline rounded-md border border-hairline bg-canvas">
          {batch[activeIndex].fields.map((row) => <div key={row.field} className="px-2 py-1.5">
            <dt className="font-medium text-l1">{row.field}</dt>
            <dd className="whitespace-pre-wrap break-words text-l2">{fieldDisplayState(row)}{row.unit ? " · " + row.unit : ""}</dd>
            <dd className="break-all text-l3" title={row.sourceVersion ?? undefined}>
              {READING_SOURCE_LABEL[row.source]}{row.location ? " · " + row.location : ""}
              {row.sourceVersion ? " · " + (row.sourceVersion.length > 20 ? row.sourceVersion.slice(0, 12) + "…" : row.sourceVersion) : ""}
            </dd>
          </div>)}
        </dl>
        <MenuSelect value={field} onChange={(value) => {
          setField(value as ReadingFieldName);
          setEdit("");
          setTargetUnit("");
          setShowPreview(false);
        }} aria-label="待纠偏的字段" options={READING_FIELDS.map((value) => ({ value, label: value }))} />
        <label className="block text-l3">
          拟修正内容
          <textarea aria-label="拟修正内容" value={edit} rows={2} className={surfaceFieldClass} onChange={(event) => { setEdit(event.target.value); setShowPreview(false); }} />
        </label>
        {!!options.length && <MenuSelect value={targetUnit} onChange={(value) => { setTargetUnit(value as Unit | ""); setShowPreview(false); }}
          aria-label="换算目标单位" options={[{ value: "", label: "不换算" }, ...options.map((value) => ({ value, label: value }))]} />}
        <button type="button" aria-label="预览同批字段复查" className={quietActionClass} onClick={() => setShowPreview(true)}>预览同批字段复查</button>
        {review && <section aria-label="同批字段复查候选" className="space-y-1 rounded-md border border-hairline bg-inset px-2 py-1.5" aria-live="polite">
          {review.converted && <p className="text-l1">换算候选 {review.converted.value} {review.converted.unit} · 待核实</p>}
          <p className="text-l2">{candidates.length} 篇同批候选 · {review.preview.blockedIds.length} 篇缺原件、材料不可比较或字段无法识别</p>
          {candidates.length > 0 && <ul>{candidates.map((id) => <li className="break-all text-l3" key={id}>{id} · 待复查</li>)}</ul>}
          {review.preview.blockedIds.length > 0 && <ul>{review.preview.blockedIds.map((id) => <li className="break-all text-l4" key={id}>{id} · 保留待查</li>)}</ul>}
          {selected && candidates.includes(selected.candidateId) && <button
            type="button" aria-label="将字段纠偏加入问题单" className={primaryActionClass}
            disabled={!edit.trim() && !review.converted} onClick={addIssue}>将字段纠偏加入问题单</button>}
        </section>}
      </>}
    </div>}
  </details>;
}
