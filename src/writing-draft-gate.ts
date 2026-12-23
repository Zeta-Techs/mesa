import { invoke } from "@tauri-apps/api/core";
import { bibIds } from "./draft-check";
import { isReviewedRow } from "./notes-progress";
import { relativeUnder } from "./path-utils";
import { readResearchFile, readResearchLedger } from "./research-report-load";
import { researchRelativePath } from "./research-report";
import type { SpotCheckItemDto } from "./spot-check";
import { extractStructuredReadingFields, readingEvidenceKind } from "./structured-reading-review";
import { draftCalibration, planDrafting, prepareWritingSections, type DraftEvidence, type DraftFeedback, type DraftMode } from "./writing-draft";

interface WritingGateScope {
  id: string;
  projectRoot: string;
  worktreeRoot: string;
  isWindows: boolean;
}

interface SourceStamp {
  root: "project" | "worktree";
  path: string;
  revision: string;
}

interface SourceFile extends SourceStamp {
  text: string;
}

interface SavedFeedback {
  fingerprint: string;
  feedback: DraftFeedback;
}

interface WritingGateState {
  mode: DraftMode;
  feedback: Record<string, SavedFeedback>;
}

type WritingGateAction =
  | { kind: "mode"; mode: DraftMode }
  | { kind: "feedback"; sectionId: string; fingerprint: string; feedback: DraftFeedback; sources: SourceStamp[] }
  | { kind: "seal"; sections: { sectionId: string; fingerprint: string }[]; sources: SourceStamp[] };

function sourceStamp({ root, path, revision }: SourceStamp): SourceStamp {
  return { root, path, revision };
}

async function read(scope: WritingGateScope, roots: SourceStamp["root"][], path: string, ledger = false): Promise<SourceFile | null> {
  for (const root of roots) {
    try {
      const preview = await (ledger ? readResearchLedger : readResearchFile)(
        root === "project" ? scope.projectRoot : scope.worktreeRoot, path,
      );
      if (!preview.truncated && preview.revision) return { root, path, text: preview.text, revision: preview.revision };
    } catch {
      /* 当前来源缺失或不可读时，尝试同项目的另一份来源。 */
    }
  }
  return null;
}

function records(text: string | undefined): Record<string, unknown>[] {
  if (!text) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return []; }
  const rows = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object"
    ? Object.entries(parsed).find(([key, value]) => ["records", "items", "entries", "notes", "papers"].includes(key) && Array.isArray(value))?.[1]
    : null;
  return Array.isArray(rows) ? rows.filter((row) => row && typeof row === "object") : [];
}

function string(value: unknown) { return typeof value === "string" ? value.trim() : ""; }
function inclusionDecision(row: Record<string, unknown> | undefined) {
  return (string(row?.manualDecision) || string(row?.decision)).toLowerCase();
}

