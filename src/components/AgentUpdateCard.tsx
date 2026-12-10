import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  ChevronDown,
  ChevronUp,
  CircleCheck,
  CircleMinus,
  CircleX,
  Clock,
  Info,
  RefreshCw,
  Terminal,
  X,
} from "lucide-react";
import { diagnose, type AgentCmdResult } from "../agent-install";
import {
  agentCardHeadline,
  formatElapsedSeconds,
  latestMeaningfulLogLine,
  needsInteractiveInput,
  type AgentUpdatePhaseInfo,
} from "../agent-update-ui";
import { useAppStore } from "../store";
import { collapseCarriageReturns } from "../stream-text";
import { toast } from "../toast";
import { Collapse } from "./PageFrame";
import UpdateProgressBar from "./UpdateProgressBar";

/** 最新版检查结果（check_agent_updates）；latest 为 null 表示该渠道查不到 */
interface AgentUpdateInfo {
  id: string;
  installed: string | null;
  latest: string | null;
  outdated: boolean;
  /** brew 渠道滞后提示：上游 npm 已比 brew 更新时的上游版本号（None = 不提示） */
  upstreamNote: string | null;
  /** 上游 npm 包名（与 upstreamNote 配套，供 UI 复制升级命令） */
  upstreamPackage: string | null;
  /** 渠道切换一体命令（brew 卸载 + npm 安装），与 upstreamNote 配套 */
  upstreamCommand: string | null;
  /** 交互式 TUI 自更新标记（true 时路由到完整终端，不走页内流式输出） */
  interactiveTui: boolean;
  /** 交互式自更新的终端预填命令（interactiveTui 为 true 时有值） */
  interactiveUpdateCommand: string | null;
}

