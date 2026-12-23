import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { invoke } from "@tauri-apps/api/core";
import { safeListen } from "../safe-listen";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ChevronDown, ChevronUp, ExternalLink, Search, X } from "lucide-react";
import type { DirEntryDto } from "./FileTree";
import { confirmDialog } from "./ConfirmDialog";
import { researchAbsolutePath } from "../research-report";
import { readResearchFile, readResearchLedger, saveResearchLedger } from "../research-report-load";
import { commitProjectLedger } from "../ledger-commit";
import { toast } from "../toast";
import {
  cachedJournalMetric,
  forgetJournalMetrics,
  journalMetricTone,
  rememberJournalMetrics,
  type JournalMetricsDto,
  type JournalMetricsStatusDto,
  type JournalMetricsUpdateDto,
} from "../lit-watch";
import {
  appendEndnoteImportRecord,
  appendZoteroImportRecord,
  appendToFetchEntry,
  bibMentionsRecord,
  confirmReason,
  displayCitationTitle,
  doiToken,
  hasReadableAbstract,
  includedMdLine,
  includedRecordKey,
  includedRecordMeta,
  arrangeScreeningRows,
  includeAllPendingJson,
  isSuggestedExclude,
  matchPaperPdf,
  matchesScreeningFilter,
  matchesScreeningQuery,
  patchIncludedJsonMany,
  pickRangeKeys,
  type ScreeningQuickFilter,
  type ScreeningSort,
  notePathForRecord,
  paperHasDoiPdf,
  parseIncludedRecords,
  partitionBorderlineRecords,
  patchIncludedJson,
  patchIncludedMd,
  pendingConfirmCleared,
  removeReason,
  restorePendingReason,
  syncIncludedSummary,
  type IncludedRecord,
  KIND_LABEL,
  nextKind,
  patchIncludedKind,
  newFirst,
  newRecordKeys,
} from "../screening-review";
import { IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import {
  isBenignMissingLedgerError,
  validateIncludedJsonSyntax,
} from "../research-checklist";
import { notifyProjectChecklistChanged } from "../use-research-checklist";
import { InlineNotice } from "./PageFrame";
import Select from "./Select";

class StalePendingWriteAbort extends Error {
  constructor() {
    super("stale-pending-target");
  }
}

interface CompanionWriteTask {
  relPath: string;
  run: (epoch: number) => Promise<void>;
}

interface FailedCompanionItem {
  relPath: string;
  reason: string;
  run: (epoch: number) => Promise<void>;
}

function formatLedgerReason(reason: unknown): string {
  if (reason instanceof Error) return reason.message.trim() || "操作失败";
  return String(reason ?? "").trim() || "操作失败";
}

/** 读可选伴随台账：工作区优先、项目根兜底。 */
async function readFirst(roots: string[], rel: string) {
  for (const root of roots) {
    try {
      const file = await readResearchLedger(root, rel);
      if (!file.truncated && !file.readOnlyReason) return { root, file };
    } catch {
      /* 试下一处 */
    }
  }
  return null;
}

/**
 * 读主纳入台账 `papers/included.json`（T05，验收 A11）：
 * 明确区分超大截断、无权限/只读报错、JSON 语法解析失败与文件缺失，绝不静默折叠为 0 或空清单；
 * 文件缺失 = 检索还没产出结果，按「还没有检索结果」说，不算读取失败。
 */
async function readPrimaryIncludedJson(roots: string[]): Promise<
  | { kind: "ok"; root: string; file: Awaited<ReturnType<typeof readResearchLedger>> }
  | { kind: "missing" }
  | { kind: "error"; reason: string }
> {
  for (const root of roots) {
    try {
      const file = await readResearchLedger(root, "papers/included.json");
      if (file.truncated) {
        return {
          kind: "error",
          reason: file.readOnlyReason || "超大题录文件超过大小上限被截断: papers/included.json",
        };
      }
      if (file.readOnlyReason) {
        return { kind: "error", reason: file.readOnlyReason };
      }
      const syntaxErr = validateIncludedJsonSyntax(file.text);
      if (syntaxErr) {
        return { kind: "error", reason: syntaxErr };
      }
      return { kind: "ok", root, file };
    } catch (err) {
      if (!isBenignMissingLedgerError(err)) {
        return { kind: "error", reason: formatLedgerReason(err) };
      }
    }
  }
  return { kind: "missing" };
}

/** 已纳入先列多少篇；只多出几篇时不折（折了反而多点一下） */
const INCLUDED_PREVIEW = 20;
const INCLUDED_FOLD_SLACK = 5;

interface PendingConfirmCacheEntry {
  records: IncludedRecord[];
  newKeys: Set<string>;
  jsonRoot: string;
  jsonText: string;
  jsonRevision: string | null;
  mdText: string | null;
  mdRevision: string | null;
  pdfFiles: { name: string; path: string }[];
  metricsReady: boolean | null;
}

/** 切步骤时 StepFlow 按 key 重挂，保留最近读到的文献清单快照，首帧直接渲染不闪「加载文献清单…」。 */
const pendingConfirmCache = new Map<string, PendingConfirmCacheEntry>();

function cachedRowMetrics(rows: IncludedRecord[] | null | undefined): Map<string, JournalMetricsDto | null> {
  const out = new Map<string, JournalMetricsDto | null>();
  if (!rows) return out;
  for (const row of rows) {
    const doi = doiToken(row.id, row.url);
    if (!doi) continue;
    const hit = cachedJournalMetric(doi);
    if (hit !== undefined) out.set(includedRecordKey(row), hit);
  }
  return out;
}

export type PendingConfirmHandle = {
  includeAll: () => void;
};

export default forwardRef<PendingConfirmHandle, {
  worktreePath?: string | null;
  projectRoot: string;
  onOpenPdf?: (path: string) => void;
  onChanged?: () => void;
  /** 清单里已经没有待确认时调用。人手取消过勾选的由调用方决定是否忽略。 */
  onCleared?: () => void;
  onMeta?: (meta: { count: number; busy: boolean }) => void;
  /** 审阅清单页占满剩余高度，不再自己截成一块再留出底下空区。 */
  fill?: boolean;
  /** 变了就重读。退回修改后 agent 在同一工作区补文献，项目页常驻不卸载，不重读就一直是旧清单。 */
  refreshKey?: string;
  /** 这一步已保存进项目、清单直接写项目根时为 true：每次改完把动到的台账提交进项目，免得项目一直是脏的 */
  commitToProject?: boolean;
  /** 每次写入前向宿主重验当前项目与检索步写入目标；返回 false 时放弃本次写入 */
  beforeWrite?: (ctx: {
    projectRoot: string;
    worktreePath: string | null;
    writeRoot: string;
  }) => Promise<boolean> | boolean;
}>(function PendingConfirmList({
  worktreePath,
  projectRoot,
  onOpenPdf,
  onChanged,
  onCleared,
  onMeta,
  fill = false,
  refreshKey,
  commitToProject = false,
  beforeWrite,
}, ref) {
  const roots = [...new Set([worktreePath, projectRoot].filter((p): p is string => Boolean(p)))];
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notGenerated, setNotGenerated] = useState(false);
  const [failedCompanions, setFailedCompanions] = useState<FailedCompanionItem[]>([]);
  const [retryingCompanions, setRetryingCompanions] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [includingAll, setIncludingAll] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [pickedIncluded, setPickedIncluded] = useState<Set<string>>(new Set());
  // 排序按项目记在本机：人设好影响因子排序后，移出 / 恢复 / 重开评审都不该回到默认（2026-11-10 HER）
  const sortKey = `mesa.screeningSort:${projectRoot ?? worktreePath ?? ""}`;
  const [sortMode, setSortModeState] = useState<ScreeningSort>(() => {
    try {
      const v = localStorage.getItem(sortKey);
      return v === "if-desc" || v === "if-asc" ? v : "listed";
    } catch {
      return "listed";
    }
  });
  const setSortMode = (next: ScreeningSort) => {
    setSortModeState(next);
    try {
      localStorage.setItem(sortKey, next);
    } catch {
      /* 存不下只是这次有效 */
    }
  };
  const cacheKey = roots.join("\n");
  const cached = pendingConfirmCache.get(cacheKey);
  const [records, setRecords] = useState<IncludedRecord[] | null>(() => cached?.records ?? null);
  // 这一轮新加的篇：评审的工作副本里有、项目根（上一轮保存的）里没有；标「本轮新增」并排前面
  const [newKeys, setNewKeys] = useState<Set<string>>(() => new Set(cached?.newKeys ?? []));
  const [jsonRoot, setJsonRoot] = useState(() => cached?.jsonRoot ?? projectRoot);
  const [jsonText, setJsonText] = useState(() => cached?.jsonText ?? "");
  const [jsonRevision, setJsonRevision] = useState<string | null>(() => cached?.jsonRevision ?? null);
  const [mdText, setMdText] = useState<string | null>(() => cached?.mdText ?? null);
  const [mdRevision, setMdRevision] = useState<string | null>(() => cached?.mdRevision ?? null);
  const [pdfFiles, setPdfFiles] = useState<{ name: string; path: string }[]>(() => cached?.pdfFiles ?? []);
  const [metrics, setMetrics] = useState<Map<string, JournalMetricsDto | null>>(() => cachedRowMetrics(cached?.records));
  const [metricsReady, setMetricsReady] = useState<boolean | null>(() => cached?.metricsReady ?? null);
  const [metricsAutoPreparing, setMetricsAutoPreparing] = useState(false);
  const [metricsUpdate, setMetricsUpdate] = useState<JournalMetricsUpdateDto | null>(null);
  const [metricsNote, setMetricsNote] = useState<string | null>(null);
  const [metricsBusy, setMetricsBusy] = useState(false);
  const [metricsLoading, setMetricsLoading] = useState(false);
  const [excludedOpen, setExcludedOpen] = useState(false);
  const [includedAllOpen, setIncludedAllOpen] = useState(false);
  // P1b K9：检索评审大窗默认优先把边界篇置顶，高确定性明确纳入折叠在下面
  const [borderlineFirst, setBorderlineFirst] = useState(() => fill);
  const [clearExpanded, setClearExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const [quickFilter, setQuickFilter] = useState<ScreeningQuickFilter>("all");
  const [openAbstracts, setOpenAbstracts] = useState<Set<string>>(new Set());
  const pendingAnchorRef = useRef<string | null>(null);
  const includedAnchorRef = useRef<string | null>(null);
  const pendingSecRef = useRef<HTMLElement | null>(null);
  const includedSecRef = useRef<HTMLElement | null>(null);
  const excludedSecRef = useRef<HTMLElement | null>(null);
  /** 这次展开里逐篇拍过板的篇目，原地留在待确认里改显结果：一抽走，下面每篇都往上窜一行，
   *  连着点时点到的就不是想点的那篇。值是拍板前那一行（理由会加前缀变长，显示用旧的保持行高）。 */
  const [settled, setSettled] = useState<Map<string, IncludedRecord>>(new Map());
  // 这次在「已纳入」里点了移出的：留在原位置、压暗写「已移出」，不让下面的行顶上来（2026-11-10 HER 审阅：移出时顺序跳变）
  const [removedHere, setRemovedHere] = useState<Set<string>>(new Set());
  // 这次在「已排除」里恢复为待确认的：同样留在原位写结果，不让已排除列表跳
  const [restoredHere, setRestoredHere] = useState<Set<string>>(new Set());
  // 这次动作写过项目根的哪些台账（commitToProject 时动作收尾一并提交）
  const touchedRef = useRef<Set<string>>(new Set());
  const sessionEpochRef = useRef(0);
  const loadedCacheKeyRef = useRef<string>(cached ? cacheKey : "");
  const beforeWriteRef = useRef(beforeWrite);
  beforeWriteRef.current = beforeWrite;
  const onClearedRef = useRef(onCleared);
  onClearedRef.current = onCleared;
  const recordsRef = useRef(records);
  recordsRef.current = records;

  async function load() {
    const epoch = sessionEpochRef.current;
    const targetCacheKey = cacheKey;
    setError(null);
    setLoadError(null);
    setNotGenerated(false);
    setFailedCompanions([]);
    setSettled(new Map());
    setRemovedHere(new Set());
    setRestoredHere(new Set());
    const primary = await readPrimaryIncludedJson(roots);
    if (epoch !== sessionEpochRef.current) return;
    if (primary.kind !== "ok") {
      pendingConfirmCache.delete(targetCacheKey);
      loadedCacheKeyRef.current = "";
      setRecords(null);
      if (primary.kind === "missing") setNotGenerated(true);
      else setLoadError(primary.reason);
      return;
    }
    const json = { root: primary.root, file: primary.file };
    const parsed = parseIncludedRecords(json.file.text);
    const base = sameRoot(json.root, projectRoot)
      ? null
      : await readResearchLedger(projectRoot, "papers/included.json").catch(() => null);
    if (epoch !== sessionEpochRef.current) return;
    const md = await readFirst([json.root, ...roots], "papers/included.md");
    if (epoch !== sessionEpochRef.current) return;
    const listed = await Promise.all(
      roots.map((dir) =>
        invoke<DirEntryDto[]>("list_dir", {
          path: `${dir.replace(/[\\/]+$/, "")}/papers`,
          showHidden: false,
          root: dir,
        }).catch(() => [] as DirEntryDto[]),
      ),
    );
    if (epoch !== sessionEpochRef.current) return;
    const pdfs: { name: string; path: string }[] = [];
    const seen = new Set<string>();
    for (const entries of listed) {
      for (const entry of entries) {
        if (entry.isDir || !entry.name.toLowerCase().endsWith(".pdf")) continue;
        if (seen.has(entry.path)) continue;
        seen.add(entry.path);
        pdfs.push({ name: entry.name, path: entry.path });
      }
    }
    loadedCacheKeyRef.current = targetCacheKey;
    setJsonRoot(json.root);
    setJsonText(json.file.text);
    setJsonRevision(json.file.revision);
    setRecords(parsed);
    setNewKeys(newRecordKeys(parsed, base && !base.truncated ? base.text : null));
    setMdText(md?.file.text ?? null);
    setMdRevision(md?.file.revision ?? null);
    setPdfFiles(pdfs);
    if (pendingConfirmCleared(parsed)) onClearedRef.current?.();
    void loadMetrics(parsed, epoch);
  }

  async function loadMetrics(rows: IncludedRecord[], epoch = sessionEpochRef.current) {
    const needsRemote = rows.some(
      (row) => (!row.source || row.source === "待补") && Boolean(doiToken(row.id, row.url)),
    );
    if (needsRemote) setMetricsLoading(true);
    try {
      const status = await invoke<JournalMetricsStatusDto>("journal_metrics_status");
      if (epoch !== sessionEpochRef.current) return;
      setMetricsReady(status.available);
      setMetricsAutoPreparing(Boolean(status.downloading));
      if (status.available) void checkMetricsUpdate();
      if (!status.available || rows.length === 0) {
        setMetrics(new Map());
        return;
      }
      const queries = rows.map((row) => ({
        venue: row.source === "待补" ? "" : row.source,
        issn: row.issn === "待补" ? "" : row.issn,
        doi: doiToken(row.id, row.url),
      }));
      const next = new Map<string, JournalMetricsDto | null>();
      const pending: { key: string; query: (typeof queries)[number] }[] = [];
      rows.forEach((row, index) => {
        const key = includedRecordKey(row);
        const hit = cachedJournalMetric(queries[index]?.doi ?? "");
        if (hit !== undefined) next.set(key, hit);
        else pending.push({ key, query: queries[index]! });
      });
      if (pending.length > 0) {
        const found = await invoke<(JournalMetricsDto | null)[]>("lookup_journal_metrics", {
          queries: pending.map((row) => row.query),
        });
        if (epoch !== sessionEpochRef.current) return;
        rememberJournalMetrics(pending.map((row) => row.query), found);
        pending.forEach((row, index) => next.set(row.key, found[index] ?? null));
      }
      setMetrics(next);
    } catch {
      if (epoch === sessionEpochRef.current) setMetricsReady(null);
    } finally {
      if (epoch === sessionEpochRef.current) setMetricsLoading(false);
    }
  }

  async function checkMetricsUpdate() {
    try {
      const update = await invoke<JournalMetricsUpdateDto>("check_journal_metrics_update");
      setMetricsUpdate(update);
      setMetricsNote(update.hasUpdate ? "上游有新版。" : "已是最新，不用更新。");
    } catch {
      setMetricsUpdate(null);
      setMetricsNote("没能连上上游，看不出有没有新版。");
    }
  }

  async function downloadMetrics() {
    setMetricsBusy(true);
    setMetricsNote(null);
    setError(null);
    try {
      forgetJournalMetrics();
      const status = await invoke<JournalMetricsStatusDto>("download_journal_metrics");
      setMetricsReady(status.available);
      setMetricsNote(`已更新，${status.journalCount} 种期刊。`);
      setMetricsUpdate({ upstreamUpdatedAt: null, hasUpdate: false });
      if (records) await loadMetrics(records);
    } catch (reason) {
      setMetricsNote(`更新失败：${String(reason)}`);
    } finally {
      setMetricsBusy(false);
    }
  }

  useEffect(() => {
    sessionEpochRef.current += 1;
    return () => {
      sessionEpochRef.current += 1;
    };
  }, [worktreePath, projectRoot, commitToProject]);

  useEffect(() => {
    void load();
  }, [worktreePath, projectRoot, refreshKey]);

  useEffect(() => {
    if (records == null || loadedCacheKeyRef.current !== cacheKey) return;
    pendingConfirmCache.set(cacheKey, {
      records,
      newKeys,
      jsonRoot,
      jsonText,
      jsonRevision,
      mdText,
      mdRevision,
      pdfFiles,
      metricsReady,
    });
  }, [cacheKey, records, newKeys, jsonRoot, jsonText, jsonRevision, mdText, mdRevision, pdfFiles, metricsReady]);

  useEffect(() => {
    return safeListen<JournalMetricsStatusDto>("journal-metrics-updated", (e) => {
      forgetJournalMetrics();
      setMetricsAutoPreparing(Boolean(e.payload?.downloading));
      if (e.payload) setMetricsReady(e.payload.available);
      setMetricsUpdate({ upstreamUpdatedAt: null, hasUpdate: false });
      if (recordsRef.current) void loadMetrics(recordsRef.current);
    });
  }, []);

  const pending = (records ?? []).filter((row) => row.decision === "pending");
  function shown(rows: IncludedRecord[]) {
    return newFirst(
      arrangeScreeningRows(rows, (row) => metrics.get(includedRecordKey(row)), sortMode, null),
      (row) => newKeys.has(includedRecordKey(row)),
    );
  }
  const included = (records ?? []).filter((row) => row.decision === "included");
  const excluded = (records ?? []).filter((row) => row.decision === "excluded");

  useEffect(() => {
    onMeta?.({ count: pending.length, busy: includingAll || retryingCompanions || busyKey != null });
  }, [pending.length, includingAll, retryingCompanions, busyKey]);

  const sameRoot = (a: string, b: string) => samePath(a, b, IS_WINDOWS);
  async function assertWriteTargetValid(epoch: number) {
    if (epoch !== sessionEpochRef.current) throw new StalePendingWriteAbort();
    const validRoot =
      sameRoot(jsonRoot, projectRoot) || (Boolean(worktreePath) && sameRoot(jsonRoot, worktreePath!));
    if (!validRoot) throw new StalePendingWriteAbort();
    if (beforeWriteRef.current) {
      const ok = await beforeWriteRef.current({
        projectRoot,
        worktreePath: worktreePath ?? null,
        writeRoot: jsonRoot,
      });
      if (!ok || epoch !== sessionEpochRef.current) throw new StalePendingWriteAbort();
    }
  }
  /** 写台账并记下写过哪份（只记写在项目根的） */
  async function save(
    root: string,
    rel: string,
    text: string,
    revision: string,
    epoch = sessionEpochRef.current,
  ): Promise<string> {
    if (epoch !== sessionEpochRef.current) throw new StalePendingWriteAbort();
    const next = await saveResearchLedger(root, rel, text, revision);
    if (epoch !== sessionEpochRef.current) throw new StalePendingWriteAbort();
    if (sameRoot(root, projectRoot)) touchedRef.current.add(rel);
    return next;
  }
  /** 动作收尾：已保存的步骤把这次写过的台账提交进项目；失败只提示，不撤销已经做完的改动 */
  async function commitTouched(epoch = sessionEpochRef.current) {
    const touched = [...touchedRef.current];
    touchedRef.current = new Set();
    if (epoch !== sessionEpochRef.current) return;
    if (!commitToProject || touched.length === 0) return;
    const note = await commitProjectLedger(projectRoot, touched);
    if (note && epoch === sessionEpochRef.current) {
      setError((prev) => (prev ? `${prev}${note}` : note));
    }
  }

  async function readImportSourceChunks(): Promise<string> {
    for (const root of [jsonRoot, ...roots]) {
      const listed = await invoke<DirEntryDto[]>("list_dir", {
        path: researchAbsolutePath(root, "papers/imports"),
        showHidden: false,
        root,
      }).catch(() => [] as DirEntryDto[]);
      const chunks: string[] = [];
      for (const entry of listed) {
        if (entry.isDir || !entry.name.toLowerCase().endsWith(".ris")) continue;
        const text = await readResearchFile(root, `papers/imports/${entry.name}`).catch(() => null);
        if (text && !text.truncated) chunks.push(text.text);
      }
      if (chunks.length > 0) return chunks.join("\n");
    }
    return "";
  }

  function buildIncludedMdTask(
    rows: IncludedRecord[],
    decision: "included" | "excluded" | "pending",
    nextRecords: IncludedRecord[],
  ): CompanionWriteTask | null {
    if (mdText == null || !mdRevision) return null;
    return {
      relPath: "papers/included.md",
      run: async (ep) => {
        const liveMd =
          mdText != null && mdRevision
            ? { root: jsonRoot, text: mdText, revision: mdRevision }
            : await readFirst([jsonRoot, ...roots], "papers/included.md").then((r) =>
                r?.file.revision ? { root: r.root, text: r.file.text, revision: r.file.revision } : null,
              );
        if (!liveMd) return;
        let nextMd = liveMd.text;
        for (const row of rows) {
          nextMd = patchIncludedMd(nextMd, row.title, decision, includedMdLine(row));
        }
        nextMd = syncIncludedSummary(nextMd, nextRecords);
        const nextMdRev = await save(liveMd.root, "papers/included.md", nextMd, liveMd.revision, ep);
        setMdText(nextMd);
        setMdRevision(nextMdRev);
      },
    };
  }

  function buildAppendMissingCompanionTasks(missingRows: IncludedRecord[]): CompanionWriteTask[] {
    if (missingRows.length === 0) return [];
    let cachedSourcePromise: Promise<string> | null = null;
    const getSource = () => {
      if (!cachedSourcePromise) cachedSourcePromise = readImportSourceChunks();
      return cachedSourcePromise;
    };
    return [
      {
        relPath: "papers/endnote-import.ris",
        run: async (ep) => {
          const file = await readFirst([jsonRoot, ...roots], "papers/endnote-import.ris");
          if (!file?.file.revision) return;
          const source = await getSource();
          let next = file.file.text;
          for (const row of missingRows) next = appendEndnoteImportRecord(next, row, source);
          if (next !== file.file.text) {
            await save(file.root, "papers/endnote-import.ris", next, file.file.revision, ep);
          }
        },
      },
      {
        relPath: "papers/to-fetch.ris",
        run: async (ep) => {
          const zotero = await readFirst([jsonRoot, ...roots], "papers/to-fetch.ris");
          if (!zotero?.file.revision) return;
          const source = await getSource();
          let znext = zotero.file.text;
          for (const row of missingRows) znext = appendZoteroImportRecord(znext, row, source);
          if (znext !== zotero.file.text) {
            await save(zotero.root, "papers/to-fetch.ris", znext, zotero.file.revision, ep);
          }
        },
      },
      {
        relPath: "papers/to-fetch.md",
        run: async (ep) => {
          const fetch = await readFirst([jsonRoot, ...roots], "papers/to-fetch.md");
          if (!fetch?.file.revision) {
            throw new Error("没有可写入的 papers/to-fetch.md，无法追加待获取。");
          }
          let nextFetch = fetch.file.text;
          for (const row of missingRows) nextFetch = appendToFetchEntry(nextFetch, row);
          if (nextFetch !== fetch.file.text) {
            await save(fetch.root, "papers/to-fetch.md", nextFetch, fetch.file.revision, ep);
          }
        },
      },
    ];
  }

  function buildDropCompanionTasks(
    rows: IncludedRecord[],
    missingBucket?: Set<string>,
  ): CompanionWriteTask[] {
    if (rows.length === 0) return [];
    const specs: Array<["drop_fetch_line" | "drop_ris_record", string]> = [
      ["drop_fetch_line", "papers/to-fetch.md"],
      ["drop_ris_record", "papers/to-fetch.ris"],
      ["drop_ris_record", "papers/endnote-import.ris"],
    ];
    return specs.map(([command, relPath]) => ({
      relPath,
      run: async (ep) => {
        for (const row of rows) {
          if (ep !== sessionEpochRef.current) throw new StalePendingWriteAbort();
          try {
            await invoke<boolean>(command, {
              path: researchAbsolutePath(jsonRoot, relPath),
              root: jsonRoot,
              doi: doiToken(row.id, row.url),
              title: row.title,
            });
            if (sameRoot(jsonRoot, projectRoot)) touchedRef.current.add(relPath);
          } catch (reason) {
            if (isBenignMissingLedgerError(reason)) {
              missingBucket?.add(relPath.split("/").pop() ?? relPath);
              continue;
            }
            throw reason;
          }
        }
      },
    }));
  }

  function formatFailedCompanionMessage(items: readonly FailedCompanionItem[], extraNote?: string): string {
    const files = items.map((f) => f.relPath).join("、");
    const details = items.map((f) => `${f.relPath}（${f.reason}）`).join("；");
    const prefix = `关联文件写入未完成 [${files}]：${details}。已写入成功的文件无需重复改写，可仅重试失败项。`;
    return extraNote ? `${prefix} ${extraNote}` : prefix;
  }

  async function executeCompanionTasks(
    tasks: readonly (CompanionWriteTask | null)[],
    nextRecords: IncludedRecord[],
    epoch: number,
    getExtraNote?: () => Promise<string> | string,
  ): Promise<void> {
    const failures: FailedCompanionItem[] = [];
    for (const task of tasks) {
      if (!task) continue;
      if (epoch !== sessionEpochRef.current) throw new StalePendingWriteAbort();
      try {
        await task.run(epoch);
      } catch (err) {
        if (err instanceof StalePendingWriteAbort) throw err;
        failures.push({
          relPath: task.relPath,
          reason: formatLedgerReason(err),
          run: task.run,
        });
      }
    }
    const extraNote = getExtraNote ? (await getExtraNote()).trim() : "";
    if (epoch !== sessionEpochRef.current) return;
    notifyProjectChecklistChanged(projectRoot);
    onChanged?.();
    if (failures.length > 0) {
      setFailedCompanions(failures);
      setError(formatFailedCompanionMessage(failures, extraNote));
      return;
    }
    setFailedCompanions([]);
    if (extraNote) setError(extraNote);
    if (pendingConfirmCleared(nextRecords)) onClearedRef.current?.();
  }

  async function retryFailedCompanions() {
    if (failedCompanions.length === 0 || retryingCompanions) return;
    const epoch = sessionEpochRef.current;
    const pendingRetries = [...failedCompanions];
    setRetryingCompanions(true);
    try {
      await assertWriteTargetValid(epoch);
      const stillFailed: FailedCompanionItem[] = [];
      for (const item of pendingRetries) {
        if (epoch !== sessionEpochRef.current) throw new StalePendingWriteAbort();
        try {
          await item.run(epoch);
        } catch (err) {
          if (err instanceof StalePendingWriteAbort) throw err;
          stillFailed.push({
            relPath: item.relPath,
            reason: formatLedgerReason(err),
            run: item.run,
          });
        }
      }
      if (epoch !== sessionEpochRef.current) return;
      notifyProjectChecklistChanged(projectRoot);
      onChanged?.();
      if (stillFailed.length > 0) {
        setFailedCompanions(stillFailed);
        setError(formatFailedCompanionMessage(stillFailed));
      } else {
        setFailedCompanions([]);
        setError(null);
        if (recordsRef.current && pendingConfirmCleared(recordsRef.current)) {
          onClearedRef.current?.();
        }
      }
    } catch (reason) {
      if (!(reason instanceof StalePendingWriteAbort) && epoch === sessionEpochRef.current) {
        setError(formatLedgerReason(reason));
      }
    } finally {
      await commitTouched(epoch);
      if (epoch === sessionEpochRef.current) setRetryingCompanions(false);
    }
  }

  async function leftoverNote(row: IncludedRecord): Promise<string | null> {
    const notes: string[] = [];
    const index = await readFirst([jsonRoot, ...roots], "notes/index.json");
    if (index && notePathForRecord(index.file.text, row.id)) notes.push("笔记");
    const bib = await readFirst([jsonRoot, ...roots], "references.bib");
    if (bib && bibMentionsRecord(bib.file.text, row)) notes.push("引文");
    if (notes.length === 0) return null;
    return `这篇的${notes.join("和")}还在，要清到精读那一步处理。`;
  }

  async function removeRow(row: IncludedRecord) {
    if (!jsonRevision) return;
    const epoch = sessionEpochRef.current;
    const key = includedRecordKey(row);
    setBusyKey(key);
    setError(null);
    setFailedCompanions([]);
    try {
      await assertWriteTargetValid(epoch);
      const nextJson = patchIncludedJson(jsonText, key, "excluded", removeReason(row.reason));
      const nextJsonRev = await save(jsonRoot, "papers/included.json", nextJson, jsonRevision, epoch);
      setJsonText(nextJson);
      setJsonRevision(nextJsonRev);
      const nextRecords = parseIncludedRecords(nextJson);
      setRecords(nextRecords);
      if (row.decision === "included") setRemovedHere((prev) => new Set(prev).add(key));
      setMetrics((prev) => {
        const copy = new Map(prev);
        if (!copy.has(key)) copy.set(key, null);
        return copy;
      });
      const missingFiles = new Set<string>();
      await executeCompanionTasks(
        [
          buildIncludedMdTask([row], "excluded", nextRecords),
          ...buildDropCompanionTasks([row], missingFiles),
        ],
        nextRecords,
        epoch,
        async () => {
          const leftover = await leftoverNote(row);
          return [
            missingFiles.size > 0 ? `项目里没有 ${[...missingFiles].join("、")}。` : "",
            leftover ?? "",
          ]
            .filter(Boolean)
            .join("");
        },
      );
    } catch (reason) {
      if (!(reason instanceof StalePendingWriteAbort) && epoch === sessionEpochRef.current) {
        setError(String(reason));
      }
    } finally {
      await commitTouched(epoch);
      if (epoch === sessionEpochRef.current) setBusyKey(null);
    }
  }

  async function restoreRow(row: IncludedRecord, fromSettledUndo = false) {
    if (!jsonRevision) return;
    const epoch = sessionEpochRef.current;
    const key = includedRecordKey(row);
    setBusyKey(key);
    setError(null);
    setFailedCompanions([]);
    try {
      await assertWriteTargetValid(epoch);
      const nextJson = patchIncludedJson(jsonText, key, "pending", restorePendingReason(row.reason));
      const nextJsonRev = await save(jsonRoot, "papers/included.json", nextJson, jsonRevision, epoch);
      setJsonText(nextJson);
      setJsonRevision(nextJsonRev);
      const nextRecords = parseIncludedRecords(nextJson);
      setRecords(nextRecords);
      if (fromSettledUndo) {
        setSettled((prev) => {
          if (!prev.has(key)) return prev;
          const next = new Map(prev);
          next.delete(key);
          return next;
        });
      } else {
        setRestoredHere((prev) => new Set(prev).add(key));
      }
      setRemovedHere((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      await executeCompanionTasks(
        [
          buildIncludedMdTask([row], "pending", nextRecords),
          ...(fromSettledUndo && row.decision === "included"
            ? buildDropCompanionTasks([row])
            : []),
        ],
        nextRecords,
        epoch,
      );
    } catch (reason) {
      if (!(reason instanceof StalePendingWriteAbort) && epoch === sessionEpochRef.current) {
        setError(String(reason));
      }
    } finally {
      await commitTouched(epoch);
      if (epoch === sessionEpochRef.current) setBusyKey(null);
    }
  }

  /** 改一篇的类型（综述回路三期 §7.1）：只写 included.json 的 kind，清单与 RIS 不变 */
  async function patchKind(row: IncludedRecord, kind: "review" | "research" | "other") {
    if (!jsonRevision) return;
    const epoch = sessionEpochRef.current;
    const key = includedRecordKey(row);
    setBusyKey(key);
    setError(null);
    try {
      await assertWriteTargetValid(epoch);
      const nextJson = patchIncludedKind(jsonText, key, kind);
      const nextJsonRev = await save(jsonRoot, "papers/included.json", nextJson, jsonRevision, epoch);
      setJsonText(nextJson);
      setJsonRevision(nextJsonRev);
      setRecords(parseIncludedRecords(nextJson));
    } catch (reason) {
      if (!(reason instanceof StalePendingWriteAbort) && epoch === sessionEpochRef.current) {
        setError(`改类型失败：${String(reason)}`);
      }
    } finally {
      await commitTouched(epoch);
      if (epoch === sessionEpochRef.current) setBusyKey(null);
    }
  }

  async function confirmRow(row: IncludedRecord, decision: "included" | "excluded", fromUndoRemove = false) {
    if (!jsonRevision) return;
    const epoch = sessionEpochRef.current;
    const key = includedRecordKey(row);
    setBusyKey(key);
    setError(null);
    setFailedCompanions([]);
    const reason = confirmReason(decision, row.reason);
    try {
      await assertWriteTargetValid(epoch);
      const nextJson = patchIncludedJson(jsonText, key, decision, reason);
      const nextJsonRev = await save(jsonRoot, "papers/included.json", nextJson, jsonRevision, epoch);
      setJsonText(nextJson);
      setJsonRevision(nextJsonRev);
      if (fromUndoRemove) {
        setRemovedHere((prev) => {
          if (!prev.has(key)) return prev;
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      } else {
        setSettled((prev) => (prev.has(key) ? prev : new Map(prev).set(key, row)));
      }
      const nextRecords = parseIncludedRecords(nextJson);
      setRecords(nextRecords);
      const missingRows =
        decision === "included" && !paperHasDoiPdf(row, pdfFiles) ? [row] : [];
      await executeCompanionTasks(
        [
          buildIncludedMdTask([row], decision, nextRecords),
          ...buildAppendMissingCompanionTasks(missingRows),
        ],
        nextRecords,
        epoch,
      );
    } catch (reason) {
      if (!(reason instanceof StalePendingWriteAbort) && epoch === sessionEpochRef.current) {
        setError(String(reason));
      }
    } finally {
      await commitTouched(epoch);
      if (epoch === sessionEpochRef.current) setBusyKey(null);
    }
  }

  async function applyMany(
    rows: IncludedRecord[],
    decision: "included" | "excluded" | "pending",
    reasonFor: (previous: string) => string,
    confirmBulkRemove = false,
  ) {
    if (!jsonRevision || rows.length === 0) return;
    const epoch = sessionEpochRef.current;
    if (confirmBulkRemove && rows.length > 5) {
      const ok = await confirmDialog(
        `确定把选中的 ${rows.length} 篇已纳入文献移出清单吗？移出后会移到最下方的「已排除」，随时可以恢复；已有笔记和引文不动。`,
        { confirmText: `移出这 ${rows.length} 篇` },
      );
      if (!ok || epoch !== sessionEpochRef.current) return;
    }
    setIncludingAll(true);
    setError(null);
    setFailedCompanions([]);
    try {
      await assertWriteTargetValid(epoch);
      const nextJson = patchIncludedJsonMany(
        jsonText,
        rows.map((row) => includedRecordKey(row)),
        decision,
        reasonFor,
      );
      const nextJsonRev = await save(jsonRoot, "papers/included.json", nextJson, jsonRevision, epoch);
      setJsonText(nextJson);
      setJsonRevision(nextJsonRev);
      const nextRecords = parseIncludedRecords(nextJson);
      setRecords(nextRecords);
      setSettled(new Map());
      if (epoch === sessionEpochRef.current) {
        setPicked(new Set());
        setPickedIncluded(new Set());
      }
      const missingRows =
        decision === "included" ? rows.filter((row) => !paperHasDoiPdf(row, pdfFiles)) : [];
      const missingFiles = new Set<string>();
      await executeCompanionTasks(
        [
          buildIncludedMdTask(rows, decision, nextRecords),
          ...buildAppendMissingCompanionTasks(missingRows),
          ...(decision === "excluded" ? buildDropCompanionTasks(rows, missingFiles) : []),
        ],
        nextRecords,
        epoch,
        () => (missingFiles.size > 0 ? `项目里没有 ${[...missingFiles].join("、")}。` : ""),
      );
    } catch (reason) {
      if (!(reason instanceof StalePendingWriteAbort) && epoch === sessionEpochRef.current) {
        setError(String(reason));
      }
    } finally {
      await commitTouched(epoch);
      if (epoch === sessionEpochRef.current) setIncludingAll(false);
    }
  }

  async function includeAll() {
    if (!jsonRevision || pending.length === 0) return;
    const epoch = sessionEpochRef.current;
    const targetPending = [...pending];
    setIncludingAll(true);
    setError(null);
    setFailedCompanions([]);
    try {
      await assertWriteTargetValid(epoch);
      const nextJson = includeAllPendingJson(jsonText);
      const nextJsonRev = await save(jsonRoot, "papers/included.json", nextJson, jsonRevision, epoch);
      setJsonText(nextJson);
      setJsonRevision(nextJsonRev);
      const nextRecords = parseIncludedRecords(nextJson);
      setRecords(nextRecords);
      setSettled(new Map());
      const missing = targetPending.filter((row) => !paperHasDoiPdf(row, pdfFiles));
      await executeCompanionTasks(
        [
          buildIncludedMdTask(targetPending, "included", nextRecords),
          ...buildAppendMissingCompanionTasks(missing),
        ],
        nextRecords,
        epoch,
      );
      if (epoch === sessionEpochRef.current) {
        toast(
          `已纳入其余 ${targetPending.length} 篇待确认${excluded.length > 0 ? `（已排除的 ${excluded.length} 篇未变动）` : ""}`,
          "success",
        );
      }
    } catch (reason) {
      if (!(reason instanceof StalePendingWriteAbort) && epoch === sessionEpochRef.current) {
        setError(String(reason));
      }
    } finally {
      await commitTouched(epoch);
      if (epoch === sessionEpochRef.current) setIncludingAll(false);
    }
  }

  useImperativeHandle(ref, () => ({ includeAll: () => void includeAll() }));

  if (loadError && records == null) {
    return (
      <InlineNotice tone="err" size="micro">
        <span className="flex flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 flex-1 break-words">读取失败：{loadError}</span>
          <button
            type="button"
            onClick={() => void load()}
            className="shrink-0 rounded border border-err-text/30 px-1.5 py-0.5 text-micro hover:bg-err/50"
          >
            重试
          </button>
        </span>
      </InlineNotice>
    );
  }
  if (notGenerated && records == null) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-xs text-l3">
        <span>还没有检索结果。检索完成后，要你确认的文献会列在这里。</span>
        <button
          type="button"
          onClick={() => void load()}
          className="shrink-0 rounded-md border border-field px-2 py-0.5 text-micro text-l2 hover:bg-hover hover:text-l1"
        >
          刷新
        </button>
      </div>
    );
  }
  if (records == null) return <p className="text-micro text-l4">加载文献清单…</p>;
  if (error && records.length === 0) {
    return (
      <InlineNotice tone="err" size="micro">
        <span className="flex flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <button
            type="button"
            onClick={() => void load()}
            className="shrink-0 rounded border border-err-text/30 px-1.5 py-0.5 text-micro hover:bg-err/50"
          >
            重试
          </button>
        </span>
      </InlineNotice>
    );
  }
  if (records.length === 0) return <p className="text-micro text-l4">清单是空的。</p>;

  const papersDir = `${projectRoot.replace(/[\\/]+$/, "")}/papers`;
  const filterCtxOf = (row: IncludedRecord) => {
    const key = includedRecordKey(row);
    const metric = metrics.get(key);
    return {
      hasPdf: Boolean(matchPaperPdf(row, pdfFiles, papersDir)),
      casQuartile: metric?.casQuartile,
      hasMetric: Boolean(metric && (metric.impactFactor || metric.casQuartile != null || metric.top)),
    };
  };
  const filtering = query.trim().length > 0 || quickFilter !== "all";
  const matchRow = (row: IncludedRecord) =>
    matchesScreeningQuery(row, query) && matchesScreeningFilter(row, quickFilter, filterCtxOf(row));
  const pendingShown = shown(pending).filter(matchRow);
  // 待确认区实际画的行：真待确认 + 这次原地拍过板的（顺序不变）
  const pendingView = shown(
    records.filter((row) => row.decision === "pending" || settled.has(includedRecordKey(row))),
  ).filter(matchRow);
  const includedShown = shown(included).filter(matchRow);
  // 实际画的行：已纳入 + 这次原地移出的（顺序不变）
  const includedView = shown(
    records.filter((row) => row.decision === "included" || removedHere.has(includedRecordKey(row))),
  ).filter(matchRow);
  // P1b K9：边界篇分桶（仅依据检索标注 / 补检新增 / 弱理由或仅摘要 / 缺摘要，由程序确定性排序）
  const borderlinePart = partitionBorderlineRecords(includedView, newKeys);
  const useBorderlineSplit =
    borderlineFirst &&
    !filtering &&
    borderlinePart.borderline.length > 0 &&
    borderlinePart.clear.length > 0;
  // 已纳入一长串平铺会把下面按钮挤出视野：非筛选态且非大窗时默认先列前 20 篇
  const includedFolded = !useBorderlineSplit && !fill && !filtering && !includedAllOpen && includedView.length > INCLUDED_PREVIEW + INCLUDED_FOLD_SLACK;
  const includedVisible = useBorderlineSplit
    ? clearExpanded
      ? [...borderlinePart.borderline.map((b) => b.row), ...borderlinePart.clear]
      : borderlinePart.borderline.map((b) => b.row)
    : includedFolded
      ? includedView.slice(0, INCLUDED_PREVIEW)
      : includedView;
  const borderlineTagByKey = new Map(
    borderlinePart.borderline.map((b) => [includedRecordKey(b.row), b.tag]),
  );
  const includedVisibleActive = includedVisible.filter((row) => row.decision === "included");
  const excludedShown = shown(
    records.filter((row) => row.decision === "excluded" || restoredHere.has(includedRecordKey(row))),
  ).filter(matchRow);
  const pickedRows = pending.filter((row) => picked.has(includedRecordKey(row)));
  const pickedIncludedRows = included.filter((row) => pickedIncluded.has(includedRecordKey(row)));
  const activePool = records.filter((r) => r.decision !== "excluded");
  const quickFilterCounts = {
    suggestExclude: pending.filter((r) => isSuggestedExclude(r)).length,
    review: activePool.filter((r) => r.kind === "review").length,
    research: activePool.filter((r) => r.kind === "research").length,
    noPdf: activePool.filter((r) => !filterCtxOf(r).hasPdf).length,
    hasPdf: activePool.filter((r) => filterCtxOf(r).hasPdf).length,
    lowTier: metricsReady === true ? activePool.filter((r) => filterCtxOf(r).casQuartile === 4 || !filterCtxOf(r).hasMetric).length : 0,
  };
  const filterChips: { id: ScreeningQuickFilter; label: string; count?: number }[] = [
    { id: "all", label: "全部" },
    ...(quickFilterCounts.suggestExclude > 0 ? [{ id: "suggest-exclude" as const, label: "建议排除", count: quickFilterCounts.suggestExclude }] : []),
    ...(quickFilterCounts.review > 0 ? [{ id: "review" as const, label: "综述", count: quickFilterCounts.review }] : []),
    ...(quickFilterCounts.research > 0 ? [{ id: "research" as const, label: "研究论文", count: quickFilterCounts.research }] : []),
    ...(quickFilterCounts.noPdf > 0 ? [{ id: "no-pdf" as const, label: "无 PDF", count: quickFilterCounts.noPdf }] : []),
    ...(quickFilterCounts.hasPdf > 0 ? [{ id: "has-pdf" as const, label: "有 PDF", count: quickFilterCounts.hasPdf }] : []),
    ...(quickFilterCounts.lowTier > 0 ? [{ id: "low-tier" as const, label: "4区/未收录", count: quickFilterCounts.lowTier }] : []),
  ];

  const metricsStatus =
    metricsReady === true ? (
      <span className="text-l4">
        {metricsBusy
          ? "指标表更新中…"
          : metricsNote?.startsWith("已是最新")
            ? "指标表已是最新"
            : metricsNote?.startsWith("上游有新版")
              ? "指标表有新版"
              : metricsNote?.startsWith("已更新")
                ? metricsNote
                : metricsNote?.startsWith("更新失败") || metricsNote?.startsWith("没能")
                  ? metricsNote
                  : "正在看指标表…"}
        {(metricsUpdate?.hasUpdate || (metricsNote?.startsWith("没能") ?? false)) && (
          <button
            type="button"
            disabled={metricsBusy}
            onClick={() => void downloadMetrics()}
            className="ml-1 text-l3 underline decoration-dotted underline-offset-2 hover:text-l1 disabled:opacity-50"
          >
            {metricsUpdate?.hasUpdate ? "更新" : "重新下载"}
          </button>
        )}
      </span>
    ) : null;
  const listTools = (
    <>
      {metricsStatus}
      <label className="flex items-center gap-1 text-micro text-l3">
        排序
        <Select
          value={sortMode}
          onChange={(e) => setSortMode(e.target.value as ScreeningSort)}
          className="rounded-sm border border-field bg-canvas px-1 py-0.5 text-l2"
        >
          <option value="listed">清单原序</option>
          <option value="if-desc">影响因子从高到低</option>
          <option value="if-asc">影响因子从低到高</option>
        </Select>
      </label>
    </>
  );
  const showListTools = pending.length > 0 || included.length > 0 || metricsReady != null;
  const toolsAt: "pending" | "included" | "top" | null = !showListTools
    ? null
    : pendingView.length > 0 && pending.length > 0
      ? "pending"
      : includedView.length > 0
        ? "included"
        : "top";

  function toggleWithRange(
    set: Dispatch<SetStateAction<Set<string>>>,
    anchorRef: { current: string | null },
    orderedKeys: readonly string[],
    key: string,
    shiftKey: boolean,
  ) {
    set((cur) => {
      const next = new Set(cur);
      if (shiftKey && anchorRef.current) {
        const range = pickRangeKeys(orderedKeys, anchorRef.current, key);
        const turnOn = !cur.has(key);
        for (const k of range) {
          if (turnOn) next.add(k);
          else next.delete(k);
        }
      } else {
        if (next.has(key)) next.delete(key);
        else next.add(key);
      }
      return next;
    });
    anchorRef.current = key;
  }

  function toggleAbstract(key: string) {
    setOpenAbstracts((cur) => {
      const next = new Set(cur);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  const pendingOrderKeys = pendingShown.map((r) => includedRecordKey(r));
  const includedOrderKeys = includedVisibleActive.map((r) => includedRecordKey(r));

  /** 一篇一行。`side` = 动作放行尾、悬停才现（已纳入的「移出」、已排除的「恢复」）；
   *  待确认的纳入/排除是要做的决定，放标题下常显。支持 Shift + 点击区间连选与原地展开摘要。 */
  function rowBody(
    row: IncludedRecord,
    actions: ReactNode,
    selection?: { picked: Set<string>; toggle: (key: string, shiftKey: boolean) => void } | null,
    side = false,
    dim = false,
  ) {
    const key = includedRecordKey(row);
    const pdfPath = matchPaperPdf(row, pdfFiles, papersDir);
    const typed = (records ?? []).some((r) => !!r.kind);
    const meta = includedRecordMeta(row);
    const title = displayCitationTitle(row.title);
    const metric = metrics.get(key);
    const hasAbs = hasReadableAbstract(row.abstract);
    const absOpen = hasAbs && openAbstracts.has(key);
    const checked = Boolean(selection && selection.picked.has(key));
    return (
      <li key={key} className={`group flex gap-2 border-t border-hairline pt-2 first:border-t-0${dim ? " opacity-60" : ""}`}>
        {selection === null && <span aria-hidden="true" className="h-4 w-4 shrink-0" />}
        {selection && (
          <button
            type="button"
            role="checkbox"
            aria-checked={checked}
            disabled={includingAll}
            aria-label={`选择 ${title}（按住 Shift 可区间连选）`}
            title="点击勾选，按住 Shift 点击可区间连选"
            onClick={(e) => selection.toggle(key, e.shiftKey)}
            className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-sm border text-micro transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
              checked
                ? "border-cta-bd bg-cta text-cta-text"
                : "border-field bg-transparent text-transparent hover:border-l3"
            }`}
          >
            {checked ? "✓" : ""}
          </button>
        )}
        <div className="min-w-0 flex-1">
          {pdfPath && onOpenPdf ? (
            <button
              type="button"
              className="text-left text-xs leading-5 text-l1 hover:underline"
              title="已有 PDF，点击在文件页预览"
              onClick={() => onOpenPdf(pdfPath)}
            >
              {title}
            </button>
          ) : (
            <p className="text-xs leading-5 text-l1">{title}</p>
          )}
          <p className="mt-0.5 flex flex-wrap items-center gap-1 text-micro text-l4">
            {newKeys.has(key) && (
              <span
                className="rounded-sm border border-cta/35 bg-cta/12 px-1 text-cta-pill-text"
                title="这一轮新加进清单的（项目里上一次保存的清单还没有它）"
              >
                本轮新增
              </span>
            )}
            {meta && <span title={row.authors || undefined}>{meta}</span>}
            <JournalBadges metric={metric} tableReady={metricsReady} loading={metricsLoading} />
            {pdfPath && <span className="text-ok-text">· 有 PDF</span>}
            {!pdfPath && row.url && (
              <button
                type="button"
                className="inline-flex items-center gap-0.5 text-micro text-l3 underline decoration-dotted underline-offset-2 hover:text-l1"
                title={row.url}
                onClick={() => void openUrl(row.url)}
              >
                <span>{doiToken(row.id, row.url) ? "DOI" : "链接"}</span>
                <ExternalLink size={10} strokeWidth={1.8} aria-hidden="true" />
              </button>
            )}
            {typed && (
              <button
                type="button"
                disabled={busyKey === key || !jsonRevision}
                onClick={() => void patchKind(row, nextKind(row.kind))}
                title="文献类型：点一下在综述 / 研究论文 / 其他之间换。综述流程的精读第一轮精读综述、速读研究论文"
                className="rounded-sm bg-raised px-1 text-l3 hover:text-l1 disabled:opacity-50"
              >
                {row.kind ? (KIND_LABEL[row.kind] ?? row.kind) : "未标类型"}
              </button>
            )}
          </p>
          {(row.reason || hasAbs) && (
            <p className="mt-0.5 text-micro leading-5 text-l3">
              {row.reason}
              {hasAbs && (
                <button
                  type="button"
                  onClick={() => toggleAbstract(key)}
                  aria-expanded={absOpen}
                  className={`${row.reason ? "ml-1.5" : ""} inline-flex items-center gap-0.5 text-micro text-l4 hover:text-l1`}
                >
                  <span>{absOpen ? "收起摘要" : "看摘要"}</span>
                  {absOpen ? <ChevronUp size={11} aria-hidden="true" /> : <ChevronDown size={11} aria-hidden="true" />}
                </button>
              )}
            </p>
          )}
          {absOpen && (
            <p className="mt-1 rounded-md border border-hairline bg-strip/60 px-2.5 py-1.5 text-micro leading-5 text-l2">
              {row.abstract}
            </p>
          )}
          {!side && actions}
        </div>
        {side && (
          <div className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
            {actions}
          </div>
        )}
      </li>
    );
  }

  const pendingToolbar = pendingShown.length > 0 ? (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <p className="text-micro text-l3">
        待确认 {pendingShown.length}
        {pendingShown.length === pending.length ? "" : ` / ${pending.length}`}
      </p>
      <button
        type="button"
        disabled={includingAll}
        onClick={() => {
          const allOn = pendingOrderKeys.every((key) => picked.has(key));
          setPicked((prev) => {
            const next = new Set(prev);
            for (const k of pendingOrderKeys) {
              if (allOn) next.delete(k);
              else next.add(k);
            }
            return next;
          });
        }}
        className="text-micro text-l3 hover:text-l1"
      >
        {pendingOrderKeys.length > 0 && pendingOrderKeys.every((key) => picked.has(key)) ? "取消全选" : "全选"}
      </button>
      <button
        type="button"
        disabled={includingAll || pickedRows.length === 0}
        onClick={() => void applyMany(pickedRows, "included", (previous) => confirmReason("included", previous))}
        className={`rounded-sm border px-1.5 py-0.5 text-micro disabled:opacity-50 ${
          pickedRows.length > 0
            ? "border-cta-bd bg-cta text-cta-text"
            : "border-field text-l2"
        }`}
      >
        {includingAll ? "处理中…" : `纳入所选${pickedRows.length > 0 ? ` ${pickedRows.length}` : ""}`}
      </button>
      <button
        type="button"
        disabled={includingAll || pickedRows.length === 0}
        onClick={() => void applyMany(pickedRows, "excluded", (previous) => confirmReason("excluded", previous))}
        className="rounded-sm border border-field px-1.5 py-0.5 text-micro text-l2 hover:bg-hover disabled:opacity-50"
      >
        {includingAll ? "处理中…" : `排除所选${pickedRows.length > 0 ? ` ${pickedRows.length}` : ""}`}
      </button>
      {toolsAt === "pending" && (
        <div className="ml-auto flex flex-wrap items-center justify-end gap-x-3 gap-y-1">{listTools}</div>
      )}
    </div>
  ) : null;

  const includedToolbar = includedView.length > 0 ? (
    <div className="flex flex-wrap items-center gap-2">
      <p className="text-micro text-l3">
        已纳入 {includedShown.length}
        {includedShown.length === included.length ? "" : ` / ${included.length}`}
        {included.some((row) => newKeys.has(includedRecordKey(row)))
          ? ` · 本轮新增 ${included.filter((row) => newKeys.has(includedRecordKey(row))).length}（排在最前）`
          : ""}
      </p>
      {borderlinePart.borderline.length > 0 && borderlinePart.clear.length > 0 && !filtering && (
        <button
          type="button"
          onClick={() => setBorderlineFirst((v) => !v)}
          title="优先列出理由偏弱、仅摘要或补检新增的边界篇，高确定性篇目折叠在下方"
          className={`rounded-full border px-2 py-0.5 text-micro transition-colors ${
            borderlineFirst
              ? "border-cta-bd bg-cta-pill font-medium text-cta-pill-text"
              : "border-hairline bg-inset/60 text-l3 hover:text-l1"
          }`}
        >
          边界篇优先（{borderlinePart.borderline.length}）
        </button>
      )}
      <button
        type="button"
        disabled={includingAll || includedOrderKeys.length === 0}
        onClick={() => {
          const allOn = includedOrderKeys.length > 0 && includedOrderKeys.every((key) => pickedIncluded.has(key));
          setPickedIncluded((prev) => {
            const next = new Set(prev);
            for (const k of includedOrderKeys) {
              if (allOn) next.delete(k);
              else next.add(k);
            }
            return next;
          });
        }}
        className="text-micro text-l3 hover:text-l1"
      >
        {includedOrderKeys.length > 0 && includedOrderKeys.every((key) => pickedIncluded.has(key))
          ? "取消全选"
          : includedFolded
            ? `全选前 ${includedOrderKeys.length} 篇`
            : "全选"}
      </button>
      <button
        type="button"
        disabled={includingAll || pickedIncludedRows.length === 0}
        onClick={() => void applyMany(pickedIncludedRows, "excluded", removeReason, true)}
        title="改成排除，并从纳入清单和待获取里拿掉。笔记和引文不动。"
        className="rounded-sm border border-field px-1.5 py-0.5 text-micro text-l2 hover:bg-hover disabled:opacity-50"
      >
        {includingAll ? "处理中…" : `移出所选${pickedIncludedRows.length > 0 ? ` ${pickedIncludedRows.length}` : ""}`}
      </button>
      {toolsAt === "included" && (
        <div className="ml-auto flex flex-wrap items-center justify-end gap-x-3 gap-y-1">{listTools}</div>
      )}
    </div>
  ) : null;

  const pinnedToolbar = pendingToolbar ?? includedToolbar;
  const includedToolbarPinned = !pendingToolbar && Boolean(includedToolbar);

  return (
    <div className={fill ? "flex min-h-0 flex-1 flex-col" : "flex flex-col"}>
      {/* 顶部总览 + 搜索 + 快捷筛选 + 当前主分组操作条（物理放在滚动区外面，彻底杜绝吸顶透字缝） */}
      <div className="shrink-0 space-y-2 border-b border-hairline pb-2">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-micro text-l3">
          <button
            type="button"
            onClick={() => pendingSecRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })}
            className={`hover:text-l1 ${pending.length > 0 ? "font-medium text-l1" : "text-l4"}`}
          >
            待确认 {pending.length}
          </button>
          <span className="text-l4">·</span>
          <button
            type="button"
            onClick={() => includedSecRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })}
            className="hover:text-l1"
          >
            已纳入 {included.length}
          </button>
          <span className="text-l4">·</span>
          <button
            type="button"
            onClick={() => {
              setExcludedOpen(true);
              window.setTimeout(() => excludedSecRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 0);
            }}
            className="hover:text-l1"
          >
            已排除 {excluded.length}
          </button>
          <div className="ccode-search-shell ml-auto flex h-7 min-w-[11rem] max-w-[18rem] flex-1 items-center gap-1.5 rounded-md border border-field bg-inset/60 px-2 transition-colors focus-within:border-l3">
            <Search size={12} strokeWidth={1.8} className="shrink-0 text-l4" aria-hidden="true" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜标题 / 期刊 / 理由 / DOI…"
              className="min-w-0 flex-1 bg-transparent text-micro text-l1 outline-none placeholder:text-l4 focus:outline-none focus-visible:outline-none"
            />
            {query && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setQuery("")}
                className="shrink-0 text-l4 hover:text-l1"
              >
                <X size={11} strokeWidth={2} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
        {filterChips.length > 1 && (
          <div className="flex flex-wrap items-center gap-1">
            {filterChips.map((chip) => {
              const active = quickFilter === chip.id;
              return (
                <button
                  key={chip.id}
                  type="button"
                  onClick={() => setQuickFilter(active && chip.id !== "all" ? "all" : chip.id)}
                  className={`rounded-full border px-2 py-0.5 text-micro transition-colors ${
                    active
                      ? "border-cta-bd bg-cta-pill font-medium text-cta-pill-text"
                      : "border-hairline bg-inset/60 text-l3 hover:border-field hover:text-l1"
                  }`}
                >
                  {chip.label}
                  {chip.count != null ? ` ${chip.count}` : ""}
                </button>
              );
            })}
            {filtering && (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  setQuickFilter("all");
                }}
                className="ml-1 text-micro text-l4 underline decoration-dotted underline-offset-2 hover:text-l1"
              >
                重置筛选
              </button>
            )}
          </div>
        )}
        {metricsReady === false && (
          <p className="text-micro text-l4">
            {metricsAutoPreparing ? (
              "正在后台自动准备期刊指标表，影响因子稍后出现。"
            ) : (
              <>
                期刊指标表暂未就绪，影响因子暂时对不上。
                <button
                  type="button"
                  disabled={metricsBusy}
                  onClick={() => void downloadMetrics()}
                  className="ml-1 text-l3 underline decoration-dotted underline-offset-2 hover:text-l1 disabled:opacity-50"
                >
                  {metricsBusy ? "下载中…" : "下载期刊指标表"}
                </button>
              </>
            )}
          </p>
        )}
        {metricsLoading && (
          <p className="text-micro text-l4">正在按 DOI 补期刊名，影响因子稍后出现。</p>
        )}
        {toolsAt === "top" && (
          <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1">{listTools}</div>
        )}
        {pinnedToolbar && <div className="pt-0.5">{pinnedToolbar}</div>}
        {error && (
          <InlineNotice tone="err" size="micro">
            <span className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 flex-1 break-words">{error}</span>
              {failedCompanions.length > 0 && (
                <button
                  type="button"
                  disabled={retryingCompanions || includingAll || busyKey != null}
                  onClick={() => void retryFailedCompanions()}
                  className="shrink-0 rounded border border-err-text/30 px-1.5 py-0.5 text-micro hover:bg-err/50 disabled:opacity-50"
                >
                  {retryingCompanions ? "重试中…" : "重试失败项"}
                </button>
              )}
            </span>
          </InlineNotice>
        )}
      </div>

      <div className={fill ? "min-h-0 flex-1 space-y-3 overflow-y-auto overflow-x-hidden pr-2" : "max-h-96 space-y-3 overflow-y-auto overflow-x-hidden pr-2"}>
      {filtering && pendingView.length === 0 && includedView.length === 0 && excludedShown.length === 0 && (
        <p className="py-3 text-center text-micro text-l4">没有匹配当前筛选条件的文献。</p>
      )}
      {pendingView.length > 0 && (
        <section ref={pendingSecRef}>
          <ul className="space-y-2">
            {pendingView.map((row) => {
              const key = includedRecordKey(row);
              if (row.decision !== "pending") {
                const kept = row.decision === "included";
                return rowBody(
                  settled.get(key) ?? row,
                  <div className="mt-1 flex flex-wrap items-center gap-1">
                    <span className="border border-transparent px-1.5 py-0.5 text-micro text-l2">
                      {kept ? "✓ 已纳入" : "已排除"}
                    </span>
                    <button
                      type="button"
                      disabled={busyKey === key || includingAll}
                      onClick={() => void (kept ? removeRow(row) : confirmRow(row, "included"))}
                      title={kept ? "改成排除，并从纳入清单和待获取里拿掉。笔记和引文不动。" : undefined}
                      className="rounded-sm border border-field px-1.5 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1 disabled:opacity-50"
                    >
                      {busyKey === key ? "处理中…" : kept ? "改为排除" : "改为纳入"}
                    </button>
                    <button
                      type="button"
                      disabled={busyKey === key || includingAll}
                      onClick={() => void restoreRow(row, true)}
                      title="撤销本次判定，退回待确认"
                      className="rounded-sm border border-field px-1.5 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1 disabled:opacity-50"
                    >
                      撤销
                    </button>
                  </div>,
                  null,
                  false,
                  true,
                );
              }
              return rowBody(
                row,
                <div className="mt-1 flex flex-wrap gap-1">
                  <button
                    type="button"
                    disabled={busyKey === key || includingAll}
                    onClick={() => void confirmRow(row, "included")}
                    className="rounded-sm border border-field px-1.5 py-0.5 text-micro text-l1 hover:bg-hover disabled:opacity-50"
                  >
                    纳入
                  </button>
                  <button
                    type="button"
                    disabled={busyKey === key || includingAll}
                    onClick={() => void confirmRow(row, "excluded")}
                    className="rounded-sm border border-field px-1.5 py-0.5 text-micro text-l2 hover:bg-hover disabled:opacity-50"
                  >
                    排除
                  </button>
                </div>,
                {
                  picked,
                  toggle: (k, shift) => toggleWithRange(setPicked, pendingAnchorRef, pendingOrderKeys, k, shift),
                },
              );
            })}
          </ul>
        </section>
      )}
      {includedView.length > 0 && (
        <section ref={includedSecRef}>
          {!includedToolbarPinned && includedToolbar && (
            <div className="mb-1.5 border-b border-hairline pb-1.5 pt-1">{includedToolbar}</div>
          )}
          <ul className="space-y-2">
            {includedVisible.map((row) => {
              const key = includedRecordKey(row);
              if (row.decision !== "included") {
                return rowBody(
                  row,
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-micro text-l3">
                    <span>已移出</span>
                    <button
                      type="button"
                      disabled={busyKey === key || includingAll}
                      onClick={() => void confirmRow(row, "included", true)}
                      className="rounded-sm border border-field px-1.5 py-0.5 text-micro text-l2 hover:bg-hover hover:text-l1 disabled:opacity-50"
                    >
                      {busyKey === key ? "恢复中…" : "撤销"}
                    </button>
                  </div>,
                  null,
                  false,
                  true,
                );
              }
              const bTag = useBorderlineSplit ? borderlineTagByKey.get(key) : null;
              return rowBody(
                row,
                <div className="flex items-center gap-1.5">
                  {bTag && (
                    <span className="rounded bg-warn px-1.5 py-px text-micro text-warn-text">
                      {bTag}
                    </span>
                  )}
                  <button
                    type="button"
                    disabled={busyKey === key || includingAll}
                    onClick={() => void removeRow(row)}
                    title="改成排除，并从纳入清单和待获取里拿掉。笔记和引文不动。"
                    className="rounded-sm px-1.5 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1 disabled:opacity-50"
                  >
                    {busyKey === key ? "移出中…" : "移出"}
                  </button>
                </div>,
                {
                  picked: pickedIncluded,
                  toggle: (k, shift) => toggleWithRange(setPickedIncluded, includedAnchorRef, includedOrderKeys, k, shift),
                },
                true,
              );
            })}
          </ul>
          {useBorderlineSplit && (
            <button
              type="button"
              onClick={() => setClearExpanded((v) => !v)}
              aria-expanded={clearExpanded}
              className="mt-1.5 text-micro text-l3 hover:text-l1"
            >
              {clearExpanded
                ? `收起其余明确纳入（${borderlinePart.clear.length} 篇）`
                : `展开其余明确纳入（${borderlinePart.clear.length} 篇，上方先列 ${borderlinePart.borderline.length} 篇边界篇）`}
            </button>
          )}
          {includedFolded && (
            <button
              type="button"
              onClick={() => setIncludedAllOpen(true)}
              aria-expanded={false}
              className="mt-1 text-micro text-l3 hover:text-l1"
            >
              展开其余 {includedView.length - INCLUDED_PREVIEW} 篇
            </button>
          )}
          {!fill && !filtering && includedAllOpen && includedView.length > INCLUDED_PREVIEW + INCLUDED_FOLD_SLACK && (
            <button
              type="button"
              onClick={() => setIncludedAllOpen(false)}
              aria-expanded
              className="mt-1 text-micro text-l3 hover:text-l1"
            >
              收起，只看前 {INCLUDED_PREVIEW} 篇
            </button>
          )}
        </section>
      )}
      {excludedShown.length > 0 && (
        <section ref={excludedSecRef}>
          <button
            type="button"
            onClick={() => setExcludedOpen((open) => !open)}
            aria-expanded={excludedOpen}
            className="text-micro text-l3 hover:text-l1"
          >
            {excludedOpen ? "收起" : "展开"}已排除 {excludedShown.length}
            {excludedShown.length === excluded.length ? "" : ` / ${excluded.length}`}
          </button>
          {excludedOpen && (
            <ul className="mt-1 space-y-2">
              {excludedShown.map((row) => {
                const key = includedRecordKey(row);
                if (row.decision !== "excluded") {
                  return rowBody(
                    row,
                    <div className="mt-1 text-micro text-l3">
                      {row.decision === "pending" ? "已恢复为待确认（在上面「待确认」里拍板）" : "已纳入"}
                    </div>,
                    null,
                    false,
                    true,
                  );
                }
                return rowBody(
                  row,
                  <button
                    type="button"
                    disabled={busyKey === key || includingAll}
                    onClick={() => void restoreRow(row)}
                    title="改回待确认。待获取和两份 RIS 不自动写回，再次纳入才会补。"
                    className="rounded-sm px-1.5 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1 disabled:opacity-50"
                  >
                    恢复为待确认
                  </button>,
                  undefined,
                  true,
                );
              })}
            </ul>
          )}
        </section>
      )}
      </div>
    </div>
  );
});

function JournalBadges({
  metric,
  tableReady,
  loading,
}: {
  metric: JournalMetricsDto | null | undefined;
  tableReady: boolean | null;
  loading: boolean;
}) {
  if (tableReady !== true) return null;
  if (loading && metric === undefined) return null;
  if (!metric) return <span className="text-l4">未收录</span>;
  return (
    <span className="inline-flex flex-wrap gap-1">
      {metric.impactFactor && (
        <span className={`rounded-full px-1.5 py-px text-micro ${journalMetricTone("if")}`}>
          IF {metric.impactFactor}
        </span>
      )}
      {metric.casQuartile != null && (
        <span className={`rounded-full px-1.5 py-px text-micro ${journalMetricTone("quartile", metric.casQuartile)}`}>
          {metric.casQuartile}区
        </span>
      )}
      {metric.top && (
        <span className={`rounded-full px-1.5 py-px text-micro ${journalMetricTone("top")}`}>TOP</span>
      )}
      {!metric.impactFactor && metric.casQuartile == null && !metric.top && (
        <span className="text-l4">未收录</span>
      )}
    </span>
  );
}
