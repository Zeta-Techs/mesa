import { invoke } from "@tauri-apps/api/core";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { CornerDownLeft, Folder, MessageSquare, Search } from "lucide-react";
import { createPortal } from "react-dom";
import {
  createProjectScopedQueryGate,
  openSearchHitForViewing,
  tieredWorkspaceSearch,
  type SearchProjectScope,
} from "../cross-project-lit-reuse";
import { IS_WINDOWS } from "../hotkeys";
import { Modal } from "./Modal";
import RunCaret from "./RunCaret";
import { useAnimatedDismiss } from "../exit-animation";
import { createImeLock } from "../ime-guard";
import { absTime, relTime } from "../rel-time";
import {
  matchesRailChatFilter,
  railChatInCurrentProject,
  railSearch,
  type RailSearchChat,
  type RailSearchHit,
  type RailSearchFilter,
  type RailSearchProject,
} from "../rail-search";
import type { SessionSearchResultDto } from "../types";

/** 侧栏固定搜索入口打开的搜索弹层（2026-10-24 照 Claude 客户端）：
 *  对话和项目一起搜，不输入时列最近的对话；↑↓ 选、回车打开、Esc 关。
 *  打开什么由宿主（ProjectTree）给回调，本组件只管列和选。 */
export default function RailSearchPalette<C, P>({
  chats,
  projects,
  currentProjectRoot = null,
  currentFolder = null,
  onOpenChat,
  onOpenProject,
  onClose,
}: {
  chats: RailSearchChat<C>[];
  projects: RailSearchProject<P>[];
  currentProjectRoot?: string | null;
  currentFolder?: string | null;
  onOpenChat: (chat: RailSearchChat<C>) => void;
  onOpenProject: (project: RailSearchProject<P>) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [filter, setFilter] = useState<RailSearchFilter>("all");
  const [scope, setScope] = useState<SearchProjectScope>(
    currentFolder ? "current_project" : "all_projects",
  );
  const [bodySnippets, setBodySnippets] = useState<Record<string, string>>({});
  const [pendingIndexCount, setPendingIndexCount] = useState(0);
  const [bodySearching, setBodySearching] = useState(false);
  const [bodySearched, setBodySearched] = useState(false);
  const [bodyError, setBodyError] = useState<string | null>(null);
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const imeLockRef = useRef(createImeLock());
  const queryGateRef = useRef(createProjectScopedQueryGate(IS_WINDOWS));
  const liveCtxRef = useRef({ currentProjectRoot, scope, query });
  liveCtxRef.current = { currentProjectRoot, scope, query };
  const { dismiss, exiting } = useAnimatedDismiss(onClose);
  const titleHits = useMemo(
    () => railSearch(chats, projects, query, filter, { currentFolder, currentProjectRoot, isWindows: IS_WINDOWS, scope }),
    [chats, projects, query, filter, currentFolder, currentProjectRoot, scope],
  );
  const bodyExtraHits = useMemo(() => {
    if (!bodySearched || !query.trim()) return [] as RailSearchHit<C, P>[];
    const inTitle = new Set(
      titleHits.filter((h) => h.kind === "chat").map((h) => h.item.key),
    );
    return chats
      .filter((c) => {
        if (inTitle.has(c.key) || !bodySnippets[c.key]) return false;
        if (!matchesRailChatFilter(c, filter, true)) return false;
        if (
          scope === "current_project" &&
          !railChatInCurrentProject(c, { currentProjectRoot, currentFolder, isWindows: IS_WINDOWS })
        ) {
          return false;
        }
        return true;
      })
      .map((item) => ({ kind: "chat" as const, item }));
  }, [bodySearched, query, titleHits, chats, bodySnippets, filter, scope, currentProjectRoot, currentFolder]);
  const hits = useMemo(() => [...titleHits, ...bodyExtraHits], [titleHits, bodyExtraHits]);
  const searching = query.trim() !== "";
  const tieredStatus = useMemo(
    () =>
      tieredWorkspaceSearch({
        query,
        currentProjectRoot,
        scope,
        includeDeepContent: bodySearched,
        pendingSessionIndexCount: pendingIndexCount,
        candidates: [],
        isWindows: IS_WINDOWS,
      }),
    [query, currentProjectRoot, scope, bodySearched, pendingIndexCount],
  );

  useEffect(() => {
    setBodySnippets({});
    setPendingIndexCount(0);
    setBodySearched(false);
    setBodySearching(false);
    setBodyError(null);
  }, [query, scope, currentProjectRoot]);

  const runOnDemandBodySearch = () => {
    const q = query.trim();
    if (!q) return;
    const ticket = queryGateRef.current.issue(currentProjectRoot, scope, q);
    setBodySearching(true);
    setBodyError(null);
    void invoke<SessionSearchResultDto>("search_sessions", { query: q })
      .then((res) => {
        const cur = liveCtxRef.current;
        const gate = queryGateRef.current.accept(
          ticket,
          cur.currentProjectRoot,
          cur.scope,
          cur.query,
        );
        if (!gate.accepted) return;
        const map: Record<string, string> = {};
        for (const h of res.hits ?? []) {
          const k = `${h.agent}:${h.sessionId}`;
          const kAlt = `${h.agent}\n${h.sessionId}`;
          const snip = h.snippet?.trim() || "命中对话正文";
          map[k] = snip;
          map[kAlt] = snip;
        }
        setBodySnippets(map);
        setPendingIndexCount(res.pending ?? 0);
        setBodySearched(true);
      })
      .catch((err) => {
        setBodyError(`正文搜索失败：${String(err)}`);
      })
      .finally(() => {
        setBodySearching(false);
      });
  };

  const activeIndex = Math.min(index, hits.length - 1);
  // 键盘移到可视区外时跟着滚
  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-idx="${activeIndex}"]`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, hits]);

  const openAt = (i: number) => {
    const hit = hits[i];
    if (!hit) return;
    // R34 / V34B：点开仅用于查看定位，绝不自动把跨项目内容附带进当前输入框
    openSearchHitForViewing(
      {
        id: hit.item.key,
        projectRoot: hit.kind === "project" ? hit.item.path : hit.item.folder,
        kind: hit.kind === "project" ? "project" : "chat_title",
      },
      null,
    );
    onClose();
    if (hit.kind === "chat") onOpenChat(hit.item);
    else onOpenProject(hit.item);
  };

  const groupOf = (hit: RailSearchHit<C, P>) =>
    !searching ? "最近对话" : hit.kind === "project" ? "项目" : "对话";

  return createPortal(
    <Modal
      open
      title="搜索对话和项目"
      onClose={dismiss}
      initialFocusRef={inputRef}
      size="lg"
      layer="overlay"
      overflow="hidden"
      panelClassName={`self-start mt-[8vh] max-h-[80vh]! ${exiting ? "ccode-exiting" : ""}`}
      contentClassName="flex min-h-0 flex-1 flex-col"
    >
      <div className="flex items-center gap-2.5 border-b border-hairline">
        <Search size={16} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => { setQuery(e.target.value); setIndex(0); }}
          onCompositionStart={() => {
            imeLockRef.current.onCompositionStart();
          }}
          onCompositionEnd={() => {
            imeLockRef.current.onCompositionEnd();
          }}
          onKeyDown={(e) => {
            if (imeLockRef.current.blocksKey(e)) return;
            const n = hits.length;
            if (e.key === "ArrowDown") {
              e.preventDefault();
              if (n) setIndex((activeIndex + 1) % n);
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              if (n) setIndex((activeIndex - 1 + n) % n);
            } else if (e.key === "Enter") {
              e.preventDefault();
              if (!exiting) openAt(activeIndex);
            }
          }}
          placeholder="搜索对话和项目"
          aria-label="搜索对话和项目"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined}
          className="ccode-picker-search h-12 min-w-0 flex-1 bg-transparent text-sm text-l1 outline-none placeholder:text-l4"
        />
      </div>
      <div role="group" aria-label="对话状态筛选" className="-ml-2.5 flex shrink-0 flex-wrap gap-1 py-2">
        {([
          ["all", "全部"],
          ["working", "运行中"],
          ["confirm", "等确认"],
          ["queued", "待发"],
          ["stopped", "已停"],
          ["pinned", "置顶"],
          ["archived", "已归档"],
          ["unread", "未读"],
        ] as const).map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={filter === value}
            onClick={() => { setFilter(value); setIndex(0); inputRef.current?.focus(); }}
            className={`flex h-7 items-center gap-1.5 rounded-md px-2 text-xs ${filter === value ? "bg-seg-sel text-l1" : "text-l3 hover:bg-hover"}`}
          >
            {(value === "working" || value === "confirm" || value === "unread") && (
              <RunCaret state={value} decorative />
            )}
            <span className="text-xs">{label}</span>
          </button>
        ))}
        {currentFolder && (
          <button
            type="button"
            onClick={() => {
              setScope((s) => (s === "current_project" ? "all_projects" : "current_project"));
              setIndex(0);
              inputRef.current?.focus();
            }}
            className="ml-auto flex h-7 items-center rounded-md border border-hairline px-2 text-xs text-l2 hover:bg-hover hover:text-l1"
          >
            {scope === "current_project" ? "仅当前项目（切全部项目）" : "全部项目"}
          </button>
        )}
      </div>
      {searching && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 pb-1 text-micro text-l4">
          <span className={bodyError ? "text-err-text" : undefined}>
            {bodyError ??
              tieredStatus.unindexedScopes[0] ??
              "已按需展开对话正文检索；点开仅查看，不自动附带进当前对话"}
          </span>
          {!bodySearched && (
            <button
              type="button"
              disabled={bodySearching}
              onClick={runOnDemandBodySearch}
              className="text-cta hover:underline disabled:opacity-50"
            >
              {bodySearching ? "正在搜正文…" : "按需搜对话正文"}
            </button>
          )}
        </div>
      )}
      <span role="status" className="sr-only">{hits.length} 条结果</span>
      <ul ref={listRef} id={listId} role="listbox" aria-label="搜索结果" className="-mx-2.5 min-h-0 max-h-[min(480px,50vh)] overflow-auto py-1.5">
        {hits.map((hit, i) => {
          const selected = i === activeIndex;
          const group = groupOf(hit);
          const showGroup = searching && (i === 0 || groupOf(hits[i - 1]) !== group);
          const Icon = hit.kind === "project" ? Folder : MessageSquare;
          const title = hit.kind === "project" ? hit.item.name : hit.item.title;
          const sub =
            hit.kind === "project"
              ? hit.item.path
              : bodySnippets[hit.item.key]
                ? `${hit.item.folder} · ${bodySnippets[hit.item.key]}`
                : hit.item.folder;
          const when = hit.kind === "chat" ? relTime(hit.item.updatedAt) : "";
          return (
            <li key={`${hit.kind}:${hit.item.key}`} role="presentation">
              {showGroup && <div aria-hidden="true" className="px-2.5 pb-1 pt-2 text-micro text-l3">{group}</div>}
              <div
                role="option"
                id={`${listId}-${i}`}
                aria-selected={selected}
                onMouseDown={(e) => e.preventDefault()}
                data-idx={i}
                onClick={() => { if (!exiting) openAt(i); }}
                // 用 mousemove 而不是 mouseenter：键盘滚动列表时，停着的鼠标不该把选中抢走
                onMouseMove={() => {
                  if (!selected) setIndex(i);
                }}
                title={
                  hit.kind === "chat"
                    ? `${hit.item.fullTitle}\n${hit.item.folder}${hit.item.updatedAt ? ` · ${absTime(hit.item.updatedAt)}` : ""}`
                    : hit.item.path
                }
                className={`flex h-9 w-full items-center gap-2.5 rounded-md px-2.5 text-left transition-colors ${
                  selected ? "bg-seg-sel text-l1" : "text-l2"
                }`}
              >
                <Icon
                  size={14}
                  strokeWidth={1.8}
                  aria-hidden="true"
                  className={`shrink-0 ${selected ? "text-l2" : "text-l3"}`}
                />
                <span className="min-w-0 shrink truncate text-sm">{title}</span>
                <span className="min-w-0 flex-1 truncate text-xs text-l4">{sub}</span>
                {hit.kind === "chat" && (
                  <span className="flex shrink-0 items-center gap-1">
                    {hit.item.state === "confirm" && (
                      <span className="rounded bg-warn-text/15 px-1.5 py-0.5 text-micro text-warn-text">等确认</span>
                    )}
                    {hit.item.state === "working" && (
                      <span className="rounded bg-ok-text/15 px-1.5 py-0.5 text-micro text-ok-text">正在执行</span>
                    )}
                    {Boolean(hit.item.stopped || ((hit.item.queuedCount ?? 0) > 0 && hit.item.queuePaused)) && (
                      <span className="rounded bg-hover px-1.5 py-0.5 text-micro text-l3">已停</span>
                    )}
                    {(hit.item.queuedCount ?? 0) > 0 && (
                      <span className="rounded bg-cta/15 px-1.5 py-0.5 text-micro text-cta-pill-text">
                        待发 {hit.item.queuedCount}
                      </span>
                    )}
                    {hit.item.pinned && (
                      <span className="rounded bg-hover px-1.5 py-0.5 text-micro text-l3">置顶</span>
                    )}
                    {hit.item.archived && (
                      <span className="rounded bg-hover px-1.5 py-0.5 text-micro text-l4">已归档</span>
                    )}
                  </span>
                )}
                {selected ? (
                  <CornerDownLeft size={13} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
                ) : (
                  when && <span className="shrink-0 text-xs text-l4">{when}</span>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {hits.length === 0 && (
        <p className="px-3.5 py-8 text-center text-xs text-l3">
          {filter !== "all" ? "没有符合当前筛选的对话，试试「全部」或更换关键词" : searching ? `没有匹配「${query.trim()}」的对话或项目` : "还没有对话"}
        </p>
      )}
    </Modal>,
    document.body,
  );
}
