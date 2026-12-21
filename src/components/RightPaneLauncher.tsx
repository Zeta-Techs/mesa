import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Activity,
  ChevronRight,
  Clock3,
  FileDiff,
  FolderTree,
  Globe,
  LayoutList,
  MessagesSquare,
  Search,
  Terminal as TerminalIcon,
} from "lucide-react";
import { IS_MAC } from "../hotkeys";
import { createImeLock } from "../ime-guard";
import {
  classifyLauncherInput,
  type RightPaneModule,
  type SessionTouchedFile,
} from "../right-pane";
import { FileTypeGlyph } from "./FileTypeMark";
import type { SearchResultDto } from "./FileTree";
import type { RightPaneLiveSummary } from "./RightPaneTabBar";

/**
 * 右栏空态启动页（所有标签关闭或空态首次展开右栏时展示，对齐 Codex 右侧工具箱分工）：
 * - 顶部圆角万能搜索/地址直达框：输入文件名实时搜索当前目录，输入 `:5173` / `localhost:3000` / `http://...` 回车直达本地预览；
 * - 中部「打开」2×3 工具卡片格（改动 / 打开文件 / 终端 / 侧边对话 / 本地预览 / 定时任务）+ 完整项目概览与活跃后台任务行；
 * - 底部在存在本轮修改文件时附一行快捷芯片，点文件名一步预览。
 */
