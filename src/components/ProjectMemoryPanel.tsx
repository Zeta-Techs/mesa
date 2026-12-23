import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { confirmDialog } from "./ConfirmDialog";
import { normalizeWorkMode } from "../work-mode";
import { IS_WINDOWS } from "../hotkeys";
import { pathWithin, samePath } from "../path-utils";
import { isProjectMainKeyFor, projectMainReuseKey } from "../quick-chat";
import { useAppStore } from "../store";
import {
  affectedArtifactsText,
  FIVE_CONTEXT_INFO_KINDS,
  formatOmittedEntriesDetail,
  MEMORY_AI_CHAR_CAP,
  partitionMemoryLifecycle,
  shortMemoryRevision,
  readTurnOnlyProjectRules,
  turnOnlyProjectRuleKey,
  writeTurnOnlyProjectRules,
  type MemoryCandidateDto,
  type MemoryCandidateResolutionResultDto,
  type OutdatedRuleSave,
} from "../project-memory-lifecycle";
import type { KnowledgeForAiDto } from "../types";
import OutdatedRuleSaves from "./OutdatedRuleSaves";
import {
  FoldMark,
  ghostActionClass,
  primaryActionClass,
  secondaryActionClass,
  surfaceFieldClass,
  InlineNotice,
} from "./PageFrame";
import Select from "./Select";

type Entry = {
  meta: {
    id: string;
    createdAt: string;
    goalName: string;
    sourceVersion: string | null;
    state: string;
    replaces: string | null;
    reason: string;
  };
  text: string;
  stalePaths: string[];
};
type Document = {
  revision: string;
  legacyText: string;
  entries: Entry[];
  projectId?: string | null;
  projectRoot?: string;
  candidates?: MemoryCandidateDto[];
  historyBackupsCount?: number;
  affectedArtifacts?: string[];
  affectedArtifactsTruncated?: boolean;
  outdatedSaves?: OutdatedRuleSave[];
  outdatedSavesTruncated?: boolean;
  unrecordedSaves?: number;
};

/** 与后端 research_profile::CATEGORIES 同序（提升时选分类用） */
const RESEARCH_PROFILE_CATEGORIES = ["研究方向", "常用方法", "数据处理习惯", "写作偏好", "导师意见", "放弃的方向", "其他"];

/** 危险向 ghost：平时与普通行内钮同灰，悬停才转红（作废一类带确认的低频动作）。 */
const dangerGhostActionClass =
  "inline-flex h-7 items-center rounded-md px-2 text-xs text-l3 transition-colors hover:bg-hover hover:text-err-text disabled:opacity-50";

