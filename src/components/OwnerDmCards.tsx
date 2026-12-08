import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCheck2,
  FileText,
  Play,
  RotateCcw,
  RotateCw,
  Sparkles,
  Wrench,
} from "lucide-react";
import type { GroupMemberDto } from "../project-group";
import {
  applyPlanToTaskDraft,
  buildDecidedSummary,
  formatHistoricalCost,
  type OwnerDmEntryDto,
} from "../owner-dm";
import {
  parseHandbackSections,
  type OwnerSelfCheckEvalDto,
  type SubscriptionQueryItem,
} from "../owner-inbox";
import {
  decisionAsk,
  formatDecisionAnswer,
  parseDecisionAnswer,
  recommendedAnswers,
  setDecisionAnswer,
  upsertDecisions,
} from "../step-decisions";
import type { MemberLaunchSource, ResolvedTaskBindingLaunch } from "../project-agents";
import { AGENTS, type Profile, type ProjectConfigDto, type ProjectStepDto } from "../types";
import {
  Checkbox,
  compactPrimaryActionClass,
  ghostActionClass,
  inlineActionClass,
  secondaryActionClass,
} from "./PageFrame";

function sourceLabel(src: MemberLaunchSource): string {
  if (src === "task") return "本成员子任务";
  if (src === "member") return "本成员默认";
  return "项目默认";
}

function launchLabel(
  launch: ResolvedTaskBindingLaunch | null,
  profiles: readonly Profile[],
): string {
  if (!launch) return "开始时再选";
  const agent = AGENTS.find((a) => a.id === launch.agentId)?.label ?? launch.agentId;
  const prof = profiles.find((p) => p.id === launch.profileId);
  return `${agent}${prof ? ` · ${prof.name}` : ""}${launch.model ? ` / ${launch.model}` : ""}`;
}

/**
 * 决策卡（含 K6 已定方向总表 + K7「剩下的都按建议」一键落草稿，§20.1 / §23）。
 */
