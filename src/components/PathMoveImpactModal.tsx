import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AlertTriangle, ArrowRight, CheckCircle2, ExternalLink, Info, ShieldAlert, X } from "lucide-react";
import { pickMoveTarget } from "../file-ops";
import { parentDir } from "../path-utils";
import { Modal } from "./Modal";
import {
  moveImpactNeedsConfirmation,
  uniqueSafeRewriteFiles,
  VERSION_MECHANISM_SCOPES,
  WORKSPACE_CANDIDATE_WRITEBACK_NOTE,
  type PathMoveExecutionReceiptDto,
  type PathMoveImpactDto,
} from "../version-scope";

export interface PendingMoveRequest {
  path: string;
  newNameOrDestDir: string;
  opKind: "rename" | "move";
  isDir: boolean;
  impact: PathMoveImpactDto;
}

/**
 * 先预检重命名/移动影响：
 * - 测试桩未实现 `fs_inspect_path_move_impact`（返回 null）时平滑回落既有 `fs_rename_path / fs_move_path`；
 * - 无任何关联引用、无定时计划且无活动写者时直接执行，零弹窗打扰；
 * - 命中引用、计划或忙碌写者时返回 `{ kind: "needs_confirm", pending }` 交弹窗确认。
 */
export async function prepareOrExecutePathMove(opts: {
  path: string;
  newNameOrDestDir: string;
  opKind: "rename" | "move";
  isDir: boolean;
  root: string;
}): Promise<
  | { kind: "completed"; newPath: string; receipt: PathMoveExecutionReceiptDto | null }
  | { kind: "needs_confirm"; pending: PendingMoveRequest }
> {
  const { path, newNameOrDestDir, opKind, isDir, root } = opts;
  const impact = await invoke<PathMoveImpactDto | null>("fs_inspect_path_move_impact", {
    path,
    newNameOrDestDir,
    opKind,
    root,
  });
  if (!impact) {
    const newPath =
      opKind === "rename"
        ? await invoke<string>("fs_rename_path", { path, newName: newNameOrDestDir, root })
        : await invoke<string>("fs_move_path", { path, destDir: newNameOrDestDir, root });
    return { kind: "completed", newPath, receipt: null };
  }
  if (!moveImpactNeedsConfirmation(impact)) {
    const receipt = await invoke<PathMoveExecutionReceiptDto>("fs_apply_move_with_rewrites", {
      path,
      newNameOrDestDir,
      opKind,
      root,
      applyConfigUpdates: false,
      applyMarkdownRelPaths: [],
      allowWhileBusy: false,
    });
    return { kind: "completed", newPath: receipt.newPath, receipt };
  }
  return {
    kind: "needs_confirm",
    pending: { path, newNameOrDestDir, opKind, isDir, impact },
  };
}

export function usePathMoveController(opts: {
  root: string;
  isWindows: boolean;
  onApplied: (ev: {
    opKind: "rename" | "move";
    oldPath: string;
    newPath: string;
    isDir: boolean;
    receipt: PathMoveExecutionReceiptDto | null;
  }) => void;
}) {
  const { root, isWindows, onApplied } = opts;
  const [pendingMove, setPendingMove] = useState<PendingMoveRequest | null>(null);
  const [moveReceipt, setMoveReceipt] = useState<PathMoveExecutionReceiptDto | null>(null);

  useEffect(() => {
    setPendingMove(null);
    setMoveReceipt(null);
  }, [root]);

  async function requestRename(path: string, newName: string, isDir: boolean): Promise<void> {
    const res = await prepareOrExecutePathMove({
      path,
      newNameOrDestDir: newName,
      opKind: "rename",
      isDir,
      root,
    });
    if (res.kind === "completed") {
      setMoveReceipt(res.receipt);
      onApplied({ opKind: "rename", oldPath: path, newPath: res.newPath, isDir, receipt: res.receipt });
    } else {
      setPendingMove(res.pending);
    }
  }

  async function requestPickAndMove(path: string, isDir: boolean): Promise<void> {
    const dest = await pickMoveTarget(parentDir(path) ?? root, root, isWindows);
    if (!dest) return;
    const res = await prepareOrExecutePathMove({
      path,
      newNameOrDestDir: dest,
      opKind: "move",
      isDir,
      root,
    });
    if (res.kind === "completed") {
      setMoveReceipt(res.receipt);
      onApplied({ opKind: "move", oldPath: path, newPath: res.newPath, isDir, receipt: res.receipt });
    } else {
      setPendingMove(res.pending);
    }
  }

  function completeConfirmedMove(receipt: PathMoveExecutionReceiptDto, isDir: boolean) {
    const opKind = pendingMove?.opKind ?? "rename";
    const oldPath = pendingMove?.path ?? receipt.oldPath;
    setMoveReceipt(receipt);
    onApplied({ opKind, oldPath, newPath: receipt.newPath, isDir, receipt });
  }

  return {
    pendingMove,
    setPendingMove,
    moveReceipt,
    setMoveReceipt,
    requestRename,
    requestPickAndMove,
    completeConfirmedMove,
  };
}

