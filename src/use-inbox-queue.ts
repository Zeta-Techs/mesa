/**
 * 待处理浮层的拍板队列 hook（P1w §25.4，从原 WorkbenchPage 迁移而来）：
 * - 把收件箱条目 + 待验收目标（pending_review）合成统一队列并按项目分组；
 * - 浮层打开时订阅待确认标签的旁路通道快照，对支持官方协议回复的 Agent 提供行内「允许一次 / 拒绝」；
 * - 审批与收起统一走模块级 `createDeferred` 5 秒撤销窗口（关掉浮层后送出与撤销仍照常生效）。
 */
import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useAppStore, type InboxItem } from "./store";
import { dismissToast, toast } from "./toast";
import { IS_WINDOWS } from "./hotkeys";
import { pathWithin, samePath } from "./path-utils";
import { approvalChoices, approvalTitle, displayCommand, type ChatChannelSnapshot } from "./chat-channel";
import {
  approvalHiddenKey,
  buildDecisionQueue,
  createDeferred,
  groupQueueRowsByProject,
  pruneHidden,
  QUEUE_UNDO_MS,
  type QueueApproval,
  type QueueRow,
} from "./workbench-queue";
import { AGENTS, type ProjectDto, type TaskDto } from "./types";

const popoverDeferred = createDeferred({
  set: (fn, ms) => window.setTimeout(fn, ms),
  clear: (id) => window.clearTimeout(id as number),
});

function agentLabelOf(agentId: string): string {
  return AGENTS.find((a) => a.id === agentId)?.label ?? agentId;
}

