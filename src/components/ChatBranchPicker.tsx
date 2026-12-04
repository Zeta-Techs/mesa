import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Check,
  ChevronDown,
  Folder,
  GitBranch,
  GitFork,
  LoaderCircle,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import type { CodingOpDto, CodingOverviewDto } from "../types";
import { clipBounds, pickPopoverSide, popoverRoom } from "../popover-side";
import { pathWithin, samePath } from "../path-utils";
import { toast } from "../toast";
import {
  buildBranchPickerModel,
  shouldLoadBranchPicker,
  suggestNewChatBranch,
  validateNewChatBranch,
  type BranchPickerWorktreeRow,
} from "../chat-branch-picker";

const MENU_CAP = 460;

/**
 * 新对话输入框顶槽的「分支 / 工作树」选择器（2026-12-04 方案 A）：
 * - 紧挨目录/项目芯片，仅在当前目录属于 Git 仓库时显示；
 * - 已有工作树（含主目录与全部关联工作树）可直接点选切入对应目录，非主目录的关联工作树支持就地确认删除；
 * - 尚未建工作树的本地分支点选后自动为其建独立工作树并切入，不改动主目录当前分支；
 * - 底部「在新工作树中开始」从基准拉出新分支与独立目录，留空也可一键自动命名创建。
 */
