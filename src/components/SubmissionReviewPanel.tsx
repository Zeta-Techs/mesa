import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { chatEligibleModelsForProfile } from "../chat-model-eligibility";
import { joinRepoPath } from "../path-utils";
import { REVIEWER_INSPECT_AGENTS } from "../reviewer";
import { useAppStore } from "../store";
import { confirmDialog } from "./ConfirmDialog";
import { compactFieldClass, InlineNotice, primaryActionClass, quietActionClass } from "./PageFrame";
import Select from "./Select";

type Seat = "argument" | "evidence";
type Action = "accept" | "modify" | "requestEvidence" | "retain" | "defer";

interface Finding {
  findingId: string;
  location: string | null;
  note: string;
  priority: string | null;
}

interface Report {
  reportId: string;
  seat: Seat;
  model: string;
  modelFamily?: string;
  state: "completed" | "pending_verify" | "failed" | "incomplete";
  readonlyVerified: boolean;
  createdAt?: string;
  summary: string;
  findings: Finding[];
}

interface Decision {
  findingId: string;
  action: Action;
  note: string;
}

interface SubmissionStatus {
  revision: string;
  manuscriptPath: string;
  reports: Report[];
  decisions: Decision[];
  blockers: string[];
  status: "ready" | "independent" | "self_check" | "partial" | "missing";
  affectedLocations: string[];
  changedLocations: string[];
  retainedSections: string[];
  retainedReports: Report[];
  retainedDecisions: Decision[];
}

const SEATS: { id: Seat; label: string; description: string }[] = [
  { id: "argument", label: "论证席", description: "核心问题、最强反例与创新范围" },
  { id: "evidence", label: "证据席", description: "原句、数值、条件、图源与引用" },
];

const ACTIONS: { id: Action; label: string }[] = [
  { id: "accept", label: "采纳" },
  { id: "modify", label: "接受并待改写" },
  { id: "requestEvidence", label: "要求补证" },
  { id: "retain", label: "保留原文并说明理由" },
  { id: "defer", label: "暂缓" },
];

const STATUS: Record<SubmissionStatus["status"], string> = {
  ready: "可投稿 · 待作者最终通读",
  independent: "当前版本有两席独立意见 · 待处理阻塞项",
  self_check: "同模型复核 · 自查",
  partial: "部分意见 · 待另一席",
  missing: "待同版评审",
};

function describeReviewScope(snapshot: SubmissionStatus): { badge: string; detail: string } {
  const targetedCount = new Set([...snapshot.affectedLocations, ...snapshot.changedLocations]).size;
  if (targetedCount > 0 && snapshot.retainedSections.length > 0) {
    return {
      badge: `增量复审 · ${targetedCount} 处位置`,
      detail: `本版聚焦 ${targetedCount} 处观点变更/材料换版位置，其余 ${snapshot.retainedSections.length} 个未变章节沿用上一版意见`,
    };
  }
  if (targetedCount > 0) {
    return {
      badge: `定向复审 · ${targetedCount} 处位置`,
      detail: `本版重点核查 ${targetedCount} 处变更或受影响位置`,
    };
  }
  return {
    badge: "全稿首轮审阅",
    detail: "按当前稿件全文独立审阅（非仅摘要）",
  };
}

function seatStateBadge(report: Report | undefined): { label: string; toneClass: string } {
  if (!report) {
    return { label: "待启动", toneClass: "border-hairline bg-inset text-l3" };
  }
  if (report.state === "completed") {
    return { label: `已出意见 · ${report.model}`, toneClass: "border-ok/30 bg-ok/10 text-ok-text" };
  }
  if (report.state === "incomplete") {
    return { label: "待补齐位置", toneClass: "border-warn/30 bg-warn/10 text-warn-text" };
  }
  if (report.state === "failed") {
    return { label: "本席失败", toneClass: "border-err/30 bg-err/10 text-err-text" };
  }
  return { label: "请求待核对", toneClass: "border-warn/30 bg-warn/10 text-warn-text" };
}

function seatGuidance(report: Report | undefined): string | null {
  if (!report) return "本席尚未对当前版本出意见，请在下方选择连接与模型启动。";
  if (report.state === "pending_verify") {
    return "直连回执尚未确认；确认未收到后可点「标为未收到」，仅补跑剩余批次。";
  }
  if (report.state === "incomplete") {
    return "本席仍有未覆盖位置，已收到的意见已保留，选择模型后点「仅重试此席」补齐。";
  }
  if (report.state === "failed") {
    return "本席未产出有效结构化结论，可更换连接或模型后点「仅重试此席」。";
  }
  return null;
}

