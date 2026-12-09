import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { CheckCircle2, GitMerge, Sparkles, Trash2, TriangleAlert } from "lucide-react";
import { confirmDialog } from "./ConfirmDialog";
import type { CodingMergeDto } from "../types";
import type { WorktreeMergeTarget } from "../collab-desk-layout";

/**
 * 独立分支工作树的「最后一公里」合回条（挂载在右侧 GitPanel 顶部）：
 * 100% 复用 `coding_merge_into_base` / `coding_remove_worktree` / `git_abort_merge`，
 * 打通「合回主分支 → 顺手清理临时工作树与分支」以及「冲突一键让 AI 解 / 撤销合并」闭环。
 */
export default function GitWorktreeMergeBar({
  target,
  onInsertToChat,
  onChanged,
  onRemoved,
}: {
  target: WorktreeMergeTarget;
  onInsertToChat?: (text: string) => void;
  onChanged?: () => void;
  /** 临时工作树删除成功后触发，方便工作台把停在已删目录的栏位收起或切回主仓 */
  onRemoved?: (worktreePath: string, repoPath: string) => void;
}) {
  const [busy, setBusy] = useState<"merge" | "remove" | "abort" | null>(null);
  const [mergedNotice, setMergedNotice] = useState<string | null>(null);
  const [conflictCwd, setConflictCwd] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handleMerge() {
    if (
      !(await confirmDialog(
        `把独立分支「${target.branch}」合回 ${target.baseBranch}？（先走 Mesa 保护路径与锁校验并写入验收账本）`,
        { confirmText: `合回 ${target.baseBranch}` },
      ))
    ) {
      return;
    }
    setBusy("merge");
    setError(null);
    setConflictCwd(null);
    try {
      const r = await invoke<CodingMergeDto>("coding_merge_into_base", {
        repoPath: target.repoPath,
        branch: target.branch,
        expectReviewedSha: target.head,
      });
      if (r.code === "base_not_checked_out") {
        setError(r.message || `主仓当前未检出 ${target.baseBranch} 分支，请先切回后再合并`);
        return;
      }
      if (r.conflict) {
        setConflictCwd(r.cwd || target.repoPath);
        setError(r.message || "合并存在冲突，请让 AI 协助解冲突或先撤销合并");
        onChanged?.();
        return;
      }
      if (r.merged) {
        setMergedNotice(
          r.ledgerWritten === false
            ? `已合入 ${target.baseBranch}（验收账本写入失败，请稍后复核）`
            : `已合入 ${target.baseBranch}`,
        );
        onChanged?.();
      } else {
        setError(r.message || "未能完成合并，请先确认该分支改动已提交");
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  }

  async function handleRemoveWorktree() {
    const firstMsg = target.dirty
      ? `删除临时工作树并同时删除分支「${target.branch}」？（当前检测到未提交改动，点击后将先实时复核；如有改动会再次确认是否放弃）`
      : `删除临时工作树并同时删除分支「${target.branch}」？`;
    if (!(await confirmDialog(firstMsg, { confirmText: "删除工作树与分支", danger: true }))) {
      return;
    }
    setBusy("remove");
    setError(null);
    try {
      // 始终先以 force: false 让后端实时校验工作树脏态与未合入提交，避免依赖可能过时的前端快照悄悄丢改动
      try {
        await invoke("coding_remove_worktree", {
          repoPath: target.repoPath,
          worktreePath: target.worktreePath,
          deleteBranch: true,
          force: false,
        });
      } catch (firstErr) {
        const msg = String(firstErr);
        const needsForce = /未提交改动|未合入|modified or untracked|unmerged/i.test(msg);
        if (!needsForce) throw firstErr;
        const confirmedForce = await confirmDialog(
          `临时工作树「${target.branch}」存在未提交改动或尚未合入的提交：强制删除将永久丢弃这些本地修改且无法恢复，确认强制删除吗？`,
          { confirmText: "放弃改动并强制删除", danger: true },
        );
        if (!confirmedForce) return;
        await invoke("coding_remove_worktree", {
          repoPath: target.repoPath,
          worktreePath: target.worktreePath,
          deleteBranch: true,
          force: true,
        });
      }
      setMergedNotice(null);
      onRemoved?.(target.worktreePath, target.repoPath);
      onChanged?.();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  }

  async function handleAbortConflict() {
    const cwd = conflictCwd || target.repoPath;
    setBusy("abort");
    setError(null);
    try {
      await invoke("git_abort_merge", { cwd });
      setConflictCwd(null);
      onChanged?.();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  }

  function handleAskAiResolve() {
    onInsertToChat?.(
      `合并分支「${target.branch}」到「${target.baseBranch}」时发生冲突（目录：${conflictCwd || target.repoPath}）。请先运行 git status 查看全部冲突文件，结合双方改动逻辑妥善解决冲突并跑对应测试，解决完告诉我结果。`,
    );
  }

  return (
    <div
      data-git-worktree-bar="1"
      className="mx-2.5 mt-2 shrink-0 space-y-1.5 rounded-lg border border-hairline bg-strip/80 px-2.5 py-2 text-xs"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <GitMerge size={12.5} strokeWidth={1.9} aria-hidden="true" className="shrink-0 text-cta" />
        <span className="min-w-0 flex-1 truncate text-l2">
          独立分支 <span className="font-mono text-l1">{target.branch}</span> →{" "}
          <span className="font-mono text-l1">{target.baseBranch}</span>
        </span>
        {!mergedNotice && !conflictCwd && (
          <button
            type="button"
            data-git-merge-base="1"
            disabled={busy !== null}
            onClick={() => void handleMerge()}
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-cta-bd bg-cta px-2 text-micro font-medium text-cta-text hover:brightness-105 disabled:opacity-50"
          >
            <GitMerge size={10.5} strokeWidth={2} aria-hidden="true" />
            <span>{busy === "merge" ? "合并中…" : `合回 ${target.baseBranch}`}</span>
          </button>
        )}
      </div>

      {mergedNotice && (
        <div
          data-git-merge-done="1"
          className="flex flex-wrap items-center gap-1.5 rounded-md border border-done/40 bg-done/10 px-2 py-1.5 text-micro text-l1"
        >
          <CheckCircle2 size={12} strokeWidth={2} aria-hidden="true" className="shrink-0 text-done" />
          <span className="min-w-0 flex-1">{mergedNotice}，是否顺手清理临时工作树与分支？</span>
          <button
            type="button"
            data-git-cleanup-worktree="1"
            disabled={busy !== null}
            onClick={() => void handleRemoveWorktree()}
            className="inline-flex items-center gap-1 rounded border border-field bg-canvas px-2 py-0.5 font-medium text-l1 hover:bg-hover disabled:opacity-50"
          >
            <Trash2 size={10} strokeWidth={1.9} aria-hidden="true" />
            <span>{busy === "remove" ? "清理中…" : "清理临时分支"}</span>
          </button>
          <button
            type="button"
            onClick={() => setMergedNotice(null)}
            className="rounded px-1.5 py-0.5 text-l3 hover:text-l1"
          >
            暂保留
          </button>
        </div>
      )}

      {conflictCwd && (
        <div
          data-git-merge-conflict="1"
          className="flex flex-wrap items-center gap-1.5 rounded-md border border-warn-bd/60 bg-warn-bg/40 px-2 py-1.5 text-micro text-warn-text"
        >
          <TriangleAlert size={12} strokeWidth={2} aria-hidden="true" className="shrink-0" />
          <span className="min-w-0 flex-1">合并出现冲突</span>
          {onInsertToChat && (
            <button
              type="button"
              data-git-conflict-ai="1"
              onClick={handleAskAiResolve}
              className="inline-flex items-center gap-1 rounded border border-cta-bd bg-cta px-2 py-0.5 font-medium text-cta-text hover:brightness-105"
            >
              <Sparkles size={10} strokeWidth={2} aria-hidden="true" />
              <span>让 AI 解冲突</span>
            </button>
          )}
          <button
            type="button"
            data-git-conflict-abort="1"
            disabled={busy !== null}
            onClick={() => void handleAbortConflict()}
            className="rounded border border-field bg-canvas px-2 py-0.5 text-l2 hover:text-l1 disabled:opacity-50"
          >
            {busy === "abort" ? "撤销中…" : "撤销合并"}
          </button>
        </div>
      )}

      {error && !conflictCwd && (
        <p className="text-micro leading-relaxed text-warn-text">{error}</p>
      )}
    </div>
  );
}
