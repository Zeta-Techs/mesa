/**
 * 右栏签字台子组件（从 `RightPaneResearchSignoff` 外抽）：
 * - `SignoffCandidateReceiptView`：核验结果、数值与引用变动、侧聊带回意见列表；
 * - `SignoffScreeningSummary`：签检索步时先列的纳入文献；
 * - `ToFetchInlineList`：「任务与清单」底部的待获取全文；
 * - `ResearchStepList`：「任务与清单」最上面的研究步骤主线；
 * - `RightPaneSignoffTabBody`：签字页主体；
 * - `SignoffNoProject`：随手聊等不属于项目的对话里的空状态。
 */
import {
  AlertTriangle,
  CheckCircle2,
  Lock,
  RefreshCw,
  Send,
  ShieldCheck,
} from "lucide-react";
import { AdoptionPartialRecoveryBanner, type PartialAdoptionOutcome } from "./AdoptionOutcomeBanners";
import { checkSourceLabel, isTrustedMachineCheck } from "../research-checks";
import {
  stepAdoptionDisplayLabel,
} from "../research-signoff";
import { coveredByStart } from "../start-points";
import type { ProjectStepDto } from "../types";
import type { ChecklistIncludedRow, ChecklistToFetchEntry } from "../research-checklist";
import type {
  CandidateReceiptDto,
  FileSciDiffDto,
  SignoffTargetLock,
  StepAdoptionDisplayState,
} from "../research-signoff";

/** 当前对话不属于任何项目时的空状态：说明要做什么，不留一片空白 */
export function SignoffNoProject() {
  return (
    <div
      data-testid="right-pane-signoff-empty"
      className="flex min-h-0 flex-1 flex-col items-center justify-center bg-canvas px-6 text-center text-xs text-l3"
    >
      <ShieldCheck size={20} strokeWidth={1.6} className="mb-2 text-l4" aria-hidden="true" />
      <p>这段对话不属于任何项目。打开一个科研项目的对话后，可在此核对成果并签字。</p>
    </div>
  );
}

