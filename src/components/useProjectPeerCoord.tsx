import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "../hotkeys";
import { sendHelpDelivery } from "../help-delivery";
import { pathWithin } from "../path-utils";
import {
  buildLatePeerArrivalNotice,
  selectUnannouncedPeers,
  type PeerCoordSnapshotDto,
} from "../project-peer-coord";
import { safeListen } from "../safe-listen";
import { useAppStore } from "../store";
import {
  markUnifiedDeliveryOutcome,
  type UnifiedMessageRecordDto,
} from "../independent-review";

interface TakenMailBatchDto {
  ids: string[];
  text: string;
  peerSenders: string[];
}

interface TabPeerLite {
  id: string;
  initialCwd?: string;
}

interface TabStatusPeerLite {
  running?: boolean;
  shell?: boolean;
  runId?: string | null;
  cwd?: string;
  attention?: string | null;
}

interface TabSendActionLite {
  sendMessage: (text: string) => Promise<{ error: string | null }>;
}

/**
 * 同项目多标签协调运行态控制器（自 `TerminalPage.tsx` 外抽，降低巨型文件体积）：
 * 1. 接管 `help_delivery_take` 与 `mail_take` 空闲投递（15s 兜底 + `project-mail-wake` 秒级事件唤醒 + 回合变空闲即刻捞取）；
 * 2. 对打开中的项目对话目录同步 `.ccode` 非递归监听（`mail_watch_dirs`，兼容离线沙箱秒级收发）；
 * 3. 在单栏模式下拉取 `project_peer_coord_snapshot`，向先开的对话注入一次性新同伴提醒，并在顶部展示收信/暂停放行/文件撞车预警条。
 */
