import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { safeListen } from "../safe-listen";
import { sendSystemNotification } from "../system-notification";
import { useAppStore } from "../store";
import { IS_WINDOWS } from "../hotkeys";
import { filterDismissed, helpNotifyKeys } from "../inbox";
import { helpNotDismissed, helpPendingByRoot } from "../help-requests";
import { petSpeaksInstead, readPetDnd } from "../desk-pet";
import {
  buildAppInboxItems,
  type AppInboxSnapshotDto,
} from "../inbox-aggregate";
import type { HelpRequestDto, SchedulerRunDonePayload } from "../types";

const EMPTY_SNAPSHOT: AppInboxSnapshotDto = {
  projects: [],
  workspaces: [],
  health: {},
  artifactReady: [],
  schedules: [],
  helpRequests: [],
};

function fireHelpNotification(sourceCount: number) {
  if (petSpeaksInstead(useAppStore.getState().settings, readPetDnd(), Date.now())) {
    return Promise.resolve();
  }
  return sendSystemNotification({
    title: "人工请求",
    body: `${sourceCount} 个来源有人工请求`,
  });
}

/**
 * 顶栏「待处理」与工作台收件箱的轻量全局聚合 Hook（挂在 App.tsx，零 DOM 零大页挂载）：
 * 取代此前 App.tsx 开机强制隐藏挂载 17,000+ 行 WorkspacesPage 的方案，
 * 经单次异步 Rust 命令 `app_inbox_snapshot` 拉取快照并按事件驱动增量刷新。
 */
