/**
 * 右栏签字台子组件（从 `RightPaneResearchSignoff` 外抽）：
 * - `SignoffCandidateReceiptView`：权威核验收据、四段哨兵科学差异与侧聊带回意见列表；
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
import type {
  CandidateReceiptDto,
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
  const sciDiffs = receipt?.sciDiffs ?? [];
  return (
    <>
      {receipt && (
        <div className="space-y-2">
          <div className="flex items-center justify-between rounded-md border border-hairline px-2.5 py-1.5">
            <span className="inline-flex items-center gap-1.5 font-medium">
              {receipt.verdict === "all_passed" ? (
                <ShieldCheck size={14} className="text-ok-text" />
              ) : (
                <AlertTriangle size={14} className="text-warn-text" />
              )}
              {receipt.verdict === "all_passed"
                ? "Mesa 独立核验通过"
                : receipt.verdict === "incomplete_coverage"
                  ? "存在未覆盖大文件（未全量通过）"
                  : receipt.verdict === "blocked"
                    ? "核验发现拦下项"
                    : "存在待你判断项"}
            </span>
            <span className="text-micro text-l4">
              {receipt.trustLevel === "mesa_verified" ? "权威收据 · Mesa 核对" : "AI 自查"}
            </span>
          </div>

          <p className="text-micro text-l3">
            发送前快照：{receipt.attribution.snapshotBeforeSend ? "已取得" : "缺失或不适用于当前候选"} ·
            发送前脏改动：
            {receipt.attribution.dirtyBeforeTurn == null
              ? "未知"
              : receipt.attribution.dirtyBeforeTurn
                ? "有"
                : "无"}{" "}
            · 运行期间外部改动：
            {receipt.attribution.externalEditDuringTurn == null
              ? "无独立监测证据"
              : receipt.attribution.externalEditDuringTurn
                ? "已检测到"
                : "未检测到"}
          </p>
          {[...receipt.attribution.needsReview, ...receipt.attribution.humanOnlyGray].map((file) => (
            <p key={file.path} className="break-words text-micro text-l3">
              {file.path} · {file.reason}
            </p>
          ))}

          {!receipt.coverageComplete && receipt.uncoveredPaths.length > 0 && (
            <div className="rounded-md border border-warn-text/30 bg-warn/30 px-2.5 py-1.5 text-micro text-warn-text">
              以下 {receipt.uncoveredPaths.length} 个文件超出扫描上限未覆盖（R04）：
              {receipt.uncoveredPaths.slice(0, 5).map((u) => u.path).join("、")}
            </div>
          )}

          {receipt.items.length > 0 && (
            <ul className="space-y-1">
              {receipt.items.map((item) => (
                <li
                  key={item.id}
                  className="flex items-start gap-2 rounded border border-hairline px-2 py-1.5"
                >
                  {item.status !== "passed" && (
                    <input
                      type="checkbox"
                      checked={selectedCheckIds.has(item.id)}
                      onChange={() => onToggleCheck(item.id)}
                      className="mt-0.5"
                      aria-label={`勾选返工：${item.title}`}
                    />
                  )}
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

          {sciDiffs.length > 0 && (
            <div className="space-y-1 border-t border-hairline pt-2">
              <p className="text-micro font-medium text-l3">科学数值与引用键变动（四段哨兵）</p>
              {sciDiffs.map((d) => (
                <div key={d.path} className="rounded border border-hairline px-2 py-1 text-micro">
                  <p className="font-mono text-l2">{d.path}</p>
                  {d.numbersChanged.map((c, idx) => (
                    <p key={idx} className="text-warn-text">
                      L{c.line} 数值变化：{c.before} → {c.after}
                    </p>
                  ))}
                  {d.numbersAdded.length > 0 && (
                    <p className="text-ok-text">
                      新增数值：{d.numbersAdded.map((n) => n.raw).join("、")}
                    </p>
                  )}
                  {d.numbersRemoved.length > 0 && (
                    <p className="text-err-text">
                      删去数值：{d.numbersRemoved.map((n) => n.raw).join("、")}
                    </p>
                  )}
                  {d.citationsAdded.length > 0 && (
                    <p className="text-ok-text">新增引用：{d.citationsAdded.join(", ")}</p>
                  )}
                  {d.citationsRemoved.length > 0 && (
                    <p className="text-err-text">删去引用：{d.citationsRemoved.join(", ")}</p>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {mergedAsideNotes.length > 0 && (
        <div className="space-y-1 rounded-md border border-hairline bg-inset/40 p-2">
          <p className="text-micro font-medium text-l3">侧边对话带回的意见（将并入批量返工单）</p>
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
  onRetryPartialLedger: () => void;
  onToggleCheck: (id: string) => void;
  onClearAsideCarryNote?: (index: number) => void;
  onRemoveBusCarryNote: (busIndex: number) => void;
  onSendBatchRework: () => void;
  onSignAndAdopt: () => void;
}) {
  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
      <div className="rounded-md border border-hairline bg-inset/60 px-2.5 py-2">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1 font-medium text-l1">
            <Lock size={11} className="text-l3" />
            锁定签字对象：{lock?.stepName ?? "未选择"}
          </span>
          <button
            type="button"
            disabled={!lock || verifying || adopting}
            onClick={onRunVerification}
            className="inline-flex items-center gap-1 rounded border border-field bg-canvas px-2 py-0.5 text-micro text-l1 hover:bg-hover disabled:opacity-50"
          >
            <RefreshCw size={11} className={verifying ? "animate-spin" : ""} />
            {verifying ? "Mesa 独立核验中…" : "独立重跑核验"}
          </button>
        </div>
        <p className="mt-1 font-mono text-micro text-l4">
          候选指纹：{lock?.candidateId ? lock.candidateId.slice(0, 12) : "待核验"} · 目标：
          {lockedStepAdoption === "archived_unadopted"
            ? "归档未采纳候选（只读，未合入项目根）"
            : lock?.dataWsPath
              ? "隔离副本"
              : "项目根"}
          （切换其他对话栏不漂移）
        </p>
        {lockedStepAdoption === "archived_unadopted" && (
          <p className="mt-1 text-micro text-warn-text">
            该步骤副本已归档但尚未正式采纳，仅支持只读查看，不当作已完成且不会向旧副本写入。
          </p>
        )}
      </div>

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
          placeholder="补充返工修改意见（可选）…"
          className="w-full rounded-md border border-field bg-canvas px-2 py-1.5 text-xs text-l1 placeholder:text-l4 focus:outline-none"
        />
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={onSendBatchRework}
            className="inline-flex items-center gap-1 rounded-md border border-field px-2.5 py-1 text-micro text-l2 hover:bg-hover hover:text-l1"
          >
            <Send size={11} />
            生成批量返工单
          </button>
          {lock?.dataWsId && receipt && lockedStepAdoption !== "archived_unadopted" && (
            <button
              type="button"
              disabled={adopting || verifying || !reviewedReady || receipt.verdict === "blocked"}
              onClick={onSignAndAdopt}
              className="inline-flex items-center gap-1 rounded-md bg-cta-pill px-2.5 py-1 text-micro font-medium text-cta-pill-text disabled:opacity-50"
            >
              <CheckCircle2 size={11} />
              {adopting ? "校验采纳中…" : "签字并保存进项目"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