export default function RightPaneLauncher({
  cwd,
  cwdLabel,
  summary,
  touchedFiles,
  onOpenModule,
  onOpenFile,
  onOpenUrl,
}: {
  cwd: string;
  cwdLabel: string;
  summary: RightPaneLiveSummary;
  touchedFiles: readonly SessionTouchedFile[];
  onOpenModule: (id: RightPaneModule) => void;
  onOpenFile: (absPath: string, name: string) => void;
  onOpenUrl: (url: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResultDto[]>([]);
  const [searching, setSearching] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const imeRef = useRef(createImeLock());
  useEffect(() => () => imeRef.current.dispose(), []);

  const classified = classifyLauncherInput(query);

  useEffect(() => {
    if (classified.kind !== "search" || !cwd) {
      setResults([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setSearching(true);
      void invoke<SearchResultDto[]>("search_files", {
        root: cwd,
        query: classified.query,
        showHidden: false,
      })
        .then((rows) => {
          if (!cancelled) setResults(rows.filter((r) => !r.isDir).slice(0, 12));
        })
        .catch(() => {
          if (!cancelled) setResults([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [classified.kind, classified.kind === "search" ? classified.query : "", cwd]);

  const bgTotal = summary.bgRunCount + summary.bgPortCount;

  function handleEnter() {
    if (classified.kind === "url") {
      setQuery("");
      onOpenUrl(classified.url);
      return;
    }
    if (classified.kind === "search" && results.length > 0) {
      const first = results[0];
      setQuery("");
      onOpenFile(first.path, first.name);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto bg-canvas px-5 py-7">
      <div className="mx-auto flex w-full max-w-[26rem] flex-col gap-3.5">
        {/* 万能搜索 / 本地地址输入 */}
        <div className="ccode-search-shell flex h-9 items-center gap-2 rounded-full border border-hairline bg-inset px-3.5 transition-colors focus-within:border-field focus-within:bg-strip">
          <Search size={14} strokeWidth={1.8} className="shrink-0 text-l4" aria-hidden="true" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onCompositionStart={imeRef.current.onCompositionStart}
            onCompositionEnd={imeRef.current.onCompositionEnd}
            onKeyDown={(e) => {
              if (imeRef.current.blocksKey(e)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                handleEnter();
              } else if (e.key === "Escape" && query) {
                e.preventDefault();
                e.stopPropagation();
                setQuery("");
              }
            }}
            placeholder="搜文件名、输入本地地址（:5173）…"
            aria-label="搜索文件或输入本地地址"
            className="min-w-0 flex-1 bg-transparent text-xs text-l1 outline-none placeholder:text-l4"
          />
        </div>

        {/* 有输入时展示实时匹配结果，否则展示清爽的实况启动列表 */}
        {classified.kind !== "empty" ? (
          <div className="flex flex-col gap-0.5">
            {classified.kind === "url" && (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  onOpenUrl(classified.url);
                }}
                className="flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-xs text-l1 transition-colors hover:bg-hover"
              >
                <Globe size={14} strokeWidth={1.8} className="shrink-0 text-ok-text" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">
                  在本地预览打开 <span className="font-mono">{classified.display}</span>
                </span>
                <span className="shrink-0 text-micro text-l4">回车直达</span>
              </button>
            )}
            {classified.kind === "search" && searching && (
              <p className="px-3 py-2 text-xs text-l4">搜索中…</p>
            )}
            {classified.kind === "search" && !searching && results.length === 0 && (
              <p className="px-3 py-2 text-xs text-l4">当前目录没有找到匹配的文件</p>
            )}
            {classified.kind === "search" &&
              results.map((item) => (
                <button
                  key={item.path}
                  type="button"
                  onClick={() => {
                    setQuery("");
                    onOpenFile(item.path, item.name);
                  }}
                  title={item.rel}
                  className="flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
                >
                  <FileTypeGlyph path={item.path} size={13} />
                  <span className="truncate font-medium text-l1">{item.name}</span>
                  <span className="ml-auto min-w-0 truncate text-micro text-l4">{item.rel}</span>
                </button>
              ))}
          </div>
        ) : (
          <>
            <div className="space-y-2">
              <div className="px-1 text-micro font-medium text-l3">打开</div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                <button
                  type="button"
                  onClick={() => onOpenModule("git")}
                  className="flex flex-col items-start gap-1.5 rounded-xl border border-hairline bg-inset/50 p-3 text-left text-xs text-l1 transition-colors hover:border-field hover:bg-hover"
                >
                  <FileDiff size={15} strokeWidth={1.7} className="text-l3" aria-hidden="true" />
                  <span className="font-medium">改动</span>
                  <span className="w-full truncate font-mono text-micro tabular-nums text-l4">
                    {summary.isGitRepo ? (
                      summary.gitAdd > 0 || summary.gitDel > 0 ? (
                        <>
                          <span className="text-add">+{summary.gitAdd}</span>{" "}
                          <span className="text-del">−{summary.gitDel}</span>
                        </>
                      ) : (
                        <span className="font-sans">工作区干净</span>
                      )
                    ) : summary.touchedFileCount > 0 ? (
                      <span className="font-sans">本轮 {summary.touchedFileCount} 文件</span>
                    ) : (
                      <span className="font-sans">非 Git 目录</span>
                    )}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => onOpenModule("files")}
                  className="flex flex-col items-start gap-1.5 rounded-xl border border-hairline bg-inset/50 p-3 text-left text-xs text-l1 transition-colors hover:border-field hover:bg-hover"
                >
                  <FolderTree size={15} strokeWidth={1.7} className="text-l3" aria-hidden="true" />
                  <span className="font-medium">打开文件</span>
                  <span className="w-full truncate text-micro text-l4">{cwdLabel}</span>
                </button>

                <button
                  type="button"
                  onClick={() => onOpenModule("terminal")}
                  className="flex flex-col items-start gap-1.5 rounded-xl border border-hairline bg-inset/50 p-3 text-left text-xs text-l1 transition-colors hover:border-field hover:bg-hover"
                >
                  <TerminalIcon size={15} strokeWidth={1.7} className="text-l3" aria-hidden="true" />
                  <span className="font-medium">终端</span>
                  <span className="w-full truncate font-mono text-micro text-l4">
                    {IS_MAC ? "⌃`" : "Ctrl+`"}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => onOpenModule("aside")}
                  className="flex flex-col items-start gap-1.5 rounded-xl border border-hairline bg-inset/50 p-3 text-left text-xs text-l1 transition-colors hover:border-field hover:bg-hover"
                >
                  <MessagesSquare size={15} strokeWidth={1.7} className="text-l3" aria-hidden="true" />
                  <span className="font-medium">侧边对话</span>
                  <span className="w-full truncate text-micro text-l4">
                    {summary.asideCount > 0 ? `已有 ${summary.asideCount} 条` : IS_MAC ? "⌘;" : "Ctrl+;"}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => onOpenModule("preview")}
                  className="flex flex-col items-start gap-1.5 rounded-xl border border-hairline bg-inset/50 p-3 text-left text-xs text-l1 transition-colors hover:border-field hover:bg-hover"
                >
                  <Globe size={15} strokeWidth={1.7} className="text-l3" aria-hidden="true" />
                  <span className="font-medium">本地预览</span>
                  <span className="inline-flex w-full items-center gap-1 truncate text-micro text-l4">
                    {summary.previewPort != null ? (
                      <>
                        <span className="size-1.5 shrink-0 rounded-full bg-ok-text" aria-hidden="true" />
                        <span className="font-mono text-ok-text">:{summary.previewPort}</span>
                      </>
                    ) : (
                      <span>本地端口 / HTML</span>
                    )}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => onOpenModule("schedules")}
                  className="flex flex-col items-start gap-1.5 rounded-xl border border-hairline bg-inset/50 p-3 text-left text-xs text-l1 transition-colors hover:border-field hover:bg-hover"
                >
                  <Clock3 size={15} strokeWidth={1.7} className="text-l3" aria-hidden="true" />
                  <span className="font-medium">定时任务</span>
                  <span className="inline-flex w-full items-center gap-1 truncate text-micro text-l4">
                    {(summary.activeScheduleCount ?? 0) > 0 ? (
                      <>
                        <span className="size-1.5 shrink-0 rounded-full bg-ok-text" aria-hidden="true" />
                        <span className="truncate text-ok-text">
                          {summary.scheduleNextLabel || `${summary.activeScheduleCount} 已开启`}
                        </span>
                      </>
                    ) : (summary.scheduleCount ?? 0) > 0 ? (
                      <span>共 {summary.scheduleCount} 条</span>
                    ) : (
                      <span>项目定时与雷达</span>
                    )}
                  </span>
                </button>
              </div>
            </div>

            <div className="flex flex-col gap-0.5">
              <button
                type="button"
                onClick={() => onOpenModule("overview")}
                className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
              >
                <LayoutList size={14} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
                <span>完整项目概览</span>
                <span className="ml-auto truncate text-micro text-l4">进展、决定与人工事项</span>
              </button>

              {bgTotal > 0 && (
                <button
                  type="button"
                  onClick={() => onOpenModule("tasks")}
                  className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
                >
                  <Activity size={14} strokeWidth={1.8} className="shrink-0 text-ok-text" aria-hidden="true" />
                  <span>后台任务与端口</span>
                  <span className="ml-auto inline-flex shrink-0 items-center gap-0.5 text-micro text-ok-text">
                    <span>{bgTotal} 运行中</span>
                    <ChevronRight size={12} strokeWidth={2} aria-hidden="true" />
                  </span>
                </button>
              )}
            </div>

            {touchedFiles.length > 0 && (
              <div className="pt-1">
                <div className="px-2.5 pb-1.5 text-micro text-l4">本轮刚动过的文件</div>
                <div className="flex flex-wrap gap-1.5 px-2">
                  {touchedFiles.slice(0, 6).map((f) => (
                    <button
                      key={f.path}
                      type="button"
                      onClick={() => onOpenFile(f.path, f.name)}
                      title={f.rel}
                      className="inline-flex h-6.5 max-w-full items-center gap-1.5 rounded-md border border-hairline bg-inset px-2 text-xs text-l2 transition-colors hover:border-field hover:bg-raised hover:text-l1"
                    >
                      <FileTypeGlyph path={f.path} size={12} />
                      <span className="truncate">{f.name}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