export function useProjectPeerCoord({
  visible,
  splitActive,
  activeId,
  focusedId,
  tabs,
  statuses,
  statusesRef,
  draftByTabRef,
  tabActionsRef,
  surfaceModeRef,
  defaultSurfaceRef,
  fsChangeTick,
  setActiveId: _setActiveId,
  prefillToTab: _prefillToTab,
  toast,
}: {
  visible: boolean;
  splitActive: boolean;
  activeId: string;
  focusedId: string;
  tabs: readonly TabPeerLite[];
  statuses: Record<string, TabStatusPeerLite>;
  statusesRef: MutableRefObject<Record<string, TabStatusPeerLite>>;
  draftByTabRef: MutableRefObject<Record<string, boolean>>;
  tabActionsRef: MutableRefObject<Map<string, TabSendActionLite>>;
  surfaceModeRef: MutableRefObject<Record<string, "chat" | "terminal">>;
  defaultSurfaceRef: MutableRefObject<"chat" | "terminal">;
  fsChangeTick: number;
  setActiveId: (tabId: string) => void;
  prefillToTab: (tabId: string, text: string) => void;
  toast: (msg: string, kind?: "info" | "success" | "warning" | "error") => void;
}) {
  const projectPaths = useAppStore((s) => s.projectPaths);
  const mailBusyRef = useRef(false);
  const pageVisibleRef = useRef(visible);
  pageVisibleRef.current = visible;
  const focusedIdRef = useRef(focusedId);
  focusedIdRef.current = focusedId;
  const helpDeliveryTick = useAppStore((s) => s.helpDeliveryTick);

  const [snapshot, setSnapshot] = useState<PeerCoordSnapshotDto | null>(null);
  const [wakeTick, setWakeTick] = useState(0);
  const [undeliveredMails, setUndeliveredMails] = useState<UnifiedMessageRecordDto[]>([]);
  const processedMailIdsRef = useRef<Set<string>>(new Set());

  // 记录每个标签已经向 AI 通报过的同伴 runId，避免每轮重复塞提示词
  const announcedPeersByTabRef = useRef<Map<string, Set<string>>>(new Map());
  const snapshotRef = useRef<PeerCoordSnapshotDto | null>(null);
  snapshotRef.current = snapshot;

  const resolveProjectRoot = useCallback(
    (cwd: string | undefined | null): string | null => {
      if (!cwd) return null;
      let best: string | null = null;
      for (const rootPath of projectPaths) {
        if (pathWithin(cwd, rootPath, IS_WINDOWS)) {
          if (!best || rootPath.length > best.length) {
            best = rootPath;
          }
        }
      }
      return best;
    },
    [projectPaths],
  );

  const activeTab = useMemo(() => tabs.find((t) => t.id === activeId) ?? null, [tabs, activeId]);
  const activeStatus = statuses[activeId];
  const activeCwd = activeStatus?.cwd || activeTab?.initialCwd || "";
  const activeProjectRoot = useMemo(
    () => resolveProjectRoot(activeCwd),
    [resolveProjectRoot, activeCwd],
  );
  const activeRunId = activeStatus?.runId ?? null;

  const drainMailAndHelp = useCallback(async () => {
    if (mailBusyRef.current) return;
    mailBusyRef.current = true;
    try {
      for (const [tabId, st] of Object.entries(statusesRef.current)) {
        if (
          !st?.running ||
          st.shell ||
          !st.runId ||
          st.attention === "working" ||
          st.attention === "confirm"
        ) {
          continue;
        }
        if (draftByTabRef.current[tabId]) continue;
        const action = tabActionsRef.current.get(tabId);
        if (!action) continue;

        let helpSent = false;
        const helpError = await sendHelpDelivery(
          st.runId,
          (runId) => invoke<[string, string] | null>("help_delivery_take", { runId }),
          (text) => {
            helpSent = true;
            return action.sendMessage(text);
          },
          (id, runId) => invoke<void>("help_delivery_ack", { id, runId }),
        ).catch((error) => `回答队列读取失败，未发送：${String(error)}`);
        if (helpError) toast(helpError, "warning");
        if (helpSent && !helpError) useAppStore.getState().bumpHelpRefresh();
        if (helpSent || helpError) continue;

        // 用户正聚焦在终端层时缓一拍，避免敲命令中途插入留话；显式「交给 Agent 继续」不受限
        if (
          pageVisibleRef.current &&
          tabId === focusedIdRef.current &&
          (surfaceModeRef.current[tabId] ?? defaultSurfaceRef.current) === "terminal"
        ) {
          continue;
        }
        const got = await invoke<TakenMailBatchDto | null>("mail_take", {
          runId: st.runId,
        }).catch(() => null);
        if (!got) continue;
        // 统一送达去重：同一 messageId 不在项目传话侧重复投递
        const freshIds = got.ids.filter((id) => !processedMailIdsRef.current.has(id));
        if (freshIds.length === 0) continue;
        for (const id of freshIds) processedMailIdsRef.current.add(id);

        const currentAction = tabActionsRef.current.get(tabId);
        if (!currentAction) {
          for (const id of freshIds) processedMailIdsRef.current.delete(id);
          await invoke("mail_requeue", { ids: freshIds }).catch(() => {});
          continue;
        }
        const res = await currentAction
          .sendMessage(got.text)
          .catch((e) => ({ error: String(e) }));
        const projRoot = resolveProjectRoot(st.cwd);
        if (res.error) {
          // 统一送达规则：送达失败明确显示「未送达」及原因，不静默循环重排，亦绝不改走协作桌通道重发
          const reason = String(res.error);
          const failedBatch: UnifiedMessageRecordDto[] = [];
          for (const id of freshIds) {
            const fallback: UnifiedMessageRecordDto = {
              messageId: id,
              projectRoot: projRoot,
              fromSession: got.peerSenders[0] ?? "you",
              fromLabel: got.peerSenders[0] ?? "项目同伴",
              toSession: st.runId,
              toTabId: tabId,
              toRunId: st.runId,
              toLabel: tabId,
              channel: "project_mail",
              status: "undelivered",
              failureReason: reason,
              textPreview: got.text.slice(0, 160),
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            };
            const rawRec = await markUnifiedDeliveryOutcome(
              id,
              "undelivered",
              reason,
              fallback,
            ).catch(() => fallback);
            failedBatch.push(rawRec && rawRec.messageId ? rawRec : fallback);
          }
          setUndeliveredMails((prev) => [
            ...failedBatch,
            ...prev.filter((x) => !freshIds.includes(x.messageId)),
          ]);
          toast(`项目内传话未送达：${reason}`, "warning");
        } else {
          for (const id of freshIds) {
            void markUnifiedDeliveryOutcome(id, "delivered", null, {
              messageId: id,
              projectRoot: projRoot,
              fromSession: got.peerSenders[0] ?? "you",
              fromLabel: got.peerSenders[0] ?? "项目同伴",
              toSession: st.runId,
              toTabId: tabId,
              toRunId: st.runId,
              toLabel: tabId,
              channel: "project_mail",
              status: "delivered",
              textPreview: got.text.slice(0, 160),
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            }).catch(() => {});
          }
        }
      }
    } finally {
      mailBusyRef.current = false;
    }
  }, [defaultSurfaceRef, draftByTabRef, statusesRef, surfaceModeRef, tabActionsRef, toast]);

  // 15s 兜底轮询（即使极端网络盘不支持 OS 文件监听也不丢信）
  useEffect(() => {
    const timer = window.setInterval(() => void drainMailAndHelp(), 15_000);
    return () => window.clearInterval(timer);
  }, [drainMailAndHelp]);

  // 监听后端回环唤醒或 `.ccode` 非递归文件监听发出的秒级信号
  useEffect(() => {
    return safeListen("project-mail-wake", () => {
      void drainMailAndHelp();
      setWakeTick((n) => n + 1);
    });
  }, [drainMailAndHelp]);

  // 同步当前活跃项目对话目录的 `.ccode` 轻量监听（兼容离线沙箱秒级收发）
  const watchedDirsKey = useMemo(() => {
    const dirs: string[] = [];
    for (const t of tabs) {
      const cwd = statuses[t.id]?.cwd || t.initialCwd;
      if (cwd && resolveProjectRoot(cwd) && !dirs.includes(cwd)) {
        dirs.push(cwd);
      }
    }
    return dirs.sort().join("\n");
  }, [tabs, statuses, resolveProjectRoot]);

  useEffect(() => {
    const dirs = watchedDirsKey ? watchedDirsKey.split("\n") : [];
    void invoke("mail_watch_dirs", { dirs }).catch(() => {});
  }, [watchedDirsKey]);

  useEffect(() => {
    if (helpDeliveryTick === 0) return;
    void drainMailAndHelp();
    const retry = window.setTimeout(() => void drainMailAndHelp(), 250);
    return () => window.clearTimeout(retry);
  }, [helpDeliveryTick, drainMailAndHelp]);

  // 任意对话回合结束变回空闲时立刻捞取排队消息
  const prevReadyTabsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const readyNow = new Set<string>();
    let becameReady = false;
    for (const [tabId, st] of Object.entries(statuses)) {
      if (
        st?.running &&
        !st.shell &&
        st.runId &&
        st.attention !== "working" &&
        st.attention !== "confirm"
      ) {
        readyNow.add(tabId);
        if (!prevReadyTabsRef.current.has(tabId)) becameReady = true;
      }
    }
    prevReadyTabsRef.current = readyNow;
    if (becameReady) void drainMailAndHelp();
  }, [statuses, drainMailAndHelp]);

  // 拉取同项目同伴与文件撞车快照（单对话无同伴时后端 0 git 子进程毫秒级直返）
  useEffect(() => {
    if (!visible || !activeProjectRoot) {
      setSnapshot(null);
      return;
    }
    let cancelled = false;
    void invoke<PeerCoordSnapshotDto>("project_peer_coord_snapshot", {
      projectRoot: activeProjectRoot,
      currentRunId: activeRunId,
    })
      .then((res) => {
        if (!cancelled) setSnapshot(res);
      })
      .catch(() => {
        if (!cancelled) setSnapshot(null);
      });
    return () => {
      cancelled = true;
    };
  }, [visible, activeProjectRoot, activeRunId, fsChangeTick, wakeTick]);

  // 为先开的（或从历史接回的）对话在用户发下一句消息时动态前置一次新同伴进场提醒
  const wrapOutgoingPrompt = useCallback((tabId: string, text: string): string => {
    if (splitActive || tabId !== focusedIdRef.current) return text;
    const snap = snapshotRef.current;
    if (!snap || snap.peers.length === 0) return text;
    let announced = announcedPeersByTabRef.current.get(tabId);
    if (!announced) {
      announced = new Set<string>();
      announcedPeersByTabRef.current.set(tabId, announced);
    }
    const fresh = selectUnannouncedPeers(snap.peers, announced);
    if (fresh.length === 0) return text;
    for (const p of fresh) announced.add(p.runId);
    const notice = buildLatePeerArrivalNotice(fresh, IS_WINDOWS);
    return notice ? `${notice}${text}` : text;
  }, [splitActive]);


  const dismissUndeliveredMail = useCallback((messageId: string) => {
    setUndeliveredMails((prev) => prev.filter((x) => x.messageId !== messageId));
  }, []);

  return {
    wrapOutgoingPrompt,
    undeliveredMails,
    dismissUndeliveredMail,
  };
}
