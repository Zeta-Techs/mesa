import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open as openDirectory } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { collectProtectedDraftAttachmentPaths } from "../composer-drafts";
import { IS_WINDOWS } from "../hotkeys";
import {
  buildStorageHistoryRows,
  reclaimableCacheEntries,
  RESEARCH_HISTORY_STORAGE_IDS,
  storageClearConfirmText,
  storageSegments,
  summarizeStorage,
  summarizeStorageClearOutcome,
} from "../settings-storage";
import { useAppStore, type AppSettings } from "../store";
import { toast } from "../toast";
import type { StorageClearResultDto, StorageEntryDto } from "../types";
import { confirmDialog } from "./ConfirmDialog";
import { ghostActionClass, Row, RowGroup, SubHeading } from "./SettingsPrimitives";

const STORAGE_TONES = [
  "var(--color-cta)",
  "var(--color-ok-text)",
  // 蓝色主题下链接色与强调色几乎同色，图例分不出两段：掺红成紫
  "color-mix(in oklab, var(--color-link) 50%, var(--color-err-text))",
  "var(--color-warn-text)",
  "var(--color-err-text)",
  "var(--color-l4)",
];

const HOVER_REVEAL_CLS =
  "opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100";

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 10 ? 0 : 1)} ${units[i]}`;
}

export function useSettingsStorage(visible: boolean, active: boolean) {
  const [storage, setStorage] = useState<StorageEntryDto[] | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [orphanWorktrees, setOrphanWorktrees] = useState<
    { path: string; label: string; bytes: number; approx: boolean; reason: string }[] | null
  >(null);
  const [pruningOrphans, setPruningOrphans] = useState(false);
  const [homeDir, setHomeDir] = useState("");
  const [movingRoot, setMovingRoot] = useState(false);
  const [clearingStorage, setClearingStorage] = useState<string | null>(null);

  async function loadStorage() {
    try {
      void invoke<string>("home_dir").then(setHomeDir).catch(() => {});
      const [entries, orphans] = await Promise.all([
        invoke<StorageEntryDto[]>("app_storage_usage"),
        invoke<{ path: string; label: string; bytes: number; approx: boolean; reason: string }[]>(
          "scan_orphan_worktrees",
        ).catch(() => []),
      ]);
      setStorage(entries);
      setOrphanWorktrees(orphans);
    } catch {
      setStorage(null);
      setStorageError("存储占用统计失败，请稍后重试。");
    }
  }

  useEffect(() => {
    if (visible && active && storage === null) {
      setStorageError(null);
      void loadStorage();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, active]);

  return {
    storage,
    setStorage,
    storageError,
    setStorageError,
    orphanWorktrees,
    setOrphanWorktrees,
    pruningOrphans,
    setPruningOrphans,
    homeDir,
    movingRoot,
    setMovingRoot,
    clearingStorage,
    setClearingStorage,
    loadStorage,
  };
}

export type SettingsStorageState = ReturnType<typeof useSettingsStorage>;

/**
 * 设置页「数据与存储」分区（自 `SettingsPage.tsx` 拆出，R30 / V30A / V30B）：
 * - 默认「一键清缓存」仅纳入可再生临时缓存 `tmp`，并自动保护未发送草稿仍在引用的附件；
 * - 侧聊（`aside-threads`）、回退点（`checkpoints`）、固定会话备份（`snapshots`）作为独立「研究与对话历史」列出关联项目、日期、用途与回收站还原路径；
 * - 占用、扫描不完整或移动失败时如实展示失败/部分结果，绝不虚报已释放空间。
 */
export default function SettingsStorageSection({
  visible = true,
  active = true,
  state,
  settings,
  onNotice,
  onError,
}: {
  visible?: boolean;
  active?: boolean;
  state?: SettingsStorageState;
  settings: AppSettings | null;
  onNotice: (msg: string | null) => void;
  onError: (msg: string | null) => void;
}) {
  const internalState = useSettingsStorage(visible && !state, active && !state);
  const {
    storage,
    setStorage,
    storageError,
    setStorageError,
    orphanWorktrees,
    setOrphanWorktrees,
    pruningOrphans,
    setPruningOrphans,
    homeDir,
    movingRoot,
    setMovingRoot,
    clearingStorage,
    setClearingStorage,
    loadStorage,
  } = state ?? internalState;

  async function changeWorkspaceRoot(restoreDefault: boolean) {
    onError(null);
    let target: string | null = null;
    if (!restoreDefault) {
      const picked = await openDirectory({
        directory: true,
        multiple: false,
        title: "选择存放工作副本的文件夹（Mesa 会在里面建 ccode 目录）",
      });
      if (typeof picked !== "string") return;
      target = picked;
    }
    const where = target
      ? `${target.replace(/[\\/]+$/, "")}${IS_WINDOWS ? "\\" : "/"}ccode`
      : "~/ccode";
    const ok = await confirmDialog(
      `以后新建的工作副本放进 ${where}？\n\n已有的不搬，留在原处照常使用。`,
      { confirmText: target ? "使用这个位置" : "恢复默认", focusCancel: false },
    );
    if (!ok) return;
    setMovingRoot(true);
    try {
      const next = await invoke<AppSettings>("set_workspace_root", { path: target });
      useAppStore.setState({ settings: next });
      onNotice(target ? `工作副本位置已改为 ${where}` : "工作副本位置已恢复默认");
      setStorage(null);
      await loadStorage();
    } catch (e) {
      const message = String(e);
      onError(message);
      toast(`设置工作副本位置失败：${message}`, "error");
    } finally {
      setMovingRoot(false);
    }
  }

  async function clearStorage(entry: StorageEntryDto) {
    if (entry.approx || entry.scanError) {
      const msg =
        entry.scanError ||
        `「${entry.label}」目录较大或扫描未完成，请先点「定位」核对目录后再处理，本次未释放空间`;
      onError(msg);
      toast(msg, "warning");
      return;
    }
    const ok = await confirmDialog(
      storageClearConfirmText(entry.id, entry.label, formatBytes(entry.bytes), entry),
      { danger: true, confirmText: "移到回收站", focusCancel: true },
    );
    if (!ok) return;
    setClearingStorage(entry.id);
    onError(null);
    try {
      const protectedPaths = entry.id === "tmp" ? collectProtectedDraftAttachmentPaths() : [];
      const res = await invoke<StorageClearResultDto>("clear_storage_entry", {
        id: entry.id,
        protectedPaths,
      });
      const outcome = summarizeStorageClearOutcome(entry.label, res, formatBytes);
      if (outcome.notice) onNotice(outcome.notice);
      if (outcome.error) {
        onError(outcome.error);
        if (!outcome.ok) toast(outcome.error, "warning");
      }
      await loadStorage();
    } catch (e) {
      const message = String(e);
      onError(message);
      toast(`清理失败：${message}`, "error");
    } finally {
      setClearingStorage(null);
    }
  }

  async function clearSafeCaches(entries: StorageEntryDto[], totalBytes: number) {
    if (entries.length === 0 || clearingStorage !== null) return;
    const names = entries.map((e) => `${e.label}（${formatBytes(e.bytes)}）`).join("、");
    const ok = await confirmDialog(
      `一键清理可再生临时缓存（约 ${formatBytes(totalBytes)}）？\n\n` +
        `仅移入回收站：${names}（当前未发送草稿仍在引用的截图附件会自动保留）。\n\n` +
        "不会触碰你的项目文件、主对话历史、侧边对话记录、文件回退检查点、pin 会话快照或配置备份。",
      { danger: true, confirmText: "移到回收站", focusCancel: true },
    );
    if (!ok) return;
    setClearingStorage("__bulk__");
    onError(null);
    try {
      const protectedPaths = collectProtectedDraftAttachmentPaths();
      let totalFreed = 0;
      let totalSkipped = 0;
      let totalFailed = 0;
      const blockErrors: string[] = [];
      for (const e of entries) {
        const res = await invoke<StorageClearResultDto>("clear_storage_entry", {
          id: e.id,
          protectedPaths,
        });
        totalFreed += res.freedBytes ?? 0;
        totalSkipped += res.skippedProtectedCount ?? 0;
        totalFailed += res.failedCount ?? 0;
        if (res.status === "blocked" || res.scanIncomplete) {
          blockErrors.push(res.message || `「${e.label}」未能清理`);
        }
      }
      if (blockErrors.length > 0 && totalFreed === 0) {
        const errMsg = blockErrors.join("；");
        onError(errMsg);
        toast(errMsg, "warning");
      } else {
        const details: string[] = [];
        if (totalFreed > 0) details.push(`实际释放 ${formatBytes(totalFreed)}`);
        else details.push("未释放额外空间");
        if (totalSkipped > 0) details.push(`已保留 ${totalSkipped} 个草稿引用附件`);
        if (totalFailed > 0) details.push(`${totalFailed} 个占用项未移走`);
        onNotice(`缓存清理完成（${details.join("，")}）`);
        if (blockErrors.length > 0) onError(blockErrors.join("；"));
      }
      await loadStorage();
    } catch (e) {
      const message = String(e);
      onError(message);
      toast(`批量清理失败：${message}`, "error");
    } finally {
      setClearingStorage(null);
    }
  }

  async function pruneOrphans(targets: { path: string; label: string; bytes: number }[]) {
    if (targets.length === 0 || pruningOrphans) return;
    const total = targets.reduce((s, x) => s + x.bytes, 0);
    const ok = await confirmDialog(
      `将 ${targets.length} 个已失效的孤儿工作树（约 ${formatBytes(total)}）移到系统回收站？\n\n这些目录指向的原仓库或工作树元数据已不存在，移入回收站后仍可手动找回。`,
      { danger: true, confirmText: "移到回收站", focusCancel: true },
    );
    if (!ok) return;
    setPruningOrphans(true);
    onError(null);
    try {
      const count = await invoke<number>("prune_orphan_worktrees", {
        paths: targets.map((t) => t.path),
      });
      onNotice(`已移走 ${count} 个失效工作树`);
      await loadStorage();
    } catch (e) {
      const message = String(e);
      onError(message);
      toast(`清理失效工作树失败：${message}`, "error");
    } finally {
      setPruningOrphans(false);
    }
  }

  async function openStorageEntry(path: string) {
    onError(null);
    try {
      await revealItemInDir(path);
    } catch (e) {
      const message = `无法打开此位置：${String(e)}`;
      onError(message);
      toast(message, "warning");
    }
  }

  const summary = storage ? summarizeStorage(storage, IS_WINDOWS, homeDir) : null;
  const segments = storage ? storageSegments(storage) : [];
  const historyRows = storage ? buildStorageHistoryRows(storage) : [];
  const customRoot = settings?.workspaceRoot?.trim();
  const rootShown = customRoot
    ? `${customRoot.replace(/[\\/]+$/, "")}${IS_WINDOWS ? "\\" : "/"}ccode`
    : "~/ccode";

  return (
    <>
      <SubHeading title="工作副本位置" />
      <RowGroup>
        <Row
          label="存放位置"
          hint={customRoot ? rootShown : `${rootShown}（默认）`}
          labelTitle={`编程工作树、科研工作副本、定时任务的隔离目录都在这里。${IS_WINDOWS ? "默认在 C 盘，空间紧就换到别的盘。" : ""}只管此后新建的，已有的留在原处照常用`}
        >
          {customRoot && (
            <button
              type="button"
              className={ghostActionClass}
              disabled={movingRoot}
              onClick={() => void changeWorkspaceRoot(true)}
            >
              恢复默认
            </button>
          )}
          <button
            type="button"
            className={ghostActionClass}
            disabled={movingRoot}
            onClick={() => void changeWorkspaceRoot(false)}
          >
            {movingRoot ? "处理中…" : "更改位置…"}
          </button>
        </Row>
      </RowGroup>

      <SubHeading title="本机占用" />
      <div className="ccode-well mt-2 rounded-xl border border-hairline px-4 py-3.5">
        {storageError ? (
          <p className="py-2 text-xs text-err-text">{storageError}</p>
        ) : summary === null ? (
          <p className="py-2 text-xs text-l4">统计中…</p>
        ) : (
          <>
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-l1">
                  Mesa 已占用 {summary.totalApprox ? "≥ " : ""}
                  {formatBytes(summary.total)}
                </p>
                <p className="mt-0.5 text-micro text-l4">
                  一键清缓存仅清理未使用的临时截图与预览缓存，不移走侧边对话、回退检查点或会话备份。
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {(() => {
                  const bulk = storage
                    ? reclaimableCacheEntries(storage)
                    : { entries: [], totalBytes: 0, blockedByApprox: false };
                  if (bulk.entries.length === 0) return null;
                  return (
                    <button
                      type="button"
                      disabled={clearingStorage !== null}
                      onClick={() => void clearSafeCaches(bulk.entries, bulk.totalBytes)}
                      className={`${ghostActionClass} shrink-0`}
                      title="仅清理未使用的临时截图与预览缓存（自动保留未发送草稿引用的附件），不动侧边对话、回退检查点、项目文件与 pin 快照"
                    >
                      {clearingStorage === "__bulk__"
                        ? "清理中…"
                        : `一键清缓存（${formatBytes(bulk.totalBytes)}）`}
                    </button>
                  );
                })()}
                <button
                  type="button"
                  className={`${ghostActionClass} shrink-0`}
                  onClick={() => {
                    setStorage(null);
                    setOrphanWorktrees(null);
                    setStorageError(null);
                    void loadStorage();
                  }}
                >
                  重新统计
                </button>
              </div>
            </div>
            {segments.length > 0 && (
              <>
                <div
                  role="img"
                  aria-label={`占用分布：${segments.map((g) => `${g.label} ${formatBytes(g.bytes)}`).join("，")}`}
                  className="mt-3 flex h-2.5 gap-0.5 overflow-hidden rounded-full bg-inset"
                >
                  {segments.map((g) => (
                    <span
                      key={g.key}
                      style={{
                        width: `${Math.max(g.pct, 0.6)}%`,
                        background: STORAGE_TONES[g.tone] ?? STORAGE_TONES[STORAGE_TONES.length - 1],
                      }}
                    />
                  ))}
                </div>
                <ul className="mt-3 flex flex-wrap gap-x-6 gap-y-2">
                  {segments.map((g) => (
                    <li key={g.key} className="min-w-0">
                      <p className="flex items-center gap-1.5 text-xs text-l2">
                        <span
                          aria-hidden="true"
                          className="size-2 shrink-0 rounded-full"
                          style={{
                            background:
                              STORAGE_TONES[g.tone] ?? STORAGE_TONES[STORAGE_TONES.length - 1],
                          }}
                        />
                        {g.label}
                      </p>
                      <p className="mt-0.5 pl-3.5 font-mono text-micro text-l3">
                        {formatBytes(g.bytes)}
                      </p>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {summary.groups.map((group) => (
              <div key={group.key} className="mt-4">
                <p className="flex items-baseline gap-2 pb-1 text-micro">
                  <span className="font-medium text-l2">{group.title}</span>
                  <span className="min-w-0 truncate font-mono text-l4" title={group.rootPath}>
                    {group.rootLabel}
                  </span>
                </p>
                <ul className="divide-y divide-hairline border-t border-hairline">
                  {group.rows
                    .filter((e) => !RESEARCH_HISTORY_STORAGE_IDS.has(e.id))
                    .map((e) => (
                      <li key={e.path} className="group flex items-center gap-2 py-2">
                        <span className="min-w-0 flex-1 truncate text-sm text-l1" title={e.path}>
                          {e.label}
                          {!e.label.includes(e.rel) && (
                            <span className="ml-2 font-mono text-micro text-l4">{e.rel}</span>
                          )}
                          {e.scanError && (
                            <span className="ml-2 text-micro text-warn-text">（{e.scanError}）</span>
                          )}
                        </span>
                        <span className="w-16 shrink-0 text-right font-mono text-xs text-l3">
                          {e.exists ? `${e.approx ? "≥ " : ""}${formatBytes(e.bytes)}` : "—"}
                        </span>
                        <button
                          type="button"
                          tabIndex={e.clearable ? undefined : -1}
                          aria-hidden={e.clearable ? undefined : true}
                          disabled={
                            !e.clearable ||
                            !e.exists ||
                            e.bytes === 0 ||
                            e.approx ||
                            Boolean(e.scanError) ||
                            clearingStorage !== null
                          }
                          onClick={() => void clearStorage(e)}
                          className={`${ghostActionClass} shrink-0 ${e.clearable ? HOVER_REVEAL_CLS : "invisible"}`}
                        >
                          {clearingStorage === e.id ? "清理中…" : "清理"}
                        </button>
                        <button
                          type="button"
                          disabled={!e.exists}
                          onClick={() => void openStorageEntry(e.path)}
                          title="在系统文件管理器中定位"
                          className={`${ghostActionClass} ${HOVER_REVEAL_CLS} shrink-0`}
                        >
                          定位
                        </button>
                      </li>
                    ))}
                </ul>
              </div>
            ))}
          </>
        )}
      </div>

      {historyRows.length > 0 && (
        <>
          <SubHeading title="研究与对话历史" />
          <div className="ccode-well mt-2 rounded-xl border border-hairline px-4 py-3">
            <p className="text-xs text-l4">
              以下记录用于回看未带回侧聊、回退工作区文件及打开已固定会话备份，「一键清缓存」不会清理它们；确需释放空间时请逐项核对关联项目与日期后单独移入系统回收站。
            </p>
            <ul className="mt-2.5 divide-y divide-hairline border-t border-hairline">
              {historyRows.map(({ entry: e, projectsSummary, dateSummary, purpose, recoveryPath }) => (
                <li key={e.id} className="group flex items-start gap-3 py-2.5">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-l1">{e.label}</span>
                      <span className="rounded border border-hairline bg-inset px-1.5 py-px text-micro text-l3">
                        {projectsSummary}
                      </span>
                      <span className="text-micro text-l4">最近更新：{dateSummary}</span>
                    </div>
                    <p className="text-xs text-l3">{purpose}</p>
                    <p className="truncate font-mono text-micro text-l4" title={recoveryPath}>
                      {recoveryPath}
                    </p>
                  </div>
                  <span className="mt-0.5 w-16 shrink-0 text-right font-mono text-xs text-l3">
                    {e.exists ? `${e.approx ? "≥ " : ""}${formatBytes(e.bytes)}` : "—"}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={
                        !e.clearable ||
                        !e.exists ||
                        e.bytes === 0 ||
                        e.approx ||
                        Boolean(e.scanError) ||
                        clearingStorage !== null
                      }
                      onClick={() => void clearStorage(e)}
                      className={`${ghostActionClass} shrink-0`}
                    >
                      {clearingStorage === e.id ? "清理中…" : "清理"}
                    </button>
                    <button
                      type="button"
                      disabled={!e.exists}
                      onClick={() => void openStorageEntry(e.path)}
                      title="在系统文件管理器中定位"
                      className={`${ghostActionClass} shrink-0`}
                    >
                      定位
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </>
      )}

      <SubHeading title="空间维护" />
      <div className="ccode-well mt-2 rounded-xl border border-hairline px-4 py-3">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-medium text-l1">遗留失效工作树</p>
            <p className="mt-0.5 text-xs text-l4">
              仅识别原仓库已删除或已失效的隔离工作目录，正在使用的工作副本不会被列出。
            </p>
          </div>
          {orphanWorktrees && orphanWorktrees.length > 0 && (
            <button
              type="button"
              disabled={pruningOrphans}
              onClick={() => void pruneOrphans(orphanWorktrees)}
              className={`${ghostActionClass} shrink-0`}
            >
              {pruningOrphans
                ? "清理中…"
                : `全部清理（${formatBytes(orphanWorktrees.reduce((s, x) => s + x.bytes, 0))}）`}
            </button>
          )}
        </div>
        {orphanWorktrees === null ? (
          <p className="mt-2 text-xs text-l4">扫描中…</p>
        ) : orphanWorktrees.length === 0 ? (
          <p className="mt-2 text-xs text-l3">当前没有发现失效工作树。</p>
        ) : (
          <ul className="mt-2.5 divide-y divide-hairline border-t border-hairline">
            {orphanWorktrees.map((item) => (
              <li key={item.path} className="group flex items-center gap-2 py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-mono text-xs text-l1" title={item.path}>
                    {item.label}
                  </p>
                  <p className="truncate text-micro text-l4">{item.reason}</p>
                </div>
                <span className="w-16 shrink-0 text-right font-mono text-xs text-l3">
                  {item.approx ? "≥ " : ""}
                  {formatBytes(item.bytes)}
                </span>
                <button
                  type="button"
                  disabled={pruningOrphans}
                  onClick={() => void pruneOrphans([item])}
                  className={`${ghostActionClass} ${HOVER_REVEAL_CLS} shrink-0`}
                >
                  清理
                </button>
                <button
                  type="button"
                  onClick={() => void openStorageEntry(item.path)}
                  className={`${ghostActionClass} ${HOVER_REVEAL_CLS} shrink-0`}
                >
                  定位
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}