/** 项目长期知识：按《Mesa-Next》§04 分层呈现「本次带入 → 已确认 → 待确认 → 需复核 → 历史」，保留手写记忆与历史副本。 */
export default function ProjectMemoryPanel({
  projectPath,
  workMode,
  compact = false,
  defaultOpen = false,
  onChanged,
  onTurnOnlyDecision,
}: {
  projectPath: string;
  workMode?: string | null;
  compact?: boolean;
  defaultOpen?: boolean;
  onChanged?: () => void;
  onTurnOnlyDecision?: (text: string) => void;
}) {
  const isResearch = normalizeWorkMode(workMode) === "research";
  const [doc, setDoc] = useState<Document | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [turnOnlyTabId, setTurnOnlyTabId] = useState("");
  const sessionTabs = useAppStore((state) => state.terminalRunInputs);
  const turnOnlyTabs = (sessionTabs ?? []).filter(
    (session) =>
      !session.shell &&
      (session.sessionId || session.reuseKey) &&
      (samePath(session.cwd, projectPath, IS_WINDOWS) ||
        pathWithin(session.cwd, projectPath, IS_WINDOWS) ||
        isProjectMainKeyFor(session.reuseKey, projectPath, IS_WINDOWS)),
  );
  const turnOnlyTarget = turnOnlyTabs.find((session) => session.tabId === turnOnlyTabId);
  const turnOnlyUsesMainFallback = turnOnlyTabId === "__project_main__";
  const [text, setText] = useState("");
  const [reason, setReason] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [editingCandidateId, setEditingCandidateId] = useState<string | null>(null);
  const [candidateDraftText, setCandidateDraftText] = useState("");
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [open, setOpen] = useState(defaultOpen);
  const [legacyOpen, setLegacyOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [layersOpen, setLayersOpen] = useState(false);
  // 提升到研究档案（2026-11-02）：适用于所有项目的条目复制进用户层档案，分类由人选
  const [promoting, setPromoting] = useState<string | null>(null);
  const [promoteCategory, setPromoteCategory] = useState("常用方法");
  const [promoted, setPromoted] = useState<string | null>(null);
  // 交给 AI 的那一份（2026-11-08，后端 project_memory_for_ai，任务书 / 开对话 / 项目助手同一份）：带了几条、几条太长没带上、看原文
  const [forAi, setForAi] = useState<KnowledgeForAiDto | null>(null);
  const [rawOpen, setRawOpen] = useState(false);

  useEffect(() => {
    if (!doc) return;
    let stale = false;
    invoke<KnowledgeForAiDto>("project_memory_for_ai", { path: projectPath })
      .then((value) => { if (!stale) setForAi(value); })
      .catch(() => { if (!stale) setForAi(null); });
    return () => { stale = true; };
  }, [projectPath, doc]);

  useEffect(() => {
    let stale = false;
    setDoc(null);
    setError(null);
    setNotice(null);
    setEditing(null);
    setEditingCandidateId(null);
    setCandidateDraftText("");
    setText("");
    setReason("");
    invoke<Document>("project_memory_read", { path: projectPath })
      .then((value) => { if (!stale) setDoc(value); })
      .catch((e) => { if (!stale) setError(String(e)); });
    return () => { stale = true; };
  }, [projectPath, reload]);

  async function save(action: "add" | "replace" | "revoke" | "archive_legacy", id: string | null) {
    if (!doc || busy) return;
    const effectiveReason = reason.trim() || (action === "add" ? "人工直接录入" : "");
    if (!effectiveReason) { setError("请写明确认或作废的依据"); return; }
    if (
      (action === "revoke" || action === "archive_legacy") &&
      !await confirmDialog(
        "作废这条项目知识？历史副本仍保留，之后新一轮对话不再自动附带；已发出的历史消息无法撤回，已验收成果也不会被自动改写。",
        { focusCancel: true },
      )
    ) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await invoke<Document>("project_memory_update", {
        path: projectPath,
        expectedRevision: doc.revision,
        id,
        action,
        text,
        reason: effectiveReason,
      });
      setDoc(updated);
      setText("");
      setReason("");
      setEditing(null);
      if (action === "revoke" && (updated.affectedArtifacts?.length ?? 0) > 0) {
        setNotice(
          `已作废并从后续新一轮自动附带中移除；以下已验收成果未自动改写，请按需人工复核：${affectedArtifactsText(updated.affectedArtifacts!, updated.affectedArtifactsTruncated)}`,
        );
      }
      onChanged?.();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function resolveCandidate(
    candidate: MemoryCandidateDto,
    resolution:
      | "confirm_memory"
      | "replace_next_turn"
      | "convert_to_rule"
      | "this_turn_only"
      | "keep_existing"
      | "dismiss",
  ) {
    if (!doc || busy) return;
    if (
      resolution === "this_turn_only" &&
      !onTurnOnlyDecision &&
      !turnOnlyUsesMainFallback &&
      !(turnOnlyTarget && (turnOnlyTarget.sessionId || turnOnlyTarget.reuseKey))
    ) {
      setError("请先选定接收本轮例外的项目对话");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const editedText =
        editingCandidateId === candidate.id ? candidateDraftText.trim() : candidate.text;
      const res = await invoke<MemoryCandidateResolutionResultDto>(
        "project_memory_resolve_candidate",
        {
          input: {
            path: projectPath,
            candidateId: candidate.id,
            resolution,
            expectedRevision: doc.revision,
            editedText,
            reason: `在项目长期知识面板执行：${resolution}`,
          },
        },
      );
      setDoc(res.document as Document);
      if (editingCandidateId === candidate.id) {
        setEditingCandidateId(null);
        setCandidateDraftText("");
      }
      if (resolution === "this_turn_only" && res.turnOnlyText) {
        if (onTurnOnlyDecision) {
          onTurnOnlyDecision(res.turnOnlyText);
          setNotice("已交给当前对话，仅随下一条消息发送。");
        } else if (turnOnlyUsesMainFallback) {
          const key = turnOnlyProjectRuleKey(
            projectPath,
            "*",
            projectMainReuseKey(projectPath, IS_WINDOWS),
            IS_WINDOWS,
          );
          const rules = readTurnOnlyProjectRules(key).filter((rule) => rule.id !== candidate.id);
          writeTurnOnlyProjectRules(key, [...rules, { id: candidate.id, text: res.turnOnlyText }]);
          setNotice("已放入「本项目主对话」的下次发言（仅本轮生效），可从输入框移除。");
        } else if (turnOnlyTarget && (turnOnlyTarget.sessionId || turnOnlyTarget.reuseKey)) {
          const key = turnOnlyProjectRuleKey(
            turnOnlyTarget.cwd,
            turnOnlyTarget.agentId,
            turnOnlyTarget.sessionId || turnOnlyTarget.reuseKey!,
            IS_WINDOWS,
          );
          const rules = readTurnOnlyProjectRules(key).filter((rule) => rule.id !== candidate.id);
          writeTurnOnlyProjectRules(key, [...rules, { id: candidate.id, text: res.turnOnlyText }]);
          setNotice(`已放入「${turnOnlyTarget.title || "所选对话"}」的下一条消息，可从输入框移除。`);
        }
      } else if (resolution === "convert_to_rule") {
        setNotice(`已转为项目规则（.ccode/project.toml），未在项目记忆中重复保存两份。`);
      } else if (resolution === "replace_next_turn") {
        setNotice(
          res.affectedArtifacts.length > 0
            ? `已从下一轮起替换为新决定（运行中已冻结任务不受影响）；建议复核已验收成果：${affectedArtifactsText(res.affectedArtifacts, res.affectedArtifactsTruncated)}`
            : `已从下一轮起替换为新决定；运行中已冻结任务继续使用原快照。`,
        );
      } else if (resolution === "keep_existing") {
        setNotice("已保留原决定，本次冲突提议不再保存。");
      }
      onChanged?.();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function promote(entry: Entry) {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      const profile = await invoke<{ doc: { revision: string } }>("research_profile_read");
      const project = projectPath.split(/[\\/]/).filter(Boolean).pop() ?? projectPath;
      await invoke("research_profile_update", {
        expectedRevision: profile.doc.revision,
        id: null,
        action: "add",
        category: promoteCategory,
        text: entry.text,
        reason: `从项目「${project}」的长期知识提升（原依据：${entry.meta.reason}）`,
      });
      setPromoting(null);
      setPromoted(entry.meta.id);
    } catch (e) {
      setError(String(e));
    } finally { setBusy(false); }
  }

  const activeEntries = doc?.entries.filter((e) => e.meta.state === "active") ?? [];
  const lifecycle = partitionMemoryLifecycle(doc, forAi);
  const omittedDetails = formatOmittedEntriesDetail(doc, forAi);
  const hasHistory = lifecycle.historyEntries.length > 0 || (doc?.historyBackupsCount ?? 0) > 0;
  const summaryParts: string[] = [];
  if (activeEntries.length > 0) summaryParts.push(`${activeEntries.length} 条`);
  if (lifecycle.pendingCandidates.length > 0) {
    summaryParts.push(`${lifecycle.pendingCandidates.length} 条待确认`);
  }
  if (lifecycle.needsReviewStale.length > 0) {
    summaryParts.push(`${lifecycle.needsReviewStale.length} 条需复核`);
  }
  const summary = error
    ? "读取失败"
    : doc == null
      ? "读取中…"
      : summaryParts.length > 0
        ? summaryParts.join(" · ")
        : "还没有";

  return (
    <section aria-label="项目长期知识">
      <button
        type="button"
        className="flex w-full items-center gap-1.5 text-left"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
      >
        <FoldMark open={open} />
        <span className="text-xs font-medium text-l3">项目长期知识</span>
        <span className="min-w-0 flex-1 truncate text-micro text-l4">{summary}</span>
      </button>
      {open && (
        <div className={compact ? "mt-2 space-y-2" : "mt-2 space-y-2 rounded-lg ccode-well p-3"}>
          <div className="flex items-start justify-between gap-2">
            <p className="min-w-0 flex-1 text-xs leading-5 text-l3">
              只保存你确认的结论（当前版本 {shortMemoryRevision(forAi?.revision ?? doc?.revision)}）；修订和作废保留原记录与历史副本。
            </p>
            <button type="button" className={`${ghostActionClass} shrink-0`} disabled={busy} onClick={() => setReload((n) => n + 1)}>重新读取</button>
          </div>

          {notice && <InlineNotice tone="info">{notice}</InlineNotice>}

          <div>
            <button
              type="button"
              className="inline-flex items-center gap-1 text-micro text-l4 hover:text-l2"
              aria-expanded={layersOpen}
              onClick={() => setLayersOpen((v) => !v)}
            >
              <FoldMark open={layersOpen} />
              <span>五类信息如何区分</span>
            </button>
            {layersOpen && (
              <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-md ccode-well p-2 text-micro leading-5">
                {FIVE_CONTEXT_INFO_KINDS.map((item) => (
                  <div key={item.id} className="contents">
                    <dt className="font-medium text-l2">{item.label}</dt>
                    <dd className="text-l3">{item.scope}</dd>
                  </div>
                ))}
              </dl>
            )}
          </div>

          {/* 1. 本次带入摘要 + 6,000 字截取省略明细 */}
          {forAi && (activeEntries.length > 0 || !!doc?.legacyText) && (
            <div className="rounded-md ccode-well p-2 text-xs leading-5">
              <p className="text-l3">
                <span className="font-medium text-l2">本次带入：</span>
                交给 AI {forAi.included} 条（流程每一步、开对话、项目助手拿到的是同一份；「已定 / 不做」排前）
                {forAi.omitted > 0 && <span className="text-warn-text">；{forAi.omitted} 条超出 {MEMORY_AI_CHAR_CAP.toLocaleString("en-US")} 字上限未附带</span>}
                {forAi.stale > 0 && <span className="text-warn-text">；{forAi.stale} 条来源变了，重新确认前不带</span>}
                <button type="button" className="ml-2 text-l3 underline decoration-dotted underline-offset-2 hover:text-l1" onClick={() => setRawOpen((v) => !v)}>
                  <span className="text-xs">{rawOpen ? "收起" : "看 AI 拿到的原文"}</span>
                </button>
              </p>
              {omittedDetails.length > 0 && (
                <p className="mt-1 text-micro text-warn-text">
                  已省略条目：{omittedDetails.join("；")}（可作废过时项或合并精简）
                </p>
              )}
              {rawOpen && (
                <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded-md bg-inset p-2 text-xs leading-5 text-l2">
                  {forAi.lines.length ? forAi.lines.map((l) => `- ${l}`).join("\n") : "（现在没有要交给 AI 的条目）"}
                </pre>
              )}
            </div>
          )}

          {/* 2. 待确认候选与并排冲突处理 */}
          {lifecycle.pendingCandidates.length > 0 && (
            <div className="space-y-2 pt-1" aria-label="待确认提议">
              <p className="text-xs font-medium text-l2">
                待确认（{lifecycle.pendingCandidates.length} 条未经人工确认不会进入下一轮对话）
              </p>
              {lifecycle.pendingCandidates.map((cand) => {
                const isEditingCand = editingCandidateId === cand.id;
                return (
                  <article key={cand.id} className="rounded-lg border border-hairline bg-canvas p-2.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-micro text-l4">
                      <span>
                        分类：{cand.goalName} · 来源：{cand.sourceLabel}
                        {cand.sourceVersion ? `（${cand.sourceVersion}）` : ""}
                      </span>
                      <button
                        type="button"
                        className={ghostActionClass}
                        disabled={busy}
                        onClick={() => {
                          if (isEditingCand) {
                            setEditingCandidateId(null);
                            setCandidateDraftText("");
                          } else {
                            setEditingCandidateId(cand.id);
                            setCandidateDraftText(cand.text);
                          }
                        }}
                      >
                        {isEditingCand ? "收起编辑" : "编辑提议"}
                      </button>
                    </div>
                    {isEditingCand ? (
                      <textarea
                        aria-label="编辑待确认提议"
                        className={`${surfaceFieldClass} mt-1.5 resize-none leading-5`}
                        rows={2}
                        value={candidateDraftText}
                        disabled={busy}
                        onChange={(e) => setCandidateDraftText(e.target.value)}
                      />
                    ) : (
                      <p className="mt-1 whitespace-pre-wrap leading-5 text-l1">{cand.text}</p>
                    )}

                    {cand.conflict && (
                      <div
                        className="mt-2 grid grid-cols-1 gap-2 rounded-md ccode-well p-2 sm:grid-cols-2"
                        aria-label="冲突并排对照"
                      >
                        <div>
                          <p className="text-micro font-medium text-l3">
                            现有决定 · {cand.conflict.existingSource}
                          </p>
                          <p className="mt-0.5 whitespace-pre-wrap text-xs text-l2">
                            {cand.conflict.existingText}
                          </p>
                        </div>
                        <div>
                          <p className="text-micro font-medium text-warn-text">新提议（存在冲突）</p>
                          <p className="mt-0.5 whitespace-pre-wrap text-xs text-l1">
                            {isEditingCand ? candidateDraftText : cand.text}
                          </p>
                        </div>
                      </div>
                    )}

                    {(cand.affectedArtifacts?.length ?? 0) > 0 && (
                      <p className="mt-1.5 text-micro text-l3">
                        影响提示：旧稿或成果 {affectedArtifactsText(cand.affectedArtifacts!, cand.affectedArtifactsTruncated)} 可能需人工复核（确认后不会自动改写原文件）。
                      </p>
                    )}

                    {!onTurnOnlyDecision && <label className="mt-2 flex flex-wrap items-center gap-1.5 text-micro text-l3">
                      <span>本轮例外接收对话</span>
                      <Select value={turnOnlyTabId} onChange={(event) => setTurnOnlyTabId(event.target.value)}
                        className="rounded border border-field bg-raised px-1.5 py-0.5" disabled={busy}>
                        <option value="">选择对话</option>
                        <option value="__project_main__">本项目主对话（下次发言带入）</option>
                        {turnOnlyTabs.map((session) => <option key={session.tabId} value={session.tabId}>{session.title || session.agentId}</option>)}
                      </Select>
                    </label>}
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      {cand.conflict ? (
                        <>
                          <button
                            type="button"
                            className={primaryActionClass}
                            disabled={busy}
                            onClick={() => void resolveCandidate(cand, "replace_next_turn")}
                          >
                            从下轮替换
                          </button>
                          <button
                            type="button"
                            className={secondaryActionClass}
                            disabled={busy}
                            onClick={() => void resolveCandidate(cand, "this_turn_only")}
                          >
                            仅本轮例外
                          </button>
                          <button
                            type="button"
                            className={ghostActionClass}
                            disabled={busy}
                            onClick={() => void resolveCandidate(cand, "keep_existing")}
                          >
                            保留原决定
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            className={primaryActionClass}
                            disabled={busy}
                            onClick={() => void resolveCandidate(cand, "confirm_memory")}
                          >
                            确认记入
                          </button>
                          <button
                            type="button"
                            className={secondaryActionClass}
                            disabled={busy}
                            onClick={() => void resolveCandidate(cand, "convert_to_rule")}
                          >
                            改成项目规则
                          </button>
                          <button
                            type="button"
                            className={ghostActionClass}
                            disabled={busy}
                            onClick={() => void resolveCandidate(cand, "this_turn_only")}
                          >
                            仅这轮
                          </button>
                          <button
                            type="button"
                            className={ghostActionClass}
                            disabled={busy}
                            onClick={() => void resolveCandidate(cand, "dismiss")}
                          >
                            暂不保存
                          </button>
                        </>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {/* 3. 已确认与需复核条目（需复核项显式标注来源变化） */}
          {activeEntries.map((entry) => {
            const isStale = entry.stalePaths.length > 0;
            const isOmitted = Boolean(forAi?.omittedIds.includes(entry.meta.id));
            return (
              <article key={entry.meta.id} className="rounded-lg ccode-well p-2">
                <div className="mb-0.5 flex flex-wrap items-center gap-1.5 text-micro">
                  <span className={isStale ? "font-medium text-warn-text" : "font-medium text-l3"}>
                    {isStale ? "需复核" : isOmitted ? "已确认（本次超上限省略）" : "已确认"}
                  </span>
                  <span className="text-l4">
                    · {entry.meta.goalName} · {entry.meta.createdAt} · 来源版本：{entry.meta.sourceVersion ?? "人工确认"} · 依据：{entry.meta.reason}
                  </span>
                </div>
                <p className="whitespace-pre-wrap text-xs leading-5 text-l2">{entry.text}</p>
                {isOmitted && (
                  <p className="mt-0.5 text-xs leading-5 text-warn-text">超出字数上限，这条现在没交给 AI</p>
                )}
                {isStale && (
                  <p className="mt-0.5 text-xs leading-5 text-warn-text">
                    来源已变化或无法在预算内确认，当前不作为有效结论：{entry.stalePaths.join("、")}
                  </p>
                )}
                <div className="mt-1.5 flex flex-wrap gap-1">
                  <button
                    type="button"
                    className={ghostActionClass}
                    disabled={busy}
                    onClick={() => {
                      setEditing(entry.meta.id);
                      setText(entry.text);
                      setReason("");
                    }}
                  >
                    修订 / 重新确认
                  </button>
                  <button
                    type="button"
                    className={dangerGhostActionClass}
                    disabled={busy}
                    onClick={() => void save("revoke", entry.meta.id)}
                  >
                    作废
                  </button>
                  {isResearch && (
                    promoted === entry.meta.id ? (
                      <span className="inline-flex h-7 items-center px-2 text-xs text-l4">已提升到研究档案</span>
                    ) : (
                      <button
                        type="button"
                        className={ghostActionClass}
                        disabled={busy}
                        title="仅提升跨项目通用的个人习惯；课题专属结论与未发表数据请留在本项目"
                        onClick={() => setPromoting(promoting === entry.meta.id ? null : entry.meta.id)}
                      >
                        提升到研究档案
                      </button>
                    )
                  )}
                </div>
                {isResearch && promoting === entry.meta.id && (
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
                    <span className="text-l3">放进个人偏好分类</span>
                    <Select
                      aria-label="研究档案分类"
                      value={promoteCategory}
                      onChange={(e) => setPromoteCategory(e.target.value)}
                      className="rounded-sm border border-field bg-canvas px-1.5 py-0.5 text-xs text-l2"
                    >
                      {RESEARCH_PROFILE_CATEGORIES.map((c) => (
                        <option key={c}>{c}</option>
                      ))}
                    </Select>
                    <button
                      type="button"
                      className={secondaryActionClass}
                      disabled={busy}
                      onClick={() => void promote(entry)}
                    >
                      确认提升
                    </button>
                    <span className="text-micro text-l4">（请勿将未发表实验结论作为默认跨项目偏好）</span>
                  </div>
                )}
              </article>
            );
          })}

          {!!doc?.legacyText && (
            <div className="pt-1">
              <button
                type="button"
                className="flex min-h-8 w-full items-center gap-1.5 text-left"
                onClick={() => setLegacyOpen((current) => !current)}
                aria-expanded={legacyOpen}
              >
                <FoldMark open={legacyOpen} />
                <span className="flex-1 text-xs font-medium text-l2">旧知识原文（未绑定版本）</span>
              </button>
              {legacyOpen && (
                <div className="mt-1 space-y-2">
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-md ccode-well p-2 text-xs leading-5 text-l2">{doc.legacyText}</pre>
                  <button type="button" className={dangerGhostActionClass} disabled={busy} onClick={() => void save("archive_legacy", null)}>停止带入旧知识（保留历史）</button>
                </div>
              )}
            </div>
          )}

          <OutdatedRuleSaves saves={doc?.outdatedSaves} truncated={doc?.outdatedSavesTruncated} unrecorded={doc?.unrecordedSaves} rulesChanged={hasHistory} />

          {/* 4. 历史与作废条目 */}
          {hasHistory && (
            <div className="pt-1">
              <button
                type="button"
                className="flex min-h-8 w-full items-center gap-1.5 text-left"
                onClick={() => setHistoryOpen((current) => !current)}
                aria-expanded={historyOpen}
              >
                <FoldMark open={historyOpen} />
                <span className="flex-1 text-xs font-medium text-l2">
                  历史与作废条目
                  {(doc?.historyBackupsCount ?? 0) > 0 ? `（含 ${doc!.historyBackupsCount} 份历史快照副本）` : ""}
                </span>
              </button>
              {historyOpen && (
                <div className="mt-1 space-y-1">
                  {lifecycle.historyEntries.map((entry) => (
                    <p key={entry.meta.id} className="text-xs leading-5 text-l3">
                      {entry.meta.state === "revoked" ? "已作废" : "已替代"}：{entry.text}；依据：{entry.meta.reason}
                    </p>
                  ))}
                  <p className="text-micro text-l4">
                    留存说明：原记录与 `.ccode/memory-history/` 历史副本保留可查；作废只停止后续自动附带，已发送至外部会话的消息无法撤回。
                  </p>
                </div>
              )}
            </div>
          )}

          <div className="space-y-2 pt-1">
            <label className="block text-xs text-l3">{editing ? "修订后的结论" : "新增人工确认的结论"}<textarea className={`${surfaceFieldClass} mt-1 resize-none leading-6`} rows={3} value={text} disabled={busy} onChange={(e) => setText(e.target.value)} /></label>
            <label className="block text-xs text-l3">{editing ? "修订 / 作废依据" : "确认依据（选填；作废已有条目时必填）"}<input className={`${surfaceFieldClass} mt-1`} value={reason} placeholder={editing ? "写明修订原因…" : "不填默认记为「人工直接录入」"} disabled={busy} onChange={(e) => setReason(e.target.value)} /></label>
            <div className="flex items-center gap-2">
              <button type="button" className={secondaryActionClass} disabled={busy || !doc || !text.trim() || (Boolean(editing) && !reason.trim())} onClick={() => void save(editing ? "replace" : "add", editing)}>{busy ? "保存中…" : editing ? "确认替代旧结论" : "确认新增"}</button>
              {editing && <button type="button" className={ghostActionClass} disabled={busy} onClick={() => { setEditing(null); setText(""); }}>取消修订</button>}
            </div>
            {error && <InlineNotice tone="err">{error}</InlineNotice>}
          </div>
        </div>
      )}
    </section>
  );
}