/** 连接页 CLI 安装 / 单个更新 / 批量并行更新 / 取消 / 轻量复查的状态机与事件监听 */
export function useAgentUpdates(opts: {
  visible: boolean;
  agents: ReadonlyArray<{ id: string; version?: string | null }>;
  loadAll: () => Promise<void>;
  onError: (msg: string) => void;
}) {
  const { visible, agents, loadAll, onError } = opts;
  const [updating, setUpdating] = useState<Record<string, boolean>>({});
  const [updatePhases, setUpdatePhases] = useState<Record<string, AgentUpdatePhaseInfo>>({});
  const [updateStartedAt, setUpdateStartedAt] = useState<Record<string, number>>({});
  const [cancelling, setCancelling] = useState<Record<string, boolean>>({});
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [cmdKind, setCmdKind] = useState<Record<string, "update" | "install">>({});
  const [liveOutput, setLiveOutput] = useState<Record<string, string>>({});
  const [updateResults, setUpdateResults] = useState<Record<string, AgentCmdResult>>({});
  const lastUpdateResultsRef = useRef<Record<string, AgentCmdResult>>({});
  const [confirmedLatest, setConfirmedLatest] = useState<Record<string, string>>(() => {
    try {
      const raw = sessionStorage.getItem("ccode.confirmedAgentLatest");
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, string>)
        : {};
    } catch {
      return {};
    }
  });
  const [updateCheckReady, setUpdateCheckReady] = useState(false);
  const updateResultTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const [updateInfo, setUpdateInfo] = useState<Record<string, AgentUpdateInfo>>({});
  const [cmdInput, setCmdInput] = useState<Record<string, string>>({});
  const lastChunkAtRef = useRef<Record<string, number>>({});
  const interactiveUpdateLaunchedRef = useRef(false);
  const updateCheckSeqRef = useRef(0);

  function dismissUpdateResult(agentId: string) {
    clearTimeout(updateResultTimersRef.current[agentId]);
    delete updateResultTimersRef.current[agentId];
    setUpdateResults((prev) => {
      if (!(agentId in prev)) return prev;
      const next = { ...prev };
      delete next[agentId];
      return next;
    });
  }

  function applyUpdateResult(agentId: string, res: AgentCmdResult) {
    // 结果一到立刻结束进行态与排队阶段：绝不卡在后续 loadAll/全量重查上，装完秒切完成态
    setUpdating((prev) => (prev[agentId] ? { ...prev, [agentId]: false } : prev));
    setCancelling((prev) => (prev[agentId] ? { ...prev, [agentId]: false } : prev));
    setUpdatePhases((prev) => {
      if (!(agentId in prev)) return prev;
      const next = { ...prev };
      delete next[agentId];
      return next;
    });
    lastUpdateResultsRef.current[agentId] = res;
    setUpdateResults((prev) => ({ ...prev, [agentId]: res }));
    clearTimeout(updateResultTimersRef.current[agentId]);
    if (res.cancelled) {
      updateResultTimersRef.current[agentId] = setTimeout(() => {
        setUpdateResults((prev) => {
          if (!prev[agentId]?.cancelled) return prev;
          const next = { ...prev };
          delete next[agentId];
          return next;
        });
      }, 3000);
      return;
    }
    if (!res.ok) return;
    // 单点原地刷新 store 与当前页检查态，不再每次更新完重扫全部 10 家
    useAppStore.getState().patchAgentAfterUpdate(agentId, res.versionAfter);
    setUpdateInfo((prev) => {
      const cur = prev[agentId];
      if (!cur) return prev;
      return {
        ...prev,
        [agentId]: {
          ...cur,
          installed: res.versionAfter ?? cur.installed,
          outdated: false,
        },
      };
    });
    const ver =
      res.versionAfter ??
      agents.find((a) => a.id === agentId)?.version ??
      "ok";
    setConfirmedLatest((prev) => {
      const next = { ...prev, [agentId]: ver };
      try {
        sessionStorage.setItem("ccode.confirmedAgentLatest", JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return next;
    });
    updateResultTimersRef.current[agentId] = setTimeout(() => {
      setUpdateResults((prev) => {
        if (!prev[agentId]?.ok) return prev;
        const next = { ...prev };
        delete next[agentId];
        return next;
      });
    }, 8000);
  }

  useEffect(
    () => () => {
      for (const t of Object.values(updateResultTimersRef.current)) clearTimeout(t);
    },
    [],
  );

  async function refreshUpdateInfo(force = false): Promise<AgentUpdateInfo[] | null> {
    if (force) {
      setConfirmedLatest({});
      try {
        sessionStorage.removeItem("ccode.confirmedAgentLatest");
      } catch {
        /* ignore */
      }
    }
    const seq = ++updateCheckSeqRef.current;
    try {
      const list = await invoke<AgentUpdateInfo[]>("check_agent_updates", { force });
      if (seq !== updateCheckSeqRef.current) return null;
      setUpdateInfo(Object.fromEntries(list.map((i) => [i.id, i])));
      useAppStore.getState().setCliUpdateChecks(list);
      return list;
    } catch {
      return null;
    } finally {
      setUpdateCheckReady(true);
    }
  }

  async function manualRecheckUpdates() {
    if (checkingUpdates) return;
    setCheckingUpdates(true);
    try {
      const list = await refreshUpdateInfo(true);
      await loadAll();
      if (list) {
        const n = list.filter((i) => i.outdated).length;
        toast(n > 0 ? `发现 ${n} 个 CLI 有新版本` : "已安装的 CLI 均为最新版本", "info");
      } else {
        toast("检查 CLI 更新未返回结果，请检查网络或代理设置", "warning");
      }
    } finally {
      setCheckingUpdates(false);
    }
  }

  const visibleRef = useRef(visible);
  useEffect(() => {
    const was = visibleRef.current;
    visibleRef.current = visible;
    if (!visible || was) return;
    if (interactiveUpdateLaunchedRef.current) {
      interactiveUpdateLaunchedRef.current = false;
      void (async () => {
        await refreshUpdateInfo(true);
        await loadAll();
      })();
    } else {
      void refreshUpdateInfo();
    }
  }, [visible]);

  useEffect(() => {
    void refreshUpdateInfo();
  }, []);

  async function sendUpdaterInput(agentId: string) {
    const text = cmdInput[agentId] ?? "";
    if (!text) return;
    setCmdInput((prev) => ({ ...prev, [agentId]: "" }));
    try {
      await invoke("updater_write", { agentId, data: `${text}\n` });
    } catch (e) {
      onError(String(e));
    }
  }

  async function cancelAgentUpdate(agentId: string) {
    setCancelling((prev) => ({ ...prev, [agentId]: true }));
    try {
      const hit = await invoke<boolean>("cancel_agent_update", { agentId });
      if (!hit) {
        setCancelling((prev) => ({ ...prev, [agentId]: false }));
      }
    } catch (e) {
      setCancelling((prev) => ({ ...prev, [agentId]: false }));
      toast(`取消失败：${String(e)}`, "error");
    }
  }

  async function runAgentCmd(
    agentId: string,
    command: "update_agent" | "install_agent",
  ) {
    const kind = command === "install_agent" ? "install" : "update";
    const started = Date.now();
    dismissUpdateResult(agentId);
    setCmdKind((prev) => ({ ...prev, [agentId]: kind }));
    setUpdating((prev) => ({ ...prev, [agentId]: true }));
    setCancelling((prev) => ({ ...prev, [agentId]: false }));
    setUpdateStartedAt((prev) => ({ ...prev, [agentId]: started }));
    setUpdatePhases((prev) => {
      const next = { ...prev };
      delete next[agentId];
      return next;
    });
    setLiveOutput((prev) => ({ ...prev, [agentId]: "" }));
    lastChunkAtRef.current[agentId] = started;
    const unPhase = await listen<AgentUpdatePhaseInfo>(
      `agent-update-phase-${agentId}`,
      (e) => {
        lastChunkAtRef.current[agentId] = Date.now();
        setUpdatePhases((prev) => ({ ...prev, [agentId]: e.payload }));
      },
    );
    const unOut = await listen<string>(`agent-update-output-${agentId}`, (e) => {
      lastChunkAtRef.current[agentId] = Date.now();
      setLiveOutput((prev) => ({
        ...prev,
        [agentId]: (prev[agentId] ?? "") + e.payload,
      }));
    });
    let doneArrived = false;
    const unDone = await listen<AgentCmdResult>(
      `agent-update-done-${agentId}`,
      (e) => {
        doneArrived = true;
        applyUpdateResult(agentId, e.payload);
      },
    );
    try {
      const res = await invoke<AgentCmdResult>(command, { agentId });
      if (!doneArrived) {
        applyUpdateResult(agentId, res);
      }
      if (res.ok) {
        void loadAll().catch(() => {});
      }
    } catch (e) {
      if (!doneArrived) {
        applyUpdateResult(agentId, {
          ok: false,
          output: String(e),
          method: "",
          versionBefore: null,
          versionAfter: null,
        });
      }
    } finally {
      unPhase();
      unOut();
      unDone();
      setUpdating((prev) => (prev[agentId] ? { ...prev, [agentId]: false } : prev));
      setCancelling((prev) => (prev[agentId] ? { ...prev, [agentId]: false } : prev));
    }
  }

  async function runBatchUpdate(targetIds: string[]) {
    if (targetIds.length === 0) return;
    const started = Date.now();
    for (const id of targetIds) {
      dismissUpdateResult(id);
      lastChunkAtRef.current[id] = started;
    }
    setCmdKind((prev) => ({
      ...prev,
      ...Object.fromEntries(targetIds.map((id) => [id, "update" as const])),
    }));
    setUpdating((prev) => ({
      ...prev,
      ...Object.fromEntries(targetIds.map((id) => [id, true])),
    }));
    setCancelling((prev) => ({
      ...prev,
      ...Object.fromEntries(targetIds.map((id) => [id, false])),
    }));
    setUpdateStartedAt((prev) => ({
      ...prev,
      ...Object.fromEntries(targetIds.map((id) => [id, started])),
    }));
    setUpdatePhases((prev) => {
      const next = { ...prev };
      for (const id of targetIds) delete next[id];
      return next;
    });
    setLiveOutput((prev) => ({
      ...prev,
      ...Object.fromEntries(targetIds.map((id) => [id, ""])),
    }));

    const doneSet = new Set<string>();
    const unsubs: Array<() => void> = [];
    for (const id of targetIds) {
      unsubs.push(
        await listen<AgentUpdatePhaseInfo>(`agent-update-phase-${id}`, (e) => {
          lastChunkAtRef.current[id] = Date.now();
          setUpdatePhases((prev) => ({ ...prev, [id]: e.payload }));
        }),
      );
      unsubs.push(
        await listen<string>(`agent-update-output-${id}`, (e) => {
          lastChunkAtRef.current[id] = Date.now();
          setLiveOutput((prev) => ({
            ...prev,
            [id]: (prev[id] ?? "") + e.payload,
          }));
        }),
      );
      unsubs.push(
        await listen<AgentCmdResult>(`agent-update-done-${id}`, (e) => {
          doneSet.add(id);
          applyUpdateResult(id, e.payload);
        }),
      );
    }
    try {
      const items = await invoke<{ agentId: string; result: AgentCmdResult }[]>(
        "update_agents_batch",
        { agentIds: targetIds },
      );
      let anyOk = false;
      for (const item of items) {
        if (item.result.ok) anyOk = true;
        if (!doneSet.has(item.agentId)) {
          doneSet.add(item.agentId);
          applyUpdateResult(item.agentId, item.result);
        }
      }
      if (anyOk) {
        void loadAll().catch(() => {});
      }
    } catch (e) {
      for (const id of targetIds) {
        if (!doneSet.has(id)) {
          applyUpdateResult(id, {
            ok: false,
            output: String(e),
            method: "",
            versionBefore: null,
            versionAfter: null,
          });
        }
      }
    } finally {
      for (const u of unsubs) u();
      setUpdating((prev) => {
        const next = { ...prev };
        for (const id of targetIds) next[id] = false;
        return next;
      });
      setCancelling((prev) => {
        const next = { ...prev };
        for (const id of targetIds) next[id] = false;
        return next;
      });
    }
  }

  return {
    updating,
    updatePhases,
    updateStartedAt,
    cancelling,
    checkingUpdates,
    cmdKind,
    liveOutput,
    updateResults,
    lastUpdateResultsRef,
    confirmedLatest,
    updateCheckReady,
    updateInfo,
    cmdInput,
    setCmdInput,
    lastChunkAtRef,
    interactiveUpdateLaunchedRef,
    dismissUpdateResult,
    manualRecheckUpdates,
    sendUpdaterInput,
    cancelAgentUpdate,
    runAgentCmd,
    runBatchUpdate,
  };
}

interface AgentUpdateCardProps {
  agentLabel: string;
  cmdKind: "update" | "install";
  updating: boolean;
  cancelling: boolean;
  phase?: AgentUpdatePhaseInfo | null;
  startedAt?: number;
  lastChunkAt?: number;
  installedVersion?: string | null;
  targetVersion?: string | null;
  liveOutput: string;
  result?: AgentCmdResult;
  lastResult?: AgentCmdResult;
  cmdInput: string;
  isWindows: boolean;
  onCmdInputChange: (val: string) => void;
  onSendInput: () => void;
  onCancel: () => void;
  onRetry: () => void;
  onDismiss: () => void;
}

/**
 * 连接页组头下方的 CLI 安装 / 更新进度与结果卡：
 * - 左右与下方连接列表对齐，上下保留清晰呼吸间距
 * - 区分「排队 / 下载安装 / 核对版本 / 完成 / 已取消 / 失败」六种状态
 * - 默认收起冗长日志与交互输入框（仅检测到命令行提问、长时无输出或手动展开时出现），支持随时取消
 */
export default function AgentUpdateCard({
  agentLabel,
  cmdKind,
  updating,
  cancelling,
  phase,
  startedAt,
  lastChunkAt,
  installedVersion,
  targetVersion,
  liveOutput,
  result,
  lastResult,
  cmdInput,
  isWindows,
  onCmdInputChange,
  onSendInput,
  onCancel,
  onRetry,
  onDismiss,
}: AgentUpdateCardProps) {
  const [logOpen, setLogOpen] = useState(false);
  const [inputOpen, setInputOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // 仅在更新/安装进行中每秒刷新一次耗时与闲置判定
  useEffect(() => {
    if (!updating) return;
    setNowMs(Date.now());
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [updating]);

  // 新一轮开始时收起上一轮手动展开的日志/输入框
  useEffect(() => {
    if (updating) {
      setLogOpen(false);
      setInputOpen(false);
    }
  }, [updating, startedAt]);

  const open = Boolean(updating || result);
  const collapsedOutput = collapseCarriageReturns(liveOutput);
  const promptNeeded = updating && phase?.phase !== "queued" && needsInteractiveInput(collapsedOutput);
  const idleMin =
    updating && phase?.phase !== "queued" && lastChunkAt
      ? Math.floor((nowMs - lastChunkAt) / 60000)
      : 0;
  const showInputBar = updating && phase?.phase !== "queued" && (inputOpen || promptNeeded || idleMin >= 2);

  if (updating) {
    const head = agentCardHeadline({
      agentLabel,
      cmdKind,
      phase,
      installedVersion,
      targetVersion,
    });
    const elapsedSec = startedAt ? Math.max(0, Math.floor((nowMs - startedAt) / 1000)) : 0;
    const isQueued = head.tone === "queued";
    const isVerifying = head.tone === "verifying";
    const latestLine = latestMeaningfulLogLine(collapsedOutput);
    const peerHint =
      phase?.batched && phase.batchPeers && phase.batchPeers.length > 1
        ? `同批并行：${phase.batchPeers.join("、")}`
        : null;
    const statusLine = isQueued
      ? phase?.queueHolder
        ? `等待 ${phase.queueHolder} 完成${phase.queueAhead && phase.queueAhead > 1 ? ` · 前面还有 ${phase.queueAhead} 个` : ""}`
        : phase?.queueAhead
          ? `排队中 · 前面还有 ${phase.queueAhead} 个`
          : "排队等待前一项完成…"
      : isVerifying
        ? "安装完成，正在核对新版本号…"
        : latestLine
          ? peerHint && latestLine.startsWith("已启动 ")
            ? `${peerHint} · 正在连接安装源…`
            : latestLine
          : peerHint ?? "正在准备更新…";

    return (
      <Collapse open={open} className="mt-2.5 mb-3">
        <div className="overflow-hidden rounded-lg border border-hairline ccode-well text-xs text-l2">
          {isQueued ? (
            <div className="h-1 bg-hover" aria-hidden="true" />
          ) : (
            <UpdateProgressBar
              downloaded={isVerifying ? 1 : 0}
              total={isVerifying ? 1 : null}
              done={isVerifying}
              className="!h-1 rounded-none"
            />
          )}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2">
            {isQueued ? (
              <Clock size={13} strokeWidth={2} className="shrink-0 text-l4" aria-hidden="true" />
            ) : (
              <RefreshCw
                size={13}
                strokeWidth={2}
                className="shrink-0 animate-spin text-cta-pill-text"
                aria-hidden="true"
              />
            )}
            <span className="font-medium text-l1">{head.title}</span>
            {head.versionSpan && (
              <span className="font-mono text-micro tabular-nums text-l3">{head.versionSpan}</span>
            )}
            {head.methodLabel && (
              <span className="rounded bg-hover px-1.5 py-0.5 text-micro text-l3">
                {head.methodLabel}
              </span>
            )}
            <div className="ml-auto flex shrink-0 items-center gap-1">
              {startedAt != null && (
                <span className="pr-1 font-mono text-micro tabular-nums text-l4">
                  {formatElapsedSeconds(elapsedSec)}
                </span>
              )}
              {!isQueued && (
                <button
                  type="button"
                  onClick={() => setInputOpen((v) => !v)}
                  title={showInputBar ? "收起命令输入行" : "命令行需要手动输入时展开"}
                  aria-label="切换命令输入行"
                  className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
                    showInputBar
                      ? "bg-hover text-l1"
                      : "text-l4 hover:bg-hover hover:text-l2"
                  }`}
                >
                  <Terminal size={12} strokeWidth={1.8} aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                onClick={() => setLogOpen((v) => !v)}
                className="inline-flex h-6 items-center gap-0.5 rounded-md px-1.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
              >
                <span>{logOpen ? "收起日志" : "日志"}</span>
                {logOpen ? (
                  <ChevronUp size={12} strokeWidth={2} aria-hidden="true" />
                ) : (
                  <ChevronDown size={12} strokeWidth={2} aria-hidden="true" />
                )}
              </button>
              <button
                type="button"
                disabled={cancelling}
                onClick={onCancel}
                className="inline-flex h-6 items-center rounded-md px-1.5 text-micro text-l3 transition-colors hover:bg-err/10 hover:text-err-text disabled:opacity-50"
              >
                {cancelling ? "取消中…" : "取消"}
              </button>
            </div>
          </div>

          {!logOpen && (
            <div className="flex items-center gap-2 border-t border-hairline bg-canvas/70 px-3 py-1.5 text-micro text-l3">
              <span className="min-w-0 flex-1 truncate font-mono" title={statusLine}>
                {statusLine}
              </span>
              {peerHint && !statusLine.includes(peerHint) && (
                <span className="shrink-0 text-l4">{peerHint}</span>
              )}
            </div>
          )}

          {logOpen && (
            <pre
              ref={(el) => {
                if (el) el.scrollTop = el.scrollHeight;
              }}
              className="max-h-40 overflow-auto whitespace-pre-wrap break-all border-t border-hairline bg-canvas px-3 py-2 font-mono text-micro leading-relaxed text-l2"
            >
              {collapsedOutput || statusLine}
            </pre>
          )}

          {idleMin >= 2 && (
            <div className="border-t border-hairline bg-warn px-3 py-1.5 text-xs text-warn-text">
              已 {idleMin} 分钟无新输出：可能是网络较慢，或命令在等待确认（可在下方输入回答，或点右上「取消」中止）。
            </div>
          )}

          {showInputBar && (
            <div className="flex items-center gap-1.5 border-t border-hairline bg-canvas px-3 py-1.5">
              <span className="font-mono text-xs text-l4">&gt;</span>
              <input
                value={cmdInput}
                onChange={(e) => onCmdInputChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") onSendInput();
                }}
                placeholder="输入回答（如 y），按 Enter 发送"
                className="flex-1 bg-transparent font-mono text-xs text-l2 outline-none placeholder:text-l4"
              />
            </div>
          )}
        </div>
      </Collapse>
    );
  }

  const r = result ?? lastResult;
  if (!r) {
    return <Collapse open={false}>{null}</Collapse>;
  }
  const head = agentCardHeadline({
    agentLabel,
    cmdKind,
    result: r,
  });
  const isErr = head.tone === "err";
  const isCancelled = head.tone === "cancelled";
  const hint = r.ok || isCancelled ? null : diagnose(r.output, r.method, isWindows);
  const borderTone = isErr
    ? "border-err-text/30"
    : head.tone === "ok"
      ? "border-ok-text/25"
      : "border-hairline";

  return (
    <Collapse open={open} className="mt-2.5 mb-3">
      <div className={`overflow-hidden rounded-lg border ${borderTone} ccode-well text-xs text-l2`}>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2">
          {head.tone === "ok" ? (
            <CircleCheck size={14} strokeWidth={1.9} className="shrink-0 text-ok-text" aria-hidden="true" />
          ) : isCancelled ? (
            <CircleMinus size={14} strokeWidth={1.9} className="shrink-0 text-l4" aria-hidden="true" />
          ) : (
            <CircleX size={14} strokeWidth={1.9} className="shrink-0 text-err-text" aria-hidden="true" />
          )}
          <span className={isErr ? "font-medium text-err-text" : "font-medium text-l1"}>
            {head.title}
          </span>
          {head.versionSpan && (
            <span className="font-mono text-micro tabular-nums text-l3">{head.versionSpan}</span>
          )}
          {head.methodLabel && (
            <span className="rounded bg-hover px-1.5 py-0.5 text-micro text-l3">
              {head.methodLabel}
            </span>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {(isErr || isCancelled) && (
              <button
                type="button"
                onClick={onRetry}
                className="inline-flex h-6 items-center rounded-md px-2 text-micro font-medium text-l2 transition-colors hover:bg-hover hover:text-l1"
              >
                {isCancelled ? "重新更新" : "重试"}
              </button>
            )}
            <button
              type="button"
              aria-label="收起更新提示"
              onClick={onDismiss}
              className="flex size-5 shrink-0 items-center justify-center rounded-sm text-l4 hover:bg-hover hover:text-l1"
            >
              <X size={13} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </div>
        </div>
        {r.output && !isCancelled && (
          <details open={isErr} className="border-t border-hairline px-3 py-1.5">
            <summary className="cursor-pointer list-none select-none text-micro text-l3 hover:text-l2">
              查看输出详情
            </summary>
            <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-md bg-canvas p-2 font-mono text-micro leading-relaxed text-l2">
              {r.output}
            </pre>
          </details>
        )}
        {hint && (
          <p className="flex items-start gap-1.5 border-t border-hairline px-3 py-1.5 text-xs text-l3">
            <Info size={13} strokeWidth={1.8} aria-hidden="true" className="mt-0.5 shrink-0 text-l4" />
            <span>建议：{hint}</span>
          </p>
        )}
      </div>
    </Collapse>
  );
}