export function useAppInbox({
  page,
  titleInboxOpen,
}: {
  page: string;
  titleInboxOpen: boolean;
}) {
  const terminalRunInputs = useAppStore((s) => s.terminalRunInputs);
  const sessions = useAppStore((s) => s.sessions);
  const helpDismissed = useAppStore((s) => s.helpDismissed);
  const inboxDismissed = useAppStore((s) => s.inboxDismissed);
  const skillAdaptJobs = useAppStore((s) => s.skillAdaptJobs);
  const profileIssues = useAppStore((s) => s.profileIssues);
  const profiles = useAppStore((s) => s.profiles);
  const depCheck = useAppStore((s) => s.depCheck);
  const projectsVersion = useAppStore((s) => s.projectsVersion);
  const helpRefreshTick = useAppStore((s) => s.helpRefreshTick);
  const notificationsEnabled = useAppStore(
    (s) => s.settings?.notificationsEnabled ?? true,
  );
  const setInboxItems = useAppStore((s) => s.setInboxItems);
  const setHelpPending = useAppStore((s) => s.setHelpPending);
  const setProjectPaths = useAppStore((s) => s.setProjectPaths);

  const [snapshot, setSnapshot] = useState<AppInboxSnapshotDto>(EMPTY_SNAPSHOT);
  const [liveTail, setLiveTail] = useState<Record<string, string>>({});
  const inFlightRef = useRef(false);
  const lastFocusPullRef = useRef(0);

  const pullSnapshot = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    try {
      const next = await invoke<AppInboxSnapshotDto>("app_inbox_snapshot");
      if (!next) return;
      setSnapshot(next);
      setProjectPaths(next.projects.map((p) => p.path));
    } catch {
      /* 下轮事件触发重试 */
    } finally {
      inFlightRef.current = false;
    }
  }, [setProjectPaths]);

  // 首屏画完 300ms 后轻拉一次快照，不阻塞首帧交互
  useEffect(() => {
    const t = window.setTimeout(() => void pullSnapshot(), 300);
    return () => window.clearTimeout(t);
  }, [pullSnapshot]);

  // 项目列表变更 / 人工请求刷新 / 切到工作台或项目页 / 点开顶栏待处理时刷新快照
  const inboxFocused = page === "workbench" || page === "workspaces" || titleInboxOpen;
  useEffect(() => {
    if (projectsVersion > 0 || helpRefreshTick > 0 || inboxFocused) {
      void pullSnapshot();
    }
  }, [projectsVersion, helpRefreshTick, inboxFocused, pullSnapshot]);

  // 窗口重新获焦时最多每 15 秒轻刷一次
  useEffect(() => {
    const onFocus = () => {
      const now = Date.now();
      if (now - lastFocusPullRef.current < 15_000) return;
      lastFocusPullRef.current = now;
      void pullSnapshot();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [pullSnapshot]);

  // 定时巡检完成 / 文献命中被采纳时立即刷新收件箱
  useEffect(() => {
    const reload = () => void pullSnapshot();
    const offDone = safeListen<SchedulerRunDonePayload>("scheduler-run-done", reload);
    const offAdopt = safeListen("watch-run-adopted", reload);
    return () => {
      offDone();
      offAdopt();
    };
  }, [pullSnapshot]);

  // 终端运行从非 done → done 跃迁时刷一次工作区健康态，无需轮询
  const doneSeenRef = useRef<Record<string, boolean>>({});
  useEffect(() => {
    let hit = false;
    for (const input of terminalRunInputs) {
      const isDone = input.attention === "done";
      if (isDone && !doneSeenRef.current[input.cwd]) hit = true;
      doneSeenRef.current[input.cwd] = isDone;
    }
    if (hit) void pullSnapshot();
  }, [terminalRunInputs, pullSnapshot]);

  // 人工请求轻量保鲜：有 AI 在干活时每 20 秒只拉 help-wanted.md（不重扫 git 健康度）
  const helpAttentionSig = terminalRunInputs
    .map((i) => `${i.cwd}:${i.attention ?? ""}`)
    .join("\n");
  const helpAnyWorking = terminalRunInputs.some(
    (i) => i.running && i.attention === "working",
  );
  useEffect(() => {
    let cancelled = false;
    const pullHelp = () =>
      invoke<HelpRequestDto[]>("list_help_requests")
        .then((next) => {
          if (cancelled) return;
          setSnapshot((prev) =>
            JSON.stringify(prev.helpRequests) === JSON.stringify(next)
              ? prev
              : { ...prev, helpRequests: next },
          );
        })
        .catch(() => {});
    if (helpAttentionSig) void pullHelp();
    const timer = helpAnyWorking ? window.setInterval(() => void pullHelp(), 20_000) : null;
    return () => {
      cancelled = true;
      if (timer !== null) window.clearInterval(timer);
    };
  }, [helpAttentionSig, helpAnyWorking]);

  // 外部活跃会话（无终端标签）的尾部注意力：仅在收件箱相关视图关注时查最多 10 条
  const liveSig = sessions
    .filter((s) => s.live && !s.internal)
    .map((s) => `${s.agent}:${s.sessionId}`)
    .join("\n");
  useEffect(() => {
    if (!inboxFocused || !liveSig) return;
    const targets = sessions.filter((s) => s.live && !s.internal).slice(0, 10);
    let cancelled = false;
    void Promise.all(
      targets.map(async (s) => {
        try {
          const state = await invoke<string>("session_tail_state", {
            agent: s.agent,
            filePath: s.filePath,
          });
          return [`${s.agent}:${s.sessionId}`, state] as const;
        } catch {
          return null;
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      const map: Record<string, string> = {};
      for (const e of entries) if (e) map[e[0]] = e[1];
      setLiveTail(map);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inboxFocused, liveSig]);

  // 同步各项目未回答人工请求数进 store
  useEffect(() => {
    setHelpPending(
      helpPendingByRoot(helpNotDismissed(snapshot.helpRequests, helpDismissed)),
    );
  }, [snapshot.helpRequests, helpDismissed, setHelpPending]);

  const rawInboxItems = useMemo(
    () =>
      buildAppInboxItems({
        snapshot,
        terminalRunInputs,
        sessions,
        liveTail,
        helpDismissed,
        skillAdaptJobs,
        profileIssues,
        profiles,
        depCheck,
        isWindows: IS_WINDOWS,
      }),
    [
      snapshot,
      terminalRunInputs,
      sessions,
      liveTail,
      helpDismissed,
      skillAdaptJobs,
      profileIssues,
      profiles,
      depCheck,
    ],
  );

  // 镜像已过滤的待处理条目进 store（签名不变不重写，防止无关重渲）
  const visibleItems = useMemo(
    () => filterDismissed(rawInboxItems, inboxDismissed),
    [rawInboxItems, inboxDismissed],
  );
  const inboxSig = visibleItems.map((it) => `${it.key}=${it.text}`).join("|");
  useEffect(() => {
    setInboxItems(visibleItems);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inboxSig, setInboxItems]);

  // 窗口隐藏时，新增人工请求来源触发系统通知（edge-trigger + 30s 去抖）
  const helpPrevKeysRef = useRef<Set<string> | null>(null);
  const helpNotifySentRef = useRef(new Map<string, number>());
  const helpKeys = rawInboxItems
    .filter((it) => it.key.startsWith("help:"))
    .map((it) => it.key);
  const helpKeysSig = helpKeys.join("\n");
  useEffect(() => {
    for (const key of [...helpNotifySentRef.current.keys()]) {
      if (!helpKeys.includes(key)) helpNotifySentRef.current.delete(key);
    }
    const prev = helpPrevKeysRef.current;
    helpPrevKeysRef.current = new Set(helpKeys);
    if (!notificationsEnabled || !document.hidden) return;
    const now = Date.now();
    const fresh = helpNotifyKeys(prev, helpKeys, helpNotifySentRef.current, now);
    if (fresh.length === 0) return;
    for (const key of fresh) helpNotifySentRef.current.set(key, now);
    void fireHelpNotification(fresh.length);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [helpKeysSig, notificationsEnabled]);
}
