/**
 * `WorkspaceReviewView` 的差异对照、改动文件树、交付物预览、冲突选边与主仓内联提交子面板（从评审页外抽，控制单文件体积）。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  AppWindow,
  ChevronDown,
  ChevronRight,
  File,
  FolderClosed,
  FolderOpen,
  PanelLeftClose,
  PanelLeftOpen,
} from "lucide-react";
import type { ReviewAnnotate } from "../draft-review";
import {
  absUnderRoot,
  fileDiffCacheKey,
  foldContextRows,
  parseDiff,
  reviewFileChip,
  type ChangeTreeNode,
  type DiffLine,
} from "../diff-view";
import { openFileInWindow } from "../file-window-open";
import { defaultCommitMessage } from "../git-commit-message";
import { userDirtyFiles } from "../git-status-groups";
import { ReviewQuotesContext, type ReviewQuote } from "../review-marks";
import type { GitCommitResultDto, GitFileDto, GitStatusDto } from "../types";
import ImagePairView, { isImagePath } from "./ImagePairView";
import { Checkbox, InlineNotice, LoadingRows, secondaryActionClass } from "./PageFrame";
import ProjectFilePreview from "./ProjectFilePreview";
import WritingDraftGatePanel from "./WritingDraftGatePanel";

export interface UnmergedDto {
  merging: boolean;
  files: string[];
  staleBase: boolean;
}

export interface ConflictContentDto {
  ours: string | null;
  theirs: string | null;
  diff: string;
  truncated: boolean;
  /** 文献台账的机械比对建议（后端 conflict_hint.rs）：哪边已包含另一边的全部改动 */
  suggest?: { choice: "ours" | "theirs" | "manual"; reason: string } | null;
}

export interface ConflictAdviceDto {
  path: string;
  choice: "ours" | "theirs" | "manual";
  reason: string;
  /** Mesa 按台账逐篇比出来的（不是 AI 猜的）：不挂 ◈ */
  byMesa?: boolean;
}

export type ConflictChoice = "ours" | "theirs";

export const STATUS_STYLE: Record<string, string> = {
  M: "text-warn-text",
  A: "text-add",
  "??": "text-add",
  D: "text-del",
  R: "text-l2",
};

export const fileDiffCache = new Map<string, { text: string; rows: DiffLine[] }>();