export function useInboxDecisionQueue({
  open,
  inboxItems,
  onRunAction,
  onDismiss,
}: {
  open: boolean;
  inboxItems: readonly InboxItem[];
  onRunAction: (item: InboxItem) => void;
  onDismiss: (item: InboxItem) => void;
}) {
  const terminalRunInputs = useAppStore((s) => s.terminalRunInputs);
  const [projects, setProjects] = useState<ProjectDto[]>([]);
  const [reviewTasks, setReviewTasks] = useState<TaskDto[]>([]);
  const [channelSnaps, setChannelSnaps] = useState<Record<string, ChatChannelSnapshot | null>>({});
  const [queueHidden, setQueueHidden] = useState<Set<string>>(() => new Set());
  const [openApprovalKey, setOpenApprovalKey] = useState<string | null>(null);

  // 浮层打开时读一次项目名与待验收目标
  useEffect(() => {
    if (!open) return;
    let stale = false;
    invoke<ProjectDto[]>("list_projects")
      .then((list) => {
        if (!stale) setProjects(list);
      })
      .catch(() => {});
    invoke<TaskDto[]>("task_list", { projectRoot: null })
      .then((list) => {
        if (!stale) {
          setReviewTasks(list.filter((t) => !t.archivedAt && t.status === "pending_review"));
        }
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [open]);

  const confirmTabs = useMemo(() => {
    const out: Record<string, string> = {};
    for (const item of inboxItems) {
      if (!item.key.startsWith("confirm:") || item.action.type !== "run") continue;
      const { runId, tabId } = item.action;
      const tab = tabId ?? terminalRunInputs.find((r) => runId && r.runId === runId)?.tabId;
      if (tab) out[item.key] = tab;
    }
    return out;
  }, [inboxItems, terminalRunInputs]);

  const confirmTabSig = useMemo(
    () => [...new Set(Object.values(confirmTabs))].sort().join("\n"),
    [confirmTabs],
  );

  useEffect(() => {
    if (!open || !confirmTabSig) return;
    let stale = false;
    const unlisteners: Array<() => void> = [];
    for (const tabId of confirmTabSig.split("\n")) {
      const put = (snap: ChatChannelSnapshot | null) => {
        if (!stale) setChannelSnaps((cur) => ({ ...cur, [tabId]: snap }));
      };
      void invoke<ChatChannelSnapshot | null>("chat_channel_snapshot", { tabId })
        .then(put)
        .catch(() => put(null));
      listen<ChatChannelSnapshot | null>(`chat-channel-${tabId}`, (e) => put(e.payload))
        .then((u) => {
          if (stale) u();
          else unlisteners.push(u);
        })
        .catch(() => {});
    }
    return () => {
      stale = true;
      unlisteners.forEach((u) => u());
    };
  }, [open, confirmTabSig]);

  const approvals = useMemo(() => {
    const out: Record<string, QueueApproval> = {};
    for (const [key, tabId] of Object.entries(confirmTabs)) {
      const snap = channelSnaps[tabId];
      const a = snap?.approval;
      if (!snap || !a || !a.requestId || snap.turn?.status !== "awaiting_approval") continue;
      const choices = approvalChoices(a, snap.agent);
      const allow = choices.find((c) => c.decision === "allow");
      const deny =
        choices.find((c) => c.decision === "deny" && !c.persistent) ??
        choices.find((c) => c.decision === "deny");
      if (!allow || !deny) continue;
      out[key] = {
        tabId,
        requestId: a.requestId,
        title: approvalTitle(a, agentLabelOf(snap.agent)),
        detail: a.command ? displayCommand(a.command) : a.path,
        allowLabel: allow.label,
        denyLabel: deny.label,
        request: a,
        agent: agentLabelOf(snap.agent),
        conversationCwd: terminalRunInputs.find((run) => run.tabId === tabId)?.cwd ?? null,
      };
    }
    return out;
  }, [confirmTabs, channelSnaps, terminalRunInputs]);

  function projectNameForItem(item: InboxItem): string | null {
    const action = item.action;
    let root: string | null = null;
    if (
      action.type === "project" ||
      action.type === "litWatch" ||
      action.type === "schedules" ||
      action.type === "help"
    ) {
      root = action.projectRoot;
    } else if (action.type === "review") {
      root = action.worktreePath;
    } else if (action.type === "run") {
      const run = terminalRunInputs.find(
        (r) => (action.tabId && r.tabId === action.tabId) || (action.runId && r.runId === action.runId),
      );
      root = run?.cwd ?? null;
    }
    if (root) {
      const hit = projects.find(
        (p) => samePath(p.path, root!, IS_WINDOWS) || pathWithin(root!, p.path, IS_WINDOWS),
      );
      if (hit) return hit.name;
    }
    const prefix = item.text.split(" · ")[0]?.trim();
    if (prefix && projects.some((p) => p.name === prefix)) return prefix;
    return null;
  }

  const rows = useMemo(
    () =>
      buildDecisionQueue({
        inbox: inboxItems,
        reviews: reviewTasks.map((t) => ({
          id: t.id,
          label: t.name,
          projectName: t.projectRoot
            ? (projects.find((p) => samePath(p.path, t.projectRoot!, IS_WINDOWS))?.name ?? null)
            : null,
        })),
        projectOf: projectNameForItem,
        approvals,
        hidden: queueHidden,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [inboxItems, reviewTasks, projects, approvals, queueHidden, terminalRunInputs],
  );

  const projectGroups = useMemo(() => groupQueueRowsByProject(rows), [rows]);

  const presentSig = useMemo(
    () =>
      [...inboxItems.map((i) => i.key), ...reviewTasks.map((t) => `review:${t.id}`)].join("\n"),
    [inboxItems, reviewTasks],
  );
  useEffect(() => {
    setQueueHidden((cur) => {
      if (cur.size === 0) return cur;
      const next = pruneHidden(cur, presentSig ? presentSig.split("\n") : []);
      return next.size === cur.size ? cur : next;
    });
  }, [presentSig]);

  function hideRow(key: string, hidden: boolean) {
    setQueueHidden((cur) => {
      const next = new Set(cur);
      if (hidden) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  function deferRow(key: string, message: string, commit: () => Promise<void> | void) {
    const id = `inboxq:${key}`;
    hideRow(key, true);
    popoverDeferred.schedule(
      id,
      () => {
        dismissToast(id);
        void Promise.resolve()
          .then(commit)
          .catch(() => hideRow(key, false));
      },
      QUEUE_UNDO_MS,
    );
    toast(message, "info", {
      key: id,
      sticky: true,
      actions: [
        {
          label: "撤销",
          onClick: () => {
            if (popoverDeferred.cancel(id)) hideRow(key, false);
          },
        },
      ],
    });
  }

  function answerApproval(row: QueueRow<InboxItem>, decision: "allow" | "deny") {
    const approval = row.kind === "inbox" ? row.approval : null;
    if (!approval) return;
    deferRow(
      approvalHiddenKey(row.key, approval.requestId),
      `将在 5 秒后${decision === "allow" ? "允许一次" : "拒绝"}，仍可撤销：${approval.title}`,
      async () => {
        try {
          await invoke("chat_channel_reply", {
            tabId: approval.tabId,
            requestId: approval.requestId,
            decision,
          });
          toast(`已发送${decision === "allow" ? "允许一次" : "拒绝"}：${approval.title}`, "success");
        } catch (reason) {
          toast(`没能送到：${String(reason)}，可以回到对话里回答`, "error");
          throw reason;
        }
      },
    );
    setOpenApprovalKey(null);
  }

  function dismissQueueRow(row: QueueRow<InboxItem>) {
    if (row.kind !== "inbox" || !row.dismissible) return;
    const item = row.item;
    deferRow(row.key, `已收起：${row.text}`, () => onDismiss(item));
  }

  function openQueueRow(row: QueueRow<InboxItem>) {
    if (row.kind === "inbox") {
      if (row.approval) {
        setOpenApprovalKey(row.key);
        return;
      }
      onRunAction(row.item);
      return;
    }
    const task = reviewTasks.find((t) => t.id === row.taskId);
    const st = useAppStore.getState();
    if (task?.projectRoot) {
      st.setTaskReviewReq({ projectRoot: task.projectRoot, taskId: task.id });
      st.setSelectProjectReq(task.projectRoot);
      st.setPage("workspaces");
    }
  }

  const openApprovalRow = useMemo(
    () =>
      openApprovalKey
        ? rows.find((r) => r.kind === "inbox" && r.key === openApprovalKey && r.approval) ?? null
        : null,
    [rows, openApprovalKey],
  );

  return {
    rows,
    projectGroups,
    answerApproval,
    dismissQueueRow,
    openQueueRow,
    openApprovalRow,
    closeApprovalPanel: () => setOpenApprovalKey(null),
  };
}