/** 研究步骤主线：按顺序列出每一步走到哪了；点一步，「审阅与签字」就换成它 */
export function ResearchStepList({
  steps,
  selectedName,
  partialStepName,
  settings,
  adoptionOf,
  onPick,
}: {
  steps: readonly ProjectStepDto[];
  selectedName: string | null;
  /** 已采纳但验收记录还没补上的那一步 */
  partialStepName: string | null;
  /** 项目设定行：人选过「从哪步做起」的，前面几步标「手上已有」 */
  settings?: readonly string[];
  adoptionOf: (step: ProjectStepDto) => StepAdoptionDisplayState;
  onPick: (stepName: string) => void;
}) {
  const states = steps.map(adoptionOf);
  const covered = coveredByStart(steps, settings);
  const adopted = states.filter((s) => s === "adopted").length;
  return (
    <section data-testid="research-step-list" aria-label="研究步骤">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-l1">研究步骤</h3>
        {steps.length > 0 && (
          <span title={`共 ${steps.length} 步，已采纳 ${adopted} 步`} className="tabular-nums text-micro text-l3">
            {adopted} / {steps.length} 步
          </span>
        )}
      </div>
      {steps.length === 0 ? (
        <p className="text-micro text-l4">这个项目还没有研究步骤。</p>
      ) : (
        <ol className="space-y-1">
          {steps.map((step, i) => {
            const state = states[i]!;
            const selected = step.name === selectedName;
            return (
              <li key={step.name}>
                <button
                  type="button"
                  aria-pressed={selected}
                  data-step-status={state}
                  title={`${step.name}：点一下选中，再到「审阅与签字」核对它`}
                  onClick={() => onPick(step.name)}
                  className={`flex w-full items-center gap-2 rounded-md border px-2.5 py-1.5 text-left transition-colors ${
                    selected ? "border-cta-bd bg-inset text-l1" : "border-hairline text-l2 hover:bg-hover"
                  }`}
                >
                  <span className="flex w-4 shrink-0 justify-center tabular-nums text-micro text-l3" aria-hidden="true">
                    {state === "adopted" ? <CheckCircle2 size={12} /> : i + 1}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-medium">{step.name}</span>
                  <span className={`shrink-0 text-micro ${state === "active_worktree" ? "text-l1" : "text-l3"}`}>
                    {partialStepName === step.name ? "待补记验收" : state === "not_started" && covered.has(i) ? "手上已有" : stepAdoptionDisplayLabel(state)}
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

/** 检索步签字时先看这个：纳入了哪些文献、有没有全文、还有多少待确认 */
export function SignoffScreeningSummary({
  rows,
  pendingCount,
  onOpenPending,
}: {
  rows: readonly ChecklistIncludedRow[];
  pendingCount: number;
  onOpenPending: () => void;
}) {
  const withFulltext = rows.filter((row) => row.hasFulltext).length;
  return (
    <section data-signoff-screening="1" className="rounded-md border border-hairline">
      <div className="flex items-center justify-between gap-2 px-2.5 py-1.5">
        <p className="tabular-nums text-l1">
          纳入 {rows.length} 篇
          <span className="text-l3"> · 有全文 {withFulltext}</span>
        </p>
        {pendingCount > 0 && (
          <button
            type="button"
            onClick={onOpenPending}
            className="rounded px-1.5 py-0.5 text-micro tabular-nums text-warn-text hover:bg-hover"
          >
            待确认 {pendingCount} 篇
          </button>
        )}
      </div>
      {rows.length > 0 && (
        <ol className="max-h-56 divide-y divide-hairline overflow-y-auto border-t border-hairline">
          {rows.map((row) => (
            <li key={row.key} className="px-2.5 py-1.5">
              <p className="line-clamp-2 text-xs text-l1" title={row.title}>{row.title}</p>
              <p className="truncate text-micro text-l4">
                {[row.meta, row.hasFulltext ? "" : "无全文"].filter(Boolean).join(" · ")}
              </p>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

/** 「任务与清单」里的「开始研究」入口 */
export function GuidanceActions<T extends { id: string; label: string; hint: string }>({
  actions,
  onAction,
}: {
  actions: readonly T[];
  onAction: (id: T["id"]) => void;
}) {
  return (
    <div className="space-y-1.5">
      <p className="text-micro font-medium text-l3">开始研究</p>
      <div className="flex flex-wrap gap-1.5">
        {actions.map((act) => (
          <button
            key={act.id}
            type="button"
            title={act.hint}
            onClick={() => onAction(act.id)}
            className="rounded-md border border-hairline bg-canvas px-2 py-1 text-micro text-l2 transition-colors hover:border-field hover:bg-hover hover:text-l1"
          >
            {act.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** 待获取全文的行内清单（「任务与清单」最下面） */
export function ToFetchInlineList({
  entries,
  busy,
  onRemove,
}: {
  entries: readonly ChecklistToFetchEntry[];
  busy: boolean;
  onRemove: (entry: ChecklistToFetchEntry) => void;
}) {
  return (
    <ul className="space-y-1">
      {entries.slice(0, 30).map((row) => (
        <li
          key={`${row.line}-${row.title}`}
          className="flex items-center justify-between gap-2 rounded border border-hairline px-2 py-1"
        >
          <span
            className={`min-w-0 flex-1 truncate ${
              row.done ? "line-through text-l4" : row.skipped ? "text-l4" : "text-l1"
            }`}
          >
            {row.title}
          </span>
          {row.done ? (
            <span className="shrink-0 text-micro text-done">{row.matchedPdf ? "✓ 已存" : "✓"}</span>
          ) : row.skipped ? (
            <span className="shrink-0 rounded-sm bg-inset px-1.5 py-0.5 text-micro text-l4">仅摘要</span>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => onRemove(row)}
              className="shrink-0 rounded border border-field px-1.5 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1 disabled:opacity-50"
            >
              移出
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

/** 数值与引用的变动：改过、删掉的直接列；只是新写进来的数字收成一行，点开才看 */
function SciDiffList({ diffs }: { diffs: readonly FileSciDiffDto[] }) {
  if (diffs.length === 0) return null;
  return (
    <div className="space-y-1 text-micro">
      <p className="font-medium text-l3">数值与引用的变动</p>
      {diffs.map((d) => {
        const added = d.numbersAdded.length + d.citationsAdded.length;
        return (
          <div key={d.path} className="rounded-md border border-hairline px-2.5 py-1.5">
            <p className="break-all text-l2">{d.path}</p>
            {d.numbersChanged.map((c, idx) => (
              <p key={idx} className="text-warn-text">
                第 {c.line} 行 {c.before} → {c.after}
              </p>
            ))}
            {d.numbersRemoved.length > 0 && (
              <p className="break-words text-err-text">删去数值：{d.numbersRemoved.map((n) => n.raw).join("、")}</p>
            )}
            {d.citationsRemoved.length > 0 && (
              <p className="break-words text-err-text">删去引用：{d.citationsRemoved.join("、")}</p>
            )}
            {added > 0 && (
              <details>
                <summary className="cursor-pointer select-none text-l3 hover:text-l1">
                  新增{d.numbersAdded.length > 0 ? ` ${d.numbersAdded.length} 个数值` : ""}
                  {d.citationsAdded.length > 0 ? ` ${d.citationsAdded.length} 条引用` : ""}
                </summary>
                <p className="mt-0.5 break-words text-l3">
                  {[...d.numbersAdded.map((n) => n.raw), ...d.citationsAdded].join("、")}
                </p>
              </details>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function SignoffCandidateReceiptView({
  receipt,
  selectedCheckIds,
  onToggleCheck,
  mergedAsideNotes,
  asideCarryNotesCount,
  onClearAsideCarryNote,
  onRemoveBusCarryNote,
}: {
  receipt: CandidateReceiptDto | null;
  selectedCheckIds: ReadonlySet<string>;
  onToggleCheck: (id: string) => void;
  mergedAsideNotes: readonly string[];
  asideCarryNotesCount: number;
  onClearAsideCarryNote?: (index: number) => void;
  onRemoveBusCarryNote: (busIndex: number) => void;
}) {
  const open = receipt?.items.filter((item) => item.status !== "passed") ?? [];
  const passed = receipt?.items.filter((item) => item.status === "passed") ?? [];
  const uncovered = receipt && !receipt.coverageComplete ? receipt.uncoveredPaths : [];
  const reviewFiles = receipt
    ? [...receipt.attribution.needsReview, ...receipt.attribution.humanOnlyGray]
    : [];
  return (
    <>
      {receipt && (
        <div className="space-y-2">
          <p
            title={receipt.trustLevel === "mesa_verified" ? "由 Mesa 逐项核对" : "AI 自查结果，请自己再看一眼"}
            className="flex items-center gap-1.5 font-medium text-l1"
          >
            {receipt.verdict === "all_passed" ? (
              <ShieldCheck size={14} className="text-ok-text" aria-hidden="true" />
            ) : (
              <AlertTriangle size={14} className="text-warn-text" aria-hidden="true" />
            )}
            {receipt.verdict === "all_passed"
              ? "Mesa 核验通过"
              : receipt.verdict === "incomplete_coverage"
                ? "有大文件没核对到"
                : receipt.verdict === "blocked"
                  ? "有问题要先改，暂不能签字"
                  : "有几处等你判断"}
          </p>

          {uncovered.length > 0 && (
            <p className="break-words text-micro text-warn-text">
              {uncovered.length} 个文件太大没核对：{uncovered.slice(0, 5).map((u) => u.path).join("、")}
            </p>
          )}

          {open.length > 0 && (
            <ul className="divide-y divide-hairline rounded-md border border-hairline">
              {open.map((item) => (
                <li key={item.id} className="flex items-start gap-2 px-2.5 py-1.5">
                  <input
                    type="checkbox"
                    checked={selectedCheckIds.has(item.id)}
                    onChange={() => onToggleCheck(item.id)}
                    className="mt-0.5"
                    aria-label={`勾选要改的：${item.title}`}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-xs text-l1">{item.title}</p>
                    <p className="text-micro text-l4">
                      {isTrustedMachineCheck(item) ? "Mesa 核对" : checkSourceLabel(item)}
                      {item.target?.file ? ` · ${item.target.file}` : ""}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          )}

          <SciDiffList diffs={receipt.sciDiffs ?? []} />

          {(passed.length > 0 || reviewFiles.length > 0) && (
            <details data-signoff-verify-log="1" className="text-micro text-l3">
              <summary className="cursor-pointer select-none hover:text-l1">
                核验记录{passed.length > 0 ? ` · 通过 ${passed.length} 项` : ""}
              </summary>
              <ul className="mt-1 space-y-0.5 pl-3">
                {passed.map((item) => (
                  <li key={item.id} className="break-words">{item.title}</li>
                ))}
                {reviewFiles.map((file) => (
                  <li key={file.path} title={file.reason} className="break-words">{file.path} · 改动来源不确定</li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}

      {mergedAsideNotes.length > 0 && (
        <div className="space-y-1 rounded-md border border-hairline bg-inset/40 p-2">
          <p title="会一起写进修改意见" className="text-micro font-medium text-l3">侧边对话带回的意见</p>
          {mergedAsideNotes.map((note, idx) => (
            <div key={idx} className="flex items-start justify-between gap-2 text-micro text-l2">
              <span className="min-w-0 flex-1 break-words">{note}</span>
              {(idx < asideCarryNotesCount ? Boolean(onClearAsideCarryNote) : true) && (
                <button
                  type="button"
                  onClick={() => {
                    if (idx < asideCarryNotesCount) onClearAsideCarryNote?.(idx);
                    else onRemoveBusCarryNote(idx - asideCarryNotesCount);
                  }}
                  className="shrink-0 text-l4 hover:text-l1"
                >
                  移除
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

export function RightPaneSignoffTabBody({
  projectRoot,
  lock,
  lockedStepAdoption,
  screening,
  uncommitted,
  verifying,
  adopting,
  reviewedReady,
  loadError,
  verifyError,
  adoptError,
  adoptResultText,
  partialOutcome,
  partialRetryBusy,
  partialRetryError,
  receipt,
  selectedCheckIds,
  mergedAsideNotes,
  asideCarryNotesCount,
  reworkNote,
  onChangeReworkNote,
  onRunVerification,
  onCommitAndVerify,
  onRetryPartialLedger,
  onToggleCheck,
  onClearAsideCarryNote,
  onRemoveBusCarryNote,
  onSendBatchRework,
  onSignAndAdopt,
}: {
  projectRoot: string;
  lock: SignoffTargetLock | null;
  lockedStepAdoption: StepAdoptionDisplayState;
  /** 签的是检索步时给出：纳入了哪些、还有多少待确认 */
  screening: Parameters<typeof SignoffScreeningSummary>[0] | null;
  /** 副本里还有没提交的改动：核验只认提交过的版本 */
  uncommitted: boolean;
  verifying: boolean;
  adopting: boolean;
  reviewedReady: boolean;
  loadError: string | null;
  verifyError: string | null;
  adoptError: string | null;
  adoptResultText: string | null;
  partialOutcome: PartialAdoptionOutcome | null;
  partialRetryBusy: boolean;
  partialRetryError: string | null;
  receipt: CandidateReceiptDto | null;
  selectedCheckIds: ReadonlySet<string>;
  mergedAsideNotes: readonly string[];
  asideCarryNotesCount: number;
  reworkNote: string;
  onChangeReworkNote: (next: string) => void;
  onRunVerification: () => void;
  onCommitAndVerify: () => void;
  onRetryPartialLedger: () => void;
  onToggleCheck: (id: string) => void;
  onClearAsideCarryNote?: (index: number) => void;
  onRemoveBusCarryNote: (busIndex: number) => void;
  onSendBatchRework: () => void;
  onSignAndAdopt: () => void;
}) {
  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
      <div className="flex items-center justify-between gap-2">
        <p
          data-signoff-candidate={lock?.candidateId ?? ""}
          title={[
            lockedStepAdoption === "archived_unadopted"
              ? "这一步归档时没有采纳，只能查看"
              : lock?.dataWsPath
                ? "看的是这一步自己的副本，签字后才进项目"
                : "看的是项目里的文件",
            "切到别的对话，这里也不会换",
            lock?.candidateId ? `核验的版本：${lock.candidateId}` : "",
          ].filter(Boolean).join("\n")}
          className="inline-flex min-w-0 items-center gap-1 font-medium text-l1"
        >
          <Lock size={11} className="shrink-0 text-l3" aria-hidden="true" />
          <span className="truncate">签字对象：{lock?.stepName ?? "未选择"}</span>
          {lockedStepAdoption === "archived_unadopted" && (
            <span className="shrink-0 text-micro font-normal text-warn-text">归档未采纳</span>
          )}
        </p>
        <button
          type="button"
          disabled={!lock || verifying || adopting}
          onClick={onRunVerification}
          className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1 disabled:opacity-50"
        >
          <RefreshCw size={11} className={verifying ? "animate-spin" : ""} aria-hidden="true" />
          {verifying ? "核验中…" : "重新核验"}
        </button>
      </div>

      {screening && <SignoffScreeningSummary {...screening} />}

      {loadError && (
        <div className="rounded-md border border-err-text/30 bg-err/40 px-2.5 py-2 text-micro text-err-text">
          {loadError}
        </div>
      )}

      {verifyError && (
        <div className="rounded-md border border-err-text/30 bg-err/40 px-2.5 py-2 text-micro text-err-text">
          核验失败：{verifyError}
        </div>
      )}

      {adoptError && (
        <div
          data-signoff-adopt-error="1"
          role="alert"
          className="rounded-md border border-err-text/30 bg-err/40 px-2.5 py-2 text-micro text-err-text"
        >
          {adoptError}
        </div>
      )}

      {partialOutcome && (
        <AdoptionPartialRecoveryBanner
          compact
          projectRoot={projectRoot}
          outcome={partialOutcome}
          busy={partialRetryBusy}
          retryError={partialRetryError}
          onRetry={onRetryPartialLedger}
        />
      )}

      {adoptResultText && !partialOutcome && !adoptError && (
        <div
          data-signoff-adopt-success="1"
          role="status"
          className="rounded-md border border-hairline bg-ok/35 px-2.5 py-2 text-micro text-ok-text"
        >
          {adoptResultText}
        </div>
      )}

      {uncommitted && !verifying && (
        <div
          data-signoff-uncommitted="1"
          className="flex items-center justify-between gap-2 rounded-md border border-hairline bg-inset/60 px-2.5 py-1.5"
        >
          <span className="text-micro text-l2">还有改动没提交，做完了再核验</span>
          <button
            type="button"
            disabled={adopting}
            onClick={onCommitAndVerify}
            title="把这一步副本里的改动提交一次，接着核验；不会动项目里的文件"
            className="shrink-0 rounded-md border border-field bg-canvas px-2 py-0.5 text-micro text-l1 hover:bg-hover disabled:opacity-50"
          >
            提交并核验
          </button>
        </div>
      )}

      <SignoffCandidateReceiptView
        receipt={receipt}
        selectedCheckIds={selectedCheckIds}
        onToggleCheck={onToggleCheck}
        mergedAsideNotes={mergedAsideNotes}
        asideCarryNotesCount={asideCarryNotesCount}
        onClearAsideCarryNote={onClearAsideCarryNote}
        onRemoveBusCarryNote={onRemoveBusCarryNote}
      />

      <div className="space-y-2 border-t border-hairline pt-2">
        <textarea
          value={reworkNote}
          onChange={(e) => onChangeReworkNote(e.target.value)}
          rows={2}
          placeholder="还要改什么（可选）…"
          className="w-full rounded-md border border-field bg-canvas px-2 py-1.5 text-xs text-l1 placeholder:text-l4 focus:outline-none"
        />
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={onSendBatchRework}
            className="inline-flex items-center gap-1 rounded-md border border-field px-2.5 py-1 text-micro text-l2 hover:bg-hover hover:text-l1"
          >
            <Send size={11} />
            把修改意见填进对话
          </button>
          {lock?.dataWsId && receipt && lockedStepAdoption !== "archived_unadopted" && (
            <button
              type="button"
              disabled={adopting || verifying || !reviewedReady || receipt.verdict === "blocked"}
              onClick={onSignAndAdopt}
              className="inline-flex items-center gap-1 rounded-md bg-cta-pill px-2.5 py-1 text-micro font-medium text-cta-pill-text disabled:opacity-50"
            >
              <CheckCircle2 size={11} />
              {adopting ? "正在保存…" : "签字并保存进项目"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
