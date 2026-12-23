/**
 * 科研主对话原生回执卡宿主与本地跟进控制器
 * （T11，对应 docs/design-research-main-chat.md §03、§07、§09 T11、§11 A24/A25）：
 * - 回执仅作为 Mesa 原生界面卡片渲染于主对话时间线上方，带 `Mesa` 系统标识、发生时间、来源链接与对应动作，
 *   绝不写入任何 CLI 会话文件（`.jsonl` 等）、绝不冒充模型消息气泡；
 * - 单纯跟进与「核对」全程只调本地只读查询与回执台账命令，零模型调用、零自动重跑、零自动开标签或建工作区；
 * - 有本机事件时 250ms 去抖即时刷新（< 2 秒），存在活跃后台任务且当前可见未收起时每 15 秒有限复核，空闲或收起/隐藏时立即停表。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  HelpCircle,
  RefreshCw,
  SearchCheck,
  X,
} from "lucide-react";
import { IS_WINDOWS } from "../hotkeys";
import {
  foldSettledReceipts,
  FOLLOWUP_ACTIVE_RECHECK_MS,
  FOLLOWUP_EVENT_DEBOUNCE_MS,
  deriveMainChatFollowupEvents,
  isMainChatRunRecord,
  type FollowupWsHealthInput,
  type MainChatReceiptDto,
  type MainChatReceiptInputDto,
  type MainChatReceiptKind,
  type MainChatReceiptListDto,
} from "../main-chat-followup";
import { pathKey, samePath } from "../path-utils";
import { isProjectMainKeyFor } from "../quick-chat";
import { safeListen } from "../safe-listen";
import { useAppStore } from "../store";
import {
  formatRevisitTimestamp,
  getInlineTaskBlocks,
  setInlineTaskBlockExpanded,
} from "../task-revisit";
import type {
  HelpRequestDto,
  ProjectConfigReadDto,
  ProjectDto,
  RunDto,
  SchedulerRunDonePayload,
  SessionMetaDto,
  WorkspaceDto,
  WorkspaceHealthDto,
} from "../types";
import {
  notifyProjectChecklistChanged,
  requestResearchPaneTab,
} from "../use-research-checklist";
import { resolveProjectEntryRoute } from "../workspace-flow";
import {
  compactPrimaryActionClass,
  quietActionClass,
  secondaryActionClass,
} from "./PageFrame";

interface WorkspaceTaskMdPreview {
  exists?: boolean;
  text?: string | null;
}

const inFlightFollowupByProject = new Map<string, Promise<void>>();
const manualTriggerListeners = new Map<string, Set<() => Promise<void>>>();
const notifiedSeqListeners = new Map<string, Set<(seqs: readonly number[]) => void>>();

/** 供发送拦截层在调 `main_chat_state_delta` 前等待当前在途跟进入账完成，避免漏带刚到达的回执 */
export async function awaitInFlightMainChatFollowup(projectRoot: string): Promise<void> {
  const key = pathKey(projectRoot, IS_WINDOWS);
  if (!key) return;
  const pending = inFlightFollowupByProject.get(key);
  if (pending) {
    await pending.catch(() => {});
  }
}

/** 供测试或外部本机事件确定性触发一次主对话跟进复核（不依赖墙钟等待） */
export async function triggerMainChatFollowupCheck(projectRoot: string): Promise<void> {
  const key = pathKey(projectRoot, IS_WINDOWS);
  if (!key) return;
  const set = manualTriggerListeners.get(key);
  if (!set || set.size === 0) return;
  await Promise.all([...set].map((fn) => fn().catch(() => {})));
}

/** 主对话里别的状态条跟着同一次复核重读（保存进项目、登记补写后都会触发） */
export function onMainChatFollowupCheck(projectRoot: string, fn: () => Promise<void>): () => void {
  const key = pathKey(projectRoot, IS_WINDOWS);
  if (!key) return () => {};
  const set = manualTriggerListeners.get(key) ?? new Set();
  manualTriggerListeners.set(key, set);
  set.add(fn);
  return () => {
    set.delete(fn);
    if (set.size === 0 && manualTriggerListeners.get(key) === set) manualTriggerListeners.delete(key);
  };
}

/** 供发送路径消费 `main_chat_state_delta` 后同步更新卡片「已随消息告知」状态 */
export function notifyMainChatStateDeltaConsumed(
  projectRoot: string,
  notifiedSeqs: readonly number[],
): void {
  if (notifiedSeqs.length === 0) return;
  const key = pathKey(projectRoot, IS_WINDOWS);
  if (!key) return;
  const set = notifiedSeqListeners.get(key);
  if (!set) return;
  for (const fn of set) fn(notifiedSeqs);
}

function normalizeReceiptList(
  raw: MainChatReceiptListDto | MainChatReceiptDto[] | null | undefined,
): MainChatReceiptDto[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  return Array.isArray(raw.entries) ? raw.entries : [];
}

