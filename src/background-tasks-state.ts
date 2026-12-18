/**
 * 后台任务与本地监听端口分路查询状态机（R04 / M08，配 tests/background-tasks-panel.test.ts）：
 * - 任务（`active_background_runs`）与端口（`list_listening_ports`）各自独立记录最后成功快照 `items`、`lastSuccessAt` 与 `error`；
 * - 单路查询失败只标记该路过期并保留其上次成功结果，另一路照常更新可用；
 * - 双路均失败或尚未首次成功时绝不展示「没有任务」空态，仅在对应来源确认成功返回空集时才展示空态；
 * - 切换项目（`scopeKey` 变化）立即清空旧项目缓存防串项目，且按 `scopeKey + reqSeq` 丢弃迟到乱序响应。
 */
import { pathKey, pathWithin, samePath } from "./path-utils.ts";

export type BackgroundTaskFilterKind = "all" | "subagents" | "tasks" | "ports";

export interface SourceQuerySnapshot<T> {
  items: T[];
  hasSucceeded: boolean;
  lastSuccessAt: number | null;
  error: string | null;
}

export interface BackgroundTasksSnapshot<TRun, TPort> {
  scopeKey: string;
  activeReqSeq: number;
  runs: SourceQuerySnapshot<TRun>;
  ports: SourceQuerySnapshot<TPort>;
}

export type SourceOutcome<T> =
  | { ok: true; items: T[] }
  | { ok: false; error: string };

export function createSourceQuerySnapshot<T>(): SourceQuerySnapshot<T> {
  return {
    items: [],
    hasSucceeded: false,
    lastSuccessAt: null,
    error: null,
  };
}

export function applySourceQuerySuccess<T>(
  prev: SourceQuerySnapshot<T>,
  items: T[],
  now: number,
): SourceQuerySnapshot<T> {
  const unchanged =
    prev.hasSucceeded &&
    prev.error === null &&
    prev.items.length === items.length &&
    JSON.stringify(prev.items) === JSON.stringify(items);
  return {
    items: unchanged ? prev.items : items,
    hasSucceeded: true,
    lastSuccessAt: now,
    error: null,
  };
}

export function applySourceQueryError<T>(
  prev: SourceQuerySnapshot<T>,
  error: string,
): SourceQuerySnapshot<T> {
  return {
    items: prev.items,
    hasSucceeded: prev.hasSucceeded,
    lastSuccessAt: prev.lastSuccessAt,
    error: error.trim() || "查询失败",
  };
}

/**
 * 将当前工作台目录归一到所属项目作用域键：
 * - 若落在已注册项目根内（含 `.ccode/workspaces/<step>` 步骤工作副本），统一归入该项目根，同项目切步不误清；
 * - 切到另一项目目录时产出新 `scopeKey`，触发旧项目缓存隔离。
 */
export function normalizeBackgroundScopeKey(
  candidates: readonly (string | null | undefined)[],
  projectPaths: readonly string[],
  isWindows: boolean,
): string {
  for (const raw of candidates) {
    const clean = raw?.trim();
    if (!clean || clean === "~") continue;
    let bestProject: string | null = null;
    for (const proj of projectPaths) {
      const p = proj?.trim();
      if (!p) continue;
      if (samePath(clean, p, isWindows) || pathWithin(clean, p, isWindows)) {
        if (!bestProject || p.length > bestProject.length) {
          bestProject = p;
        }
      }
    }
    const anchor = bestProject ?? clean;
    const key = pathKey(anchor, isWindows);
    if (key) return key;
  }
  return "__global__";
}

/** 按当前项目目录集过滤无头后台运行，避免其他项目的后台 Run 混入当前项目右栏 */
export function filterRunsForScope<
  TRun extends { projectRoot?: string | null; cwd?: string | null },
>(
  runs: readonly TRun[],
  roots: readonly string[],
  isWindows: boolean,
): TRun[] {
  const validRoots = roots.map((r) => r.trim()).filter((r) => r && r !== "~");
  if (validRoots.length === 0) return [...runs];
  return runs.filter((run) => {
    const pr = run.projectRoot?.trim() || "";
    const rc = run.cwd?.trim() || "";
    if (!pr && !rc) return true;
    return validRoots.some((root) => {
      if (
        pr &&
        (samePath(pr, root, isWindows) ||
          pathWithin(pr, root, isWindows) ||
          pathWithin(root, pr, isWindows))
      ) {
        return true;
      }
      if (
        rc &&
        (samePath(rc, root, isWindows) ||
          pathWithin(rc, root, isWindows) ||
          pathWithin(root, rc, isWindows))
      ) {
        return true;
      }
      return false;
    });
  });
}

export function createBackgroundTasksSnapshot<TRun, TPort>(
  scopeKey = "__global__",
): BackgroundTasksSnapshot<TRun, TPort> {
  return {
    scopeKey,
    activeReqSeq: 0,
    runs: createSourceQuerySnapshot<TRun>(),
    ports: createSourceQuerySnapshot<TPort>(),
  };
}