async function readEvidence(scope: WritingGateScope, indexes: readonly SourceFile[], included: SourceFile, keys: readonly string[]) {
  const byId = new Map<string, Record<string, unknown>>();
  for (const row of records(included.text)) {
    const id = string(row.id).toLowerCase();
    if (!id) continue;
    if (!byId.has(id) || inclusionDecision(row).startsWith("exclud")) byId.set(id, row);
  }
  const notes = indexes.flatMap((index) => records(index.text).map((row) => ({ index, row })));
  const output = new Map<string, { evidence: DraftEvidence; background: boolean; sources: SourceStamp[]; decision: string }>();
  const resolve = async (key: string) => {
    const match = notes.find(({ row }) => (string(row.bibKey) || string(row.key)) === key);
    const id = string(match?.row.id);
    const record = byId.get(id.toLowerCase());
    const decision = inclusionDecision(record);
    const path = string(match?.row.notePath);
    if (!match || !record || !path || !["include", "included"].includes(decision)
      || !isReviewedRow(match.row) || string(match.row.fulltextStatus).toLowerCase() !== "fulltext") return;
    if (["retracted", "withdrawn", "isRetracted"].some((field) => record[field] === true)
      || [record.kind, record.status, record.publicationStatus].some((value) => /^(?:retracted|withdrawn|已撤回|已撤稿)$/i.test(string(value)))) return;
    const base = match.index.root === "project" ? scope.projectRoot : scope.worktreeRoot;
    try {
      const item = await invoke<SpotCheckItemDto>("spot_check_item", { projectRoot: scope.projectRoot, base, notePath: path, id });
      const kind = readingEvidenceKind(true, Boolean(item.pdfPath), string(record.kind) || item.evidenceKind);
      if ((kind !== "primary-fulltext" && kind !== "review") || !item.pdfPath || !item.sourceVersion) return;
      const relNote = researchRelativePath(relativeUnder(item.notePath, base, scope.isWindows));
      const relPdf = researchRelativePath(relativeUnder(item.pdfPath, scope.projectRoot, scope.isWindows));
      const worktreePdf = researchRelativePath(relativeUnder(item.pdfPath, scope.worktreeRoot, scope.isWindows));
      const pdfStamp: SourceStamp | null = relPdf?.startsWith("papers/")
        ? { root: "project", path: relPdf, revision: item.sourceVersion }
        : worktreePdf?.startsWith("papers/")
          ? { root: "worktree", path: worktreePdf, revision: item.sourceVersion }
          : /\.pdf$/i.test(item.pdfPath)
            ? { root: "project", path: item.pdfPath, revision: item.sourceVersion }
            : null;
      if (!relNote?.startsWith("notes/") || !pdfStamp) return;
      const note = await read(scope, [match.index.root], relNote);
      if (!note) return;
      const fields = extractStructuredReadingFields(note.text, { candidateId: id, source: kind, sourceVersion: item.sourceVersion });
      const locations = fields.flatMap((field) => field.location ? [field.location] : []);
      const location = [...new Set(locations.length ? locations : (note.text.match(/(?:p{1,2}\.\s*\d+(?:[-–]\d+)?|第\s*\d+\s*页|(?:图|表|fig\.?|table)\s*[A-Z]?\s*\d+)/gi) ?? []))].join(" · ");
      const condition = fields.find((field) => field.field === "方法与条件")?.value;
      if (!location || (kind === "primary-fulltext" && condition == null)) return;
      output.set(key, {
        evidence: { evidenceId: id, sourceId: id, citationKey: key, sourceVersion: item.sourceVersion, conditions: { "方法与条件": condition ?? null }, location },
        background: kind === "review",
        sources: [sourceStamp(note), pdfStamp],
        decision,
      });
    } catch {
      /* 原文或笔记无法读取时，该键保留在缺口里。 */
    }
  };
  for (let start = 0; start < keys.length; start += 8) await Promise.all(keys.slice(start, start + 8).map(resolve));
  return output;
}

