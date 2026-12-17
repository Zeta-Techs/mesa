import { useMemo } from "react";
import { AlertTriangle, Columns2 } from "lucide-react";
import { lineDiff } from "../tool-activity";
import { primaryActionClass, secondaryActionClass } from "./PageFrame";

export interface TaskDraftConflictState {
  diskText: string;
  diskRevision: string | null;
  diskExists: boolean;
  /** 点击「用我的版本覆盖」期间磁盘再次被改写时置 true */
  reconflicted?: boolean;
}

export interface TaskDraftSideBySideRow {
  leftNo: number | null;
  rightNo: number | null;
  leftText: string;
  rightText: string;
  leftKind: "same" | "changed" | "empty";
  rightKind: "same" | "changed" | "empty";
}

export interface TaskDraftSideBySideSummary {
  rows: TaskDraftSideBySideRow[];
  changedLeftLines: number;
  changedRightLines: number;
  coarse: boolean;
}

/** 识别后端 `write_task_draft` 的 revision CAS 冲突拒写错误 */
export function isTaskDraftConflictError(reason: unknown): boolean {
  const msg = reason instanceof Error ? reason.message : String(reason ?? "");
  return /已被.*修改|未覆盖磁盘|版本冲突|expected_revision|revision.*不一致|CONFLICT/i.test(msg);
}

/**
 * 复用 `src/tool-activity.ts` 的 `lineDiff`（LCS 行级比对，零新依赖）生成左右对照行：
 * - 左栏：你的版本（`localText`）；
 * - 右栏：磁盘最新版本（`diskText`）；
 * - 连续的增删块逐行配对，两侧行号各自连续，差异行高亮标出。
 */
export function buildTaskDraftSideBySideDiff(
  localText: string,
  diskText: string,
): TaskDraftSideBySideSummary {
  const normLocal = localText.replace(/\r\n?/g, "\n");
  const normDisk = diskText.replace(/\r\n?/g, "\n");
  let coarse = false;
  const raw = lineDiff(normLocal, normDisk, {
    context: Number.POSITIVE_INFINITY,
    onCoarse: () => {
      coarse = true;
    },
  });

  const rows: TaskDraftSideBySideRow[] = [];
  let leftNo = 1;
  let rightNo = 1;
  let changedLeftLines = 0;
  let changedRightLines = 0;
  let pendingLeft: string[] = [];
  let pendingRight: string[] = [];

  const flushChanged = () => {
    if (pendingLeft.length === 0 && pendingRight.length === 0) return;
    const count = Math.max(pendingLeft.length, pendingRight.length);
    for (let i = 0; i < count; i += 1) {
      const l = pendingLeft[i];
      const r = pendingRight[i];
      if (l !== undefined) changedLeftLines += 1;
      if (r !== undefined) changedRightLines += 1;
      rows.push({
        leftNo: l !== undefined ? leftNo++ : null,
        rightNo: r !== undefined ? rightNo++ : null,
        leftText: l ?? "",
        rightText: r ?? "",
        leftKind: l !== undefined ? "changed" : "empty",
        rightKind: r !== undefined ? "changed" : "empty",
      });
    }
    pendingLeft = [];
    pendingRight = [];
  };

  for (const item of raw) {
    if (item.op === "-") {
      pendingLeft.push(item.text);
    } else if (item.op === "+") {
      pendingRight.push(item.text);
    } else if (item.op === " ") {
      flushChanged();
      rows.push({
        leftNo: leftNo++,
        rightNo: rightNo++,
        leftText: item.text,
        rightText: item.text,
        leftKind: "same",
        rightKind: "same",
      });
    }
  }
  flushChanged();

  return {
    rows,
    changedLeftLines,
    changedRightLines,
    coarse,
  };
}