function FindingDecision({ finding, decision, busy, onDecide, onJump }: {
  finding: Finding;
  decision: Decision | undefined;
  busy: boolean;
  onDecide: (action: Action, note: string) => void;
  onJump: (location: string) => void;
}) {
  const [action, setAction] = useState<Action>(decision?.action ?? "defer");
  const [note, setNote] = useState(decision?.note ?? "");
  const needsNote = action === "modify" || action === "retain";
  return <li className="space-y-2 rounded border border-hairline bg-strip p-2">
    <p className="break-words text-l2">{finding.priority && <strong className="mr-1 text-l1">{finding.priority}</strong>}{finding.note}</p>
    {finding.location && <button type="button" className={quietActionClass} aria-label={"回看原文 " + finding.location} onClick={() => onJump(finding.location!)}>{finding.location}</button>}
    <label className="block">作者裁决
      <Select className={compactFieldClass} aria-label="本条意见的作者裁决" disabled={busy} value={action} onChange={(event) => setAction(event.target.value as Action)}>
        {ACTIONS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
      </Select>
    </label>
    <label className="block">{needsNote ? "理由或改写内容" : "补充说明"}
      <textarea className="block w-full rounded border border-field bg-canvas px-2 py-1 text-l2" aria-label="本条裁决说明" rows={2} maxLength={5000} value={note} onChange={(event) => setNote(event.target.value)} />
    </label>
    <button type="button" aria-label="保存本条作者裁决" className={quietActionClass} disabled={busy || (needsNote && !note.trim())} onClick={() => onDecide(action, note)}>保存裁决</button>
    {decision && <span className="pl-2 text-l3">已记录：{ACTIONS.find((item) => item.id === decision.action)?.label}</span>}
  </li>;
}

export default function SubmissionReviewPanel({ projectRoot, worktreePath, workspaceId, stepName, revisionToken, summaryOnly = false, ownerRunning = false }: {
  projectRoot: string;
  worktreePath: string;
  workspaceId: string;
  stepName: string;
  revisionToken: string;
  summaryOnly?: boolean;
  ownerRunning?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<{ key: string; snapshot: SubmissionStatus } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, refreshOnce] = useState(0);
  const [chosen, setChosen] = useState<Partial<Record<Seat, string>>>({});
  const profiles = useAppStore((state) => state.profiles);
  const scopeKey = JSON.stringify([projectRoot, worktreePath, workspaceId, stepName, revisionToken]);
  const mountedScope = useRef(scopeKey);
  const busyRef = useRef(false);
  mountedScope.current = scopeKey;
  const snapshot = loaded?.key === scopeKey ? loaded.snapshot : null;
  const choices = profiles.filter((profile) => !profile.slotMissing && (profile.accountType !== "official" || REVIEWER_INSPECT_AGENTS.has(profile.agent)))
    .flatMap((profile) => chatEligibleModelsForProfile(profile).models.map((model) => ({ profile, model, key: JSON.stringify([profile.id, model]) })));

  useEffect(() => {
    if (!open) return;
    let current = true;
    setError("");
    void invoke<SubmissionStatus>("reviewer_submission_read", { input: { projectRoot, worktreePath, workspaceId, stepName } }).then(
      (result) => { if (current) setLoaded({ key: scopeKey, snapshot: result }); },
      (reason) => { if (current) { setLoaded(null); setError(String(reason)); } },
    );
    return () => { current = false; };
  }, [open, scopeKey, refresh, projectRoot, worktreePath, workspaceId, stepName]);

  async function apply(
    command: "reviewer_submission_run" | "reviewer_submission_decide" | "reviewer_submission_mark_unreceived",
    fields: Record<string, unknown>,
  ) {
    if (!snapshot || busyRef.current || mountedScope.current !== scopeKey) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await invoke<SubmissionStatus>(command, { input: { projectRoot, worktreePath, workspaceId, stepName }, expectedRevision: snapshot.revision, ...fields });
      if (mountedScope.current === scopeKey) setLoaded({ key: scopeKey, snapshot: result });
    } catch (reason) {
      if (mountedScope.current === scopeKey) setError(String(reason));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function markUnreceived(seat: Seat, label: string) {
    if (!snapshot || busyRef.current || ownerRunning) return;
    if (await confirmDialog(`确认未收到「${label}」滞留批次的回执，并允许仅补跑剩余批次？（已收到的前序批次意见将保留）`, { confirmText: "确认未收到", focusCancel: true })) {
      await apply("reviewer_submission_mark_unreceived", { seat });
    }
  }

  async function run(seat: Seat) {
    const choice = choices.find((item) => item.key === chosen[seat]);
    if (!choice || busyRef.current || ownerRunning || !snapshot) return;
    const positions = new Set([...snapshot.affectedLocations, ...snapshot.changedLocations]);
    const maxCalls = Math.max(1, Math.ceil(positions.size / 20));
    if (await confirmDialog(`使用「${choice.profile.name} · ${choice.model}」独立只读审阅当前版本？本席最多调用 ${maxCalls} 次，可能产生费用。`, { confirmText: "确认启动该席", focusCancel: true })) {
      await apply("reviewer_submission_run", { seat, profileId: choice.profile.id, model: choice.model });
    }
  }

  function jump(location: string) {
    const clean = location.replace(/^\[|\]$/g, "").replace(/\\/g, "/");
    const match = clean.match(/^((?:(?:manuscript|notes|papers)\/[^:\r\n]+?\.(?:md|qmd|tex))|outline\.md):(?:L)?([1-9]\d*)(?:[-–—](?:L)?\d+)?$/i);
    if (!match) return;
    const [, rel, line] = match;
    if (rel.includes("..") || rel.startsWith("/")) return;
    useAppStore.getState().openProjectFile({ projectRoot, root: worktreePath, path: joinRepoPath(worktreePath, rel), name: rel, rel, line: Number(line) });
  }

  return <section aria-label={summaryOnly ? "投稿门禁" : "独立评审与作者裁决"} className="rounded border border-hairline bg-strip text-xs text-l2">
    <button type="button" className={quietActionClass} aria-expanded={open} aria-label={summaryOnly ? "投稿门禁" : "独立评审与作者裁决"} onClick={() => setOpen((current) => !current)}>
      {summaryOnly ? "投稿门禁" : "独立评审与作者裁决"}
    </button>
    {open && <div className="space-y-2 border-t border-hairline bg-canvas px-3 py-2">
      {error && <InlineNotice tone="err">{error}</InlineNotice>}
      {!snapshot && !error && <p role="status" className="text-l3">正在核对稿件版本与交付文件…</p>}
      <button type="button" className={quietActionClass} aria-label="重新核对投稿门禁" disabled={busy} onClick={() => { setLoaded(null); refreshOnce((count) => count + 1); }}>重新核对</button>
      {snapshot && (() => {
        const reviewScope = describeReviewScope(snapshot);
        return <>
        <p className="font-medium text-l1">{STATUS[snapshot.status]}</p>
        <p className="break-words text-l3">{snapshot.manuscriptPath} · 版本 {snapshot.revision.slice(0, 12)}</p>
        <div data-submission-scope="1" className="space-y-1.5 rounded border border-hairline bg-inset px-2.5 py-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="rounded border border-field bg-strip px-1.5 py-0.5 text-micro font-medium text-l1">
              {reviewScope.badge}
            </span>
            <span className="text-l3">{reviewScope.detail}</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5" aria-label="各席审阅进度">
            {SEATS.map(({ id, label }) => {
              const report = snapshot.reports.find((item) => item.seat === id);
              const badge = seatStateBadge(report);
              return (
                <span
                  key={id}
                  data-seat-overview={id}
                  className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-micro ${badge.toneClass}`}
                >
                  <span>{label}：{badge.label}</span>
                  {report?.state === "completed" && (
                    <span className="text-l3">
                      · {report.readonlyVerified ? "只读已核验" : "未核验只读"}
                    </span>
                  )}
                </span>
              );
            })}
          </div>
        </div>
        {snapshot.blockers.length > 0 && <ul className="list-disc space-y-1 pl-4 text-warn-text" aria-label="投稿阻塞项">{snapshot.blockers.map((blocker) => <li key={blocker}>{blocker}</li>)}</ul>}
        {snapshot.affectedLocations.length > 0 && <ul className="space-y-1" aria-label="需要复审的观点位置">{snapshot.affectedLocations.map((location) => <li key={location}><button type="button" aria-label={"查看观点变更 " + location} className={quietActionClass} onClick={() => jump(location)}>{location}</button></li>)}</ul>}
        {snapshot.changedLocations.length > 0 && <details className="rounded border border-hairline bg-inset p-2">
          <summary aria-label="材料换版复审位置" className="cursor-pointer text-l1">材料换版复审位置（{snapshot.changedLocations.length}）</summary>
          <ul>{snapshot.changedLocations.map((location) => <li key={location}><button type="button" className={quietActionClass} aria-label={"查看受影响引用 " + location} onClick={() => jump(location)}>{location}</button></li>)}</ul>
        </details>}
        {!summaryOnly && (snapshot.retainedSections.length > 0 || snapshot.retainedReports.length > 0) && <details className="rounded border border-hairline bg-inset p-2">
          <summary aria-label="未变内容的上一版意见" className="cursor-pointer text-l1">未变内容的上一版意见</summary>
          {snapshot.retainedSections.length > 0 && <p className="text-l3">{snapshot.retainedSections.join("、")}</p>}
          {snapshot.retainedReports.map((report) => <ul key={report.reportId} className="mt-2 space-y-1">
            {report.findings.map((finding) => {
              const decision = snapshot.retainedDecisions.find((item) => item.findingId === finding.findingId);
              return <li key={finding.findingId}>{finding.location && <button type="button" className={quietActionClass} aria-label={"回看上一版意见 " + finding.location} onClick={() => jump(finding.location!)}>{finding.location}</button>}
                <p className="break-words text-l2">{finding.note}</p>
                {decision && <p className="text-l3">{ACTIONS.find((item) => item.id === decision.action)?.label}{decision.note && " · " + decision.note}</p>}
              </li>;
            })}
          </ul>)}
        </details>}
        {!summaryOnly && SEATS.map(({ id, label, description }) => {
          const report = snapshot.reports.find((item) => item.seat === id);
          const badge = seatStateBadge(report);
          const guidance = seatGuidance(report);
          const retry = report?.state === "failed" || report?.state === "incomplete";
          const pendingVerify = report?.state === "pending_verify";
          const replace = snapshot.status === "self_check" && report?.state === "completed";
          const launchLabel = replace ? "换不同模型复核" : retry ? "仅重试此席" : "启动" + label;
          const decidedCount = report
            ? report.findings.filter((f) => snapshot.decisions.some((d) => d.findingId === f.findingId)).length
            : 0;
          return <details key={id} className="space-y-2 rounded border border-field bg-inset p-2">
            <summary aria-label={label} className="flex cursor-pointer flex-wrap items-center gap-1.5 font-medium text-l1">
              <span>{label}</span>
              <span className={`rounded border px-1.5 py-0.5 text-micro font-normal ${badge.toneClass}`}>
                {badge.label}
              </span>
            </summary>
            <p className="text-l3">{description}</p>
            <div data-seat-meta={id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded border border-hairline bg-strip px-2 py-1 text-micro text-l3">
              <span>审阅范围：{reviewScope.badge}</span>
              {report && (
                <span className={report.readonlyVerified ? "text-ok-text" : "text-warn-text"}>
                  {report.readonlyVerified ? "工作区只读已核验" : "工作区只读未核验"}
                </span>
              )}
              {report && report.state === "completed" && (
                <span>
                  {report.findings.length > 0
                    ? `${report.findings.length} 条意见 · 已裁决 ${decidedCount}/${report.findings.length}`
                    : "本席无新增阻塞意见"}
                </span>
              )}
            </div>
            {guidance && <p className="text-l3">{guidance}</p>}
            {report ? <>
              {report.summary && <p className="whitespace-pre-wrap break-words text-l2">{report.summary}</p>}
              {pendingVerify && <button type="button" className={quietActionClass} aria-label={"标为未收到 " + label} disabled={busy || ownerRunning} onClick={() => void markUnreceived(id, label)}>标为未收到</button>}
              <ul className="space-y-2">{report.findings.map((finding) => {
                const decision = snapshot.decisions.find((item) => item.findingId === finding.findingId);
                return <FindingDecision key={finding.findingId} finding={finding} decision={decision} busy={busy} onJump={jump}
                  onDecide={(action, note) => void apply("reviewer_submission_decide", { findingId: finding.findingId, action, note })} />;
              })}</ul>
            </> : null}
            {(!report || retry || replace) && <>
              <label className="block">连接与模型
                <Select className={compactFieldClass} aria-label={label + "连接与模型"} value={chosen[id] ?? ""} disabled={busy || ownerRunning} onChange={(event) => setChosen((last) => ({ ...last, [id]: event.target.value }))}>
                  <option value="">请选择</option>
                  {choices.map(({ profile, model, key }) => <option key={key} value={key}>{profile.name + " · " + model}</option>)}
                </Select>
              </label>
              <button type="button" className={primaryActionClass} aria-label={(replace ? "换不同模型复核" : retry ? "重试" : "启动") + label} disabled={!chosen[id] || busy || ownerRunning} onClick={() => void run(id)}>{launchLabel}</button>
              {ownerRunning && <p className="text-l3">等当前写作停止后再开始复核。</p>}
            </>}
          </details>;
        })}
      </>;
      })()}
    </div>}
  </section>;
}