export function OwnerDecisionCard({
  cfg,
  step,
  draftText,
  saving,
  onWriteDraft,
}: {
  cfg: ProjectConfigDto | null;
  step: ProjectStepDto;
  draftText: string;
  saving: boolean;
  onWriteDraft: (nextDraft: string, note: string) => Promise<void | boolean>;
}) {
  const { items: decidedItems, unanswered, answeredMap } = buildDecidedSummary(
    cfg,
    step,
    draftText,
  );
  const [editingQ, setEditingQ] = useState<string | null>(null);
  const [customDraft, setCustomDraft] = useState<Record<string, string>>({});
  // 全部已定且条目较多时默认收起成一行，避免把整个私聊对话区顶出首屏
  const [expanded, setExpanded] = useState(
    () => unanswered.length > 0 || decidedItems.length <= 4,
  );
  const showDecidedList = expanded || unanswered.length > 0 || Boolean(editingQ);

  const stepDecisions = step.decisions ?? [];
  if (stepDecisions.length === 0 && decidedItems.length === 0) return null;

  const recommended = recommendedAnswers(stepDecisions, answeredMap);

  async function pickOption(q: string, answer: string) {
    const formatted = formatDecisionAnswer("approve", answer);
    const next = upsertDecisions(draftText, [{ q, answer: formatted }]);
    await onWriteDraft(next, `已记下：${decisionAsk(q)} → ${answer}`);
    setEditingQ(null);
  }

  async function applyAllRecommended() {
    if (recommended.length === 0) return;
    const next = upsertDecisions(draftText, recommended);
    await onWriteDraft(next, `已按建议补齐剩余 ${recommended.length} 项决定`);
  }

  async function clearAnswer(q: string) {
    const next = setDecisionAnswer(draftText, q, "");
    await onWriteDraft(next, `已清除：${decisionAsk(q)}`);
  }

  return (
    <section
      aria-label="决策与已定方向"
      className="ccode-well rounded-xl px-3.5 py-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Sparkles size={13} strokeWidth={1.8} className="shrink-0 text-cta" aria-hidden="true" />
          <h3 className="truncate font-medium text-l1">
            {unanswered.length > 0
              ? `开工前还有 ${unanswered.length} 件事要拍板`
              : `已定方向总表 · ${decidedItems.length} 项`}
          </h3>
          {step.decisionMode === "hard_pause" && unanswered.length > 0 && (
            <span className="shrink-0 rounded bg-warn-bg px-1.5 py-0.5 text-micro text-warn-text">
              必答
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {unanswered.length === 0 && decidedItems.length > 4 && (
            <button
              type="button"
              aria-expanded={showDecidedList}
              onClick={() => setExpanded((v) => !v)}
              className={`${ghostActionClass} !h-6 gap-0.5 !px-2 !text-micro`}
            >
              {showDecidedList ? (
                <>
                  <ChevronDown size={12} strokeWidth={1.8} aria-hidden="true" />
                  <span>收起</span>
                </>
              ) : (
                <>
                  <ChevronRight size={12} strokeWidth={1.8} aria-hidden="true" />
                  <span>展开查看</span>
                </>
              )}
            </button>
          )}
          {recommended.length > 0 && (
            <button
              type="button"
              disabled={saving}
              onClick={() => void applyAllRecommended()}
              className={`${secondaryActionClass} !h-6 !px-2 !text-micro`}
            >
              剩下的都按建议（{recommended.length}）
            </button>
          )}
        </div>
      </div>

      {/* K6：已定方向紧凑汇总（按已定：… · 改） */}
      {showDecidedList && decidedItems.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5" aria-label="已定方向条目">
          {decidedItems.map((item) => {
            const rawStepQ = item.source === "step" ? item.key.slice("step:".length) : null;
            const displayVal =
              item.source === "project"
                ? item.value
                : parseDecisionAnswer(item.value).note || item.value;
            return (
              <span
                key={item.key}
                className="inline-flex max-w-full items-center gap-1 rounded-md border border-hairline bg-canvas px-2 py-0.5 text-micro text-l2"
              >
                <Check size={11} strokeWidth={2} className="shrink-0 text-ok-text" aria-hidden="true" />
                <span className="shrink-0 whitespace-nowrap text-l3">按已定：</span>
                <span className="min-w-0 truncate font-medium text-l1" title={`${item.label}：${displayVal}`}>
                  {item.label} · {displayVal}
                </span>
                {rawStepQ && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() =>
                      setEditingQ((cur) => (cur === rawStepQ ? null : rawStepQ))
                    }
                    className="ml-0.5 shrink-0 whitespace-nowrap text-l3 underline-offset-2 hover:text-l1 hover:underline"
                  >
                    改
                  </button>
                )}
              </span>
            );
          })}
        </div>
      )}

      {/* 未拍板或点击「改」展开的问题 */}
      {(unanswered.length > 0 || editingQ) && (
        <div className="mt-2.5 space-y-2.5 border-t border-hairline pt-2.5">
          {stepDecisions
            .filter((d) => !answeredMap.has(d.q.trim()) || editingQ === d.q.trim())
            .map((d) => {
              const q = d.q.trim();
              const rawCur = answeredMap.get(q) ?? "";
              const cur = rawCur ? parseDecisionAnswer(rawCur).note || rawCur : "";
              const typed = customDraft[q] ?? "";
              return (
                <div key={q} className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <p className="font-medium text-l1">{decisionAsk(q)}</p>
                    {cur && (
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => void clearAnswer(q)}
                        className="text-micro text-l4 hover:text-l2"
                      >
                        撤回
                      </button>
                    )}
                  </div>
                  {d.options.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {d.options.map((opt, idx) => {
                        const selected = cur === opt;
                        return (
                          <button
                            key={opt}
                            type="button"
                            disabled={saving}
                            onClick={() => void pickOption(q, opt)}
                            className={`rounded-md border px-2 py-1 text-micro transition-colors ${
                              selected
                                ? "border-cta-bd bg-seg-sel font-medium text-l1"
                                : "border-hairline bg-canvas text-l2 hover:bg-hover hover:text-l1"
                            }`}
                          >
                            {opt}
                            {idx === 0 && (
                              <span className="ml-1 text-l4">建议</span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={typed}
                      onChange={(e) =>
                        setCustomDraft((prev) => ({ ...prev, [q]: e.target.value }))
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && typed.trim()) {
                          e.preventDefault();
                          void pickOption(q, typed.trim()).then(() =>
                            setCustomDraft((prev) => ({ ...prev, [q]: "" })),
                          );
                        }
                      }}
                      placeholder="或者直接写你的要求，回车记下…"
                      className="h-7 min-w-0 flex-1 rounded-md border border-field bg-canvas px-2 text-micro text-l1 placeholder:text-l4 focus:border-cta-bd focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={saving || !typed.trim()}
                      onClick={() =>
                        void pickOption(q, typed.trim()).then(() =>
                          setCustomDraft((prev) => ({ ...prev, [q]: "" })),
                        )
                      }
                      className={inlineActionClass}
                    >
                      记下
                    </button>
                  </div>
                </div>
              );
            })}
        </div>
      )}
    </section>
  );
}

/**
 * 开工卡（§20.1 / §17.4）：由 `mesa_helper kickoff-ready` 或用户输入 `/开工` 出卡。
 * 展示连接与来源、历史同类参考费用（不显示假预测百分比）、临时换连接 + 存为默认勾、开工 / 再等等。
 */
export function OwnerKickoffCard({
  entry,
  step,
  profiles,
  effectiveLaunch,
  effectiveSource,
  historicalAvgCostUsd,
  historicalRoundCount,
  fanOutLanes = null,
  starting,
  onStart,
  onDismiss,
}: {
  entry?: OwnerDmEntryDto;
  step: ProjectStepDto;
  /** 按数据能分几路（fan_out_plan 现算；未知为 null）：勾分路前先写调几次 */
  fanOutLanes?: number | null;
  profiles: readonly Profile[];
  effectiveLaunch: ResolvedTaskBindingLaunch | null;
  effectiveSource: MemberLaunchSource;
  historicalAvgCostUsd?: number | null;
  historicalRoundCount: number;
  starting: boolean;
  onStart: (opts: {
    overrideProfileId?: string;
    saveAsDefault?: boolean;
    fanOut?: boolean;
  }) => void;
  onDismiss?: () => void;
}) {
  const [pickedProfileId, setPickedProfileId] = useState<string>("");
  const [saveAsDefault, setSaveAsDefault] = useState(false);
  const [fanOut, setFanOut] = useState(false);

  const status = entry?.cardStatus ?? "pending";
  const note =
    typeof entry?.payload?.note === "string" && entry.payload.note.trim()
      ? entry.payload.note.trim()
      : entry?.text || "";
  const scale =
    typeof entry?.payload?.scale === "number" ? entry.payload.scale : null;
  const costLine = formatHistoricalCost(historicalAvgCostUsd, historicalRoundCount);

  return (
    <section
      aria-label="开工卡"
      className="ccode-well rounded-xl border border-cta-bd/35 px-3.5 py-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Play size={13} strokeWidth={1.8} className="text-cta" aria-hidden="true" />
          <span className="font-medium text-l1">准备开工 · {step.name}</span>
          {scale != null && (
            <span className="rounded bg-inset px-1.5 py-0.5 text-micro text-l3">
              约 {scale} 篇
            </span>
          )}
        </div>
        {status === "accepted" && (
          <span className="text-micro text-ok-text">已开工</span>
        )}
        {status === "dismissed" && (
          <span className="text-micro text-l4">已暂缓</span>
        )}
      </div>

      {note && <p className="mt-1.5 leading-5 text-l2">{note}</p>}

      <div className="mt-2 space-y-1.5 rounded-lg bg-canvas px-2.5 py-2 text-micro text-l3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>
            连接：<strong className="font-medium text-l1">{launchLabel(effectiveLaunch, profiles)}</strong>
            <span className="ml-1.5 text-l4">（{sourceLabel(effectiveSource)}）</span>
          </span>
          {profiles.length > 0 && status === "pending" && (
            <select
              aria-label="临时切换本次开工连接"
              value={pickedProfileId}
              onChange={(e) => setPickedProfileId(e.target.value)}
              className="h-6 max-w-[180px] rounded border border-field bg-canvas px-1.5 text-micro text-l2"
            >
              <option value="">沿用默认连接</option>
              {profiles.map((p) => {
                const ag = AGENTS.find((a) => a.id === p.agent)?.label ?? p.agent;
                return (
                  <option key={p.id} value={p.id}>
                    {ag} · {p.name}
                  </option>
                );
              })}
            </select>
          )}
        </div>
        {pickedProfileId && status === "pending" && (
          <label className="flex items-center gap-1.5 text-micro text-l2">
            <Checkbox
              checked={saveAsDefault}
              onChange={(checked) => setSaveAsDefault(checked)}
            />
            <span>存为这位负责人的默认连接</span>
          </label>
        )}
        {step.fanOut && status === "pending" && (
          <label className="flex items-center gap-1.5 text-micro text-l2">
            <Checkbox
              checked={fanOut}
              onChange={(checked) => setFanOut(checked)}
            />
            <span>
              {fanOutLanes != null && fanOutLanes >= 2
                ? `按数据分 ${fanOutLanes} 路同时跑（约调 ${fanOutLanes + 1} 次：各路一段对话，另开一路收尾）`
                : "按数据分路同时跑（每路一段对话、各自计费，另开一路收尾）"}
            </span>
          </label>
        )}
        {costLine && <p className="text-l4">{costLine}</p>}
      </div>

      {status === "pending" && (
        <div className="mt-2.5 flex items-center gap-2">
          <button
            type="button"
            disabled={starting}
            onClick={() =>
              onStart({
                overrideProfileId: pickedProfileId || undefined,
                saveAsDefault,
                fanOut,
              })
            }
            className={compactPrimaryActionClass}
          >
            {starting ? "准备开工…" : "开工"}
          </button>
          {onDismiss && (
            <button
              type="button"
              disabled={starting}
              onClick={onDismiss}
              className={ghostActionClass}
            >
              再等等
            </button>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * 「交给它做」提议卡（§17.4 / §20.3）：由 `mesa_helper propose-task` 产出，用户点按钮才真派发。
 */
export function OwnerProposeTaskCard({
  entry,
  busy,
  onAccept,
  onDismiss,
}: {
  entry: OwnerDmEntryDto;
  busy: boolean;
  onAccept: (title: string, task: string, doneCriteria: string) => void;
  onDismiss: () => void;
}) {
  const status = entry.cardStatus ?? "pending";
  const title =
    typeof entry.payload?.title === "string" && entry.payload.title.trim()
      ? entry.payload.title.trim()
      : "提议任务";
  const task =
    typeof entry.payload?.task === "string" && entry.payload.task.trim()
      ? entry.payload.task.trim()
      : entry.text;
  const doneCriteria =
    typeof entry.payload?.doneCriteria === "string"
      ? entry.payload.doneCriteria.trim()
      : "";

  return (
    <section
      aria-label="提议任务卡"
      className="ccode-well rounded-xl border border-hairline px-3.5 py-3 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Wrench size={13} strokeWidth={1.8} className="text-l2" aria-hidden="true" />
          <span className="font-medium text-l1">{title}</span>
        </div>
        {status === "accepted" && (
          <span className="text-micro text-ok-text">已交给它做</span>
        )}
        {status === "dismissed" && (
          <span className="text-micro text-l4">已取消</span>
        )}
      </div>
      <p className="mt-1.5 whitespace-pre-wrap leading-5 text-l2">{task}</p>
      {doneCriteria && (
        <p className="mt-1 text-micro text-l3">完成标准：{doneCriteria}</p>
      )}
      {status === "pending" && (
        <div className="mt-2.5 flex items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => onAccept(title, task, doneCriteria)}
            className={compactPrimaryActionClass}
          >
            交给它做
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onDismiss}
            className={ghostActionClass}
          >
            先不用
          </button>
        </div>
      )}
    </section>
  );
}

/**
 * 交差卡：当步骤处于等你审 / 有冲突 / 出错时浮在私聊顶部，一键直达评审或排障。
 */
export function OwnerHandbackCard({
  member,
  lastReplyText,
  selfCheck,
  onRunSelfCheckRetry,
  onOpenReview,
}: {
  member: GroupMemberDto;
  lastReplyText?: string | null;
  selfCheck?: OwnerSelfCheckEvalDto | null;
  onRunSelfCheckRetry?: () => void;
  onOpenReview: () => void;
}) {
  if (
    member.state !== "review" &&
    member.state !== "conflict" &&
    member.state !== "failed"
  ) {
    return null;
  }
  const isErr = member.state === "conflict" || member.state === "failed";
  const checkTotal =
    member.checksPassed + member.checksBlocked + member.checksNeedsHuman;
  const handback = parseHandbackSections(lastReplyText);

  return (
    <section
      aria-label="交差状态卡"
      className={`ccode-well rounded-xl border px-3.5 py-3 text-xs ${
        isErr ? "border-warn-text/40" : "border-ok-text/30"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          {isErr ? (
            <AlertTriangle size={14} strokeWidth={1.8} className="text-warn-text" aria-hidden="true" />
          ) : (
            <CheckCircle2 size={14} strokeWidth={1.8} className="text-ok-text" aria-hidden="true" />
          )}
          <span className="font-medium text-l1">
            {member.state === "conflict"
              ? `${member.shortName} · 保存前有冲突要处理`
              : member.state === "failed"
                ? `${member.shortName} · 这一轮运行出错`
                : `${member.shortName} · 做完了，等你审`}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {selfCheck?.action === "retry" && onRunSelfCheckRetry && (
            <button
              type="button"
              onClick={onRunSelfCheckRetry}
              className={secondaryActionClass}
            >
              <RotateCw size={12} strokeWidth={1.8} className="mr-1" aria-hidden="true" />
              交回自查改（{selfCheck.attempt}/{selfCheck.maxAttempts}）
            </button>
          )}
          {member.workspaceId && (
            <button
              type="button"
              onClick={onOpenReview}
              className={compactPrimaryActionClass}
            >
              {member.state === "conflict" ? "去处理冲突" : "去评审"}
            </button>
          )}
        </div>
      </div>

      {/* §7.6 固定三段交差说明 */}
      {handback.structured && (
        <div className="mt-2.5 space-y-1.5 rounded-lg border border-hairline bg-canvas px-2.5 py-2 text-micro leading-5">
          {handback.did && (
            <div>
              <span className="font-medium text-l1">做了什么：</span>
              <span className="whitespace-pre-wrap text-l2">{handback.did}</span>
            </div>
          )}
          {handback.needsDecision && (
            <div>
              <span className="font-medium text-l1">要你判断的：</span>
              <span className="whitespace-pre-wrap text-l2">{handback.needsDecision}</span>
            </div>
          )}
          {handback.downstreamImpact && (
            <div>
              <span className="font-medium text-l1">对下游的影响：</span>
              <span className="whitespace-pre-wrap text-l3">{handback.downstreamImpact}</span>
            </div>
          )}
        </div>
      )}

      {/* §7.5 交前自查摘要（最多 2 次，崩溃/撞额度/停下不扣次） */}
      {selfCheck && (
        <p
          className={`mt-2 text-micro ${
            selfCheck.action === "handback_with_blockers" || selfCheck.action === "retry"
              ? "text-warn-text"
              : "text-l3"
          }`}
        >
          {selfCheck.summary}
        </p>
      )}

      <div className="mt-1.5 flex flex-wrap items-center gap-2 text-micro text-l3">
        {member.ahead > 0 && <span>工作区新增 {member.ahead} 个保存点</span>}
        {checkTotal > 0 && (
          <span>
            Mesa 核验：通过 {member.checksPassed}
            {member.checksBlocked > 0 ? ` · 拦下 ${member.checksBlocked}` : ""}
            {member.checksNeedsHuman > 0 ? ` · 待判断 ${member.checksNeedsHuman}` : ""}
          </span>
        )}
        {member.failure && (
          <span className="text-warn-text">{member.failure}</span>
        )}
      </div>
    </section>
  );
}

function shortDbTabLabel(database: string): string {
  if (/web of science/i.test(database)) return "WoS";
  return database;
}

/**
 * K5 订阅库检索式清单卡（§23 K5）：
 * 针对 Web of Science / Embase / Scopus 提供单卡分栏切换与一键复制检索式，用户在学校网络粘贴并导出 RIS 后导入，
 * 绝不代爬订阅库。
 */
export function RetrievalQueryCard({
  queries,
  onImportRis,
}: {
  queries: readonly SubscriptionQueryItem[];
  onImportRis?: () => void;
}) {
  const [copiedDb, setCopiedDb] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  if (queries.length === 0) return null;

  const safeIndex = activeIndex < queries.length ? activeIndex : 0;
  const active = queries[safeIndex];
  const copied = copiedDb === active.database;

  async function copyQuery(item: SubscriptionQueryItem) {
    try {
      await navigator.clipboard.writeText(item.query);
      setCopiedDb(item.database);
      setTimeout(() => setCopiedDb((cur) => (cur === item.database ? null : cur)), 1800);
    } catch {
      /* 剪贴板不可用时静默 */
    }
  }

  return (
    <section aria-label="订阅库检索式清单" className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 px-0.5">
        <h3 className="text-micro font-medium text-l3">订阅库检索式</h3>
        {onImportRis && (
          <button
            type="button"
            onClick={onImportRis}
            className="text-micro font-medium text-l2 transition-colors hover:text-l1 hover:underline"
          >
            导入 RIS
          </button>
        )}
      </div>
      <div className="space-y-2 rounded-xl border border-hairline/80 bg-inset/25 p-2.5">
        {queries.length > 1 && (
          <div
            role="tablist"
            aria-label="选择订阅数据库"
            className="ccode-seg-boxed is-sm is-fill flex w-full items-center"
          >
            {queries.map((q, idx) => {
              const selected = idx === safeIndex;
              return (
                <button
                  key={q.database}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => setActiveIndex(idx)}
                  title={q.database}
                  className="ccode-seg-boxed-item min-w-0 flex-1 justify-center truncate text-micro"
                >
                  {shortDbTabLabel(q.database)}
                </button>
              );
            })}
          </div>
        )}
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-xs font-medium text-l1">{active.database}</span>
            <span className="shrink-0 rounded bg-inset px-1.5 py-px text-micro text-l4">
              {active.source === "project" ? "本步已写" : "起手模板"}
            </span>
          </div>
          <button
            type="button"
            onClick={() => void copyQuery(active)}
            className={`${inlineActionClass} !h-6 shrink-0 !px-2 !text-micro`}
          >
            {copied ? (
              <>
                <Check size={11} strokeWidth={2} className="mr-1 text-ok-text" aria-hidden="true" />
                已复制
              </>
            ) : (
              <>
                <Copy size={11} strokeWidth={1.8} className="mr-1" aria-hidden="true" />
                复制
              </>
            )}
          </button>
        </div>
        <pre className="select-all overflow-x-auto whitespace-pre-wrap break-all rounded-lg border border-hairline/60 bg-canvas/80 px-2.5 py-2 font-mono text-micro leading-5 text-l1">
          {active.query}
        </pre>
        <p className="text-micro leading-4 text-l4">{active.exportHint}</p>
      </div>
    </section>
  );
}

/** 任务书摘要卡：在私聊里直接点开右栏预览 TASK.md 或任务书草稿 */
export function OwnerTaskBookCard({
  step,
  draftRelPath,
  hasDraft,
  onPreviewFile,
}: {
  step: ProjectStepDto;
  draftRelPath: string;
  hasDraft: boolean;
  onPreviewFile: (relPath: string) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-lg border border-hairline bg-inset/40 px-3 py-2 text-xs">
      <div className="flex min-w-0 items-center gap-2">
        <FileText size={13} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
        <div className="min-w-0">
          <p className="truncate font-medium text-l1">任务书 · {step.name}</p>
          <p className="truncate text-micro text-l4">
            {hasDraft ? `草稿：${draftRelPath}` : "按步骤简报与已定方向拼装"}
          </p>
        </div>
      </div>
      <button
        type="button"
        onClick={() => onPreviewFile(hasDraft ? draftRelPath : "TASK.md")}
        className={`${inlineActionClass} shrink-0`}
      >
        在右栏看
      </button>
    </div>
  );
}

/** 聊出修改方案后自动合并写入本步任务书草稿（读最新草稿与 revision 避免覆盖并发改动，失败时安全回落为待确认卡） */
export async function autoApplyOwnerDraftPlan(params: {
  projectRoot: string;
  stepName: string;
  fallbackDraft: string;
  decisions: Array<{ q: string; answer: string }>;
  additions: string;
  sectionTitle?: string;
}): Promise<
  | { applied: true; nextDraft: string; previousDraft: string; relPath?: string; revision?: string | null }
  | { applied: false }
> {
  try {
    const fresh = await invoke<{ relPath?: string; text?: string | null; revision?: string | null }>(
      "read_task_draft",
      { projectRoot: params.projectRoot, stepName: params.stepName },
    ).catch(() => null);
    const previousDraft = typeof fresh?.text === "string" ? fresh.text : params.fallbackDraft;
    const nextDraft = applyPlanToTaskDraft(previousDraft, {
      stepName: params.stepName,
      decisions: params.decisions,
      sectionTitle: params.sectionTitle ?? "商定方案",
      additions: params.additions,
    });
    const saved = await invoke<{ relPath?: string; revision?: string | null }>("write_task_draft", {
      projectRoot: params.projectRoot,
      stepName: params.stepName,
      content: nextDraft,
      expectedRevision: fresh?.revision ?? null,
    });
    return {
      applied: true,
      nextDraft,
      previousDraft,
      relPath: saved?.relPath ?? fresh?.relPath,
      revision: saved?.revision ?? null,
    };
  } catch {
    return { applied: false };
  }
}

/** 方案草稿卡：聊完自动落进任务书草稿（展示改动摘要、看草稿与一键撤销）；未自动落稿时保留手动写入确认 */
export function OwnerDraftPlanCard({
  entry,
  busy,
  onApply,
  onDismiss,
  onPreviewDraft,
  onUndo,
}: {
  entry: OwnerDmEntryDto;
  busy: boolean;
  onApply: (decisions: Array<{ q: string; answer: string }>, additions: string) => void;
  onDismiss: () => void;
  onPreviewDraft?: () => void;
  onUndo?: (previousDraft: string) => void;
}) {
  const payload = (entry.payload ?? {}) as {
    autoApplied?: boolean;
    previousDraft?: string;
    decisions?: Array<{ q?: string; answer?: string }>;
    additions?: string;
  };
  const decisions = Array.isArray(payload.decisions)
    ? payload.decisions
        .map((d) => ({ q: String(d?.q ?? "").trim(), answer: String(d?.answer ?? "").trim() }))
        .filter((d) => d.q && d.answer)
    : [];
  const [additions, setAdditions] = useState(
    typeof payload.additions === "string" ? payload.additions : "",
  );
  const [editing, setEditing] = useState(false);
  const [detailOpen, setDetailOpen] = useState(Boolean(payload.autoApplied));
  const hasDetails = decisions.length > 0 || additions.trim().length > 0;
  const canUndo = typeof payload.previousDraft === "string" && Boolean(onUndo);

  if (entry.cardStatus === "accepted") {
    return (
      <section
        aria-label={payload.autoApplied ? "已自动更新任务书草稿" : "已写入本步任务书草稿"}
        className="rounded-xl border border-ok-text/30 bg-inset/40 px-3 py-2 text-micro text-l2"
      >
        <div className="flex flex-wrap items-center gap-2">
          <CheckCircle2 size={13} strokeWidth={1.8} className="shrink-0 text-ok-text" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate font-medium text-l1">
            {payload.autoApplied ? "已自动更新任务书草稿" : "已写入本步任务书草稿"}：{entry.text}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            {hasDetails && (
              <button
                type="button"
                onClick={() => setDetailOpen((v) => !v)}
                className="text-micro text-l3 hover:text-l1 hover:underline"
              >
                {detailOpen ? "收起明细" : "看改了哪"}
              </button>
            )}
            {onPreviewDraft && (
              <button
                type="button"
                onClick={onPreviewDraft}
                className="text-micro text-l3 hover:text-l1 hover:underline"
              >
                看草稿
              </button>
            )}
            {canUndo && (
              <button
                type="button"
                disabled={busy}
                onClick={() => onUndo!(payload.previousDraft!)}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-40"
                title="恢复到本次修改前的任务书草稿"
              >
                <RotateCcw size={11} strokeWidth={1.8} aria-hidden="true" />
                <span>撤销</span>
              </button>
            )}
          </div>
        </div>
        {detailOpen && hasDetails && (
          <div className="mt-2 space-y-1.5 border-t border-hairline/70 pt-2">
            {decisions.length > 0 && (
              <ul className="space-y-1">
                {decisions.map((d) => (
                  <li key={d.q} className="flex flex-wrap gap-1 text-l2">
                    <span className="text-l3">{decisionAsk(d.q)}：</span>
                    <span className="font-medium text-l1">{d.answer}</span>
                  </li>
                ))}
              </ul>
            )}
            {additions.trim() && (
              <p className="whitespace-pre-wrap rounded-lg border border-hairline bg-canvas/60 px-2.5 py-1.5 leading-5 text-l2">
                {additions}
              </p>
            )}
          </div>
        )}
      </section>
    );
  }
  if (entry.cardStatus === "dismissed") {
    return (
      <div className="rounded-lg bg-inset/30 px-3 py-1.5 text-micro text-l4">
        {payload.autoApplied ? "已撤销任务书草稿修改" : "已暂不采用方案草稿"}：{entry.text}
      </div>
    );
  }

  return (
    <section
      aria-label="方案写入任务书确认卡"
      className="ccode-well rounded-xl border border-cta-bd/35 px-3.5 py-3 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <FileCheck2 size={13} strokeWidth={1.8} className="shrink-0 text-cta" aria-hidden="true" />
          <span className="truncate font-medium text-l1">建议写入任务书草稿</span>
        </div>
        {additions.trim() && (
          <button
            type="button"
            onClick={() => setEditing((v) => !v)}
            className="shrink-0 text-micro text-l3 hover:text-l1 hover:underline"
          >
            {editing ? "收起编辑" : "微调内容"}
          </button>
        )}
      </div>
      <p className="mt-1 text-micro leading-5 text-l2">{entry.text}</p>
      {decisions.length > 0 && (
        <ul className="mt-2 space-y-1 rounded-lg border border-hairline bg-canvas/70 px-2.5 py-2 text-micro">
          {decisions.map((d) => (
            <li key={d.q} className="flex flex-wrap gap-1 text-l2">
              <span className="text-l3">{decisionAsk(d.q)}：</span>
              <span className="font-medium text-l1">{d.answer}</span>
            </li>
          ))}
        </ul>
      )}
      {editing ? (
        <textarea
          aria-label="编辑要写入任务书草稿的方案要点"
          value={additions}
          onChange={(e) => setAdditions(e.target.value)}
          rows={4}
          className="mt-2 w-full resize-y rounded-lg border border-field bg-canvas px-2.5 py-1.5 font-mono text-micro leading-5 text-l1 outline-none focus:border-cta"
        />
      ) : additions.trim() ? (
        <p className="mt-2 whitespace-pre-wrap rounded-lg border border-hairline bg-canvas/60 px-2.5 py-2 text-micro leading-5 text-l2">
          {additions}
        </p>
      ) : null}
      <div className="mt-2.5 flex items-center justify-end gap-1.5">
        <button
          type="button"
          disabled={busy}
          onClick={onDismiss}
          className={`${ghostActionClass} !h-7 !px-2 !text-micro`}
        >
          暂不
        </button>
        <button
          type="button"
          disabled={busy || (decisions.length === 0 && !additions.trim())}
          onClick={() => onApply(decisions, additions)}
          className={`${compactPrimaryActionClass} gap-1`}
        >
          <FileCheck2 size={12} strokeWidth={1.8} aria-hidden="true" />
          <span>{busy ? "写入中…" : "写入任务书草稿"}</span>
        </button>
      </div>
    </section>
  );
}