/** 左右双栏行级差异渲染表（冲突对照与模型提议「原文 / 建议」对照共用） */
export function TaskDraftSideBySideTable({
  leftText,
  rightText,
  leftTitle,
  rightTitle,
  rightMissingLabel,
  maxHeightClass = "max-h-56",
}: {
  leftText: string;
  rightText: string;
  leftTitle: string;
  rightTitle: string;
  rightMissingLabel?: string | null;
  maxHeightClass?: string;
}) {
  const summary = useMemo(
    () => buildTaskDraftSideBySideDiff(leftText, rightText),
    [leftText, rightText],
  );

  return (
    <div className="overflow-hidden rounded border border-hairline bg-canvas">
      <div className="grid grid-cols-2 border-b border-hairline bg-inset/60 text-micro font-medium">
        <div
          data-compare-side="mine"
          className="flex items-center justify-between gap-1 border-r border-hairline px-2 py-1 text-l1"
        >
          <span>{leftTitle}</span>
          <span className="tabular-nums text-l3">差异 {summary.changedLeftLines} 行</span>
        </div>
        <div
          data-compare-side="disk"
          className="flex items-center justify-between gap-1 px-2 py-1 text-l1"
        >
          <span>{rightTitle}</span>
          <span className="tabular-nums text-l3">
            {rightMissingLabel ?? `差异 ${summary.changedRightLines} 行`}
          </span>
        </div>
      </div>

      {summary.coarse && (
        <p className="border-b border-hairline bg-inset/30 px-2 py-1 text-micro text-l3">
          两份文本篇幅改动较大，已按整段差异列出。
        </p>
      )}

      <div className={`${maxHeightClass} overflow-auto font-mono text-micro leading-5`}>
        {summary.rows.length === 0 ? (
          <p className="px-2.5 py-2 text-l3">两份版本内容均为空。</p>
        ) : (
          summary.rows.map((row, idx) => (
            <div
              key={idx}
              data-diff-changed={
                row.leftKind !== "same" || row.rightKind !== "same" ? "1" : undefined
              }
              className="grid grid-cols-2 border-b border-hairline/50 last:border-b-0"
            >
              <div
                className={`flex min-w-0 border-r border-hairline/70 px-1.5 py-0.5 ${
                  row.leftKind === "changed"
                    ? "bg-cta/12 text-l1"
                    : row.leftKind === "empty"
                      ? "bg-inset/40 text-l4"
                      : "text-l2"
                }`}
              >
                <span className="w-6 shrink-0 select-none pr-1 text-right tabular-nums text-l4">
                  {row.leftNo ?? ""}
                </span>
                <span className="w-3 shrink-0 select-none text-center text-l3">
                  {row.leftKind === "changed" ? "−" : " "}
                </span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">
                  {row.leftText}
                </span>
              </div>
              <div
                className={`flex min-w-0 px-1.5 py-0.5 ${
                  row.rightKind === "changed"
                    ? "bg-warn-bg/35 text-l1"
                    : row.rightKind === "empty"
                      ? "bg-inset/40 text-l4"
                      : "text-l2"
                }`}
              >
                <span className="w-6 shrink-0 select-none pr-1 text-right tabular-nums text-l4">
                  {row.rightNo ?? ""}
                </span>
                <span className="w-3 shrink-0 select-none text-center text-l3">
                  {row.rightKind === "changed" ? "+" : " "}
                </span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">
                  {row.rightText}
                </span>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

/**
 * 任务书多窗口并发编辑冲突提示与左右差异对照组件（T08a，验收 A18，`RightPaneTaskDraftSection` 与 `StepFlow` 内联编辑器共用）：
 * - 后端因 revision 不一致拒写时保留用户本地编辑文字，绝不静默做最后写入者覆盖；
 * - 展示「磁盘上的版本已被修改」与「对照」按钮；展开后左栏展示「你的版本」、右栏展示「磁盘最新版本」并按行高亮差异；
 * - 用户只能显式二选一：「用我的版本覆盖」（携带磁盘最新 revision 重新走 CAS，期间若又变再次回到对照）或「放弃我的改动，载入磁盘版」。
 */
export default function TaskDraftConflictCompare({
  localText,
  conflict,
  compareOpen,
  busy = false,
  loadingDisk = false,
  onToggleCompare,
  onOverwriteWithMine,
  onDiscardAndLoadDisk,
}: {
  localText: string;
  conflict: TaskDraftConflictState;
  compareOpen: boolean;
  busy?: boolean;
  loadingDisk?: boolean;
  onToggleCompare: () => void;
  onOverwriteWithMine: () => void;
  onDiscardAndLoadDisk: () => void;
}) {
  return (
    <div
      role="alert"
      data-task-draft-conflict="1"
      className="mt-2 space-y-2 rounded-md border border-warn-border bg-warn-bg/25 p-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-warn-text">
          <AlertTriangle size={13} className="shrink-0" aria-hidden="true" />
          <span className="font-medium">磁盘上的版本已被修改</span>
          <span className="text-micro text-l3">
            {conflict.reconflicted
              ? "（覆盖期间磁盘版本再次变化，已刷新最新磁盘版）"
              : "（你的本地文字已保留，未覆盖磁盘）"}
          </span>
        </div>
        <button
          type="button"
          data-task-draft-compare-toggle="1"
          disabled={busy || loadingDisk}
          onClick={onToggleCompare}
          className="inline-flex shrink-0 items-center gap-1 rounded border border-field bg-canvas px-2 py-1 text-micro font-medium text-l1 hover:bg-hover disabled:opacity-50"
        >
          <Columns2 size={11} aria-hidden="true" />
          {loadingDisk ? "读取磁盘版…" : compareOpen ? "收起对照" : "对照"}
        </button>
      </div>

      {compareOpen && (
        <div data-task-draft-compare-view="1" className="space-y-2">
          <TaskDraftSideBySideTable
            leftText={localText}
            rightText={conflict.diskText}
            leftTitle="你的版本"
            rightTitle="磁盘最新版本"
            rightMissingLabel={conflict.diskExists ? null : "磁盘无文件"}
          />

          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={onDiscardAndLoadDisk}
              className={secondaryActionClass}
            >
              放弃我的改动，载入磁盘版
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={onOverwriteWithMine}
              className={primaryActionClass}
            >
              {busy ? "覆盖保存中…" : "用我的版本覆盖"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