function receiptBadgeLabel(entry: MainChatReceiptDto): string {
  switch (entry.kind) {
    case "awaiting_answer":
      return "等你回答";
    case "completed":
      return "完成";
    case "review_ready":
      return "待审阅";
    case "conflict":
      return "有冲突";
    case "failed":
      return entry.title.includes("已停止") ? "已停止" : "失败";
    case "unknown_status":
      return "状态未知 · 可核对";
    case "adopted":
      return "已保存";
    case "adopt_partial":
      return "登记未完";
    case "adopt_failed":
      return "未保存";
    case "action_executed":
      return "已执行操作";
    default:
      return "状态更新";
  }
}

function receiptBadgeTone(kind: MainChatReceiptKind): string {
  switch (kind) {
    case "awaiting_answer":
    case "conflict":
    case "unknown_status":
    case "adopt_partial":
      return "bg-warn/45 text-warn-text";
    case "completed":
    case "review_ready":
    case "adopted":
    case "action_executed":
      return "bg-ok/40 text-ok-text";
    case "failed":
    case "adopt_failed":
      return "bg-err/45 text-err-text";
    default:
      return "bg-inset text-l3";
  }
}

function shortTaskName(raw: string): string {
  const trimmed = raw.trim();
  if (!/[\\/]/.test(trimmed)) return trimmed;
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

function displayReceiptTitle(entry: MainChatReceiptDto, badge: string): string {
  const shortTask = shortTaskName(entry.taskLabel);
  let title = entry.title.trim();
  if (entry.taskLabel && shortTask && entry.taskLabel !== shortTask) {
    title = title.split(entry.taskLabel).join(shortTask);
  }
  const exactBracketDup = `「${shortTask}」${badge}`;
  if (shortTask && (title === exactBracketDup || title === `「${shortTask}」 ${badge}`)) {
    return shortTask;
  }
  // 有版本号就不再跟短码；悬浮提示仍是完整标题
  return title.replace(/( · v\d+) · [0-9a-f]{7,}$/, "$1");
}

function displayReceiptSummary(summary: string): string {
  return summary.split("Run 未能正常收尾").join("上次任务未能正常收尾");
}

function formatReceiptClock(iso: string): string {
  const formatted = formatRevisitTimestamp(iso);
  return formatted || iso;
}

function nextReviewRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export default function MainChatReceiptCards({
  cwd,
  tabId = null,
  reuseKey = null,
  active = true,
  onOpenRightChecklist,
  onActiveChange,
}: {
  cwd?: string | null;
  tabId?: string | null;
  reuseKey?: string | null;
  active?: boolean;
  onOpenRightChecklist?: () => void;
  onActiveChange?: (hasCards: boolean) => void;
}) {
  const terminalRunInputs = useAppStore((s) => s.terminalRunInputs);
  const projectsVersion = useAppStore((s) => s.projectsVersion);
  const helpRefreshTick = useAppStore((s) => s.helpRefreshTick);
  const humanTasksTick = useAppStore((s) => s.humanTasksTick);
  const helpDismissed = useAppStore((s) => s.helpDismissed);

  const storeReuseKey = useMemo(
    () => (tabId ? (terminalRunInputs.find((r) => r.tabId === tabId)?.reuseKey ?? null) : null),
    [tabId, terminalRunInputs],
  );
  const effectiveReuseKey = reuseKey ?? storeReuseKey;
  const isMainChatKey = Boolean(
    cwd &&
      effectiveReuseKey &&
      effectiveReuseKey.startsWith("project-main:") &&
      isProjectMainKeyFor(effectiveReuseKey, cwd, IS_WINDOWS),
  );

  const [researchRoot, setResearchRoot] = useState<string | null>(null);
  const [receipts, setReceipts] = useState<MainChatReceiptDto[]>([]);
  const [dismissedSeqs, setDismissedSeqs] = useState<Set<number>>(() => new Set());
  const [collapsedSeqs, setCollapsedSeqs] = useState<Set<number>>(() => new Set());
  const [listCollapsed, setListCollapsed] = useState(false);
  const [hasActiveTask, setHasActiveTask] = useState(false);
  const [verifyingSeq, setVerifyingSeq] = useState<number | null>(null);
  const [verifyNotesBySeq, setVerifyNotesBySeq] = useState<Record<number, string>>({});
  const [docHidden, setDocHidden] = useState<boolean>(() =>
    typeof document !== "undefined" ? document.visibilityState === "hidden" : false,
  );

  const observedUnmergedRef = useRef<Set<string>>(new Set());
  const prevChecklistSigRef = useRef<string>("");
  const receiptsRef = useRef<MainChatReceiptDto[]>([]);
  receiptsRef.current = receipts;
  const unmountedRef = useRef(false);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  // 确认当前主对话属于已登记科研项目（非科研项目、普通子会话、随手聊一律不启用）
  useEffect(() => {
    let alive = true;
    if (!isMainChatKey || !cwd) {
      setResearchRoot(null);
      setReceipts([]);
      setHasActiveTask(false);
      return;
    }
    void invoke<ProjectDto[] | null>("list_projects")
      .then((list) => {
        if (!alive) return;
        const safe = Array.isArray(list) ? list : [];
        const hit = safe.find((p) => samePath(p.path, cwd, IS_WINDOWS)) ?? null;
        if (hit && resolveProjectEntryRoute(hit).workKind === "research") {
          setResearchRoot(hit.path);
        } else {
          setResearchRoot(null);
          setReceipts([]);
          setHasActiveTask(false);
        }
      })
      .catch(() => {
        if (alive) setResearchRoot(null);
      });
    return () => {
      alive = false;
    };
  }, [isMainChatKey, cwd, projectsVersion]);

  // 切项目时清空本地折叠与核对附注状态
  const projectKey = useMemo(
    () => (researchRoot ? pathKey(researchRoot, IS_WINDOWS) : ""),
    [researchRoot],
  );
  useEffect(() => {
    observedUnmergedRef.current = new Set();
    prevChecklistSigRef.current = "";
    setDismissedSeqs(new Set());
    setCollapsedSeqs(new Set());
    setVerifyNotesBySeq({});
    setVerifyingSeq(null);
  }, [projectKey]);

  // 订阅页面可见性变化：窗口隐藏时停止轮询，恢复可见时触发一次对齐
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVis = () => setDocHidden(document.visibilityState === "hidden");
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  const syncFollowupOnce = useCallback(async (): Promise<void> => {
    if (!researchRoot || !projectKey) return;
    const existingTask = inFlightFollowupByProject.get(projectKey);
    if (existingTask) {
      await existingTask;
      return;
    }

    const job = (async () => {
      const [cfgRead, rawWorkspaces, rawRuns, rawHelps, rawSessions, rawListed] =
        await Promise.all([
          invoke<ProjectConfigReadDto | null>("read_project_config", {
            path: researchRoot,
          }).catch(() => null),
          invoke<WorkspaceDto[] | null>("list_workspaces").catch(() => null),
          invoke<RunDto[] | null>("run_list", { projectRoot: researchRoot }).catch(() => null),
          invoke<HelpRequestDto[] | null>("list_help_requests").catch(() => null),
          invoke<SessionMetaDto[] | null>("list_sessions").catch(() => null),
          invoke<MainChatReceiptListDto | MainChatReceiptDto[] | null>(
            "list_main_chat_receipts",
            { projectRoot: researchRoot, limit: 200 },
          ).catch(() => null),
        ]);
      if (unmountedRef.current) return;

      const allWorkspaces = Array.isArray(rawWorkspaces) ? rawWorkspaces : [];
      const projectWorkspaces = allWorkspaces.filter((w) =>
        samePath(w.repoPath, researchRoot, IS_WINDOWS),
      );
      for (const w of projectWorkspaces) {
        if (w.status === "active" && !w.mergedAt) {
          observedUnmergedRef.current.add(w.id);
        }
      }

      const activeUnmerged = projectWorkspaces.filter(
        (w) => w.status === "active" && !w.mergedAt,
      );
      const healthEntries = await Promise.all(
        activeUnmerged.map(async (ws) => {
          const h = await invoke<WorkspaceHealthDto | null>("workspace_health", {
            id: ws.id,
          }).catch(() => null);
          return [ws.id, h ?? undefined] as const;
        }),
      );
      if (unmountedRef.current) return;
      const healthByWsId: Record<string, FollowupWsHealthInput | undefined> =
        Object.fromEntries(healthEntries);

      const runs = Array.isArray(rawRuns) ? rawRuns : [];
      const sessions = Array.isArray(rawSessions) ? rawSessions : [];
      const liveInputs = useAppStore.getState().terminalRunInputs;

      // 对没有存活前端标签的未收尾 local_cli Run 只读核验 PTY 是否仍在，确保崩溃/断线后准确识别无凭据状态
      const ptyAliveByRunId: Record<string, boolean | undefined> = {};
      const orphanOpenCliRuns = runs.filter((r) => {
        if (
          r.internal ||
          isMainChatRunRecord(r, researchRoot, IS_WINDOWS) ||
          r.closedAt ||
          !(r.status === "created" || r.status === "starting" || r.status === "running") ||
          r.runtime === "headless"
        ) {
          return false;
        }
        const hasTab = liveInputs.some(
          (inp) =>
            !inp.preview &&
            inp.running &&
            !inp.shell &&
            (inp.runId === r.id ||
              (r.reuseKey && inp.reuseKey === r.reuseKey) ||
              (inp.cwd && samePath(inp.cwd, r.isolationPath, IS_WINDOWS))),
        );
        return !hasTab;
      });
      await Promise.all(
        orphanOpenCliRuns.map(async (r) => {
          const livePty = await invoke<{ ptyId?: string } | null>("pty_id_for_run", {
            runId: r.id,
          }).catch(() => null);
          ptyAliveByRunId[r.id] = Boolean(livePty?.ptyId);
        }),
      );
      if (unmountedRef.current) return;

      // 对无 Run 但存在历史会话的未合并工作区，只读确认是否已写入执行版 TASK.md（排除 T09 半截工作区）
      const hasTaskMdByWsId: Record<string, boolean | undefined> = {};
      await Promise.all(
        activeUnmerged.map(async (ws) => {
          const hasRun = runs.some(
            (r) =>
              !r.internal &&
              samePath(r.isolationPath, ws.worktreePath, IS_WINDOWS),
          );
          const hasSess = sessions.some(
            (s) =>
              !s.internal &&
              s.workspace === ws.name &&
              samePath(s.projectPath, researchRoot, IS_WINDOWS),
          );
          if (!hasRun && hasSess) {
            const md = await invoke<WorkspaceTaskMdPreview | null>(
              "read_workspace_task_md",
              {
                projectRoot: researchRoot,
                worktreePath: ws.worktreePath,
              },
            ).catch(() => null);
            if (md && typeof md.exists === "boolean") {
              hasTaskMdByWsId[ws.id] = md.exists;
            }
          }
        }),
      );
      if (unmountedRef.current) return;

      const persisted = normalizeReceiptList(rawListed);
      const derived = deriveMainChatFollowupEvents({
        projectRoot: researchRoot,
        steps: cfgRead?.config?.steps ?? [],
        workspaces: projectWorkspaces,
        healthByWsId,
        runs,
        liveInputs,
        sessions,
        helpRequests: Array.isArray(rawHelps) ? rawHelps : [],
        helpDismissed: useAppStore.getState().helpDismissed,
        ptyAliveByRunId,
        hasTaskMdByWsId,
        observedUnmergedWsIds: observedUnmergedRef.current,
        existingReceipts: persisted,
        isWindows: IS_WINDOWS,
      });

      setHasActiveTask(derived.hasActiveTask);

      const knownIdem = new Set<string>([
        ...persisted.map((e) => e.idempotencyKey),
        ...receiptsRef.current.map((e) => e.idempotencyKey),
      ]);
      const unseenInputs: MainChatReceiptInputDto[] = [];
      for (const ev of derived.events) {
        if (knownIdem.has(ev.idempotencyKey)) continue;
        knownIdem.add(ev.idempotencyKey);
        unseenInputs.push(ev);
      }

      let mergedList = persisted;
      let addedNew = false;
      if (unseenInputs.length > 0) {
        const added = await invoke<MainChatReceiptDto[] | null>(
          "record_main_chat_receipts",
          {
            projectRoot: researchRoot,
            items: unseenInputs,
          },
        ).catch(() => null);
        if (unmountedRef.current) return;
        const safeAdded = Array.isArray(added) ? added : [];
        if (safeAdded.length > 0) {
          addedNew = true;
          const byKey = new Map<string, MainChatReceiptDto>();
          for (const item of [...persisted, ...receiptsRef.current, ...safeAdded]) {
            byKey.set(item.idempotencyKey, item);
          }
          mergedList = [...byKey.values()].sort((a, b) => a.seq - b.seq);
        }
      } else if (persisted.length === 0 && receiptsRef.current.length > 0) {
        mergedList = receiptsRef.current;
      }

      setReceipts(mergedList);

      // 工作区待审阅/合并状态或新增阶段回执变化时同步刷新 T03 清单
      const nextChecklistSig = activeUnmerged
        .map((ws) => {
          const h = healthByWsId[ws.id];
          return `${ws.id}:${ws.mergedAt ?? ""}:${h?.readyToMerge ? 1 : 0}:${h?.conflict ? 1 : 0}`;
        })
        .join("|");
      if (addedNew || (prevChecklistSigRef.current && prevChecklistSigRef.current !== nextChecklistSig)) {
        notifyProjectChecklistChanged(researchRoot);
      }
      prevChecklistSigRef.current = nextChecklistSig;
    })();

    inFlightFollowupByProject.set(projectKey, job);
    try {
      await job;
    } finally {
      if (inFlightFollowupByProject.get(projectKey) === job) {
        inFlightFollowupByProject.delete(projectKey);
      }
    }
  }, [researchRoot, projectKey]);

  // 登记手动/测试确定性复核钩子与状态增量消费回调
  useEffect(() => {
    if (!projectKey) return;
    const offCheck = onMainChatFollowupCheck(researchRoot ?? "", syncFollowupOnce);

    let consumedSet = notifiedSeqListeners.get(projectKey);
    if (!consumedSet) {
      consumedSet = new Set();
      notifiedSeqListeners.set(projectKey, consumedSet);
    }
    const onConsumed = (seqs: readonly number[]) => {
      const seqSet = new Set(seqs);
      const stamp = new Date().toISOString();
      setReceipts((prev) =>
        prev.map((item) =>
          seqSet.has(item.seq) && !item.notifiedAt
            ? { ...item, notifiedAt: stamp }
            : item,
        ),
      );
    };
    consumedSet.add(onConsumed);

    return () => {
      offCheck();
      consumedSet?.delete(onConsumed);
      if (consumedSet && consumedSet.size === 0) notifiedSeqListeners.delete(projectKey);
    };
  }, [projectKey, researchRoot, syncFollowupOnce]);

  // 首开项目或窗口恢复可见时立即同步一次本地事实
  useEffect(() => {
    if (!researchRoot || !active || docHidden) return;
    void syncFollowupOnce();
  }, [researchRoot, active, docHidden, syncFollowupOnce]);

  // 本机事件到达后去抖合并即时刷新（< 2 秒）
  const runSignal = useMemo(
    () =>
      terminalRunInputs
        .map(
          (i) =>
            `${i.tabId}:${i.running ? 1 : 0}:${i.shell ? 1 : 0}:${i.attention ?? ""}:${i.cwd}`,
        )
        .join("\n"),
    [terminalRunInputs],
  );
  const helpDismissSig = useMemo(() => JSON.stringify(helpDismissed), [helpDismissed]);

  useEffect(() => {
    if (!researchRoot || !active || docHidden) return;
    let timer: number | null = null;
    const schedule = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void syncFollowupOnce();
      }, FOLLOWUP_EVENT_DEBOUNCE_MS);
    };

    schedule();

    const offPapers = safeListen<{ projectRoot?: string }>("inst-papers-changed", (e) => {
      if (!e.payload?.projectRoot || samePath(e.payload.projectRoot, researchRoot, IS_WINDOWS)) {
        schedule();
      }
    });
    const offRelay = safeListen<{ projectRoot?: string }>("inst-pdf-relayed", (e) => {
      if (!e.payload?.projectRoot || samePath(e.payload.projectRoot, researchRoot, IS_WINDOWS)) {
        schedule();
      }
    });
    const offSched = safeListen<SchedulerRunDonePayload>("scheduler-run-done", (e) => {
      if (!e.payload?.projectRoot || samePath(e.payload.projectRoot, researchRoot, IS_WINDOWS)) {
        schedule();
      }
    });
    const offAdopt = safeListen("watch-run-adopted", schedule);
    const offArchived = safeListen<{ repoPath?: string }>("ws-archived", (e) => {
      if (!e.payload?.repoPath || samePath(e.payload.repoPath, researchRoot, IS_WINDOWS)) {
        schedule();
      }
    });

    return () => {
      if (timer !== null) window.clearTimeout(timer);
      offPapers();
      offRelay();
      offSched();
      offAdopt();
      offArchived();
    };
  }, [
    researchRoot,
    active,
    docHidden,
    runSignal,
    helpRefreshTick,
    humanTasksTick,
    helpDismissSig,
    syncFollowupOnce,
  ]);

  // 缺事件来源时的有限复核：仅在可见、未收起且存在活跃后台任务时每 15 秒跑一次，无活跃任务或隐藏/收起时停表
  useEffect(() => {
    if (!researchRoot || !active || docHidden || listCollapsed || !hasActiveTask) {
      return;
    }
    const id = window.setInterval(() => {
      void syncFollowupOnce();
    }, FOLLOWUP_ACTIVE_RECHECK_MS);
    return () => {
      window.clearInterval(id);
    };
  }, [researchRoot, active, docHidden, listCollapsed, hasActiveTask, syncFollowupOnce]);

  // 「核对」按钮（A25）：严格只调用只读查询命令，绝不开标签、不建工作区、不重启会话或模型
  const handleVerifyUnknown = useCallback(
    async (entry: MainChatReceiptDto) => {
      if (!researchRoot || verifyingSeq !== null) return;
      setVerifyingSeq(entry.seq);
      try {
        const [rawWs, rawRuns, rawSessions, rawHelps] = await Promise.all([
          invoke<WorkspaceDto[] | null>("list_workspaces").catch(() => null),
          invoke<RunDto[] | null>("run_list", { projectRoot: researchRoot }).catch(() => null),
          invoke<SessionMetaDto[] | null>("list_sessions").catch(() => null),
          invoke<HelpRequestDto[] | null>("list_help_requests").catch(() => null),
        ]);
        const wsList = Array.isArray(rawWs) ? rawWs : [];
        const matchedWs =
          wsList.find(
            (w) =>
              (entry.worktreePath &&
                samePath(w.worktreePath, entry.worktreePath, IS_WINDOWS)) ||
              (entry.workspaceName &&
                samePath(w.repoPath, researchRoot, IS_WINDOWS) &&
                w.name === entry.workspaceName),
          ) ?? null;

        let health: WorkspaceHealthDto | null = null;
        if (matchedWs && matchedWs.status === "active") {
          health = await invoke<WorkspaceHealthDto | null>("workspace_health", {
            id: matchedWs.id,
          }).catch(() => null);
        }

        const runs = (Array.isArray(rawRuns) ? rawRuns : [])
          .filter(
            (r) =>
              !r.internal &&
              ((entry.runId && r.id === entry.runId) ||
                (entry.worktreePath &&
                  samePath(r.isolationPath, entry.worktreePath, IS_WINDOWS))),
          )
          .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
        const headRun = runs[0] ?? null;

        let ptyAlive = false;
        if (
          headRun &&
          !headRun.closedAt &&
          (headRun.status === "created" ||
            headRun.status === "starting" ||
            headRun.status === "running") &&
          headRun.runtime !== "headless"
        ) {
          const pty = await invoke<{ ptyId?: string } | null>("pty_id_for_run", {
            runId: headRun.id,
          }).catch(() => null);
          ptyAlive = Boolean(pty?.ptyId);
        }

        const sessions = Array.isArray(rawSessions) ? rawSessions : [];
        const matchedSess =
          sessions.find(
            (s) =>
              !s.internal &&
              ((headRun?.sessionId && s.sessionId === headRun.sessionId) ||
                (entry.workspaceName &&
                  s.workspace === entry.workspaceName &&
                  samePath(s.projectPath, researchRoot, IS_WINDOWS))),
          ) ?? null;

        let tailState: string | null = null;
        if (matchedSess?.filePath) {
          tailState = await invoke<string | null>("session_tail_state", {
            agent: matchedSess.agent,
            filePath: matchedSess.filePath,
          }).catch(() => null);
        }

        const openHelpCount = (Array.isArray(rawHelps) ? rawHelps : [])
          .filter(
            (h) =>
              (entry.worktreePath && samePath(h.root, entry.worktreePath, IS_WINDOWS)) ||
              samePath(h.repoPath, researchRoot, IS_WINDOWS),
          )
          .reduce(
            (acc, h) =>
              acc + h.items.filter((it) => it.answer == null && it.sent == null).length,
            0,
          );

        const parts: string[] = [];
        parts.push(ptyAlive || matchedSess?.live ? "检测到后台存活会话" : "未检测到存活运行进程");
        if (health) {
          if (health.conflict) parts.push("工作区存在合并冲突");
          else if (health.readyToMerge) parts.push("工作区已有待审阅提交");
          else if (health.uncommitted) parts.push("工作区有未提交文件改动");
          else parts.push("工作区无待合并提交");
        }
        if (tailState) {
          parts.push(`会话尾部状态：${tailState}`);
        }
        if (openHelpCount > 0) {
          parts.push(`发现 ${openHelpCount} 条未答人工请求`);
        }
        if (headRun?.exitCode !== null && headRun?.exitCode !== undefined) {
          parts.push(`运行退出码：${headRun.exitCode}`);
        } else if (headRun?.closeReason?.trim()) {
          parts.push(`运行记录：${headRun.closeReason.trim()}`);
        } else {
          parts.push("运行记录无退出码凭据");
        }

        if (!unmountedRef.current) {
          setVerifyNotesBySeq((prev) => ({
            ...prev,
            [entry.seq]: `已核对：${parts.join(" · ")}`,
          }));
        }

        // 若核对发现状态已明朗（例如出现了待审阅提交、冲突或明确退出码），同步入账最新回执并刷新清单
        await syncFollowupOnce();
      } finally {
        if (!unmountedRef.current) {
          setVerifyingSeq(null);
        }
      }
    },
    [researchRoot, verifyingSeq, syncFollowupOnce],
  );

  // 来源链接跳转（只定位已有任务块、清单或存活标签，绝不启动新会话或创建工作区）
  const handleJumpToSource = useCallback(
    (entry: MainChatReceiptDto) => {
      if (!researchRoot) return;
      if (entry.sourceKind === "help" && entry.sourceRef) {
        useAppStore.getState().setHelpViewReq(entry.sourceRef);
        return;
      }
      if (entry.worktreePath) {
        const inlineBlocks = getInlineTaskBlocks(researchRoot, IS_WINDOWS);
        const matchedInline = inlineBlocks.find((b) =>
          samePath(b.worktreePath, entry.worktreePath!, IS_WINDOWS),
        );
        if (matchedInline) {
          setInlineTaskBlockExpanded(researchRoot, matchedInline.worktreePath, true);
          return;
        }
        const liveTab = useAppStore
          .getState()
          .terminalRunInputs.find(
            (r) => !r.preview && r.cwd && samePath(r.cwd, entry.worktreePath!, IS_WINDOWS),
          );
        if (liveTab) {
          useAppStore.getState().setFocusTabReq(liveTab.tabId);
          return;
        }
      }
      requestResearchPaneTab("tasks");
      onOpenRightChecklist?.();
    },
    [researchRoot, onOpenRightChecklist],
  );

  const handlePrimaryAction = useCallback(
    (entry: MainChatReceiptDto) => {
      if (!researchRoot) return;
      if (entry.kind === "unknown_status") {
        void handleVerifyUnknown(entry);
        return;
      }
      if (entry.kind === "awaiting_answer") {
        if (entry.sourceKind === "help") {
          useAppStore.getState().setHelpViewReq(entry.sourceRef || researchRoot);
          return;
        }
        handleJumpToSource(entry);
        return;
      }
      if (
        (entry.kind === "review_ready" ||
          entry.kind === "adopt_partial" ||
          entry.kind === "adopt_failed") &&
        entry.worktreePath
      ) {
        useAppStore.getState().setWorkspaceReviewRequest({
          worktreePath: entry.worktreePath,
          runId: entry.runId ?? null,
          requestId: nextReviewRequestId(),
        });
        return;
      }
      if (entry.kind === "conflict" && entry.worktreePath) {
        useAppStore.getState().setWorkspaceReviewRequest({
          worktreePath: entry.worktreePath,
          runId: entry.runId ?? null,
          action: "resolve-conflict",
          requestId: nextReviewRequestId(),
        });
        return;
      }
      handleJumpToSource(entry);
    },
    [researchRoot, handleVerifyUnknown, handleJumpToSource],
  );

  const visibleReceipts = useMemo(
    // 先收再过滤：关掉「已保存」这张卡时，收在里面的旧回执不会又冒出来
    () => foldSettledReceipts(receipts, IS_WINDOWS).filter(({ entry }) => !dismissedSeqs.has(entry.seq)),
    [receipts, dismissedSeqs],
  );

  useEffect(() => {
    onActiveChange?.(visibleReceipts.length > 0);
  }, [onActiveChange, visibleReceipts.length]);

  useEffect(() => {
    return () => {
      onActiveChange?.(false);
    };
  }, [onActiveChange]);

  if (!researchRoot || visibleReceipts.length === 0) return null;

  function primaryActionLabel(entry: MainChatReceiptDto): string {
    switch (entry.kind) {
      case "awaiting_answer":
        return entry.sourceKind === "help" ? "去回答" : "去确认";
      case "review_ready":
        return "去审阅";
      case "conflict":
        return entry.title.includes("重新同步") ? "重新同步" : "解决冲突";
      case "unknown_status":
        return verifyingSeq === entry.seq ? "核对中…" : "核对";
      case "completed":
      case "adopted":
        return "查看结果";
      case "adopt_partial":
        return "去补记验收";
      case "adopt_failed":
        return "去审阅处理";
      case "failed":
        return "查看任务";
      default:
        return "查看";
    }
  }

  function sourceLinkLabel(entry: MainChatReceiptDto): string {
    const label = shortTaskName(entry.taskLabel);
    if (entry.sourceKind === "help") return `人工请求 · ${label}`;
    if (entry.sourceKind === "checklist") return `清单 · ${label}`;
    if (entry.worktreePath) return `任务 · ${label}`;
    return label;
  }

  return (
    <div
      data-mesa-receipt-list="1"
      className="relative z-10 shrink-0 px-4 pt-2"
    >
      <div className="ccode-chat-column mx-auto w-full space-y-2">
        {visibleReceipts.length > 1 && (
          <div className="flex items-center justify-between px-1 text-micro text-l3">
            <button
              type="button"
              data-mesa-receipt-list-toggle="1"
              aria-expanded={!listCollapsed}
              onClick={() => setListCollapsed((v) => !v)}
              className="inline-flex items-center gap-1 hover:text-l1"
            >
              {listCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
              <span>Mesa 项目回执（{visibleReceipts.length} 条）</span>
            </button>
            <button
              type="button"
              onClick={() =>
                setDismissedSeqs((prev) => {
                  const next = new Set(prev);
                  for (const { entry } of visibleReceipts) next.add(entry.seq);
                  return next;
                })
              }
              className={quietActionClass}
            >
              全部收起
            </button>
          </div>
        )}

        {!listCollapsed &&
          visibleReceipts.map(({ entry, earlier }) => {
            const cardCollapsed = collapsedSeqs.has(entry.seq);
            const verifyNote = verifyNotesBySeq[entry.seq];
            const badge = receiptBadgeLabel(entry);
            const shownTitle = displayReceiptTitle(entry, badge);
            const shownSummary = entry.summary ? displayReceiptSummary(entry.summary) : "";
            return (
              <section
                key={entry.idempotencyKey}
                data-mesa-receipt-card="1"
                data-receipt-kind={entry.kind}
                data-receipt-seq={String(entry.seq)}
                role="status"
                aria-label={`回执：${shownTitle}`}
                className="rounded-xl border border-hairline ccode-well px-3 py-2 text-xs text-l2"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <button
                      type="button"
                      aria-expanded={!cardCollapsed}
                      aria-label={cardCollapsed ? "展开回执详情" : "折叠回执详情"}
                      onClick={() =>
                        setCollapsedSeqs((prev) => {
                          const next = new Set(prev);
                          if (next.has(entry.seq)) next.delete(entry.seq);
                          else next.add(entry.seq);
                          return next;
                        })
                      }
                      className="inline-flex shrink-0 items-center text-l3 hover:text-l1"
                    >
                      {cardCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                    </button>
                    <span
                      data-receipt-badge="1"
                      className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-micro font-medium ${receiptBadgeTone(entry.kind)}`}
                    >
                      {entry.kind === "completed" ||
                      entry.kind === "review_ready" ||
                      entry.kind === "adopted" ? (
                        <CheckCircle2 size={11} aria-hidden="true" />
                      ) : entry.kind === "awaiting_answer" ? (
                        <HelpCircle size={11} aria-hidden="true" />
                      ) : entry.kind === "unknown_status" ? (
                        <SearchCheck size={11} aria-hidden="true" />
                      ) : (
                        <AlertTriangle size={11} aria-hidden="true" />
                      )}
                      {badge}
                    </span>
                    <span className="truncate font-medium text-l1" title={entry.title}>
                      {shownTitle}
                    </span>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      data-receipt-action="1"
                      data-receipt-verify-btn={entry.kind === "unknown_status" ? "1" : undefined}
                      disabled={entry.kind === "unknown_status" && verifyingSeq === entry.seq}
                      onClick={() => handlePrimaryAction(entry)}
                      className={
                        entry.kind === "awaiting_answer" ||
                        entry.kind === "review_ready" ||
                        entry.kind === "adopt_partial" ||
                        entry.kind === "conflict" ||
                        entry.kind === "unknown_status"
                          ? compactPrimaryActionClass
                          : secondaryActionClass
                      }
                    >
                      {entry.kind === "unknown_status" && (
                        <RefreshCw size={11} aria-hidden="true" />
                      )}
                      {primaryActionLabel(entry)}
                    </button>
                    <button
                      type="button"
                      aria-label="关闭此条回执卡片"
                      onClick={() =>
                        setDismissedSeqs((prev) => new Set(prev).add(entry.seq))
                      }
                      className="rounded p-1 text-l4 hover:bg-hover hover:text-l2"
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  </div>
                </div>

                {!cardCollapsed && (
                  <div className="mt-1 space-y-1 pl-5">
                    {shownSummary && (
                      <p data-receipt-summary="1" className="break-words text-xs leading-5 text-l2">
                        {shownSummary}
                      </p>
                    )}
                    {verifyNote && (
                      <p
                        data-receipt-verify-result="1"
                        className="break-words rounded border border-hairline/70 bg-inset/60 px-2 py-1 text-micro text-l2"
                      >
                        {verifyNote}
                      </p>
                    )}
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-micro text-l3">
                      <span data-receipt-time="1" className="inline-flex items-center gap-1">
                        <Clock size={10.5} aria-hidden="true" />
                        {formatReceiptClock(entry.occurredAt)}
                      </span>
                      <button
                        type="button"
                        data-receipt-source-link="1"
                        title={entry.taskLabel}
                        onClick={() => handleJumpToSource(entry)}
                        className="text-l3 underline decoration-dotted underline-offset-2 hover:text-l1"
                      >
                        来源：{sourceLinkLabel(entry)}
                      </button>
                      {entry.notifiedAt && (
                        <span data-receipt-notified="1" className="text-l4">
                          已随发言同步
                        </span>
                      )}
                    </div>
                    {earlier.length > 0 && (
                      <details data-receipt-earlier={String(earlier.length)} className="text-micro text-l3">
                        <summary className="w-fit cursor-pointer hover:text-l1">之前 {earlier.length} 条</summary>
                        <ul className="mt-1 divide-y divide-hairline">
                          {earlier.map((old) => (
                            <li key={old.idempotencyKey} className="space-y-0.5 py-1.5">
                              <p className="text-l2">
                                <span className="tabular-nums text-l3">{formatReceiptClock(old.occurredAt)}</span>
                                {" · "}
                                {old.title}
                              </p>
                              {old.summary && <p className="break-words">{displayReceiptSummary(old.summary)}</p>}
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                  </div>
                )}
              </section>
            );
          })}
      </div>
    </div>
  );
}