export function PathMoveImpactModal({
  pending,
  root,
  onClose,
  onCompleted,
}: {
  pending: PendingMoveRequest | null;
  root: string;
  onClose: () => void;
  onCompleted: (receipt: PathMoveExecutionReceiptDto, isDir: boolean) => void;
}) {
  const [applyConfig, setApplyConfig] = useState(true);
  const [selectedMdFiles, setSelectedMdFiles] = useState<Set<string>>(new Set());
  const [allowWhileBusy, setAllowWhileBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mdFiles = useMemo(
    () => (pending ? uniqueSafeRewriteFiles(pending.impact.safeLinkRewrites) : []),
    [pending],
  );

  useEffect(() => {
    if (!pending) return;
    setApplyConfig(pending.impact.configUpdates.length > 0);
    setSelectedMdFiles(new Set(uniqueSafeRewriteFiles(pending.impact.safeLinkRewrites)));
    setAllowWhileBusy(false);
    setBusy(false);
    setError(null);
  }, [pending]);

  if (!pending) return null;
  const { impact } = pending;

  function toggleMdFile(rel: string) {
    setSelectedMdFiles((prev) => {
      const next = new Set(prev);
      if (next.has(rel)) next.delete(rel);
      else next.add(rel);
      return next;
    });
  }

  async function handleConfirm() {
    if (!pending) return;
    setBusy(true);
    setError(null);
    try {
      const receipt = await invoke<PathMoveExecutionReceiptDto>("fs_apply_move_with_rewrites", {
        path: pending.path,
        newNameOrDestDir: pending.newNameOrDestDir,
        opKind: pending.opKind,
        root,
        applyConfigUpdates: applyConfig,
        applyMarkdownRelPaths: [...selectedMdFiles],
        allowWhileBusy,
      });
      onCompleted(receipt, pending.isDir);
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      size="lg"
      title={pending.opKind === "rename" ? "重命名影响与链接预览" : "移动文件影响与链接预览"}
      onClose={busy ? () => {} : onClose}
    >
      <div className="space-y-3 text-xs">
        <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-field bg-inset/50 px-3 py-2 font-mono text-xs">
          <span className="text-l3">{impact.oldRelPath}</span>
          <ArrowRight size={13} className="shrink-0 text-l4" aria-hidden="true" />
          <span className="font-medium text-l1">{impact.newRelPath}</span>
        </div>

        {impact.activeWriterBusy && (
          <div className="space-y-1.5 rounded-lg border border-warn-text/30 bg-warn/30 px-3 py-2 text-warn-text">
            <div className="flex items-center gap-1.5 font-medium">
              <ShieldAlert size={14} className="shrink-0" aria-hidden="true" />
              <span>检测到正在运行的可写任务或长作业</span>
            </div>
            <p className="text-micro leading-4">
              {impact.busyReason ?? "建议等待写者停止后再改路径，避免任务写回旧路径造成两份文件分叉。"}
            </p>
            <label className="inline-flex cursor-pointer items-center gap-1.5 pt-0.5 text-xs text-l1">
              <input
                type="checkbox"
                checked={allowWhileBusy}
                onChange={(e) => setAllowWhileBusy(e.target.checked)}
              />
              我已确认该文件不在当前运行写入范围内，继续执行
            </label>
          </div>
        )}

        {impact.affectedSchedules.length > 0 && (
          <div className="rounded-lg border border-field bg-inset/40 px-3 py-2 text-xs text-l2">
            <span className="font-medium text-l1">关联的启用定时计划：</span>
            {impact.affectedSchedules.join("、")}（移动后请核对计划监听目录或参数）
          </div>
        )}

        {impact.configUpdates.length > 0 && (
          <div className="rounded-lg border border-field bg-canvas p-2.5">
            <label className="flex cursor-pointer items-center gap-2 font-medium text-l1">
              <input
                type="checkbox"
                checked={applyConfig}
                onChange={(e) => setApplyConfig(e.target.checked)}
              />
              同步更新项目配置（.ccode/project.toml，共 {impact.configUpdates.length} 处）
            </label>
            <ul className="mt-1.5 max-h-28 space-y-1 overflow-y-auto pl-5 text-micro text-l3">
              {impact.configUpdates.map((u, idx) => (
                <li key={`${idx}-${u.location}`} className="font-mono">
                  <span className="font-sans text-l2">{u.location}：</span>
                  {u.oldValue} → <span className="text-l1">{u.newValue}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {impact.safeLinkRewrites.length > 0 && (
          <div className="rounded-lg border border-field bg-canvas p-2.5">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="font-medium text-l1">
                可安全更新的相对链接差异预览（共 {impact.safeLinkRewrites.length} 处 / {mdFiles.length} 个文档）
              </span>
            </div>
            <div className="max-h-44 space-y-2 overflow-y-auto">
              {mdFiles.map((relFile) => {
                const items = impact.safeLinkRewrites.filter((r) => r.referrerRelPath === relFile);
                const checked = selectedMdFiles.has(relFile);
                return (
                  <div key={relFile} className="rounded border border-hairline bg-inset/30 px-2.5 py-1.5">
                    <label className="flex cursor-pointer items-center gap-2 font-mono text-xs font-medium text-l1">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleMdFile(relFile)}
                      />
                      {relFile}
                    </label>
                    <ul className="mt-1 space-y-0.5 pl-5 font-mono text-micro">
                      {items.map((item, idx) => (
                        <li key={`${idx}-${item.line}`}>
                          <span className="text-l4">L{item.line}：</span>
                          <span className="text-err-text line-through">{item.oldLink}</span>
                          <span className="mx-1 text-l4">→</span>
                          <span className="text-ok-text">{item.newLink}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {impact.manualReviewRefs.length > 0 && (
          <div className="rounded-lg border border-field bg-inset/35 p-2.5">
            <div className="mb-1 flex items-center gap-1.5 font-medium text-l1">
              <AlertTriangle size={13} className="shrink-0 text-warn-text" aria-hidden="true" />
              <span>待人工复核的关联位置（{impact.manualReviewRefs.length} 处，不自动改写，完成后可一键定位复核）</span>
            </div>
            <ul className="max-h-36 space-y-1 overflow-y-auto text-micro text-l3">
              {impact.manualReviewRefs.map((ref, idx) => (
                <li key={`${idx}-${ref.referrerRelPath}-${ref.line}`}>
                  <span className="font-mono text-l1">
                    {ref.referrerRelPath}:{ref.line}
                  </span>{" "}
                  — {ref.reason}
                  <div className="truncate pl-2 font-mono text-l4">{ref.snippet}</div>
                </li>
              ))}
            </ul>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="flex items-start justify-between gap-2 rounded-lg border border-err-text/30 bg-err/30 px-3 py-2 text-xs text-err-text"
          >
            <span>{error}</span>
            <button
              type="button"
              onClick={() => setError(null)}
              aria-label="关闭错误提示"
              className="shrink-0 rounded p-0.5 hover:bg-hover"
            >
              <X size={12} />
            </button>
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="h-8 rounded-lg border border-field bg-canvas px-3 text-xs text-l2 transition-colors hover:bg-hover disabled:opacity-45"
          >
            取消
          </button>
          <button
            type="button"
            disabled={busy || (impact.activeWriterBusy && !allowWhileBusy)}
            onClick={() => void handleConfirm()}
            className="h-8 rounded-lg bg-cta px-3.5 text-xs font-medium text-cta-text transition-[filter,opacity] hover:brightness-110 disabled:opacity-45"
          >
            {busy
              ? "更新中…"
              : pending.opKind === "rename"
                ? "确认重命名"
                : "确认移动"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** 重命名或移动已引用材料后的行内关联复核条：点击任一条目即可打开对应文档复核。 */
export function PathMoveFollowupBanner({
  receipt,
  root,
  onLocateFile,
  onDismiss,
}: {
  receipt: PathMoveExecutionReceiptDto | null;
  root: string;
  onLocateFile: (absPath: string, relPath: string, line?: number) => void;
  onDismiss: () => void;
}) {
  if (!receipt) return null;
  const hasUpdates =
    receipt.updatedConfigCount > 0 ||
    receipt.updatedMarkdownFiles.length > 0 ||
    receipt.manualReviewRefs.length > 0;
  if (!hasUpdates) return null;

  return (
    <div
      data-move-followup-banner="1"
      className="mx-2 my-1 shrink-0 rounded-lg border border-field bg-inset/60 px-2.5 py-2 text-xs"
    >
      <div className="flex items-start justify-between gap-1.5">
        <div className="flex items-center gap-1 font-medium text-l1">
          <CheckCircle2 size={13} className="shrink-0 text-ok-text" aria-hidden="true" />
          <span>已改名为 {receipt.newRelPath}</span>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="关闭关联复核提示"
          className="rounded p-0.5 text-l4 hover:bg-hover hover:text-l1"
        >
          <X size={12} strokeWidth={1.8} />
        </button>
      </div>
      <div className="mt-1 space-y-1 text-micro text-l3">
        {receipt.updatedConfigCount > 0 && (
          <div>已同步更新项目配置 {receipt.updatedConfigCount} 处。</div>
        )}
        {receipt.updatedMarkdownFiles.length > 0 && (
          <div className="flex flex-wrap items-center gap-1">
            <span>已更新链接：</span>
            {receipt.updatedMarkdownFiles.map((rel) => {
              const abs = `${root.replace(/[\\/]+$/, "")}/${rel}`;
              return (
                <button
                  key={rel}
                  type="button"
                  onClick={() => onLocateFile(abs, rel)}
                  className="inline-flex items-center gap-0.5 rounded border border-field bg-canvas px-1.5 py-px font-mono text-l1 hover:bg-hover"
                >
                  {rel}
                  <ExternalLink size={10} aria-hidden="true" />
                </button>
              );
            })}
          </div>
        )}
        {receipt.manualReviewRefs.length > 0 && (
          <div className="space-y-0.5 pt-0.5">
            <div className="text-warn-text">待复核关联（点击定位查看）：</div>
            {receipt.manualReviewRefs.slice(0, 6).map((item, idx) => (
              <button
                key={`${idx}-${item.referrerRelPath}-${item.line}`}
                type="button"
                onClick={() =>
                  onLocateFile(item.referrerAbsPath, item.referrerRelPath, item.line)
                }
                className="flex w-full items-center justify-between gap-1 rounded px-1.5 py-0.5 text-left font-mono text-l2 hover:bg-hover hover:text-l1"
              >
                <span className="truncate">
                  {item.referrerRelPath}:{item.line}
                </span>
                <span className="shrink-0 font-sans text-l4">定位复核</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * 文件版本面板内的「四种版本与撤销机制实际覆盖范围 + 工作区候选审阅边界」说明卡
 * （注意：不使用 HTML `<details>` 标签，保持与 `FileVersionsPanel` 工具栏规约一致）。
 */
export function VersionScopeSummaryCard({
  open,
  isWorktreeCandidate = false,
}: {
  open: boolean;
  isWorktreeCandidate?: boolean;
}) {
  if (!open && !isWorktreeCandidate) return null;
  return (
    <div className="space-y-1.5" data-version-scope-summary="1">
      {isWorktreeCandidate && (
        <div className="flex items-start gap-1.5 rounded-md border border-field bg-inset/60 px-2.5 py-1.5 text-micro text-l2">
          <Info size={13} className="mt-0.5 shrink-0 text-l3" aria-hidden="true" />
          <span>{WORKSPACE_CANDIDATE_WRITEBACK_NOTE}</span>
        </div>
      )}
      {open && (
        <div
          role="region"
          aria-label="版本与撤销覆盖范围"
          className="rounded-lg border border-field bg-inset/45 p-2.5 text-micro"
        >
          <div className="mb-1.5 font-medium text-l1">
            四种撤销与历史机制的实际覆盖范围（外部未留存改动不保证有历史）
          </div>
          <div className="grid gap-1.5 sm:grid-cols-2">
            {VERSION_MECHANISM_SCOPES.map((item) => (
              <div key={item.id} className="rounded border border-hairline bg-canvas p-2">
                <div className="font-medium text-l1">{item.title}</div>
                <div className="mt-0.5 text-l2">覆盖：{item.coveredScope}</div>
                <div className="mt-0.5 text-l3">边界：{item.uncoveredLimit}</div>
                <div className="mt-0.5 text-l4">取回：{item.restoreAction}</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