/** 切换项目作用域时立即清空旧项目的任务/端口缓存并推进请求代次，防止跨项目串数据 */
export function syncBackgroundTasksScope<TRun, TPort>(
  state: BackgroundTasksSnapshot<TRun, TPort>,
  nextScopeKey: string,
): BackgroundTasksSnapshot<TRun, TPort> {
  const cleanKey = nextScopeKey.trim() || "__global__";
  if (state.scopeKey === cleanKey) return state;
  return {
    scopeKey: cleanKey,
    activeReqSeq: state.activeReqSeq + 1,
    runs: createSourceQuerySnapshot<TRun>(),
    ports: createSourceQuerySnapshot<TPort>(),
  };
}

export function beginBackgroundTasksRefresh<TRun, TPort>(
  state: BackgroundTasksSnapshot<TRun, TPort>,
  scopeKey: string,
): {
  next: BackgroundTasksSnapshot<TRun, TPort>;
  reqSeq: number;
  scopeKey: string;
} {
  const synced = syncBackgroundTasksScope(state, scopeKey);
  const reqSeq = synced.activeReqSeq + 1;
  return {
    scopeKey: synced.scopeKey,
    reqSeq,
    next: {
      ...synced,
      activeReqSeq: reqSeq,
    },
  };
}

/**
 * 合入一次双路刷新结果：
 * - 若 `scopeKey` 不一致或 `reqSeq < state.activeReqSeq`（跨项目或乱序慢响应），直接丢弃；
 * - 单路失败保留该路 `lastGood` 结果与 `lastSuccessAt`，另一路正常落新值。
 */
export function applyBackgroundTasksRefreshResult<TRun, TPort>(
  state: BackgroundTasksSnapshot<TRun, TPort>,
  input: {
    scopeKey: string;
    reqSeq: number;
    now: number;
    runsResult: SourceOutcome<TRun>;
    portsResult: SourceOutcome<TPort>;
  },
): BackgroundTasksSnapshot<TRun, TPort> {
  if (input.scopeKey !== state.scopeKey || input.reqSeq < state.activeReqSeq) {
    return state;
  }
  const nextRuns = input.runsResult.ok
    ? applySourceQuerySuccess(state.runs, input.runsResult.items, input.now)
    : applySourceQueryError(state.runs, input.runsResult.error);
  const nextPorts = input.portsResult.ok
    ? applySourceQuerySuccess(state.ports, input.portsResult.items, input.now)
    : applySourceQueryError(state.ports, input.portsResult.error);
  return {
    ...state,
    runs: nextRuns,
    ports: nextPorts,
  };
}

export function formatLastSuccessTime(ts: number | null): string | null {
  if (ts === null || !Number.isFinite(ts) || ts <= 0) return null;
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function summarizeBackgroundTasksError<TRun, TPort>(
  runs: Pick<SourceQuerySnapshot<TRun>, "error" | "lastSuccessAt">,
  ports: Pick<SourceQuerySnapshot<TPort>, "error" | "lastSuccessAt">,
  filter: BackgroundTaskFilterKind = "all",
): string | null {
  const checkRuns = filter === "all" || filter === "tasks";
  const checkPorts = filter === "all" || filter === "ports";
  const runErr = checkRuns ? runs.error : null;
  const portErr = checkPorts ? ports.error : null;
  if (!runErr && !portErr) return null;
  if (runErr && portErr) {
    return `后台任务与监听端口查询均失败：任务（${runErr}）；端口（${portErr}）`;
  }
  if (runErr) {
    const last = formatLastSuccessTime(runs.lastSuccessAt);
    return `后台任务查询失败${last ? `（展示 ${last} 最后成功结果）` : ""}：${runErr}`;
  }
  const last = formatLastSuccessTime(ports.lastSuccessAt);
  return `本地端口查询失败${last ? `（展示 ${last} 最后成功结果）` : ""}：${portErr}`;
}

/** 只有被筛选覆盖的查询通道真正成功且无可见条目时，才允许显示「没有任务」空态 */
export function canShowBackgroundEmptyState(input: {
  filter: BackgroundTaskFilterKind;
  hasVisibleItems: boolean;
  loading: boolean;
  runs?: Pick<SourceQuerySnapshot<unknown>, "hasSucceeded" | "error"> | null;
  ports?: Pick<SourceQuerySnapshot<unknown>, "hasSucceeded" | "error"> | null;
  fallbackError?: string | null;
}): boolean {
  if (input.hasVisibleItems) return false;
  if (input.fallbackError) return false;
  const runsOk = input.runs ? input.runs.hasSucceeded && !input.runs.error : !input.loading;
  const portsOk = input.ports ? input.ports.hasSucceeded && !input.ports.error : !input.loading;
  if (input.filter === "subagents") return true;
  if (input.filter === "tasks") return runsOk;
  if (input.filter === "ports") return portsOk;
  return runsOk && portsOk;
}
