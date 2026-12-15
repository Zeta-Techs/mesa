import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { IS_WINDOWS } from "./hotkeys";
import { CARSI_URL, type FetchedFulltextDto } from "./inst-access";
import {
  cachedJournalMetric,
  forgetJournalMetrics,
  rememberJournalMetrics,
  type JournalMetricsDto,
  type JournalMetricsStatusDto,
} from "./lit-watch";
import { classifyToFetchItems, type FetchPriorityTier } from "./owner-inbox";
import { commitProjectLedger } from "./ledger-commit";
import { samePath } from "./path-utils";
import { pollEvery } from "./polling";
import { isBenignMissingLedgerError } from "./research-checklist";
import { isStepSavedToRoot, resolveLedgerWriteRoot } from "./research-signoff";
import { safeListen } from "./safe-listen";
import {
  doiFromToFetchUrl,
  isToFetchSkipped,
  missingToFetchCount,
  parseToFetchItems,
  readToFetchSkipped,
  recalledToFetchDone,
  rememberToFetchDone,
  resolvePaywallStepTarget,
  toFetchItemKey,
  toFetchSavedCount,
  toFetchSkippedCount,
  type PaywallStepTarget,
  type ToFetchItem,
} from "./step-flow";
import { matchesPriorityFetch } from "./step-next-actions";
import { useAppStore } from "./store";
import { toast } from "./toast";
import { notifyProjectChecklistChanged } from "./use-research-checklist";
import type {
  ProjectConfigReadDto,
  WorkspaceDriftDto,
  WorkspaceDto,
  WorkspaceHealthDto,
} from "./types";

/** 待获取清单展开状态的持久化（按项目记忆，localStorage 客户端偏好） */
const paywallListOpenKey = (root: string) => `ccode.paywallListOpen:${root}`;

export function readPaywallListOpen(root: string): boolean {
  try {
    return localStorage.getItem(paywallListOpenKey(root)) === "1";
  } catch {
    return false;
  }
}

export function writePaywallListOpen(root: string, open: boolean): void {
  try {
    localStorage.setItem(paywallListOpenKey(root), open ? "1" : "0");
  } catch {
    /* 隐私模式写不进就只靠本次 */
  }
}

/** 切去文件预览再回来：记住刚才聚焦的那一行和清单滚动位置 */
const toFetchFocusKey = (root: string) => `ccode.toFetchFocus:${root}`;
const toFetchScrollKey = (root: string) => `ccode.toFetchScroll:${root}`;
const toFetchPageScrollKey = (root: string) => `ccode.toFetchPageScroll:${root}`;