export default function ChatBranchPicker({
  cwd,
  homeDir,
  isWindows,
  onPickWorktree,
  onResolvedRepo,
}: {
  cwd: string;
  homeDir: string;
  isWindows: boolean;
  onPickWorktree: (worktreePath: string, repoPath: string) => void;
  /** 查到当前目录归属某个 Git 主仓时回告（便于在关联工作树里时项目芯片仍显示主项目名） */
  onResolvedRepo?: (repoPath: string | null) => void;
}) {
  const [overview, setOverview] = useState<CodingOverviewDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [creatingKey, setCreatingKey] = useState<string | null>(null);
  const [newOpen, setNewOpen] = useState(false);
  const [newBranchInput, setNewBranchInput] = useState("");
  const [createError, setCreateError] = useState<{ text: string; attachBranch?: string } | null>(null);
  const [removeTarget, setRemoveTarget] = useState<BranchPickerWorktreeRow | null>(null);
  const [removeDeleteBranch, setRemoveDeleteBranch] = useState(false);
  const [removingPath, setRemovingPath] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const newInputRef = useRef<HTMLInputElement>(null);
  const reqGenRef = useRef(0);
  const onResolvedRepoRef = useRef(onResolvedRepo);
  onResolvedRepoRef.current = onResolvedRepo;

  const eligible = shouldLoadBranchPicker(cwd, homeDir, isWindows);

  const refreshOverview = useCallback(
    async (targetPath: string, silent: boolean) => {
      const gen = ++reqGenRef.current;
      if (!silent) setLoading(true);
      try {
        const res = await invoke<CodingOverviewDto>("coding_overview", { repoPath: targetPath });
        if (gen !== reqGenRef.current) return null;
        if (res.isRepo) {
          setOverview(res);
          onResolvedRepoRef.current?.(res.repoPath);
          return res;
        }
        setOverview(null);
        onResolvedRepoRef.current?.(null);
        return null;
      } catch {
        if (gen !== reqGenRef.current) return null;
        setOverview(null);
        onResolvedRepoRef.current?.(null);
        return null;
      } finally {
        if (gen === reqGenRef.current) setLoading(false);
      }
    },
    [],
  );

  // cwd 变化时读取仓库分支与工作树；在同一仓库的几棵工作树之间切换时保留现有数据静默刷新，避免芯片闪烁
  useEffect(() => {
    if (!eligible) {
      reqGenRef.current += 1;
      setOverview(null);
      setOpen(false);
      setNewOpen(false);
      onResolvedRepoRef.current?.(null);
      return;
    }
    const insideCurrentRepo = Boolean(
      overview?.isRepo &&
        overview.worktrees.some(
          (w) => samePath(w.path, cwd, isWindows) || pathWithin(cwd, w.path, isWindows),
        ),
    );
    if (!insideCurrentRepo) {
      setOverview(null);
    }
    void refreshOverview(cwd, insideCurrentRepo);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, eligible, isWindows, refreshOverview]);

  // 每次点开菜单顺手刷新一次，确保刚刚在外部或编程页建的分支立即可见
  useEffect(() => {
    if (!open || !eligible) return;
    void refreshOverview(cwd, true);
  }, [open, eligible, cwd, refreshOverview]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setNewOpen(false);
      setNewBranchInput("");
      setCreateError(null);
      setRemoveTarget(null);
      setRemoveDeleteBranch(false);
      setRemoveError(null);
      return;
    }
    const onDown = (e: MouseEvent) => {
      if (creatingKey || removingPath) return;
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (creatingKey || removingPath) return;
      e.preventDefault();
      e.stopPropagation();
      if (removeTarget) {
        setRemoveTarget(null);
        setRemoveDeleteBranch(false);
        setRemoveError(null);
      } else if (newOpen) {
        setNewOpen(false);
        setCreateError(null);
      } else {
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, newOpen, creatingKey, removeTarget, removingPath]);

  const model = useMemo(
    () => (overview?.isRepo ? buildBranchPickerModel(overview, cwd, homeDir, isWindows, query) : null),
    [overview, cwd, homeDir, isWindows, query],
  );

  const showSearch = Boolean(model && model.totalCount > 6);

  useEffect(() => {
    if (open && showSearch && !newOpen) {
      searchRef.current?.focus({ preventScroll: true });
    }
  }, [open, showSearch, newOpen]);

  useEffect(() => {
    if (open && newOpen) {
      newInputRef.current?.focus({ preventScroll: true });
    }
  }, [open, newOpen]);

  const [side, setSide] = useState<"above" | "below">("above");
  const [room, setRoom] = useState(MENU_CAP);
  useLayoutEffect(() => {
    if (!open || !rootRef.current || !menuRef.current) return;
    const anchor = rootRef.current.getBoundingClientRect();
    const bounds = clipBounds(rootRef.current);
    const s = pickPopoverSide(anchor, bounds, Math.min(menuRef.current.scrollHeight, MENU_CAP));
    setSide(s);
    setRoom(popoverRoom(anchor, bounds, s, MENU_CAP));
  }, [
    open,
    query,
    newOpen,
    createError,
    removeTarget,
    removeError,
    model?.worktrees.length,
    model?.unattachedBranches.length,
  ]);

  const suggestedBranch = useMemo(
    () =>
      overview?.isRepo
        ? suggestNewChatBranch(overview.branches.map((b) => b.name))
        : "chat/new",
    // 每次展开新建表单时按当前时刻刷新建议名
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [overview, newOpen],
  );

  async function createAndSwitch(branch: string, source: { kind: "local" } | { kind: "fromBase" }) {
    if (!overview?.isRepo || creatingKey) return;
    const key = source.kind === "local" ? `local:${branch}` : "new";
    setCreatingKey(key);
    setCreateError(null);
    try {
      const op = await invoke<CodingOpDto>("coding_create_worktree", {
        repoPath: overview.repoPath,
        branch,
        source,
      });
      if (!op.ok) {
        if (source.kind === "fromBase" && op.code === "branch_exists") {
          setCreateError({
            text: `本地已有分支「${branch}」，可以直接为它建一棵工作树`,
            attachBranch: branch,
          });
        } else {
          setCreateError({ text: op.message || "创建工作树失败" });
        }
        return;
      }
      const wtPath = op.worktree?.path;
      if (!wtPath) {
        setCreateError({ text: "工作树已创建，但未返回目录路径" });
        return;
      }
      await refreshOverview(overview.repoPath, true);
      setOpen(false);
      setNewOpen(false);
      setNewBranchInput("");
      onPickWorktree(wtPath, overview.repoPath);
      toast(
        source.kind === "local"
          ? `已为「${branch}」创建工作树并切换，主文件夹保持不动`
          : `已从 ${overview.baseBranch} 创建新工作树「${branch}」`,
      );
    } catch (err) {
      setCreateError({ text: `创建工作树失败：${String(err)}` });
    } finally {
      setCreatingKey(null);
    }
  }

  function handleSubmitNewWorktree() {
    const err = validateNewChatBranch(newBranchInput);
    if (err) {
      setCreateError({ text: err });
      return;
    }
    const target = newBranchInput.trim() || suggestedBranch;
    void createAndSwitch(target, { kind: "fromBase" });
  }

  async function handleConfirmRemoveWorktree() {
    if (!overview?.isRepo || !removeTarget || removingPath || creatingKey) return;
    const target = removeTarget;
    const repoPath = overview.repoPath;
    const deleteBranch = !target.isBase && !target.detached && removeDeleteBranch;
    setRemovingPath(target.path);
    setRemoveError(null);
    let failed: unknown = null;
    try {
      await invoke("coding_remove_worktree", {
        repoPath,
        worktreePath: target.path,
        deleteBranch,
        force: target.dirty,
      });
    } catch (err) {
      failed = err;
    }
    try {
      // 无论删分支是否报错，工作树目录可能已移除，始终按主仓路径刷新列表
      const refreshed = await refreshOverview(repoPath, true);
      const stillExists = Boolean(
        refreshed?.worktrees.some((w) => samePath(w.path, target.path, isWindows)),
      );
      if (!stillExists && target.current) {
        onPickWorktree(repoPath, repoPath);
      }
      if (!failed) {
        setRemoveTarget(null);
        setRemoveDeleteBranch(false);
        toast(
          deleteBranch
            ? `已删除工作树及分支「${target.branch}」`
            : `已删除工作树「${target.branch}」`,
        );
      } else {
        if (!stillExists) {
          setRemoveTarget(null);
          setRemoveDeleteBranch(false);
        }
        setRemoveError(String(failed));
      }
    } finally {
      setRemovingPath(null);
    }
  }

  if (!eligible || !model) return null;

  const currentWt = model.currentWorktree;
  const triggerTitle = currentWt
    ? currentWt.isPrimary
      ? `当前分支：${currentWt.branch}（主文件夹）\n点击切换工作树或新建工作树`
      : `当前工作树：${currentWt.branch}\n目录：${currentWt.pathLabel}\n点击切换或新建工作树`
    : "点击选择分支或工作树";

  return (
    <div ref={rootRef} className="relative min-w-0">
      <button
        type="button"
        data-branch-picker-trigger
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={triggerTitle}
        className={`flex h-6 min-w-0 max-w-[11.5rem] items-center gap-1 rounded-md px-1.5 text-micro transition-colors hover:bg-hover hover:text-l1 ${
          open ? "bg-hover text-l1" : model.inLinkedWorktree ? "text-l1" : "text-l3"
        }`}
      >
        {model.inLinkedWorktree ? (
          <GitFork
            size={12}
            strokeWidth={1.8}
            aria-hidden="true"
            className="shrink-0 text-cta-pill-text"
          />
        ) : (
          <GitBranch size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
        )}
        <span className="truncate">{model.activeLabel}</span>
        {currentWt?.dirty && (
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full bg-warn-text"
          />
        )}
        <ChevronDown size={11} strokeWidth={1.8} aria-hidden="true" className="shrink-0 opacity-70" />
      </button>

      {open && (
        <div
          ref={menuRef}
          role="dialog"
          aria-label="选择分支或工作树"
          className={`ccode-float-surface ccode-composer-popover absolute left-0 z-30 flex w-[21.5rem] max-w-[92vw] flex-col p-1.5 text-sm whitespace-normal select-text ${
            side === "below" ? "top-full mt-2" : "bottom-full mb-2"
          }`}
          style={{ maxHeight: room }}
        >
          {/* 顶部仓库身份 + 刷新 */}
          <div className="flex shrink-0 items-center justify-between gap-2 px-2 pb-1.5 pt-0.5 text-xs text-l3">
            <span className="flex min-w-0 items-center gap-1.5 font-medium text-l2">
              <Folder size={13} strokeWidth={1.6} aria-hidden="true" className="shrink-0 text-l4" />
              <span className="truncate">{model.repoName}</span>
            </span>
            <button
              type="button"
              onClick={() => void refreshOverview(cwd, false)}
              disabled={loading || Boolean(creatingKey)}
              aria-label="刷新分支列表"
              title="刷新分支与工作树"
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
            >
              <RefreshCw
                size={12}
                strokeWidth={1.7}
                aria-hidden="true"
                className={loading ? "animate-spin motion-reduce:animate-none" : ""}
              />
            </button>
          </div>

          {showSearch && (
            <label className="mx-0.5 mb-1.5 flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-inset px-2 text-xs text-l3">
              <Search size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l4" />
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索分支或工作树…"
                aria-label="搜索分支或工作树"
                className="ccode-picker-search min-w-0 flex-1 bg-transparent text-l1 outline-none placeholder:text-l4"
              />
            </label>
          )}

          {/* 主列表：已有工作树 + 其他本地分支 */}
          <div className="ccode-rail-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain">
            {model.worktrees.length > 0 && (
              <div className="space-y-0.5">
                {model.worktrees.map((wt) => {
                  const armed = removeTarget?.path === wt.path;
                  const busy = Boolean(creatingKey || removingPath);
                  return (
                    <div
                      key={wt.path}
                      className={`group/wt flex items-center gap-0.5 rounded-md transition-colors ${
                        wt.current
                          ? "ccode-popover-row-active text-l1"
                          : armed
                            ? "bg-hover text-l1"
                            : "text-l2 hover:bg-hover hover:text-l1"
                      }`}
                    >
                      <button
                        type="button"
                        data-worktree-row={wt.path}
                        data-selected={wt.current || undefined}
                        disabled={busy}
                        onClick={() => {
                          setOpen(false);
                          if (!wt.current) onPickWorktree(wt.path, model.repoPath);
                        }}
                        title={wt.path}
                        className="flex min-w-0 flex-1 items-start gap-2 rounded-md px-2 py-1.5 text-left outline-none disabled:opacity-60"
                      >
                        {wt.isPrimary ? (
                          <GitBranch
                            size={14}
                            strokeWidth={1.6}
                            aria-hidden="true"
                            className={`mt-0.5 shrink-0 ${wt.current ? "text-l1" : "text-l3"}`}
                          />
                        ) : (
                          <GitFork
                            size={14}
                            strokeWidth={1.6}
                            aria-hidden="true"
                            className={`mt-0.5 shrink-0 ${wt.current ? "text-cta-pill-text" : "text-l3"}`}
                          />
                        )}
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span className={`truncate text-xs ${wt.current ? "font-medium text-l1" : "text-l1"}`}>
                              {wt.branch}
                            </span>
                            {wt.isPrimary && model.worktrees.length > 1 && (
                              <span className="shrink-0 text-micro text-l4">主目录</span>
                            )}
                            {wt.dirty && (
                              <span className="shrink-0 text-micro text-warn-text">
                                {wt.dirtyCount > 0 ? `${wt.dirtyCount} 处未提交` : "有未提交"}
                              </span>
                            )}
                          </span>
                          {!wt.isPrimary && (
                            <span className="mt-0.5 block truncate font-mono text-micro text-l4">
                              工作树 · {wt.pathLabel}
                            </span>
                          )}
                        </span>
                        {wt.current && (
                          <Check
                            size={14}
                            strokeWidth={2.2}
                            aria-hidden="true"
                            className="mt-0.5 shrink-0 text-cta-pill-text"
                          />
                        )}
                      </button>
                      {!wt.isPrimary && (
                        <button
                          type="button"
                          data-remove-worktree={wt.path}
                          aria-label={`删除工作树 ${wt.branch}`}
                          title={`删除工作树「${wt.branch}」`}
                          disabled={busy}
                          onClick={() => {
                            setNewOpen(false);
                            setCreateError(null);
                            setRemoveError(null);
                            setRemoveDeleteBranch(false);
                            setRemoveTarget((cur) => (cur?.path === wt.path ? null : wt));
                          }}
                          className={`mr-1 flex size-6 shrink-0 items-center justify-center rounded-md transition-colors disabled:opacity-40 ${
                            armed
                              ? "bg-err-text/15 text-err-text"
                              : "text-l4 opacity-60 hover:bg-err-text/12 hover:text-err-text group-hover/wt:opacity-100 focus-visible:opacity-100"
                          }`}
                        >
                          <Trash2 size={12} strokeWidth={1.7} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {model.unattachedBranches.length > 0 && (
              <>
                {model.worktrees.length > 0 && <div className="mx-1.5 my-1.5 h-px bg-hairline/80" />}
                <div className="px-2 pb-1 pt-0.5 text-micro text-l4">
                  本地分支 · 点选建独立工作树
                </div>
                <div className="space-y-0.5">
                  {model.unattachedBranches.map((b) => {
                    const busy = creatingKey === `local:${b.name}`;
                    return (
                      <button
                        key={b.name}
                        type="button"
                        data-local-branch={b.name}
                        disabled={Boolean(creatingKey)}
                        onClick={() => void createAndSwitch(b.name, { kind: "local" })}
                        title={`为本地分支「${b.name}」新建独立工作树并切换，主文件夹保持不变`}
                        className="group/branch flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-xs text-l2 outline-none transition-colors hover:bg-hover hover:text-l1 focus-visible:bg-hover disabled:opacity-60"
                      >
                        {busy ? (
                          <LoaderCircle
                            size={13}
                            strokeWidth={2}
                            aria-hidden="true"
                            className="shrink-0 animate-spin text-cta motion-reduce:animate-none"
                          />
                        ) : (
                          <GitBranch
                            size={13}
                            strokeWidth={1.6}
                            aria-hidden="true"
                            className="shrink-0 text-l3"
                          />
                        )}
                        <span className="min-w-0 flex-1 truncate">{b.name}</span>
                        <span className="shrink-0 text-micro text-l4 transition-colors group-hover/branch:text-l3">
                          {busy ? "创建中…" : "建工作树"}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </>
            )}

            {model.worktrees.length === 0 && model.unattachedBranches.length === 0 && (
              <p className="px-2.5 py-4 text-center text-xs text-l4">
                没有匹配「{query.trim()}」的分支或工作树
              </p>
            )}
          </div>

          {createError && (
            <div className="mt-1.5 shrink-0 rounded-md border border-err-text/30 bg-err/60 px-2.5 py-1.5 text-micro text-err-text">
              <p className="leading-4">{createError.text}</p>
              {createError.attachBranch && (
                <button
                  type="button"
                  disabled={Boolean(creatingKey)}
                  onClick={() => void createAndSwitch(createError.attachBranch!, { kind: "local" })}
                  className="mt-1 inline-flex h-6 items-center rounded-md bg-cta px-2 text-micro font-medium text-cta-text hover:brightness-110 disabled:opacity-50"
                >
                  直接为「{createError.attachBranch}」建工作树
                </button>
              )}
            </div>
          )}

          {removeError && (
            <div className="mt-1.5 shrink-0 rounded-md border border-err-text/30 bg-err/60 px-2.5 py-1.5 text-micro text-err-text">
              <p className="leading-4">{removeError}</p>
            </div>
          )}

          {removeTarget && (
            <div
              data-remove-worktree-confirm={removeTarget.path}
              className="mt-1.5 shrink-0 space-y-2 rounded-md border border-err-text/25 bg-inset/80 p-2"
            >
              <div className="space-y-0.5">
                <p className="text-xs font-medium text-l1">
                  删除工作树「{removeTarget.branch}」？
                </p>
                <p className={`text-micro leading-4 ${removeTarget.dirty ? "text-warn-text" : "text-l4"}`}>
                  {removeTarget.dirty
                    ? `有${removeTarget.dirtyCount > 0 ? ` ${removeTarget.dirtyCount} 处` : ""}未提交改动，强制删除后无法恢复。`
                    : "只移除独立工作树目录，主文件夹不受影响。"}
                </p>
              </div>
              {!removeTarget.isBase && !removeTarget.detached && (
                <label className="flex cursor-pointer items-center gap-1.5 text-micro text-l2">
                  <input
                    type="checkbox"
                    checked={removeDeleteBranch}
                    disabled={Boolean(removingPath)}
                    onChange={(e) => setRemoveDeleteBranch(e.target.checked)}
                    className="size-3.5 rounded accent-cta"
                  />
                  <span className="truncate">同时删除本地分支（未合入提交不会误删）</span>
                </label>
              )}
              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  disabled={Boolean(removingPath)}
                  onClick={() => {
                    setRemoveTarget(null);
                    setRemoveDeleteBranch(false);
                    setRemoveError(null);
                  }}
                  className="inline-flex h-6 items-center rounded-md px-2 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
                >
                  取消
                </button>
                <button
                  type="button"
                  data-confirm-remove-worktree
                  disabled={Boolean(removingPath)}
                  onClick={() => void handleConfirmRemoveWorktree()}
                  className="inline-flex h-6 items-center gap-1 rounded-md bg-err-text px-2.5 text-micro font-medium text-canvas transition-opacity hover:brightness-110 disabled:opacity-60"
                >
                  {removingPath && (
                    <LoaderCircle
                      size={11}
                      strokeWidth={2}
                      aria-hidden="true"
                      className="animate-spin motion-reduce:animate-none"
                    />
                  )}
                  {removingPath
                    ? "删除中…"
                    : removeTarget.dirty
                      ? "强制删除"
                      : "确认删除"}
                </button>
              </div>
            </div>
          )}

          {/* 底部动作：在新工作树中开始（从基准拉新分支，不动主文件夹） */}
          <div className="mx-1.5 my-1.5 h-px shrink-0 bg-hairline/80" />
          {!newOpen ? (
            <button
              type="button"
              data-new-worktree-trigger
              disabled={Boolean(creatingKey || removingPath)}
              onClick={() => {
                setCreateError(null);
                setRemoveTarget(null);
                setRemoveDeleteBranch(false);
                setRemoveError(null);
                setNewOpen(true);
              }}
              className="flex w-full shrink-0 items-start gap-2 rounded-md px-2 py-1.5 text-left outline-none transition-colors hover:bg-hover focus-visible:bg-hover disabled:opacity-60"
            >
              <GitFork
                size={14}
                strokeWidth={1.7}
                aria-hidden="true"
                className="mt-0.5 shrink-0 text-l3"
              />
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-medium text-l1">在新工作树中开始</span>
                <span className="mt-0.5 block truncate text-micro text-l4">
                  从 {model.baseBranch} 拉出新分支，不动主文件夹
                </span>
              </span>
            </button>
          ) : (
            <div className="shrink-0 space-y-1.5 rounded-md bg-inset/70 p-2">
              <div className="flex items-center justify-between text-micro text-l3">
                <span>从 {model.baseBranch} 创建新工作树</span>
              </div>
              <input
                ref={newInputRef}
                value={newBranchInput}
                onChange={(e) => {
                  setNewBranchInput(e.target.value);
                  if (createError) setCreateError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleSubmitNewWorktree();
                  }
                }}
                disabled={Boolean(creatingKey)}
                placeholder={`分支名，留空自动用 ${suggestedBranch}`}
                aria-label="新工作树分支名"
                className="ccode-picker-search h-7 w-full rounded-md border border-hairline bg-canvas px-2 font-mono text-xs text-l1 outline-none placeholder:font-sans placeholder:text-l4 focus:border-field"
              />
              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  disabled={Boolean(creatingKey)}
                  onClick={() => {
                    setNewOpen(false);
                    setCreateError(null);
                  }}
                  className="inline-flex h-6 items-center rounded-md px-2 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={Boolean(creatingKey)}
                  onClick={handleSubmitNewWorktree}
                  className="inline-flex h-6 items-center gap-1 rounded-md bg-cta px-2.5 text-micro font-medium text-cta-text transition-opacity hover:brightness-110 disabled:opacity-60"
                >
                  {creatingKey === "new" && (
                    <LoaderCircle
                      size={11}
                      strokeWidth={2}
                      aria-hidden="true"
                      className="animate-spin motion-reduce:animate-none"
                    />
                  )}
                  {creatingKey === "new" ? "创建中…" : "创建并切换"}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
