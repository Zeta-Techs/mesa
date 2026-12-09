import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "../hotkeys";
import { sendHelpDelivery } from "../help-delivery";
import { pathWithin } from "../path-utils";
import {
  buildLatePeerArrivalNotice,
  selectUnannouncedPeers,
  type PeerCoordSnapshotDto,
  type PeerHeldMailDto,
} from "../project-peer-coord";
import { safeListen } from "../safe-listen";
import { useAppStore } from "../store";
import ProjectPeerCoordStrip, { type DeliveredPeerMailNotice } from "./ProjectPeerCoordStrip";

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
  setActiveId,
  prefillToTab,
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
  const [deliveredByTab, setDeliveredByTab] = useState<Record<string, DeliveredPeerMailNotice>>({});
  const [dismissedSharedRoots, setDismissedSharedRoots] = useState<Record<string, boolean>>({});
  const [wakeTick, setWakeTick] = useState(0);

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
        const res = await action.sendMessage(got.text).catch((e) => ({ error: String(e) }));
        if (res.error) {
          await invoke("mail_requeue", { ids: got.ids }).catch(() => {});
        } else if (got.peerSenders.length > 0) {
          setDeliveredByTab((prev) => ({
            ...prev,
            [tabId]: {
              tabId,
              senders: got.peerSenders,
              atMs: Date.now(),
            },
          }));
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

  const findOpenTabForRun = useCallback(
    (runId: string): string | null => {
      for (const [tid, st] of Object.entries(statuses)) {
        if (st?.runId === runId && tabs.some((t) => t.id === tid)) {
          return tid;
        }
      }
      return null;
    },
    [statuses, tabs],
  );

  const handleSendCoordNote = useCallback(
    (peerRunId: string, peerLabel: string, files: readonly string[]) => {
      const peerTabId = findOpenTabForRun(peerRunId);
      const fileList = files.slice(0, 4).join("、");
      const draft = `同项目另一段对话也正在处理 ${fileList}，麻烦先和「${snapshot?.meLabel || "隔壁对话"}」用 peek claim / tell 对齐一下各自负责的文件边界，避免互相覆盖。`;
      if (peerTabId) {
        setActiveId(peerTabId);
        prefillToTab(peerTabId, draft);
        toast(`已切到「${peerLabel}」并填好边界协调说明，确认后回车即可发送`, "info");
        return;
      }
      void invoke("mail_send", { toRun: peerRunId, text: draft })
        .then(() => {
          toast(`已给「${peerLabel}」发出边界协调留话，对方空闲时自动送达`, "success");
        })
        .catch((e) => toast(String(e), "warning"));
    },
    [findOpenTabForRun, prefillToTab, setActiveId, snapshot?.meLabel, toast],
  );

  const handleReleaseHeldMail = useCallback(
    (mail: PeerHeldMailDto) => {
      void invoke("mail_release", { a: mail.fromRun, b: mail.toRun })
        .then(() => {
          toast("已放行协调留话，正在继续投递", "success");
          void drainMailAndHelp();
        })
        .catch((e) => toast(String(e), "warning"));
    },
    [drainMailAndHelp, toast],
  );

  const stripNode =
    !splitActive && activeProjectRoot ? (
      <ProjectPeerCoordStrip
        peers={snapshot?.peers ?? []}
        overlappingFiles={snapshot?.overlappingFiles ?? []}
        heldMails={snapshot?.heldMails ?? []}
        deliveredNotice={deliveredByTab[activeId] ?? null}
        sharedHintDismissed={Boolean(dismissedSharedRoots[activeProjectRoot])}
        findOpenTabForRun={findOpenTabForRun}
        onJumpToTab={(tid) => setActiveId(tid)}
        onSendCoordNote={handleSendCoordNote}
        onReleaseHeldMail={handleReleaseHeldMail}
        onDismissDelivered={() =>
          setDeliveredByTab((prev) => {
            const next = { ...prev };
            delete next[activeId];
            return next;
          })
        }
        onDismissSharedHint={() =>
          setDismissedSharedRoots((prev) => ({
            ...prev,
            [activeProjectRoot]: true,
          }))
        }
      />
    ) : null;

  return {
    stripNode,
    wrapOutgoingPrompt,
  };
}