export function readToFetchFocus(root: string): number | null {
  try {
    const n = Number(sessionStorage.getItem(toFetchFocusKey(root)));
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export function writeToFetchFocus(root: string, line: number | null): void {
  try {
    if (line == null) sessionStorage.removeItem(toFetchFocusKey(root));
    else sessionStorage.setItem(toFetchFocusKey(root), String(line));
  } catch {
    /* 隐私模式写不进就只靠本次 */
  }
}

export function readToFetchScroll(root: string): number | null {
  try {
    const n = Number(sessionStorage.getItem(toFetchScrollKey(root)));
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

export function writeToFetchScroll(root: string, top: number): void {
  try {
    sessionStorage.setItem(toFetchScrollKey(root), String(Math.round(top)));
  } catch {
    /* 隐私模式写不进就只靠本次 */
  }
}

export function readToFetchPageScroll(root: string): number | null {
  try {
    const n = Number(sessionStorage.getItem(toFetchPageScrollKey(root)));
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

export function writeToFetchPageScroll(root: string, top: number): void {
  try {
    sessionStorage.setItem(toFetchPageScrollKey(root), String(Math.round(top)));
  } catch {
    /* 隐私模式写不进就只靠本次 */
  }
}

export function rememberToFetchPlace(
  scrollRoot: string,
  ul: HTMLUListElement | null,
  pageScrollRoot?: string,
): void {
  if (!ul) return;
  writeToFetchScroll(scrollRoot, ul.scrollTop);
  if (pageScrollRoot) {
    const pane = ul.closest("[data-project-main-scroll]");
    if (pane instanceof HTMLElement) writeToFetchPageScroll(pageScrollRoot, pane.scrollTop);
  }
}

export interface PaywallListState {
  text: string | null;
  error: string | null;
  from: string | null;
  root?: string | null;
  revision?: string | null;
}

export interface PaywallPriorityFilter {
  label: string;
  dois: string[];
  keys: string[];
}

export const paywallListCache = new Map<string, PaywallListState>();

const sameStringSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a === b || (a.size === b.size && [...a].every((x) => b.has(x)));

const sameStringRecord = (a: Record<number, string>, b: Record<number, string>) => {
  if (a === b) return true;
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  return ak.length === bk.length && ak.every((k) => a[Number(k)] === b[Number(k)]);
};

const samePaywallList = (a: PaywallListState, b: PaywallListState) =>
  a.text === b.text &&
  a.error === b.error &&
  a.from === b.from &&
  (a.root ?? null) === (b.root ?? null) &&
  (a.revision ?? null) === (b.revision ?? null);

export function cachedPaywallMetricsFor(text: string | null): Map<number, JournalMetricsDto | null> {
  const out = new Map<number, JournalMetricsDto | null>();
  if (!text) return out;
  for (const item of parseToFetchItems(text)) {
    if (!item.url) continue;
    const hit = cachedJournalMetric(item.url);
    if (hit !== undefined) out.set(item.line, hit);
  }
  return out;
}

export async function loadPaywallListSnapshot(
  projectPath: string,
  dataWs: WorkspaceDto | undefined,
): Promise<PaywallListState> {
  const liveWs = dataWs && dataWs.status === "active" && !dataWs.mergedAt ? dataWs : undefined;
  const candidates = liveWs
    ? [
        {
          path: `${liveWs.worktreePath}/papers/to-fetch.md`,
          root: liveWs.worktreePath,
          from: "步骤工作区",
        },
        {
          path: `${projectPath}/papers/to-fetch.md`,
          root: projectPath,
          from: "项目根",
        },
      ]
    : [
        {
          path: `${projectPath}/papers/to-fetch.md`,
          root: projectPath,
          from: "项目根",
        },
      ];
  for (const c of candidates) {
    try {
      const p = await invoke<{
        text: string;
        truncated?: boolean;
        revision?: string | null;
        readOnlyReason?: string | null;
      }>("read_research_ledger", {
        path: c.path,
        root: c.root,
      });
      if (p.truncated || p.readOnlyReason) {
        return {
          text: null,
          error: p.readOnlyReason || `待获取清单文件超过大小上限被截断：${c.path}`,
          from: c.from,
          root: c.root,
          revision: null,
        };
      }
      return {
        text: p.text,
        error: null,
        from: c.from,
        root: c.root,
        revision: p.revision ?? null,
      };
    } catch (err) {
      if (!isBenignMissingLedgerError(err)) {
        const msg = err instanceof Error ? err.message : String(err ?? "");
        return {
          text: null,
          error: msg.trim() || `读取待获取清单失败：${c.path}`,
          from: c.from,
          root: c.root,
          revision: null,
        };
      }
      // 良性不存在时尝试下一个候选根
    }
  }
  return {
    text: null,
    error: "还没找到 papers/to-fetch.md——agent 筛完会在步骤工作区生成缺全文清单（评审合并后进项目根）",
    from: null,
    root: null,
    revision: null,
  };
}

/**
 * 向后端实时重读项目配置与检索步工作区状态，按与项目页 `ProjectGroup` / `StepFlow` 及 `loadPendingConfirmTarget`
 * 完全相同的 `deriveStepStatus` → `stepStatusToRunStatus` 规则计算待获取全文清单目标。
 */
export async function loadPaywallTarget(
  projectRoot: string,
  stepName?: string,
): Promise<PaywallStepTarget | null> {
  const [cfgRead, rawWorkspaces] = await Promise.all([
    invoke<ProjectConfigReadDto>("read_project_config", { path: projectRoot }),
    invoke<WorkspaceDto[] | null>("list_workspaces"),
  ]);
  const allWorkspaces = Array.isArray(rawWorkspaces) ? rawWorkspaces : [];
  const mine = allWorkspaces.filter((w) => samePath(w.repoPath, projectRoot, IS_WINDOWS));
  const steps = cfgRead?.config?.steps ?? [];
  const candidateWs = mine.filter((w) => w.status === "active");

  const [healthPairs, driftPairs] = await Promise.all([
    Promise.all(
      candidateWs.map(async (ws) => {
        const h = await invoke<WorkspaceHealthDto | null>("workspace_health", { id: ws.id }).catch(
          () => null,
        );
        return [ws.id, h ?? undefined] as const;
      }),
    ),
    Promise.all(
      candidateWs.map(async (ws) => {
        const d = await invoke<WorkspaceDriftDto | null>("workspace_drift", { id: ws.id }).catch(
          () => null,
        );
        return [ws.id, d ?? undefined] as const;
      }),
    ),
  ]);

  return resolvePaywallStepTarget({
    projectRoot,
    steps,
    workspaces: mine,
    health: Object.fromEntries(healthPairs),
    drift: Object.fromEntries(driftPairs),
    liveInputs: useAppStore.getState().terminalRunInputs,
    stepName,
    isWindows: IS_WINDOWS,
  });
}

export interface UsePaywallListOptions {
  projectPath: string;
  dataWs: WorkspaceDto | undefined;
  /** 是否启用（外部已传入现成 controller 时内部兜底 hook 传 false，零副作用） */
  enabled?: boolean;
  /** 行内清单是否处于展开态 */
  inlineOpen?: boolean;
  /** 大窗是否处于打开态 */
  modalOpen?: boolean;
  /** 挂载时若未展开是否也预读清单（如 StepFlow humanOnly 模式） */
  preloadOnMount?: boolean;
  /** 即使清单未展开，已有文本时也刷新 papers/ 匹配进度（如存在 fetch_pdf 后续建议） */
  preloadProgress?: boolean;
  /** 外部刷新键（变化时重读待获取清单） */
  refreshKey?: string;
  /** 每次写入/变更操作（拖入匹配 PDF、手动关联 PDF、标记跳过/恢复）前的重验钩子 */
  beforeWrite?: (ctx: {
    projectRoot: string;
    worktreePath: string | null;
  }) => Promise<boolean> | boolean;
  /** 新 PDF 落入 papers/ 并被匹配到时的回调 */
  onPdfAdded?: () => void;
  /** 待获取状态变化（新增匹配 PDF 或跳过集合变更）时的同步回调 */
  onChanged?: () => void;
  /** 打开 papers/ 目录报错时的外部承接回调（如 StepFlow 写入同步结果提示） */
  onOpenPapersError?: (message: string) => void;
}

export function usePaywallList({
  projectPath,
  dataWs,
  enabled = true,
  inlineOpen = false,
  modalOpen = false,
  preloadOnMount = false,
  preloadProgress = false,
  refreshKey = "",
  beforeWrite,
  onPdfAdded,
  onChanged,
  onOpenPapersError,
}: UsePaywallListOptions) {
  const paywallCacheKey = `${projectPath}\n${dataWs?.worktreePath ?? ""}`;
  const initialPaywallList =
    paywallListCache.get(paywallCacheKey) ??
    paywallListCache.get(projectPath) ?? { text: null, error: null, from: null };

  const [paywallQuery, setPaywallQuery] = useState("");
  const [paywallOnlyMissing, setPaywallOnlyMissing] = useState(false);
  const [paywallTierFilter, setPaywallTierFilter] = useState<"all" | FetchPriorityTier>("all");
  const [outlineTextForFetch, setOutlineTextForFetch] = useState<string>("");
  const [paywallPriority, setPaywallPriority] = useState<PaywallPriorityFilter | null>(null);
  const [paywallOnlyPriority, setPaywallOnlyPriority] = useState(false);
  const [paywallSort, setPaywallSort] = useState<"listed" | "if-desc" | "added-desc">("listed");
  const [paywallMetrics, setPaywallMetrics] = useState<Map<number, JournalMetricsDto | null>>(
    () => cachedPaywallMetricsFor(initialPaywallList.text),
  );
  const [paywallMetricsLoading, setPaywallMetricsLoading] = useState(false);
  const [paywallList, setPaywallList] = useState<PaywallListState>(initialPaywallList);
  const [toFetchBusy, setToFetchBusy] = useState<
    Record<number, { status: "busy" | "ok" | "error"; note?: string }>
  >({});
  const [toFetchDone, setToFetchDone] = useState<Record<number, string>>(() =>
    projectPath ? recalledToFetchDone(projectPath) : {},
  );
  const [toFetchSkipped, setToFetchSkipped] = useState<Set<string>>(() =>
    projectPath ? readToFetchSkipped(projectPath) : new Set(),
  );
  const [browserOpenErr, setBrowserOpenErr] = useState<string | null>(null);
  const [instLoginErr, setInstLoginErr] = useState<string | null>(null);
  const [dropNote, setDropNote] = useState<string | null>(null);
  const [browserSpotlight, setBrowserSpotlight] = useState<number | null>(() =>
    projectPath ? readToFetchFocus(projectPath) : null,
  );
  const browserSpotlightAwayRef = useRef(false);

  const mountedRef = useRef(true);
  const sessionGenRef = useRef(0);
  const projectPathRef = useRef(projectPath);
  projectPathRef.current = projectPath;
  const dataWsRef = useRef(dataWs);
  dataWsRef.current = dataWs;
  const beforeWriteRef = useRef(beforeWrite);
  beforeWriteRef.current = beforeWrite;
  const onPdfAddedRef = useRef(onPdfAdded);
  onPdfAddedRef.current = onPdfAdded;
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const onOpenPapersErrorRef = useRef(onOpenPapersError);
  onOpenPapersErrorRef.current = onOpenPapersError;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionGenRef.current += 1;
    };
  }, []);

  const prevProjectRef = useRef(projectPath);
  const prevCacheKeyRef = useRef(paywallCacheKey);

  // 切项目或切换工作区副本时递增会话代次，丢弃旧项目迟到响应并重置跨项目筛选态（A08）
  useEffect(() => {
    const projectChanged = !samePath(prevProjectRef.current, projectPath, IS_WINDOWS);
    const cacheKeyChanged = prevCacheKeyRef.current !== paywallCacheKey;
    if (!projectChanged && !cacheKeyChanged) return;
    sessionGenRef.current += 1;
    prevProjectRef.current = projectPath;
    prevCacheKeyRef.current = paywallCacheKey;

    const cached =
      paywallListCache.get(paywallCacheKey) ??
      paywallListCache.get(projectPath) ?? { text: null, error: null, from: null };
    setPaywallList((cur) => (samePaywallList(cur, cached) ? cur : cached));
    setPaywallMetrics(cachedPaywallMetricsFor(cached.text));
    setPaywallMetricsLoading(false);

    if (projectChanged) {
      setPaywallQuery("");
      setPaywallOnlyMissing(false);
      setPaywallTierFilter("all");
      setOutlineTextForFetch("");
      setPaywallPriority(null);
      setPaywallOnlyPriority(false);
      setPaywallSort("listed");
      setToFetchBusy({});
      setBrowserOpenErr(null);
      setInstLoginErr(null);
      setDropNote(null);
      setBrowserSpotlight(projectPath ? readToFetchFocus(projectPath) : null);
      setToFetchDone(projectPath ? recalledToFetchDone(projectPath) : {});
      const nextSkipped = projectPath ? readToFetchSkipped(projectPath) : new Set<string>();
      setToFetchSkipped((cur) => (sameStringSet(cur, nextSkipped) ? cur : nextSkipped));
      prevToFetchCountRef.current = -1;
    }
  }, [projectPath, paywallCacheKey]);

  const toFetchItems = useMemo(
    () => (paywallList.text ? parseToFetchItems(paywallList.text) : []),
    [paywallList.text],
  );

  const paywallSavedCount = useMemo(
    () => toFetchSavedCount(toFetchItems, toFetchDone),
    [toFetchItems, toFetchDone],
  );

  const paywallSkippedCount = useMemo(
    () => toFetchSkippedCount(toFetchItems, toFetchDone, toFetchSkipped),
    [toFetchItems, toFetchDone, toFetchSkipped],
  );

  const missingCount = useMemo(
    () =>
      paywallList.text
        ? missingToFetchCount(paywallList.text, toFetchDone, toFetchSkipped)
        : 0,
    [paywallList.text, toFetchDone, toFetchSkipped],
  );

  const paywallPriorityMatchSet = useMemo(() => {
    const out = new Set<number>();
    if (!paywallPriority) return out;
    for (const item of toFetchItems) {
      if (matchesPriorityFetch(item, paywallPriority.dois, paywallPriority.keys)) {
        out.add(item.line);
      }
    }
    return out;
  }, [toFetchItems, paywallPriority]);

  const classifiedToFetchMap = useMemo(() => {
    const classified = classifyToFetchItems(toFetchItems, {
      outlineMd: outlineTextForFetch,
      priorityLines: paywallPriorityMatchSet,
    });
    return {
      list: classified,
      byLine: new Map(classified.map((c) => [c.item.line, c])),
      counts: {
        must: classified.filter((c) => c.tier === "must").length,
        recommended: classified.filter((c) => c.tier === "recommended").length,
        optional: classified.filter((c) => c.tier === "optional").length,
      },
    };
  }, [toFetchItems, outlineTextForFetch, paywallPriorityMatchSet]);

  const visibleToFetchItems = useMemo(() => {
    const terms = paywallQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const filtered = toFetchItems.filter((item) => {
      const done = item.done || Boolean(toFetchDone[item.line]);
      const skipped = !done && isToFetchSkipped(item, toFetchSkipped);
      if (paywallOnlyMissing && (done || skipped)) return false;
      if (
        paywallOnlyPriority &&
        paywallPriorityMatchSet.size > 0 &&
        !paywallPriorityMatchSet.has(item.line)
      ) {
        return false;
      }
      if (paywallTierFilter !== "all") {
        const tier = classifiedToFetchMap.byLine.get(item.line)?.tier;
        if (tier !== paywallTierFilter) return false;
      }
      if (terms.length > 0) {
        const hay = `${item.title} ${item.venue} ${item.url}`.toLowerCase();
        if (!terms.every((t) => hay.includes(t))) return false;
      }
      return true;
    });
    const scoreOf = (line: number) => {
      const raw = paywallMetrics.get(line)?.impactFactor;
      const n = raw ? Number.parseFloat(raw) : Number.NaN;
      return Number.isFinite(n) ? n : -1;
    };
    const compare = (a: ToFetchItem, b: ToFetchItem) => {
      if (paywallPriorityMatchSet.size > 0) {
        const pa = paywallPriorityMatchSet.has(a.line) ? 0 : 1;
        const pb = paywallPriorityMatchSet.has(b.line) ? 0 : 1;
        if (pa !== pb) return pa - pb;
      }
      if (paywallSort === "listed") return a.line - b.line;
      if (paywallSort === "if-desc") {
        const diff = scoreOf(b.line) - scoreOf(a.line);
        return diff !== 0 ? diff : a.line - b.line;
      }
      const ad = a.addedOn ?? "";
      const bd = b.addedOn ?? "";
      if (ad !== bd) return bd.localeCompare(ad);
      return a.line - b.line;
    };
    if (paywallSort === "listed" && paywallPriorityMatchSet.size === 0) return filtered;
    return [...filtered].sort(compare);
  }, [
    toFetchItems,
    toFetchDone,
    toFetchSkipped,
    paywallQuery,
    paywallOnlyMissing,
    paywallOnlyPriority,
    paywallTierFilter,
    classifiedToFetchMap,
    paywallPriorityMatchSet,
    paywallSort,
    paywallMetrics,
  ]);

  const toFetchProbeRef = useRef<{ text: string | null; items: ToFetchItem[] }>({
    text: null,
    items: [],
  });
  toFetchProbeRef.current = { text: paywallList.text, items: toFetchItems };
  const paywallListRef = useRef(paywallList);
  paywallListRef.current = paywallList;
  const toFetchBusyRef = useRef(toFetchBusy);
  toFetchBusyRef.current = toFetchBusy;
  const toFetchSkippedRef = useRef(toFetchSkipped);
  toFetchSkippedRef.current = toFetchSkipped;

  const verifyCanWrite = useCallback(async (expectedGen: number, expectedProject: string) => {
    if (!mountedRef.current || expectedGen !== sessionGenRef.current) return false;
    if (!samePath(projectPathRef.current, expectedProject, IS_WINDOWS)) return false;
    if (!beforeWriteRef.current) return true;
    const ok = await beforeWriteRef.current({
      projectRoot: expectedProject,
      worktreePath: dataWsRef.current?.worktreePath ?? null,
    });
    if (!ok) return false;
    if (!mountedRef.current || expectedGen !== sessionGenRef.current) return false;
    if (!samePath(projectPathRef.current, expectedProject, IS_WINDOWS)) return false;
    return true;
  }, []);

  const loadPaywallList = useCallback(async () => {
    const targetProject = projectPathRef.current;
    const targetWs = dataWsRef.current;
    if (!targetProject) return;
    const gen = sessionGenRef.current;
    const cacheKey = `${targetProject}\n${targetWs?.worktreePath ?? ""}`;
    const next = await loadPaywallListSnapshot(targetProject, targetWs);
    if (!mountedRef.current || gen !== sessionGenRef.current) return;
    if (!samePath(projectPathRef.current, targetProject, IS_WINDOWS)) return;
    paywallListCache.set(cacheKey, next);
    if (next.text != null) paywallListCache.set(targetProject, next);
    setPaywallList((cur) => (samePaywallList(cur, next) ? cur : next));
    void invoke<{ text: string } | null>("read_file_preview", {
      path: `${targetProject.replace(/[\\/]+$/, "")}/outline.md`,
      root: targetProject,
    })
      .then((res) => {
        if (mountedRef.current && gen === sessionGenRef.current) {
          setOutlineTextForFetch(res?.text ?? "");
        }
      })
      .catch(() => {
        if (mountedRef.current && gen === sessionGenRef.current) {
          setOutlineTextForFetch("");
        }
      });
  }, []);

  const prevToFetchCountRef = useRef(-1);
  const refreshToFetchProgress = useCallback(() => {
    const targetProject = projectPathRef.current;
    const { text, items } = toFetchProbeRef.current;
    if (!targetProject || !text || !items.length) return;
    const gen = sessionGenRef.current;
    void invoke<(string | null)[] | null>("to_fetch_progress", {
      projectRoot: targetProject,
      items: items.map((it) => ({ title: it.title, url: it.url })),
    })
      .then((names) => {
        if (!mountedRef.current || gen !== sessionGenRef.current) return;
        if (!samePath(projectPathRef.current, targetProject, IS_WINDOWS)) return;
        const map: Record<number, string> = {};
        if (Array.isArray(names)) {
          names.forEach((n, i) => {
            const it = items[i];
            if (n && it) map[it.line] = n;
          });
        }
        rememberToFetchDone(targetProject, map);
        setToFetchDone((cur) => (sameStringRecord(cur, map) ? cur : map));
        const count = Object.keys(map).length;
        if (prevToFetchCountRef.current >= 0 && prevToFetchCountRef.current !== count) {
          onPdfAddedRef.current?.();
          onChangedRef.current?.();
        }
        prevToFetchCountRef.current = count;
      })
      .catch(() => {});
  }, []);

  const loadPaywallMetrics = useCallback(async (text: string) => {
    const gen = sessionGenRef.current;
    const items = parseToFetchItems(text).filter((item) => item.venue || item.url);
    if (items.length === 0) {
      if (mountedRef.current && gen === sessionGenRef.current) setPaywallMetrics(new Map());
      return;
    }
    const needsRemote = items.some((item) => !item.venue && item.url);
    if (needsRemote && mountedRef.current && gen === sessionGenRef.current) {
      setPaywallMetricsLoading(true);
    }
    try {
      const status = await invoke<JournalMetricsStatusDto | null>("journal_metrics_status");
      if (!mountedRef.current || gen !== sessionGenRef.current) return;
      if (!status?.available) {
        setPaywallMetrics(new Map());
        return;
      }
      const queries = items.map((item) => ({
        venue: item.venue,
        issn: "",
        doi: item.url,
      }));
      const next = new Map<number, JournalMetricsDto | null>();
      const pending: { line: number; query: (typeof queries)[number] }[] = [];
      items.forEach((item, index) => {
        const hit = cachedJournalMetric(queries[index]?.doi ?? "");
        if (hit !== undefined) next.set(item.line, hit);
        else pending.push({ line: item.line, query: queries[index]! });
      });
      if (pending.length > 0) {
        const found = await invoke<(JournalMetricsDto | null)[] | null>("lookup_journal_metrics", {
          queries: pending.map((row) => row.query),
        });
        if (!mountedRef.current || gen !== sessionGenRef.current) return;
        const safeFound = Array.isArray(found) ? found : pending.map(() => null);
        rememberJournalMetrics(
          pending.map((row) => row.query),
          safeFound,
        );
        pending.forEach((row, index) => next.set(row.line, safeFound[index] ?? null));
      }
      if (mountedRef.current && gen === sessionGenRef.current) {
        setPaywallMetrics(next);
      }
    } catch {
      if (mountedRef.current && gen === sessionGenRef.current) {
        setPaywallMetrics(new Map());
      }
    } finally {
      if (mountedRef.current && gen === sessionGenRef.current) {
        setPaywallMetricsLoading(false);
      }
    }
  }, []);

  const toggleSkipToFetchItem = useCallback(
    (item: ToFetchItem) => {
      const key = toFetchItemKey(item);
      const targetProject = projectPathRef.current;
      if (!key || !targetProject) return;
      if (toFetchBusyRef.current[item.line]?.status === "busy") return;
      const gen = sessionGenRef.current;
      const currentlySkipped = isToFetchSkipped(item, toFetchSkippedRef.current);
      const nextAbstractOnly = !currentlySkipped;

      void (async () => {
        if (!(await verifyCanWrite(gen, targetProject))) return;
        const ws = dataWsRef.current;
        const savedToRoot = isStepSavedToRoot({
          workspaceStatus: ws?.status ?? null,
          mergedAt: ws?.mergedAt ?? null,
        });
        const writeRoot = resolveLedgerWriteRoot({
          projectRoot: targetProject,
          dataWsPath: ws?.worktreePath ?? null,
          saved: savedToRoot,
          workspaceStatus: ws?.status ?? null,
          mergedAt: ws?.mergedAt ?? null,
        });
        const cleanRoot = writeRoot.replace(/[\\/]+$/, "");
        const targetFilePath = `${cleanRoot}/papers/to-fetch.md`;

        setToFetchBusy((cur) => ({ ...cur, [item.line]: { status: "busy" } }));
        try {
          let expectedRevision =
            paywallListRef.current.root &&
            samePath(paywallListRef.current.root, writeRoot, IS_WINDOWS)
              ? (paywallListRef.current.revision ?? null)
              : null;
          if (!expectedRevision) {
            const latest = await invoke<{
              text: string;
              truncated?: boolean;
              revision?: string | null;
              readOnlyReason?: string | null;
            }>("read_research_ledger", {
              path: targetFilePath,
              root: writeRoot,
            });
            if (!mountedRef.current || gen !== sessionGenRef.current) return;
            if (!samePath(projectPathRef.current, targetProject, IS_WINDOWS)) return;
            if (latest.truncated || latest.readOnlyReason || !latest.revision) {
              throw new Error(latest.readOnlyReason || "无法读取待获取清单版本号，拒绝覆盖写入");
            }
            expectedRevision = latest.revision;
          }

          const updated = await invoke<{
            text: string;
            truncated: boolean;
            revision: string | null;
          }>("set_fetch_abstract_only", {
            path: targetFilePath,
            root: writeRoot,
            doi: doiFromToFetchUrl(item.url) ?? item.url ?? "",
            title: item.title,
            abstractOnly: nextAbstractOnly,
            expectedRevision,
          });
          if (!mountedRef.current || gen !== sessionGenRef.current) return;
          if (!samePath(projectPathRef.current, targetProject, IS_WINDOWS)) return;

          const nextState: PaywallListState = {
            text: updated.text,
            error: null,
            from: samePath(writeRoot, targetProject, IS_WINDOWS) ? "项目根" : "步骤工作区",
            root: writeRoot,
            revision: updated.revision ?? null,
          };
          const cacheKey = `${targetProject}\n${ws?.worktreePath ?? ""}`;
          paywallListCache.set(cacheKey, nextState);
          paywallListCache.set(targetProject, nextState);
          setPaywallList(nextState);
          setToFetchBusy((cur) => {
            if (!(item.line in cur)) return cur;
            const next = { ...cur };
            delete next[item.line];
            return next;
          });
          // 若该条来自旧 localStorage 只读兼容标记且本次点了「恢复」，同步清掉内存态（不写回 localStorage）
          if (!nextAbstractOnly && toFetchSkippedRef.current.has(key)) {
            setToFetchSkipped((prev) => {
              if (!prev.has(key)) return prev;
              const next = new Set(prev);
              next.delete(key);
              return next;
            });
          }
          if (savedToRoot && samePath(writeRoot, targetProject, IS_WINDOWS)) {
            void commitProjectLedger(targetProject, ["papers/to-fetch.md"]);
          }
          toast(
            nextAbstractOnly
              ? "已标为仅摘要并写入待获取清单（不计入缺全文，随时可恢复）"
              : "已恢复到待获取清单",
            "info",
          );
          notifyProjectChecklistChanged(targetProject);
          onChangedRef.current?.();
        } catch (err) {
          if (!mountedRef.current || gen !== sessionGenRef.current) return;
          if (!samePath(projectPathRef.current, targetProject, IS_WINDOWS)) return;
          const note = err instanceof Error ? err.message : String(err);
          setToFetchBusy((cur) => ({
            ...cur,
            [item.line]: { status: "error", note },
          }));
          toast(`修改仅摘要标记失败：${note}`, "error");
        }
      })();
    },
    [verifyCanWrite],
  );

  const matchDroppedPdf = useCallback(
    async (path: string) => {
      const targetProject = projectPathRef.current;
      if (!targetProject) return;
      const gen = sessionGenRef.current;
      const items = parseToFetchItems(toFetchProbeRef.current.text ?? "").filter(
        (item) => !item.done,
      );
      if (items.length === 0) {
        setDropNote("待获取清单是空的");
        return;
      }
      if (!(await verifyCanWrite(gen, targetProject))) return;
      setDropNote("正在按 PDF 标题对条目…");
      try {
        const res = await invoke<FetchedFulltextDto>("match_dropped_paper", {
          projectRoot: targetProject,
          sourcePath: path,
          items: items.map((item) => ({ title: item.title, url: item.url })),
        });
        if (!mountedRef.current || gen !== sessionGenRef.current) return;
        setDropNote(`已对上并保存：${res.name}`);
        refreshToFetchProgress();
        notifyProjectChecklistChanged(targetProject);
        onChangedRef.current?.();
      } catch (e) {
        if (mountedRef.current && gen === sessionGenRef.current) {
          setDropNote(String(e));
        }
      }
    },
    [refreshToFetchProgress, verifyCanWrite],
  );

  const attachToFetchItem = useCallback(
    async (item: ToFetchItem) => {
      const targetProject = projectPathRef.current;
      if (!targetProject) return;
      const gen = sessionGenRef.current;
      const selected = await openFileDialog({
        multiple: false,
        filters: [{ name: "PDF", extensions: ["pdf"] }],
      });
      if (!selected || typeof selected !== "string") return;
      if (!(await verifyCanWrite(gen, targetProject))) return;
      setToFetchBusy((cur) => ({ ...cur, [item.line]: { status: "busy" } }));
      try {
        const res = await invoke<FetchedFulltextDto>("attach_paper_pdf", {
          projectRoot: targetProject,
          sourcePath: selected,
          title: item.title,
        });
        if (!mountedRef.current || gen !== sessionGenRef.current) return;
        setToFetchBusy((cur) => ({
          ...cur,
          [item.line]: { status: "ok", note: `已关联：${res.name}` },
        }));
        refreshToFetchProgress();
        notifyProjectChecklistChanged(targetProject);
        onChangedRef.current?.();
      } catch (e) {
        if (mountedRef.current && gen === sessionGenRef.current) {
          setToFetchBusy((cur) => ({
            ...cur,
            [item.line]: { status: "error", note: String(e) },
          }));
        }
      }
    },
    [refreshToFetchProgress, verifyCanWrite],
  );

  const openPapersDir = useCallback(async () => {
    const targetProject = projectPathRef.current;
    if (!targetProject) return;
    try {
      await invoke("zotero_open_papers", { projectRoot: targetProject });
    } catch (e) {
      const msg = String(e);
      if (onOpenPapersErrorRef.current) onOpenPapersErrorRef.current(msg);
      else toast(msg, "error");
    }
  }, []);

  const openInstLogin = useCallback(async () => {
    setInstLoginErr(null);
    const appSettings = useAppStore.getState().settings;
    const url = (appSettings?.institutionalPrefix ?? "").trim();
    if (!url) {
      useAppStore.getState().setSettingsSectionReq("network");
      useAppStore.getState().setPage("settings");
      return;
    }
    try {
      await invoke("inst_browser_open", { url });
    } catch (e) {
      setInstLoginErr(String(e));
    }
  }, []);

  const openCarsiLogin = useCallback(() => {
    setInstLoginErr(null);
    void invoke("inst_browser_open", { url: CARSI_URL }).catch((e) => setInstLoginErr(String(e)));
  }, []);

  const focusToFetchLine = useCallback((line: number) => {
    const targetProject = projectPathRef.current;
    browserSpotlightAwayRef.current = false;
    setBrowserSpotlight(line);
    if (targetProject) writeToFetchFocus(targetProject, line);
  }, []);

  // 从浏览器下载切回窗口时平滑滚回刚才聚焦的文献行
  useEffect(() => {
    if (!enabled || browserSpotlight == null) return;
    const onHide = () => {
      browserSpotlightAwayRef.current = true;
    };
    const onBack = () => {
      if (!browserSpotlightAwayRef.current) return;
      browserSpotlightAwayRef.current = false;
      const el = document.querySelector(`[data-to-fetch-line="${browserSpotlight}"]`);
      el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    };
    const onVis = () => {
      if (document.visibilityState === "hidden") onHide();
      else onBack();
    };
    window.addEventListener("blur", onHide);
    window.addEventListener("focus", onBack);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("blur", onHide);
      window.removeEventListener("focus", onBack);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [enabled, browserSpotlight]);

  // 挂载首读与打开大窗时校对清单及跳过状态
  useEffect(() => {
    if (!enabled || !projectPath) return;
    if (inlineOpen || modalOpen || preloadOnMount) {
      const nextSkipped = readToFetchSkipped(projectPath);
      setToFetchSkipped((cur) => (sameStringSet(cur, nextSkipped) ? cur : nextSkipped));
      void loadPaywallList();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, projectPath, dataWs?.worktreePath, inlineOpen, modalOpen, preloadOnMount]);

  // 外部 refreshKey 翻转时重读清单
  const seenRefreshKeyRef = useRef(refreshKey);
  useEffect(() => {
    if (!enabled) return;
    if (seenRefreshKeyRef.current === refreshKey) return;
    seenRefreshKeyRef.current = refreshKey;
    if (paywallList.text != null || paywallList.error || inlineOpen || modalOpen) {
      void loadPaywallList();
    }
  }, [enabled, refreshKey, paywallList.text, paywallList.error, inlineOpen, modalOpen, loadPaywallList]);

  // 面板收起且大窗未开时清除旧的浏览器打开报错
  useEffect(() => {
    if (!enabled) return;
    if (!inlineOpen && !modalOpen) {
      setBrowserOpenErr(null);
      setDropNote(null);
    }
  }, [enabled, inlineOpen, modalOpen]);

  // 清单可见或存在 fetch_pdf 后续建议时刷新 papers/ 已存对照
  useEffect(() => {
    if (!enabled) return;
    if ((inlineOpen || modalOpen || preloadProgress) && paywallList.text) {
      refreshToFetchProgress();
    }
  }, [enabled, inlineOpen, modalOpen, preloadProgress, paywallList.text, refreshToFetchProgress]);

  // 清单展开或大窗打开时按需补齐期刊影响因子/分区指标
  useEffect(() => {
    if (!enabled) return;
    if ((inlineOpen || modalOpen) && paywallList.text) {
      void loadPaywallMetrics(paywallList.text);
    }
  }, [enabled, inlineOpen, modalOpen, paywallList.text, loadPaywallMetrics]);

  // 期刊指标表更新后重拉影响因子
  useEffect(() => {
    if (!enabled) return;
    const text = paywallList.text;
    if (!text) return;
    return safeListen("journal-metrics-updated", () => {
      forgetJournalMetrics();
      void loadPaywallMetrics(text);
    });
  }, [enabled, paywallList.text, loadPaywallMetrics]);

  // 浏览器扩展 / 机构中继落盘回执监听
  useEffect(() => {
    if (!enabled || !projectPath) return;
    const internals = (
      globalThis as { __TAURI_INTERNALS__?: { transformCallback?: unknown } }
    ).__TAURI_INTERNALS__;
    if (!internals?.transformCallback) return;
    return safeListen<{
      projectRoot?: string;
      title?: string;
      doi?: string;
      saved?: string;
    }>("inst-papers-changed", (e) => {
      if (!e.payload?.projectRoot || !samePath(e.payload.projectRoot, projectPath, IS_WINDOWS)) {
        return;
      }
      const title = (e.payload.title ?? "").trim();
      const doi = (e.payload.doi ?? "").trim().toLowerCase();
      const saved = (e.payload.saved ?? "").trim();
      if (saved && (title || doi)) {
        const { items } = toFetchProbeRef.current;
        const add: Record<number, string> = {};
        for (const it of items) {
          const want = it.title.replace(/[^0-9a-z\u4e00-\u9fff]/gi, "").toLowerCase();
          const have = title.replace(/[^0-9a-z\u4e00-\u9fff]/gi, "").toLowerCase();
          const short = Math.min(want.length, have.length);
          const titleHit = short >= 8 && (want.includes(have) || have.includes(want));
          const url = (it.url ?? "").toLowerCase();
          const doiHit = doi.length >= 8 && url.includes(doi);
          if (titleHit || doiHit) {
            add[it.line] = saved.endsWith(".pdf") ? saved : `${saved}.pdf`;
          }
        }
        if (Object.keys(add).length > 0) {
          setToFetchDone((cur) => {
            const next = { ...cur, ...add };
            rememberToFetchDone(projectPath, next);
            return next;
          });
        }
      }
      refreshToFetchProgress();
    });
  }, [enabled, projectPath, refreshToFetchProgress]);

  useEffect(() => {
    if (!enabled || !inlineOpen) return;
    return pollEvery(() => refreshToFetchProgress(), 2000);
  }, [enabled, inlineOpen, refreshToFetchProgress]);

  useEffect(() => {
    if (!enabled || !projectPath) return;
    const internals = (
      globalThis as { __TAURI_INTERNALS__?: { transformCallback?: unknown } }
    ).__TAURI_INTERNALS__;
    if (!internals?.transformCallback) return;
    let timer: number | undefined;
    const off = safeListen<{ projectRoot?: string }>("inst-pdf-relayed", (e) => {
      const root = e.payload?.projectRoot;
      if (!root || !samePath(root, projectPath, IS_WINDOWS)) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => refreshToFetchProgress(), 2500);
    });
    return () => {
      window.clearTimeout(timer);
      off();
    };
  }, [enabled, projectPath, refreshToFetchProgress]);

  return {
    projectPath,
    paywallQuery,
    setPaywallQuery,
    paywallOnlyMissing,
    setPaywallOnlyMissing,
    paywallTierFilter,
    setPaywallTierFilter,
    paywallPriority,
    setPaywallPriority,
    paywallOnlyPriority,
    setPaywallOnlyPriority,
    paywallSort,
    setPaywallSort,
    paywallMetrics,
    paywallMetricsLoading,
    paywallList,
    toFetchBusy,
    toFetchItems,
    toFetchDone,
    toFetchSkipped,
    paywallSavedCount,
    paywallSkippedCount,
    missingCount,
    paywallPriorityMatchSet,
    classifiedToFetchMap,
    visibleToFetchItems,
    browserOpenErr,
    setBrowserOpenErr,
    instLoginErr,
    setInstLoginErr,
    dropNote,
    setDropNote,
    browserSpotlight,
    focusToFetchLine,
    loadPaywallList,
    refreshToFetchProgress,
    toggleSkipToFetchItem,
    matchDroppedPdf,
    attachToFetchItem,
    openPapersDir,
    openInstLogin,
    openCarsiLogin,
  };
}

export type PaywallListController = ReturnType<typeof usePaywallList>;