/** 非 Git 产物大小：KB 起步，过 1MB 换 MB */
export function formatDeliverySize(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${(bytes / 1024).toFixed(1)} KB`;
}

function DiffSide({
  lineNo,
  text,
  kind,
}: {
  lineNo: number | null;
  text: string;
  kind: "context" | "add" | "delete" | "blank";
}) {
  // 增删行只铺语义底色，正文保持中性阅读色（text-l2），绿/红收进行号槽——
  // 整文件新增时不再是一面绿字墙（GitHub/VS Code 同手法，约定见 design-system.md）
  const tone =
    kind === "add"
      ? "bg-diff-add-bg"
      : kind === "delete"
        ? "bg-diff-del-bg"
        : kind === "blank"
          ? "bg-inset/40"
          : "";
  const noTone =
    kind === "add" || kind === "delete"
      ? kind === "add"
        ? "text-diff-add-fg"
        : "text-diff-del-fg"
      : "text-l4";
  return (
    <div className={`grid min-w-0 grid-cols-[44px_minmax(0,1fr)] ${tone}`}>
      <span className={`select-none border-r border-hairline px-2 text-right ${noTone}`}>
        {lineNo ?? ""}
      </span>
      <span className="min-w-0 whitespace-pre-wrap break-words px-2 text-l2 [overflow-wrap:anywhere]">
        {text || " "}
      </span>
    </div>
  );
}

function DiffTable({
  rows,
  unified = false,
  plainAdds = false,
}: {
  rows: DiffLine[];
  unified?: boolean;
  /** 整份新文件：每行都是新增，铺绿只剩一面绿墙（2026-10-22 截图）——按正文显示，
   *  文件头的「A +N」已经说明是新增 */
  plainAdds?: boolean;
}) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const displayRows = useMemo(() => foldContextRows(rows, expanded), [expanded, rows]);
  const tone = (kind: "context" | "add" | "delete" | "blank") =>
    plainAdds && kind === "add" ? "context" : kind;

  useEffect(() => {
    setExpanded(new Set());
  }, [rows]);

  return (
    <div className="bg-canvas font-mono text-xs leading-6">
      {displayRows.map((row, index) => {
        if (row.kind === "fold") {
          return (
            <button
              key={row.id}
              type="button"
              onClick={() =>
                setExpanded((current) => {
                  const next = new Set(current);
                  next.add(row.id);
                  return next;
                })
              }
              className="flex h-7 w-full items-center justify-center border-y border-hairline bg-inset text-l4 hover:bg-seg-sel hover:text-l2"
            >
              展开 {row.rows.length} 行未修改内容
            </button>
          );
        }
        if (row.kind === "hunk") {
          return (
            <div
              key={`${row.header}-${index}`}
              className="flex h-6 items-center border-y border-hairline bg-inset px-3 text-l4"
            >
              {row.header}
            </div>
          );
        }
        if (unified) {
          return (
            <div key={index} className="min-w-0">
              <DiffSide
                lineNo={row.newNo ?? row.oldNo}
                text={row.newKind === "blank" ? row.oldText : row.newText}
                kind={tone(row.newKind === "blank" ? row.oldKind : row.newKind)}
              />
            </div>
          );
        }
        return (
          <div
            key={index}
            className="grid min-w-0 grid-cols-1 divide-y divide-hairline xl:grid-cols-2 xl:divide-x xl:divide-y-0"
          >
            <div className="min-w-0 overflow-hidden">
              <DiffSide lineNo={row.oldNo} text={row.oldText} kind={row.oldKind} />
            </div>
            <div className="min-w-0 overflow-hidden">
              <DiffSide lineNo={row.newNo} text={row.newText} kind={tone(row.newKind)} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function DiffFileSection({
  file,
  worktreePath,
  revision,
  register,
  unified = false,
  cached,
}: {
  file: GitFileDto;
  worktreePath: string;
  revision: number;
  register: (path: string, element: HTMLElement | null) => void;
  unified?: boolean;
  cached?: { text: string; rows: DiffLine[] } | null;
}) {
  const sectionRef = useRef<HTMLElement | null>(null);
  const [visible, setVisible] = useState(true);
  const [text, setText] = useState<string | null>(cached?.text ?? null);
  const [rows, setRows] = useState<DiffLine[]>(cached?.rows ?? []);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const element = sectionRef.current;
    if (!element) return;
    register(file.path, element);
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setVisible(true);
      },
      { rootMargin: "500px 0px" },
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
      register(file.path, null);
    };
  }, [file.path, register, worktreePath]);

  useEffect(() => {
    if (cached?.text) {
      setText(cached.text);
      setRows(cached.rows);
    }
  }, [cached]);

  useEffect(() => {
    // 图片文件不取文本 diff，渲染期交给 ImagePairView 双栏对比
    if (!visible || isImagePath(file.path) || cached?.text) return;
    let cancelled = false;
    setError(null);
    invoke<string>("workspace_file_diff", { worktreePath, path: file.path })
      .then((value) => {
        if (cancelled) return;
        const parsed = parseDiff(value);
        fileDiffCache.set(fileDiffCacheKey(worktreePath, file.path, revision), {
          text: value,
          rows: parsed,
        });
        setText(value);
        setRows(parsed);
      })
      .catch((reason) => {
        if (!cancelled) setError(String(reason));
      });
    return () => {
      cancelled = true;
    };
  }, [cached?.text, file.path, revision, visible, worktreePath]);

  const image = isImagePath(file.path);
  return (
    <section
      ref={(element) => {
        sectionRef.current = element;
      }}
      className="border-b-4 border-strip bg-canvas"
    >
      <div className="sticky top-0 z-1 flex h-10 items-center gap-2 border-b border-hairline bg-strip px-3 text-xs">
        <span className={`font-mono ${STATUS_STYLE[file.status] ?? "text-l3"}`}>
          {file.status === "??" ? "U" : file.status}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono font-medium text-l1">{file.path}</span>
        {file.additions !== null && <span className="font-mono text-add">+{file.additions}</span>}
        {file.deletions !== null && file.deletions > 0 && (
          <span className="font-mono text-del">-{file.deletions}</span>
        )}
      </div>
      {image ? (
        visible ? (
          <ImagePairView cwd={worktreePath} path={file.path} revision={revision} />
        ) : (
          <div className="min-h-28 px-4 py-3">
            <LoadingRows compact />
          </div>
        )
      ) : !visible || text === null ? (
        <div className="min-h-28 px-4 py-3">
          {error ? <p className="text-xs text-err-text">{error}</p> : <LoadingRows compact />}
        </div>
      ) : rows.length === 0 ? (
        <p className="px-4 py-5 text-xs text-l4">无可显示的文本差异</p>
      ) : (
        // 新文件左边（旧版）整列是空的：一律单栏
        <DiffTable
          rows={rows}
          unified={unified || file.status === "A" || file.status === "??"}
          plainAdds={file.status === "A" || file.status === "??"}
        />
      )}
    </section>
  );
}

export function ChangeTree({
  nodes,
  onSelect,
  activePath,
  depth = 0,
}: {
  nodes: ChangeTreeNode[];
  onSelect: (path: string) => void;
  activePath: string | null;
  depth?: number;
}) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  return (
    <>
      {nodes.map((node) => {
        const isDir = node.children.length > 0;
        const isClosed = collapsed.has(node.path);
        return (
          <div key={node.path}>
            <button
              type="button"
              onClick={() => {
                if (isDir) {
                  setCollapsed((current) => {
                    const next = new Set(current);
                    if (next.has(node.path)) next.delete(node.path);
                    else next.add(node.path);
                    return next;
                  });
                } else {
                  onSelect(node.path);
                }
              }}
              title={node.path}
              className={`flex h-7 w-full items-center gap-1.5 border-l-2 pr-2 text-left text-xs hover:bg-hover ${
                !isDir && activePath === node.path
                  ? "border-cta bg-rail-sel text-l1"
                  : "border-transparent text-l2"
              }`}
              style={{ paddingLeft: 8 + depth * 14 }}
            >
              {isDir ? (
                <>
                  {isClosed ? (
                    <ChevronRight aria-hidden="true" className="h-3 w-3 shrink-0 text-l4" />
                  ) : (
                    <ChevronDown aria-hidden="true" className="h-3 w-3 shrink-0 text-l4" />
                  )}
                  {isClosed ? (
                    <FolderClosed aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-l3" />
                  ) : (
                    <FolderOpen aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-l3" />
                  )}
                </>
              ) : (
                <>
                  <span className="w-3 shrink-0" />
                  <File aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-l3" />
                </>
              )}
              <span className="min-w-0 flex-1 truncate">{node.name}</span>
              {node.file && (
                <>
                  <span className={`font-mono ${STATUS_STYLE[node.file.status] ?? "text-l3"}`}>
                    {node.file.status === "??" ? "U" : node.file.status}
                  </span>
                  <span className="h-1.5 w-1.5 rounded-full bg-warn-text" />
                </>
              )}
            </button>
            {isDir && !isClosed && (
              <ChangeTree
                nodes={node.children}
                onSelect={onSelect}
                activePath={activePath}
                depth={depth + 1}
              />
            )}
          </div>
        );
      })}
    </>
  );
}

/** 跳到预览里以这个节号开头的标题（大纲的小节常写成加粗段落，不在目录里，所以连 strong 一起找） */
export function jumpToSection(host: HTMLElement | null, label: string): boolean {
  const num = label.trim().match(/^\d+(?:\.\d+)*/)?.[0];
  if (!host || !num) return false;
  const hit = [...host.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6, strong")].find(
    (el) => {
      const text = (el.textContent ?? "").trim();
      return text === num || text.startsWith(`${num} `);
    },
  );
  if (!hit) return false;
  hit.scrollIntoView({ behavior: "smooth", block: "start" });
  return true;
}

const NO_QUOTES: readonly ReviewQuote[] = [];

export function DeliveryReviewPane({
  root,
  paths,
  activePath,
  onSelect,
  empty,
  onAnnotate,
  quotes,
  revealLine = null,
  revealNonce = 0,
  writingDraft = null,
}: {
  root: string;
  paths: readonly string[];
  activePath: string | null;
  onSelect: (path: string) => void;
  empty: string;
  /** 划选文字追加到审阅意见。只在还能退回时传入。 */
  onAnnotate?: ReviewAnnotate;
  /** 意见栏里已引用过的文字：正文里把这些段落标出来 */
  quotes?: readonly ReviewQuote[];
  /** 点击批注回到原文相应位置时的目标行号与触发计数 */
  revealLine?: number | null;
  revealNonce?: number;
  writingDraft?: { id: string; projectRoot: string; isWindows: boolean; revision: number; onFeedback?: (text: string) => void } | null;
}) {
  const [query, setQuery] = useState("");
  const [listOpen, setListOpen] = useState(true);
  const current = (activePath && paths.includes(activePath) ? activePath : paths[0]) ?? null;
  const needle = query.trim().toLowerCase();
  const shown = needle
    ? paths.filter((path) => reviewFileChip(path).toLowerCase().includes(needle))
    : paths;
  const writingPanel = writingDraft && <WritingDraftGatePanel key={writingDraft.id} worktreeRoot={root} {...writingDraft} />;
  if (!current) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {writingPanel}
        <div className="flex flex-1 items-center justify-center px-8 text-sm text-l4">{empty}</div>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {paths.length > 1 && listOpen && (
        <aside className="flex w-56 shrink-0 flex-col border-r border-hairline">
          <div className="flex h-8 shrink-0 items-center gap-1 border-b border-hairline px-2">
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="找文件"
              className="min-w-0 flex-1 rounded-sm border border-field bg-inset px-2 py-0.5 text-xs text-l1"
            />
            <button
              type="button"
              onClick={() => setListOpen(false)}
              title="收起文件列表"
              aria-label="收起文件列表"
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-l3 hover:bg-hover hover:text-l1"
            >
              <PanelLeftClose aria-hidden="true" className="h-3.5 w-3.5" />
            </button>
          </div>
          <ul className="min-h-0 flex-1 overflow-auto px-1 pb-2">
            {shown.map((path) => (
              <li key={path}>
                <button
                  type="button"
                  onClick={() => onSelect(path)}
                  title={path}
                  className={`w-full truncate rounded-sm px-2 py-1 text-left text-xs ${
                    current === path ? "bg-rail-sel text-l1" : "text-l3 hover:text-l1"
                  }`}
                >
                  {reviewFileChip(path)}
                </button>
              </li>
            ))}
            {shown.length === 0 && <li className="px-2 py-1 text-xs text-l4">没有匹配的文件。</li>}
          </ul>
        </aside>
      )}
      <div
        data-review-doc
        data-active-review-file={current}
        data-revealed-line={revealLine ?? ""}
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden overscroll-none"
      >
        {writingPanel}
        <ReviewQuotesContext.Provider value={quotes ?? NO_QUOTES}>
          <ProjectFilePreview
            key={current}
            path={absUnderRoot(root, current)}
            root={root}
            revealLine={revealLine}
            revealNonce={revealNonce}
            hideBranchBadge
            leading={
              paths.length > 1 && !listOpen ? (
                <button
                  type="button"
                  onClick={() => setListOpen(true)}
                  title="展开文件列表"
                  aria-label="展开文件列表"
                  className="-ml-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-l3 hover:bg-hover hover:text-l1"
                >
                  <PanelLeftOpen aria-hidden="true" className="h-3.5 w-3.5" />
                </button>
              ) : null
            }
            trailing={
              <button
                type="button"
                onClick={() => {
                  void openFileInWindow({
                    path: absUnderRoot(root, current),
                    root,
                    list: paths.map((p) => ({
                      path: absUnderRoot(root, p),
                      name: reviewFileChip(p),
                      root,
                    })),
                  });
                }}
                title="在新窗口打开"
                aria-label="在新窗口打开"
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-l3 hover:bg-hover hover:text-l1"
              >
                <AppWindow size={13} strokeWidth={1.8} />
              </button>
            }
            onAnnotate={
              onAnnotate
                ? (text, rawFile, comment, markPath) =>
                    onAnnotate(text, current || rawFile, comment, markPath)
                : undefined
            }
            hideVersions
          />
        </ReviewQuotesContext.Provider>
      </div>
    </div>
  );
}

export function GroupedReviewFiles({
  groups,
  onSelect,
  activePath,
  expandAll = false,
}: {
  groups: { id: string; label: string; files: GitFileDto[] }[];
  onSelect: (path: string) => void;
  activePath: string | null;
  expandAll?: boolean;
}) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set(["machine"]));
  return (
    <>
      {groups.map((group) => {
        const closed = !expandAll && collapsed.has(group.id);
        return (
          <div key={group.id} className="mb-1">
            <button
              type="button"
              onClick={() => {
                setCollapsed((current) => {
                  const next = new Set(current);
                  if (next.has(group.id)) next.delete(group.id);
                  else next.add(group.id);
                  return next;
                });
              }}
              className="flex h-7 w-full items-center gap-1.5 px-3 text-left text-micro text-l4 hover:bg-hover"
            >
              {closed ? (
                <ChevronRight aria-hidden="true" className="h-3 w-3 shrink-0" />
              ) : (
                <ChevronDown aria-hidden="true" className="h-3 w-3 shrink-0" />
              )}
              <span>{group.label}</span>
              <span className="ml-auto">{group.files.length}</span>
            </button>
            {!closed &&
              group.files.map((file) => (
                <button
                  key={file.path}
                  type="button"
                  onClick={() => onSelect(file.path)}
                  title={file.path}
                  className={`flex h-7 w-full items-center gap-1.5 border-l-2 pr-2 text-left text-xs hover:bg-hover ${
                    activePath === file.path
                      ? "border-cta bg-rail-sel text-l1"
                      : "border-transparent text-l2"
                  }`}
                  style={{ paddingLeft: 22 }}
                >
                  <File aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-l3" />
                  <span className="min-w-0 flex-1 truncate">{file.path.split("/").pop()}</span>
                  <span className={`font-mono ${STATUS_STYLE[file.status] ?? "text-l3"}`}>
                    {file.status === "??" ? "U" : file.status}
                  </span>
                </button>
              ))}
          </div>
        );
      })}
    </>
  );
}

export function ConflictFileSection({
  path,
  content,
  contentError,
  branch,
  baseBranch,
  unresolved,
  choice,
  advice,
  busy,
  register,
  onChoose,
  onRetry,
}: {
  path: string;
  content: ConflictContentDto | null;
  contentError: string | undefined;
  branch: string;
  baseBranch: string;
  unresolved: boolean;
  choice: ConflictChoice | undefined;
  advice: ConflictAdviceDto | undefined;
  busy: boolean;
  register: (path: string, element: HTMLElement | null) => void;
  onChoose: (path: string, choice: ConflictChoice) => void;
  onRetry: (path: string) => void;
}) {
  const rows = useMemo(() => (content ? parseDiff(content.diff) : []), [content]);
  return (
    <section
      ref={(element) => register(path, element)}
      className="border-b-4 border-strip bg-canvas"
    >
      <div className="sticky top-0 z-2 border-b border-hairline bg-strip">
        <div className="flex h-10 items-center gap-2 px-3 text-xs">
          <span className={`font-mono ${unresolved ? "text-err-text" : "text-ok-text"}`}>
            {unresolved ? "U" : "✓"}
          </span>
          <span className="min-w-0 flex-1 truncate font-mono font-medium text-l1">{path}</span>
          {choice && (
            <span className="rounded-sm bg-inset px-2 py-0.5 text-l2">
              已选 {choice === "ours" ? "任务版" : baseBranch}
            </span>
          )}
        </div>
        <div className="grid grid-cols-2 divide-x divide-hairline border-t border-hairline text-xs">
          <div
            className={`flex min-w-0 items-center gap-2 border-t-2 px-3 py-1.5 ${
              choice === "ours" ? "border-cta bg-cta-pill" : "border-transparent"
            }`}
          >
            <span className="min-w-0 flex-1 truncate text-l2">任务分支 · {branch}</span>
            <button
              type="button"
              onClick={() => onChoose(path, "ours")}
              disabled={!content || !unresolved || busy}
              className={`rounded-sm border px-2 py-0.5 disabled:opacity-50 ${
                choice === "ours"
                  ? "border-cta-bd bg-cta text-cta-text"
                  : "border-field bg-inset text-l2 hover:bg-seg-sel hover:text-l1"
              }`}
            >
              {choice === "ours" ? "已选" : "选用"}
            </button>
          </div>
          <div
            className={`flex min-w-0 items-center gap-2 border-t-2 px-3 py-1.5 ${
              choice === "theirs" ? "border-cta bg-cta-pill" : "border-transparent"
            }`}
          >
            <span className="min-w-0 flex-1 truncate text-l2">主分支 · {baseBranch}</span>
            <button
              type="button"
              onClick={() => onChoose(path, "theirs")}
              disabled={!content || !unresolved || busy}
              className={`rounded-sm border px-2 py-0.5 disabled:opacity-50 ${
                choice === "theirs"
                  ? "border-cta-bd bg-cta text-cta-text"
                  : "border-field bg-inset text-l2 hover:bg-seg-sel hover:text-l1"
              }`}
            >
              {choice === "theirs" ? "已选" : "选用"}
            </button>
          </div>
        </div>
        {advice && (
          <div className="flex min-h-8 items-center gap-2 border-t border-hairline bg-inset px-3 py-1 text-xs">
            {!advice.byMesa && <span className="shrink-0 text-l1">◈</span>}
            <span className="shrink-0 text-l2">
              {advice.choice === "ours"
                ? "建议任务版（这一步的版本）"
                : advice.choice === "theirs"
                  ? `建议 ${baseBranch}（项目里的版本）`
                  : "建议手选"}
            </span>
            <span
              className={`min-w-0 flex-1 text-l4 ${advice.byMesa ? "" : "truncate"}`}
              title={advice.reason}
            >
              {advice.reason}
            </span>
            {unresolved && (advice.choice === "ours" || advice.choice === "theirs") && (
              <button
                type="button"
                onClick={() => onChoose(path, advice.choice as ConflictChoice)}
                disabled={busy}
                className="shrink-0 rounded-sm px-2 py-0.5 text-l2 hover:bg-hover hover:text-l1 disabled:opacity-50"
              >
                按建议
              </button>
            )}
          </div>
        )}
      </div>

      {contentError ? (
        <div className="min-h-36 px-4 py-5 text-xs text-err-text">
          <p>加载两侧内容失败：{contentError}</p>
          <button
            type="button"
            onClick={() => onRetry(path)}
            className={`mt-2 ${secondaryActionClass}`}
          >
            重试加载
          </button>
        </div>
      ) : !content ? (
        <div className="min-h-36 px-4 py-4">
          <LoadingRows compact />
        </div>
      ) : rows.length === 0 ? (
        <div className="grid min-h-36 grid-cols-2 divide-x divide-hairline font-mono text-micro leading-5">
          <pre className="overflow-auto whitespace-pre p-3 text-l2">
            {content.ours ?? "（此侧已删除）"}
          </pre>
          <pre className="overflow-auto whitespace-pre p-3 text-l2">
            {content.theirs ?? "（此侧已删除）"}
          </pre>
        </div>
      ) : (
        <DiffTable rows={rows} />
      )}
      {content?.truncated && (
        <div className="border-t border-hairline bg-inset px-3 py-2 text-xs text-warn-text">
          文件较大，当前只显示前 512 KB；需要逐行编辑时请在预览编辑器中打开该文件。
        </div>
      )}
    </section>
  );
}

/**
 * 主仓脏拦截的内联快速提交面板（评审覆盖层内，不跳转）：
 * 列主仓库改动，默认不勾选；提交信息留空走本地中性默认信息（不调 AI）。
 */
export function MainRepoCommitPanel({
  repoPath,
  onCommitted,
  onCancel,
}: {
  repoPath: string;
  onCommitted: () => void;
  onCancel: () => void;
}) {
  const [status, setStatus] = useState<GitStatusDto | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedPaths, setSelectedPaths] = useState<ReadonlySet<string>>(new Set());
  const [message, setMessage] = useState("");
  const [committing, setCommitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    invoke<GitStatusDto>("git_status", { cwd: repoPath })
      .then((value) => {
        if (!cancelled) setStatus(value);
      })
      .catch((reason) => {
        if (!cancelled) setLoadError(String(reason));
      });
    return () => {
      cancelled = true;
    };
  }, [repoPath]);

  // 台账类（雷达/积累面）从面板剔除：它们不进 git，列出来只会引导把积累面提交进主线
  const files = userDirtyFiles(status?.files ?? []);
  const selectedFiles = files.filter((file) => selectedPaths.has(file.path));
  const allSelected = files.length > 0 && selectedPaths.size === files.length;

  async function commit() {
    if (selectedFiles.length === 0) return;
    const commitMessage = message.trim() || defaultCommitMessage(selectedFiles);
    setCommitting(true);
    setError(null);
    // Git 阶段失败时保留本地生成的默认信息，用户可直接重试或编辑
    if (!message.trim()) setMessage(commitMessage);
    try {
      const out = await invoke<GitCommitResultDto>("git_commit", {
        cwd: repoPath,
        message: commitMessage,
        push: false,
        paths: selectedFiles.map((file) => file.path),
      });
      if (!out.committed) throw new Error(out.message);
      onCommitted();
    } catch (reason) {
      setError(String(reason));
      setCommitting(false);
    }
  }

  return (
    <div className="mt-1.5 rounded-md ccode-well p-2 text-l2">
      {loadError ? (
        <p className="text-xs text-err-text">{loadError}</p>
      ) : !status ? (
        <LoadingRows compact />
      ) : files.length === 0 ? (
        <p className="text-xs text-l4">主文件夹当前没有未保存的改动</p>
      ) : (
        <>
          <div className="mb-1 flex items-center justify-between text-micro text-l4">
            <span>
              将提交 {selectedFiles.length} / {files.length} 个文件
            </span>
            <button
              type="button"
              onClick={() =>
                setSelectedPaths(
                  allSelected ? new Set() : new Set(files.map((file) => file.path)),
                )
              }
              className="text-l3 hover:text-l1"
            >
              {allSelected ? "清空" : "全选"}
            </button>
          </div>
          <ul className="mb-2 max-h-40 overflow-auto">
            {files.map((file) => (
              <li
                key={`${file.status}:${file.path}`}
                className="flex items-center gap-1.5 py-0.5 text-xs"
              >
                <Checkbox
                  checked={selectedPaths.has(file.path)}
                  onChange={(checked) =>
                    setSelectedPaths((current) => {
                      const next = new Set(current);
                      if (checked) next.add(file.path);
                      else next.delete(file.path);
                      return next;
                    })
                  }
                  label={<span className="sr-only">选择 {file.path}</span>}
                />
                <span className={`shrink-0 font-mono ${STATUS_STYLE[file.status] ?? "text-l3"}`}>
                  {file.status === "??" ? "U" : file.status}
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-l2">{file.path}</span>
                {file.additions !== null && (
                  <span className="font-mono text-add">+{file.additions}</span>
                )}
                {file.deletions !== null && file.deletions > 0 && (
                  <span className="font-mono text-del">-{file.deletions}</span>
                )}
              </li>
            ))}
          </ul>
          <div className="flex items-center gap-1.5">
            <input
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && selectedFiles.length > 0) void commit();
              }}
              disabled={committing}
              placeholder="提交信息（可选，留空快速提交）"
              className="min-w-0 flex-1 rounded-sm border border-field bg-strip px-2 py-1 text-xs text-l2 outline-none placeholder:text-l4 focus:border-l4 disabled:opacity-50"
            />
            <button
              type="button"
              onClick={() => void commit()}
              disabled={committing || selectedFiles.length === 0}
              className="shrink-0 rounded-sm border border-cta-bd bg-cta px-3 py-1 text-xs text-cta-text hover:brightness-110 disabled:opacity-50"
            >
              {committing ? "提交中…" : message.trim() ? "提交" : "快速提交"}
            </button>
            <button
              type="button"
              onClick={onCancel}
              disabled={committing}
              className="shrink-0 rounded-sm px-2 py-1 text-xs text-l3 hover:bg-hover hover:text-l1 disabled:opacity-50"
            >
              取消
            </button>
          </div>
          {error && (
            <InlineNotice tone="err" className="mt-1.5">
              {error}
            </InlineNotice>
          )}
        </>
      )}
    </div>
  );
}