async function fingerprint(value: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function uniqueSources(sources: readonly SourceStamp[]): SourceStamp[] {
  return [...new Map(sources.map((source) => [source.root + "/" + source.path, sourceStamp(source)])).values()];
}

export async function loadWritingDraftGate(scope: WritingGateScope) {
  const roots = ["project", "worktree"] as const;
  const [state, manuscript, outline, plan, bib, included, workIndex, projectIndex] = await Promise.all([
    invoke<WritingGateState>("writing_draft_gate_read", { id: scope.id }),
    read(scope, ["worktree"], "manuscript/draft.md"),
    read(scope, [...roots], "outline.md"),
    read(scope, [...roots], "manuscript/sections.json"),
    read(scope, [...roots], "references.bib", true),
    read(scope, ["project", "worktree"], "papers/included.json", true),
    read(scope, ["worktree"], "notes/index.json", true),
    read(scope, ["project"], "notes/index.json", true),
  ]);
  const indexes = [projectIndex, workIndex].filter((source): source is SourceFile => source !== null);
  const blockers = [
    !manuscript && "试写稿 manuscript/draft.md 未生成或不能完整读取。",
    !outline && "缺少可读取的 outline.md。",
    !plan && "缺少可读取的 manuscript/sections.json。",
    !bib && "缺少可读取的 references.bib。",
    !included && "缺少纳入清单，无法核实人工决定。",
    !indexes.length && "缺少笔记索引，无法核实一手材料。",
  ].filter((reason): reason is string => Boolean(reason));
  const prepared = prepareWritingSections(outline?.text ?? "", plan?.text ?? "", manuscript?.text ?? "");
  if (plan && !prepared.sections.length) blockers.push("大纲没有可对应的章节安排。");
  const keys = [...new Set(prepared.sections.flatMap((section) => section.citationKeys))];
  const bibKeyCounts = new Map<string, number>();
  for (const key of bibIds(bib?.text ?? "")) bibKeyCounts.set(key, (bibKeyCounts.get(key) ?? 0) + 1);
  const material = included ? await readEvidence(scope, indexes, included, keys.filter((key) => bibKeyCounts.get(key) === 1)) : new Map<string, never>();
  const rows = await Promise.all(prepared.sections.map(async (section) => {
    const matches = prepared.candidates.filter((candidate) => candidate.sectionId === section.id);
    const found = matches.length === 1 ? matches[0] : null;
    const dependencies = section.citationKeys.flatMap((key) => {
      const materialForKey = material.get(key);
      return materialForKey ? [materialForKey] : [];
    });
    const evidence = dependencies.filter((row) => !row.background).map((row) => row.evidence);
    const background = dependencies.filter((row) => row.background).map((row) => row.evidence);
    const sources = uniqueSources([...(manuscript ? [manuscript] : []), ...dependencies.flatMap((row) => row.sources)]);
    const stamp = await fingerprint({
      section, heading: found?.title ?? null, text: found?.text ?? null, dependencies,
    });
    const saved = state.feedback[section.id];
    const stale = Boolean(saved && saved.fingerprint !== stamp);
    const feedback = saved && !stale ? saved.feedback : null;
    const candidate = {
      candidateId: section.id, sectionId: section.id, mode: state.mode, text: found?.text ?? "",
      claimIds: found?.claimIds ?? [], citationKeys: found?.citationKeys ?? [],
      evidence: [...evidence, ...background].filter((row) => found?.citationKeys.includes(row.citationKey)),
      baselineVersion: stamp,
    };
    const context = {
      allowedSectionIds: section.scope && matches.length <= 1 ? [section.id] : [],
      allowedClaimIds: section.claimIds,
      citationVersions: Object.fromEntries([...evidence, ...background].map((row) => [row.citationKey, row.sourceVersion])),
      currentMaterialVersion: stamp,
      minWords: section.minWords,
    };
    const { ready, blocked } = planDrafting([{ candidate, context }], state.mode);
    const missing = section.citationKeys.filter((key) => !material.has(key));
    const missingComparisonSources = /条件.{0,8}并列|并列.{0,8}条件|条件.{0,5}不可比/.test(section.scope)
      ? evidence.map((row) => row.citationKey).filter((key) => !candidate.citationKeys.includes(key)) : [];
    const reasons = [
      ...blocked.flatMap((row) => row.reasons),
      ...(!section.scope ? ["大纲章节身份未能唯一对应。"] : []),
      ...(candidate.citationKeys.length && !section.citationKeys.length && /拟引用.*@|@.*拟引用/.test(section.scope)
        ? ["大纲这一节没有标出哪些文献可写。请写成「- 拟引用（可写）：[@键]」。"] : []),
      ...(matches.length > 1 ? ["稿件重复使用了这一节的编号或标题。"] : []),
      ...(section.citationKeys.length && !candidate.citationKeys.length ? ["候选未引用这节获准的一手证据。"] : []),
      ...(missing.length ? ["缺口仍有未核实的拟引用：" + missing.join("、")] : []),
      ...(missingComparisonSources.length ? ["并列条件缺少大纲绑定的来源：" + missingComparisonSources.join("、")] : []),
    ];
    const sourcesReady = Boolean(section.scope) && missing.length === 0;
    return {
      id: section.id, title: section.title, central: section.central, fingerprint: stamp, feedback, stale, evidence, background, sources, reasons,
      text: candidate.text, scope: section.scope, sourcesReady, ready: ready.length > 0 && !reasons.length,
      approved: Boolean(feedback && draftCalibration(feedback).claimsApproved),
    };
  }));
  const extra = prepared.candidates.filter((candidate) => !candidate.sectionId).map(({ title }) => title);
  const ids = new Set(prepared.sections.map((section) => section.id));
  if (prepared.sections.length !== ids.size) blockers.push("章节清单有重复编号，须先更正大纲。");
  if (extra.length) blockers.push("超出已批准章节范围：" + extra.join("、"));
  const sources = uniqueSources(
    [manuscript, outline, plan, bib, included, ...indexes].filter((source): source is SourceFile => source !== null)
      .map(sourceStamp).concat(rows.flatMap((row) => row.sources)),
  );
  const trialRows = rows.filter((row) => row.sourcesReady && row.evidence.length > 0);
  const trial = trialRows.find((row) => row.ready && row.central) ?? trialRows.find((row) => row.ready)
    ?? trialRows.find((row) => row.central) ?? trialRows[0];
  return { mode: state.mode, rows, blockers, sources, trial };
}

export type WritingDraftGate = Awaited<ReturnType<typeof loadWritingDraftGate>>;

export async function saveWritingDraftGate(id: string, action: WritingGateAction) {
  return invoke<WritingGateState>("writing_draft_gate_save", { id, action });
}

export async function sealWritingDraftGate(scope: WritingGateScope) {
  const snapshot = await loadWritingDraftGate(scope);
  const blockers = snapshot.rows.filter((row) => !row.ready || !row.approved).map((row) => row.title);
  if (snapshot.blockers.length || blockers.length) {
    throw new Error(["试写与统稿尚未通过。", ...snapshot.blockers, ...(blockers.length ? ["待核验或确认论断：" + blockers.join("、") + "。到审阅页（右栏点「宽屏审阅」）打开「试写校准与统稿」，逐节核对后再保存。"] : [])].join(" "));
  }
  await saveWritingDraftGate(scope.id, {
    kind: "seal", sections: snapshot.rows.map(({ id, fingerprint }) => ({ sectionId: id, fingerprint })), sources: snapshot.sources,
  });
}
