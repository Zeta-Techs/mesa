/** 离开一段时间后回到科研主对话：在时间线上方给一条小结（上次停在哪 / 离开后有什么变化 / 下一步）。
 *  点「知道了」或发出下一句话就收起；规则见 main-chat-return.ts。 */
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "../hotkeys";
import type { MainChatReceiptDto, MainChatReceiptListDto } from "../main-chat-followup";
import {
  buildReturnNote,
  isReturnAfterGap,
  readMainChatLastSeen,
  writeMainChatLastSeen,
  type ReturnNote,
} from "../main-chat-return";
import { samePath } from "../path-utils";
import { isProjectMainKeyFor } from "../quick-chat";
import { useAppStore } from "../store";
import { formatRevisitTimestamp } from "../task-revisit";
import type { AcceptanceLogEntryDto, ProjectConfigReadDto, ProjectDto, WorkspaceDto } from "../types";
import { requestResearchPaneTab } from "../use-research-checklist";
import { resolveProjectEntryRoute } from "../workspace-flow";
import { quietActionClass } from "./PageFrame";

async function loadNote(root: string, lastSeenAt: string, now: Date): Promise<ReturnNote | null> {
  const [cfg, workspaces, log, listed] = await Promise.all([
    invoke<ProjectConfigReadDto>("read_project_config", { path: root }),
    invoke<WorkspaceDto[]>("list_workspaces"),
    invoke<AcceptanceLogEntryDto[]>("read_acceptance_log", { path: root }),
    invoke<MainChatReceiptListDto | MainChatReceiptDto[]>("list_main_chat_receipts", { projectRoot: root, limit: 200 }),
  ]);
  return buildReturnNote({
    lastSeenAt,
    now,
    steps: cfg?.config?.steps ?? [],
    settings: cfg?.config?.settings,
    workspaces: (workspaces ?? []).filter((w) => samePath(w.repoPath, root, IS_WINDOWS)),
    acceptanceLog: log ?? [],
    receipts: Array.isArray(listed) ? listed : (listed?.entries ?? []),
    isWindows: IS_WINDOWS,
  });
}

export default function MainChatReturnNote({ cwd, tabId = null, reuseKey = null, active = true, generating = false }: {
  cwd?: string | null;
  tabId?: string | null;
  reuseKey?: string | null;
  active?: boolean;
  generating?: boolean;
}) {
  const storeReuseKey = useAppStore((s) =>
    tabId ? (s.terminalRunInputs.find((r) => r.tabId === tabId)?.reuseKey ?? null) : null,
  );
  // 对话页切走后只是隐藏、不卸载，标签仍算激活；在 Mesa 里去了别的页面也是离开
  const here = useAppStore((s) => s.page === "terminal") && active;
  const key = reuseKey ?? storeReuseKey;
  const isMain = Boolean(cwd && key?.startsWith("project-main:") && isProjectMainKeyFor(key, cwd, IS_WINDOWS));
  const [root, setRoot] = useState<string | null>(null);
  const [note, setNote] = useState<ReturnNote | null>(null);
  const rootRef = useRef<string | null>(null);
  rootRef.current = root;

  useEffect(() => {
    let alive = true;
    setRoot(null);
    setNote(null);
    if (!isMain || !cwd) return;
    void invoke<ProjectDto[] | null>("list_projects")
      .then((list) => {
        const hit = (Array.isArray(list) ? list : []).find((p) => samePath(p.path, cwd, IS_WINDOWS));
        if (alive && hit && resolveProjectEntryRoute(hit).workKind === "research") setRoot(hit.path);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [isMain, cwd]);

  /** 回到这个对话：离开够久就读一次本机记录 */
  const arrive = useCallback((target: string) => {
    const now = new Date();
    const lastSeenAt = readMainChatLastSeen(target, IS_WINDOWS);
    writeMainChatLastSeen(target, IS_WINDOWS, now);
    if (!lastSeenAt || !isReturnAfterGap(lastSeenAt, now)) return;
    void loadNote(target, lastSeenAt, now)
      .then((next) => {
        if (rootRef.current === target) setNote(next);
      })
      // 读不全就不出小结：半份记录会让人以为这段时间没有变化
      .catch(() => {});
  }, []);

  // 标签切走、去了别的页面、窗口失焦或关闭都算离开；回到前台再判断离开了多久
  useEffect(() => {
    if (!root || !here) return;
    arrive(root);
    const leave = () => writeMainChatLastSeen(root, IS_WINDOWS, new Date());
    const back = () => arrive(root);
    window.addEventListener("blur", leave);
    window.addEventListener("focus", back);
    window.addEventListener("beforeunload", leave);
    return () => {
      window.removeEventListener("blur", leave);
      window.removeEventListener("focus", back);
      window.removeEventListener("beforeunload", leave);
      leave();
    };
  }, [root, here, arrive]);

  useEffect(() => {
    if (generating) setNote(null);
  }, [generating]);

  if (!note) return null;
  return (
    <div className="relative z-10 shrink-0 px-4 pt-2">
      <section
        data-mesa-return-note="1"
        role="status"
        aria-label="回到项目"
        className="ccode-chat-column mx-auto w-full rounded-xl border border-hairline ccode-well px-3 py-2 text-xs leading-5 text-l2"
      >
        <div className="flex items-start justify-between gap-2">
          <p className="font-medium text-l1">上次离开：{formatRevisitTimestamp(note.since)}</p>
          <span className="flex shrink-0 items-center gap-1.5">
            <button type="button" className={quietActionClass} onClick={() => requestResearchPaneTab("tasks")}>
              任务与清单
            </button>
            <button type="button" className={quietActionClass} onClick={() => setNote(null)}>
              知道了
            </button>
          </span>
        </div>
        <p>离开前：{note.last}</p>
        <p>
          离开后：{note.changes.join("；")}
          {note.moreChanges > 0 ? `；另有 ${note.moreChanges} 条，见任务与清单` : ""}
        </p>
        <p>下一步：{note.next}</p>
      </section>
    </div>
  );
}
