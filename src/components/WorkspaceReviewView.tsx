import ResearchEvidencePanel from "./ResearchEvidencePanel";
import ResearchReproductionPanel from "./ResearchReproductionPanel";
import ResearchAcceptancePanel from "./ResearchAcceptancePanel";
import ScreeningReviewPanel from "./ScreeningReviewPanel";
import ReviewerGroupPanel from "./ReviewerGroupPanel";
import RememberRuleCard from "./RememberRuleCard";
import SavePackModal from "./SavePackModal";
import { researchReportPatterns, reproductionEntrypoints } from "../research-report";
import { readResearchFile } from "../research-report-load";
import {
  nextActionStepSlug,
  parseStepNextActions,
  readNextActionChecks,
  stepAfterSaveLabels,
  summarizePostSaveFollowup,
  type PostSaveFollowupSummary,
} from "../step-next-actions";
import {
  blockerPrimaryText,
  groupReviewFiles,
  isScreeningReviewFile,
  sortReviewPaths,
} from "../screening-review";
import {
  deliveryContentPaths,
  deliveryProcessPaths,
  groupDeliveryFiles,
  isManuscriptScaffold,
  preferredDeliveryPath,
  sortDeliveryPaths,
} from "../review-file-groups";
import { resolveStepReviewProfile, reviewPaneTabs, type ReviewPane } from "../step-review";
import {
  appendReviewAnnotation,
  type ReviewAnnotate,
  reviewNoteQuotes,
  appendReviewLine,
  FRESH_RETURN_LEAD,
  scanWritingReview,
  writingHitChecks,
  writingReturnPrompt,
  writingScanSourcePath,
  type WritingReviewHit,
} from "../draft-review";
import {
  inboxKindLabel,
  inboxSourceLabel,
  PER_ITEM_RETURN_VERIFICATION_NOTE,
  type OwnerInboxItemDto,
} from "../owner-inbox";
import { buildWorkspaceTerminalRequest } from "../pipeline-start";
import { shortStepName } from "../project-group";
import { stepSlotKey, taskBindingLaunch } from "../project-agents";
import ProjectFilePreview from "./ProjectFilePreview";
import { openFileInWindow } from "../file-window-open";
import { REVIEW_SAVE, reviewSavePrimaryLabel } from "../review-save-copy";
import WatchRunReview from "./WatchRunReview";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  AppWindow,
  Archive,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  File,
  FolderClosed,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Search,
  StickyNote,
  CircleCheck,
  CircleX,
} from "lucide-react";
import { IS_MAC } from "../hotkeys";
import ContextMenu from "./ContextMenu";
import { confirmDialog } from "./ConfirmDialog";
import { doctorGate } from "./DoctorDialog";
import { gotoHint, REVIEW_HANDLED_CODES, type DoctorFinding, type DoctorReport } from "../project-doctor";
import { bringLatest } from "../step-latest";
import { withLatestNote } from "../step-loop";
import ImagePairView, { isImagePath } from "./ImagePairView";
import { loadArtifactRows } from "./ArtifactChecklist";
import {
  Checkbox,
  fieldClass,
  LoadingRows,
  primaryActionClass,
  secondaryActionClass,
  InlineNotice,
  NoticeBar,
} from "./PageFrame";
import { Modal } from "./Modal";
import {
  freezeReviewedSha,
  reviewedShaAfterCommit,
  gitAdmissionPayload,
  mergeAdmissionText,
  deliveryFollowupText,
} from "../acceptance-log";
import { defaultCommitMessage } from "../git-commit-message";
import { commitWorthyFiles, userDirtyFiles } from "../git-status-groups";
import {
  absUnderRoot,
  blockerList,
  blockerText,
  buildChangeTree,
  fileDiffCacheKey,
  foldContextRows,
  parseDiff,
  reviewFileChip,
  type ChangeTreeNode,
  type DiffLine,
} from "../diff-view";
import { selectHiddenProfiles, useAppStore } from "../store";
import { MAX_MATERIALS as CONSULT_MAX_MATERIALS } from "../consult";
import { reviewPrereadFocus, reviewPrereadQuestion, setReviewingStep } from "../assistant-brief";
import type {
  CitationHealthDto,
  GitCommitResultDto,
  GitFileDto,
  HumanTaskStateDto,
  ProjectConfigDto,
  ProjectConfigReadDto,
  ProjectStepDto,
  RunArtifactDto,
  RunDto,
  WorkspaceDiffDto,
  WorkspaceDeliverableReviewDto,
  WorkspaceDto,
  WorkspaceHealthDto,
  WorkspaceMergeResultDto,
  WorkspacePrResultDto,
} from "../types";
import { usePolling } from "../polling";
import { CHECK_BATCH_LEAD, checkBatchNote, checkChipText, checkConsultSeed, checkNoted, checkReviewNote, countChecks, type CheckItem, type ChecksDto } from "../research-checks";
import ReviewAskAiMenu, { type ReviewAskAiItem } from "./ReviewAskAiMenu";
import { ReviewQuotesContext, type ReviewQuote } from "../review-marks";
import { readStoredNotes, REVIEW_NOTES_EVENT, storeNotes } from "../review-notes";
import { parseReviewItems, readResolvedReviewKeys, type ReviewNoteItem } from "../review-checklist";
import ReviewNotesSidebar from "./ReviewNotesSidebar";
import { IS_WINDOWS } from "../hotkeys";
import { pathWithin, samePath } from "../path-utils";
import CoachTip from "./CoachTip";
import CheckList from "./CheckList";
import OutlineCoverageCompare from "./OutlineCoverageCompare";
import { mergeMesaChecks, type OutlineCheckResult } from "../outline-check";
import { loadOutlineCheck, loadStepMesaChecks } from "../research-report-load";
import { supersededWritingIds } from "../draft-check";
import { stepKind, type StepKind } from "../step-kind";
import { useSkillProvides } from "../skill-slots";
import {
  crossReviewPrompt,
  crossReviewReuseKey,
  pickCrossReviewer,
  reviewerOptionKey,
  reviewerOptionLabel,
  reviewerOptions,
  stepHasClaims,
  TIER1_AGENTS,
} from "../cross-review";
import AgentModelPicker from "./AgentModelPicker";
import { toast } from "../toast";
import { revealSectionText, sectionAnchorForLine } from "../md-toc";
import { AGENTS } from "../types";
import { reviewerRevisionKey } from "../reviewer";

const OfficePreviewModal = lazy(() => import("./OfficePreviewModal"));

interface GitStatusDto {
  isRepo: boolean;
  branch: string;
  ahead: number;
  behind: number;
  files: GitFileDto[];
  totalAdd: number;
  totalDel: number;
}

interface UnmergedDto {
  merging: boolean;
  files: string[];
  staleBase: boolean;
}

interface ConflictContentDto {
  ours: string | null;
  theirs: string | null;
  diff: string;
  truncated: boolean;
  /** 文献台账的机械比对建议（后端 conflict_hint.rs）：哪边已包含另一边的全部改动 */
  suggest?: { choice: "ours" | "theirs" | "manual"; reason: string } | null;
}

interface ConflictAdviceDto {
  path: string;
  choice: "ours" | "theirs" | "manual";
  reason: string;
  /** Mesa 按台账逐篇比出来的（不是 AI 猜的）：不挂 ◈ */
  byMesa?: boolean;
}

type ConflictChoice = "ours" | "theirs";

type FinishMode = "commit" | "merge" | "merge-archive" | "archive";

const STATUS_STYLE: Record<string, string> = {
  M: "text-warn-text",
  A: "text-add",
  "??": "text-add",
  D: "text-del",
  R: "text-l2",
};

const fileDiffCache = new Map<string, { text: string; rows: DiffLine[] }>();

/** 非 Git 产物大小：KB 起步，过 1MB 换 MB */
function formatDeliverySize(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${(bytes / 1024).toFixed(1)} KB`;
}

/** 健康检查拦截项：key 用于给「主仓脏」挂快速提交入口，text 为面向用户的白话文案 */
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
    <div
      className={`grid min-w-0 grid-cols-[44px_minmax(0,1fr)] ${tone}`}
    >
      <span
        className={`select-none border-r border-hairline px-2 text-right ${noTone}`}
      >
        {lineNo ?? ""}
      </span>
      <span className="min-w-0 whitespace-pre-wrap break-words px-2 text-l2 [overflow-wrap:anywhere]">{text || " "}</span>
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
  const displayRows = useMemo(
    () => foldContextRows(rows, expanded),
    [expanded, rows],
  );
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
              <DiffSide
                lineNo={row.oldNo}
                text={row.oldText}
                kind={row.oldKind}
              />
            </div>
            <div className="min-w-0 overflow-hidden">
              <DiffSide
                lineNo={row.newNo}
                text={row.newText}
                kind={tone(row.newKind)}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

function DiffFileSection({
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
        <span className="min-w-0 flex-1 truncate font-mono font-medium text-l1">
          {file.path}
        </span>
        {file.additions !== null && (
          <span className="font-mono text-add">+{file.additions}</span>
        )}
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
          {error ? (
            <p className="text-xs text-err-text">{error}</p>
          ) : (
            <LoadingRows compact />
          )}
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

function ChangeTree({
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
                    <ChevronRight
                      aria-hidden="true"
                      className="h-3 w-3 shrink-0 text-l4"
                    />
                  ) : (
                    <ChevronDown
                      aria-hidden="true"
                      className="h-3 w-3 shrink-0 text-l4"
                    />
                  )}
                  {isClosed ? (
                    <FolderClosed
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-l3"
                    />
                  ) : (
                    <FolderOpen
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-l3"
                    />
                  )}
                </>
              ) : (
                <>
                  <span className="w-3 shrink-0" />
                  <File
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0 text-l3"
                  />
                </>
              )}
              <span className="min-w-0 flex-1 truncate">{node.name}</span>
              {node.file && (
                <>
                  <span
                    className={`font-mono ${STATUS_STYLE[node.file.status] ?? "text-l3"}`}
                  >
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

/** 第一次进评审的说明气泡看过没有（每台电脑一次；点「基础检查 ⓘ」可再看） */
const REVIEW_COACH_KEY = "mesa.reviewCoach.v1";

/** 跳到预览里以这个节号开头的标题（大纲的小节常写成加粗段落，不在目录里，所以连 strong 一起找） */
function jumpToSection(host: HTMLElement | null, label: string): boolean {
  const num = label.trim().match(/^\d+(?:\.\d+)*/)?.[0];
  if (!host || !num) return false;
  const hit = [...host.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6, strong")].find((el) => {
    const text = (el.textContent ?? "").trim();
    return text === num || text.startsWith(`${num} `);
  });
  if (!hit) return false;
  hit.scrollIntoView({ behavior: "smooth", block: "start" });
  return true;
}

const NO_QUOTES: readonly ReviewQuote[] = [];

function DeliveryReviewPane({
  root,
  paths,
  activePath,
  onSelect,
  empty,
  onAnnotate,
  quotes,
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
}) {
  const [query, setQuery] = useState("");
  const [listOpen, setListOpen] = useState(true);
  const current =
    (activePath && paths.includes(activePath) ? activePath : paths[0]) ?? null;
  const needle = query.trim().toLowerCase();
  const shown = needle
    ? paths.filter((path) => reviewFileChip(path).toLowerCase().includes(needle))
    : paths;
  if (!current) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-8 text-sm text-l4">
        {empty}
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
            {shown.length === 0 && (
              <li className="px-2 py-1 text-xs text-l4">没有匹配的文件。</li>
            )}
          </ul>
        </aside>
      )}
      <div data-review-doc className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden overscroll-none">
        <ReviewQuotesContext.Provider value={quotes ?? NO_QUOTES}>
        <ProjectFilePreview
          key={current}
          path={absUnderRoot(root, current)}
          root={root}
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
          onAnnotate={onAnnotate}
          hideVersions
        />
        </ReviewQuotesContext.Provider>
      </div>
    </div>
  );
}

function GroupedReviewFiles({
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
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(
    () => new Set(["machine"]),
  );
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

function ConflictFileSection({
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
  const rows = useMemo(
    () => (content ? parseDiff(content.diff) : []),
    [content],
  );
  return (
    <section
      ref={(element) => register(path, element)}
      className="border-b-4 border-strip bg-canvas"
    >
      <div className="sticky top-0 z-2 border-b border-hairline bg-strip">
        <div className="flex h-10 items-center gap-2 px-3 text-xs">
          <span
            className={`font-mono ${unresolved ? "text-err-text" : "text-ok-text"}`}
          >
            {unresolved ? "U" : "✓"}
          </span>
          <span className="min-w-0 flex-1 truncate font-mono font-medium text-l1">
            {path}
          </span>
          {choice && (
            <span className="rounded-sm bg-inset px-2 py-0.5 text-l2">
              已选 {choice === "ours" ? "任务版" : baseBranch}
            </span>
          )}
        </div>
        <div className="grid grid-cols-2 divide-x divide-hairline border-t border-hairline text-xs">
          <div
            className={`flex min-w-0 items-center gap-2 border-t-2 px-3 py-1.5 ${
              choice === "ours"
                ? "border-cta bg-cta-pill"
                : "border-transparent"
            }`}
          >
            <span className="min-w-0 flex-1 truncate text-l2">
              任务分支 · {branch}
            </span>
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
              choice === "theirs"
                ? "border-cta bg-cta-pill"
                : "border-transparent"
            }`}
          >
            <span className="min-w-0 flex-1 truncate text-l2">
              主分支 · {baseBranch}
            </span>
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
            {unresolved &&
              (advice.choice === "ours" || advice.choice === "theirs") && (
                <button
                  type="button"
                  onClick={() =>
                    onChoose(path, advice.choice as ConflictChoice)
                  }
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
          文件较大，当前只显示前 512
          KB；需要逐行编辑时请在预览编辑器中打开该文件。
        </div>
      )}
    </section>
  );
}

/**
 * 主仓脏拦截的内联快速提交面板（评审覆盖层内，不跳转）：
 * 列主仓库改动，默认不勾选；提交信息留空走本地中性默认信息（不调 AI）。
 */
function MainRepoCommitPanel({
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
  const [selectedPaths, setSelectedPaths] = useState<ReadonlySet<string>>(
    new Set(),
  );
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
    const commitMessage =
      message.trim() || defaultCommitMessage(selectedFiles);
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
                  allSelected
                    ? new Set()
                    : new Set(files.map((file) => file.path)),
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
                <span
                  className={`shrink-0 font-mono ${STATUS_STYLE[file.status] ?? "text-l3"}`}
                >
                  {file.status === "??" ? "U" : file.status}
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-l2">
                  {file.path}
                </span>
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
                if (event.key === "Enter" && selectedFiles.length > 0)
                  void commit();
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
          {error && <InlineNotice tone="err" className="mt-1.5">{error}</InlineNotice>}
        </>
      )}
    </div>
  );
}

export default function WorkspaceReviewView(props: Parameters<typeof LiveWorkspaceReviewView>[0]) {
  const [resolved, setResolved] = useState<{ id: string; run: RunDto | null; error?: string } | null>(null);
  useEffect(() => {
    if (!props.runId) return;
    let cancelled = false;
    const id = props.runId;
    invoke<RunDto | null>("run_get", { id })
      .then((run) => { if (!cancelled) setResolved({ id, run }); })
      .catch((reason) => { if (!cancelled) setResolved({ id, run: null, error: String(reason) }); });
    return () => { cancelled = true; };
  }, [props.runId]);
  if (props.runId) {
    if (resolved?.id !== props.runId) return <div className="absolute inset-0 z-30 bg-canvas p-4 text-sm text-l3">正在读取运行记录…<button type="button" onClick={props.onClose} className="ml-3 text-l2">返回</button></div>;
    if (resolved.error || !resolved.run) return <div className="absolute inset-0 z-30 bg-canvas p-4 text-sm text-err-text">
      <p>{resolved.error ?? "运行记录不存在，无法核验历史证据"}</p>
      <button type="button" onClick={props.onClose} className="mt-2 text-l2">返回</button>
    </div>;
    if (resolved.run.taskKind === "watch") return <WatchRunReview key={props.runId} run={resolved.run} locked={props.reviewLocked} onClose={props.onClose}
      currentDirectory={<LiveWorkspaceReviewView {...props} runId={null} />} />;
  }
  return <LiveWorkspaceReviewView {...props} />;
}

function LiveWorkspaceReviewView({
  worktreePath,
  runId = null,
  initialAction = null,
  initialActionKey = null,
  onClose,
}: {
  worktreePath: string;
  /** 运行身份；存在时评审证据以该 Run 的隔离树和状态为准。 */
  runId?: string | null;
  /** 定时巡检已采纳：评审只查看。 */
  reviewLocked?: boolean;
  /** pr/archive 定位对应弹层；resolve-conflict 表示「解决冲突」入口，允许自动准备冲突两侧。 */
  initialAction?: "pr" | "archive" | "resolve-conflict" | null;
  /** 同一工作区的重复“更多操作”请求也必须重新打开相应弹层。 */
  initialActionKey?: string | null;
  onClose: () => void;
}) {
  const [diff, setDiff] = useState<WorkspaceDiffDto | null>(null);
  const [researchContext, setResearchContext] = useState<{ root: string; workspace: WorkspaceDto; step: ProjectStepDto; stepNo: number; artifactDir: string; hasReproduction: boolean } | null>(null);
  const [researchRunId, setResearchRunId] = useState<string | null>(null);
  const [researchError, setResearchError] = useState<string | null>(null);
  const [status, setStatus] = useState<GitStatusDto | null>(null);
  const [health, setHealth] = useState<WorkspaceHealthDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [revision, setRevision] = useState(0);
  const signatureRef = useRef("");
  const sectionRefs = useRef(new Map<string, HTMLElement>());
  const reviewMainRef = useRef<HTMLElement | null>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const autoConflictRef = useRef<string | null>(null);
  const prTitleInitRef = useRef<string | null>(null);
  // 点击树定位后短暂抑制滚动同步，避免 smooth 滚动途中 activePath 被改回
  const suppressTrackRef = useRef(false);
  const suppressTrackTimerRef = useRef<number | null>(null);
  const [mergedAt, setMergedAt] = useState<string | null>(null);
  // 合并成功（保留工作区）后的「开始下一步」衔接：横幅入口只挂在本次评审的合并成功态上
  const [mergeDone, setMergeDone] = useState(false);
  const [ledgerPending, setLedgerPending] = useState(false);
  const [mergeVersionId, setMergeVersionId] = useState<string | null>(null);
  const reviewedShaRef = useRef<string | null>(null);
  const [deliveryReview, setDeliveryReview] = useState<WorkspaceDeliverableReviewDto | null>(null);
  const deliveryReviewRef = useRef<WorkspaceDeliverableReviewDto | null>(null);
  const [deliveryError, setDeliveryError] = useState<string | null>(null);
  const [deliveryPreview, setDeliveryPreview] = useState<string | null>(null);
  const [deliveryFollowup, setDeliveryFollowup] = useState("");
  // 正在勾选 / 取消的那个非 Git 产物（逐个勾掉不带回，2026-10-22）
  const [deliverySkipBusy, setDeliverySkipBusy] = useState<string | null>(null);
  // 非 Git 产物清单默认收成一行：十几项中间文件摊开会把下面的稿件挤没（2026-10-24 截图）
  const [deliveryOpen, setDeliveryOpen] = useState(false);

  /** 「只带流程要用的」：其余能勾的一次性勾掉（AI 过程中留的截图、预览、调试输出）。后端一次只认一个文件 */
  async function keepRequiredOnly(paths: string[]) {
    for (const path of paths) {
      await toggleDeliverySkip(path, true);
      if (deliveryReviewRef.current?.files.find((f) => f.path === path)?.disposition !== "skipped") break;
    }
  }

  async function toggleDeliverySkip(path: string, skip: boolean) {
    const review = deliveryReviewRef.current;
    if (!review) return;
    setDeliverySkipBusy(path);
    try {
      const next = await invoke<WorkspaceDeliverableReviewDto>("workspace_delivery_skip", {
        id: review.workspaceId,
        token: review.token,
        path,
        skip,
      });
      deliveryReviewRef.current = next;
      setDeliveryReview(next);
      setDeliveryError(null);
    } catch (reason) {
      setDeliveryError(String(reason));
    } finally {
      setDeliverySkipBusy(null);
    }
  }
  const [nextStep, setNextStep] = useState<{
    step: ProjectStepDto;
    stepIndex: number;
    cfg: ProjectConfigDto;
    projectPath: string;
  } | null>(null);
  // 保存成功后检查本步尚未处理的「后续建议」与刚解锁的「保存后可做」，在保存条里直接给入口回到本步收尾
  const [savedFollowup, setSavedFollowup] = useState<{
    stepIndex: number;
    projectPath: string;
    summary: PostSaveFollowupSummary;
  } | null>(null);
  // 「给下一步留备注」：评审完顺手留几句嘱咐，追加进下一步任务书草稿（不存在则新建）
  const [distillOpen, setDistillOpen] = useState(false);
  const [distillText, setDistillText] = useState("");
  const [distillBusy, setDistillBusy] = useState(false);
  const [distillMsg, setDistillMsg] = useState<string | null>(null);
  const [distillError, setDistillError] = useState<string | null>(null);
  // 可信度证据（进评审一次性读取，不轮询；失败静默降级为不显示）：
  // 引用健康（.md 引用键 vs references.bib）+ 产物核验摘要（复用 ArtifactChecklist 的定位机制）
  const [citations, setCitations] = useState<CitationHealthDto | null>(null);
  const [citeExpanded, setCiteExpanded] = useState(false);
  // 核验清单（.ccode/checks/，2026-11-02）：没有核验记录时整颗按钮不出现
  const [fileChecks, setChecks] = useState<ChecksDto | null>(null);
  const [fileChecksPath, setFileChecksPath] = useState<string | null>(null);
  const [checksExpanded, setChecksExpanded] = useState(false);
  const [evidenceTick, setEvidenceTick] = useState(0);
  const [openedPath, setOpenedPath] = useState<string | null>(null);
  const [wsLoadedPath, setWsLoadedPath] = useState<string | null>(null);
  const [loadedDiffPath, setLoadedDiffPath] = useState<string | null>(null);
  const [loadedHealthPath, setLoadedHealthPath] = useState<string | null>(null);
  const [artifactsLoadedPath, setArtifactsLoadedPath] = useState<string | null>(null);
  // 大纲核对（综述回路三期）：大纲那一步打开评审时 Mesa 自己数、自己查，合并进核验清单（不写文件、不靠 AI 跑脚本）
  const [outlineCheck, setOutlineCheck] = useState<OutlineCheckResult | null>(null);
  const [outlineLoadedKey, setOutlineLoadedKey] = useState<string | null>(null);
  const readOnlyRunReview = diff?.reviewOnly === true;
  const activeContext =
    !readOnlyRunReview && researchContext?.root === worktreePath ? researchContext : null;
  const opening = openedPath !== worktreePath;
  // 这一步的负责人还在这个工作区里跑（审稿人不自动审、手动审先提醒）：只订一个布尔，不让终端状态变化重绘整页
  const ownerRunningHere = useAppStore((s) =>
    s.terminalRunInputs.some(
      (r) => r.running && !r.shell && !!activeContext && pathWithin(r.cwd, activeContext.workspace.worktreePath, IS_WINDOWS),
    ),
  );
  // 告诉项目助手评审页正开着哪一步：这时问「这轮怎么样」「帮我看看」默认看这一步（关掉评审就清）
  useEffect(() => {
    if (!activeContext) return;
    setReviewingStep({
      projectRoot: activeContext.workspace.repoPath,
      n: activeContext.stepNo,
      name: activeContext.step.name,
      worktree: activeContext.workspace.worktreePath,
      artifacts: activeContext.step.expectedArtifacts,
    });
    return () => setReviewingStep(null);
  }, [activeContext]);
  const skillProvides = useSkillProvides();
  const currentStepKind = activeContext ? stepKind(activeContext.step, skillProvides) : null;
  const outlineRoots =
    activeContext && currentStepKind === "outline"
      ? `${activeContext.workspace.worktreePath}\n${activeContext.workspace.repoPath}`
      : null;
  useEffect(() => {
    if (!outlineRoots) {
      setOutlineCheck(null);
      return;
    }
    let stale = false;
    loadOutlineCheck(outlineRoots.split("\n"))
      .then((value) => {
        if (!stale) setOutlineCheck(value);
      })
      .catch(() => {
        if (!stale) setOutlineCheck(null);
      })
      .finally(() => {
        if (!stale) setOutlineLoadedKey(outlineRoots);
      });
    return () => {
      stale = true;
    };
  }, [outlineRoots, revision, evidenceTick]);
  // 其余各步的 Mesa 核对（精读、初稿/定稿、检索台账、数据登记/清洗、实验设计/执行、结果分析、投稿材料与返修）：打开评审时现算、合并进核验清单，不写文件
  const [stepMesaChecks, setStepMesaChecks] = useState<CheckItem[]>([]);
  const [stepMesaLoadedKey, setStepMesaLoadedKey] = useState<string | null>(null);
  const mesaStep =
    activeContext && currentStepKind && currentStepKind !== "outline"
      ? `${currentStepKind}\n${activeContext.workspace.worktreePath}\n${activeContext.workspace.repoPath}`
      : null;
  useEffect(() => {
    if (!mesaStep) {
      setStepMesaChecks([]);
      return;
    }
    const [kind, ...roots] = mesaStep.split("\n");
    const artifacts = activeContext?.step.expectedArtifacts ?? [];
    let stale = false;
    loadStepMesaChecks(roots, kind as StepKind, artifacts)
      .then((value) => {
        if (!stale) setStepMesaChecks(value);
      })
      .catch(() => {
        if (!stale) setStepMesaChecks([]);
      })
      .finally(() => {
        if (!stale) setStepMesaLoadedKey(mesaStep);
      });
    return () => {
      stale = true;
    };
  }, [mesaStep, revision, evidenceTick]);
  const [artifacts, setArtifacts] = useState<{
    produced: number;
    total: number;
  } | null>(null);
  // 人工事项收尾提醒（同一次性读取口径）：本步骤 timing=after 且未完成的事项标题
  const [humanClosing, setHumanClosing] = useState<string[] | null>(null);
  const [wsRow, setWsRow] = useState<WorkspaceDto | null>(null);
  const [writingHits, setWritingHits] = useState<WritingReviewHit[]>([]);
  const [writingLoadedKey, setWritingLoadedKey] = useState<string | null>(null);
  // 核验清单 = 核验文件 + Mesa 自己查的（大纲核对、写作扫描；2026-11-11 写作扫描不再单独占一段黄字）。
  // 等核验记录、本步 Mesa 核对与写作扫描都齐了再合出结果，避免刚打开先闪「核验 41 项 · 待你判断 7」再跳到「52 项 · 18」（2026-11-14 HER 初稿实证）
  const currentDiff = loadedDiffPath === worktreePath ? diff : null;
  const writingFile = useMemo(() => writingScanSourcePath((currentDiff?.files ?? []).map((file) => file.path)), [currentDiff]);
  const checksReady =
    !opening &&
    loadedDiffPath === worktreePath &&
    fileChecksPath === worktreePath &&
    artifactsLoadedPath === worktreePath &&
    (!outlineRoots || outlineLoadedKey === outlineRoots) &&
    (!mesaStep || stepMesaLoadedKey === mesaStep) &&
    (!writingFile || writingLoadedKey === `${worktreePath}\n${writingFile}`);
  const shownArtifacts = checksReady ? artifacts : null;
  const checks = useMemo(
    () => {
      if (!checksReady) return null;
      // 同一件事只报一次：定稿占位、number-sections 下手写编号由核对拦下，写作扫描那条去掉
      const superseded = supersededWritingIds(stepMesaChecks);
      const writing = writingHitChecks(writingHits, writingFile ?? "").filter((c) => !superseded.has(c.id));
      return mergeMesaChecks(fileChecks, [...(outlineCheck?.items ?? []), ...stepMesaChecks, ...writing]);
    },
    [checksReady, fileChecks, outlineCheck, stepMesaChecks, writingHits, writingFile],
  );
  // 退回意见：按工作副本记在本机（2026-11-11 用户：评审看了一半关掉，写的意见别丢）；退回或保存进项目后清掉
  const [reviewNotes, setReviewNotes] = useState("");
  const reviewQuotes = useMemo(() => reviewNoteQuotes(reviewNotes), [reviewNotes]);
  // 上次退回的意见（.ccode/review-notes.md）：只读显示一行，不再预填进意见框——AI 改完再进评审时，
  // 框里还是上次那段，像没发出去、又容易原样再发一遍（2026-11-10 HER）；要沿用点「沿用」
  const [lastNotes, setLastNotes] = useState("");
  const [unresolvedLastNotes, setUnresolvedLastNotes] = useState(0);
  useEffect(() => {
    const items = parseReviewItems(lastNotes);
    if (!items.length) {
      setUnresolvedLastNotes(0);
      return;
    }
    const resolved = new Set(readResolvedReviewKeys(worktreePath, lastNotes));
    setUnresolvedLastNotes(items.filter((it) => !resolved.has(it.key)).length);
  }, [worktreePath, lastNotes]);
  // 退回意见框默认收成一行（常开时每个页签都被它占掉一大块）；有字时自己展开
  const [notesOpen, setNotesOpen] = useState(false);
  const [returnBusy, setReturnBusy] = useState(false);
  // 意见属于哪个工作副本：换工作副本时先读回那一份，不把上一份写进新键
  const notesPathRef = useRef(worktreePath);
  // 读回之前不写：挂载时这个 effect 先于下面的读回运行，会把存着的那份当空的删掉
  const notesLoadedRef = useRef(false);
  useEffect(() => {
    if (notesLoadedRef.current) storeNotes(notesPathRef.current, reviewNotes);
  }, [reviewNotes]);
  // 研讨页「加进退回意见」追加到同一份存储：是这个工作副本就读回并展开意见栏
  useEffect(() => {
    const onAppend = (e: Event) => {
      const path = (e as CustomEvent<string>).detail;
      if (!path || !samePath(path, notesPathRef.current, IS_WINDOWS)) return;
      setReviewNotes(readStoredNotes(notesPathRef.current));
      setNotesOpen(true);
    };
    window.addEventListener(REVIEW_NOTES_EVENT, onAppend);
    return () => window.removeEventListener(REVIEW_NOTES_EVENT, onAppend);
  }, []);
  // 第一次进评审的说明气泡：0 状态标签 → 1 请 AI 看看 → 2 意见与保存；null = 不显示
  const [coachStep, setCoachStep] = useState<number | null>(null);
  // 上游漂移提醒：上游步骤晚于本步最后推进时间合并 → 产物可能过期（list_workspaces 顺带取回）
  const [staleUpstream, setStaleUpstream] = useState<string | null>(null);
  const setPage = useAppStore((s) => s.setPage);
  const profiles = useAppStore((s) => s.profiles);
  const hiddenProfiles = useAppStore(selectHiddenProfiles);
  // 跨厂商复核：这一步是谁写的、用过哪些模型（有 runId 才知道）；默认挑模型族不同的一家，人可在下拉里改
  const [producer, setProducer] = useState<{ agent: string; profileId: string | null; models: string[] } | null>(null);
  const [reviewerKey, setReviewerKey] = useState<string | null>(null);
  /** 退回修改交给谁（2026-11-12 HER 初稿）：空 = 接回原来那段对话；选了连接 = 新开一段对话在现稿上改。
   *  原对话太长（换模型接回要把几十万 token 重读一遍）、或原模型做不了（看不了图却要补拼图）时用 */
  const [returnByKey, setReturnByKey] = useState("");
  const [crossBusy, setCrossBusy] = useState(false);
  const setPendingTerminal = useAppStore((s) => s.setPendingTerminal);
  const setSelectProjectReq = useAppStore((s) => s.setSelectProjectReq);
  const setFilePreviewReq = useAppStore((s) => s.setFilePreviewReq);
  const [reviewPane, setReviewPane] = useState<ReviewPane>("content");
  const refreshSeqRef = useRef(0);
  const [message, setMessage] = useState("");
  const [aiBusy, setAiBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [finishMenu, setFinishMenu] = useState<{ x: number; y: number } | null>(
    null,
  );
  const [showBlockers, setShowBlockers] = useState(false);
  // P1b §7.3：本轮待办轮认领的待办清单（供评审页逐条对照与定向写退回意见）
  const [roundInboxItems, setRoundInboxItems] = useState<OwnerInboxItemDto[]>([]);
  const [prefillRule, setPrefillRule] = useState("");
  const [savePackSteps, setSavePackSteps] = useState<ProjectStepDto[] | null>(null);
  // 主仓脏拦截的内联快速提交：repoPath 取工作区所属主仓库，面板不跳转页面
  const [repoPath, setRepoPath] = useState<string | null>(null);
  const [mainCommitOpen, setMainCommitOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [prOpen, setPrOpen] = useState(false);
  const [prTitle, setPrTitle] = useState("");
  const [prBody, setPrBody] = useState("");
  const [prBusy, setPrBusy] = useState(false);
  const [prDrafting, setPrDrafting] = useState(false);
  const [prPushed, setPrPushed] = useState(false);
  const [prUrl, setPrUrl] = useState<string | null>(null);
  const [prCopied, setPrCopied] = useState(false);
  // 与「稿件 / 过程」一致：桌面端默认在左侧展开改动文件列表，窄屏先收起；侧栏内自带收起/展开图标钮，不再占顶栏按钮位
  const [reviewRailOpen, setReviewRailOpen] = useState(
    () => typeof window === "undefined" || window.innerWidth >= 1024,
  );
  const initialActionRef = useRef<string | null>(null);
  const [unmerged, setUnmerged] = useState<UnmergedDto | null>(null);
  const [conflictFiles, setConflictFiles] = useState<string[]>([]);
  const [conflictContents, setConflictContents] = useState<
    Record<string, ConflictContentDto>
  >({});
  const [conflictContentErrors, setConflictContentErrors] = useState<
    Record<string, string>
  >({});
  const [conflictChoices, setConflictChoices] = useState<
    Record<string, ConflictChoice>
  >({});
  const [conflictAdvice, setConflictAdvice] = useState<
    Record<string, ConflictAdviceDto>
  >({});
  // 文献台账冲突打开就带 Mesa 的逐篇比对建议，压过 AI 建议（比对是确定的；2026-11-10 用户：「用户怎么知道选哪一个」）
  const effectiveAdvice = useMemo(() => {
    const out: Record<string, ConflictAdviceDto> = { ...conflictAdvice };
    for (const [path, content] of Object.entries(conflictContents)) {
      if (content.suggest) out[path] = { path, ...content.suggest, byMesa: true };
    }
    return out;
  }, [conflictAdvice, conflictContents]);
  const [conflictBusy, setConflictBusy] = useState(false);
  const [adviceBusy, setAdviceBusy] = useState(false);
  const [fileQuery, setFileQuery] = useState("");
  const [activePath, setActivePath] = useState<string | null>(null);
  /** 人在这次评审里亲手点过文件（之后不再自动改选）；自动选时用的评审类型 */
  const userPickedRef = useRef(false);
  const autoPickKindRef = useRef<string | null>(null);

  const refresh = useCallback(
    async (quiet = false, skipDeliveryFreeze = false) => {
      const seq = ++refreshSeqRef.current;
      if (!quiet) setRefreshing(true);
      try {
        const [nextDiff, nextStatus] = await Promise.all([
          invoke<WorkspaceDiffDto>("workspace_diff", { worktreePath }),
          invoke<GitStatusDto>("git_status", { cwd: worktreePath }),
        ]);
        if (seq !== refreshSeqRef.current) return;
        if (!nextDiff.inWorkspace) throw new Error("该目录不属于活动工作区或 Run 隔离树");
        // 先把改动清单交给页面，稿件可以先开始读；健康度、冲突、产物冻结三路并行随后补上
        // （2026-10-24：三段串行时 HER 初稿要等 2 秒多才出页面）。保存进项目仍要等冻结完成。
        if (!quiet) {
          setDiff(nextDiff);
          setLoadedDiffPath(worktreePath);
          setStatus(nextStatus);
          setLoading(false);
        }
        const freezing =
          !nextDiff.reviewOnly && !skipDeliveryFreeze && (!quiet || !deliveryReviewRef.current)
            ? invoke<WorkspaceDeliverableReviewDto>("workspace_review_deliverables", { id: nextDiff.workspaceId }).then(
                (review) => {
                  if (seq !== refreshSeqRef.current) return;
                  deliveryReviewRef.current = review; setDeliveryReview(review); setDeliveryError(null);
                },
                (reason) => {
                  if (seq !== refreshSeqRef.current) return;
                  deliveryReviewRef.current = null; setDeliveryReview(null); setDeliveryError(String(reason));
                },
              )
            : Promise.resolve();
        const [nextHealth, nextUnmerged] = nextDiff.reviewOnly
          ? [null, { merging: false, files: [], staleBase: false } as UnmergedDto]
          : await Promise.all([
              invoke<WorkspaceHealthDto>("workspace_health", {
                id: nextDiff.workspaceId,
              }),
              invoke<UnmergedDto>("workspace_unmerged_files", {
                id: nextDiff.workspaceId,
              }),
            ]);
        if (seq !== refreshSeqRef.current) return;
        const signature = JSON.stringify({
          files: nextDiff.files,
          status: nextStatus.files,
          health: nextHealth,
        });
        if (signature !== signatureRef.current) {
          signatureRef.current = signature;
          setRevision((value) => value + 1);
        } else if (!quiet) {
          // 手动点「刷新」时哪怕只有 .gitignore 里的 .ccode/checks/*.jsonl 变了，也重读核验与引用健康，不重挂载正文预览
          setEvidenceTick((value) => value + 1);
        }
        // 健康度与冲突状态一拿到就更新（不等大文件 SHA-256 冻结跑完），右上角按钮文案即时落定；可点击性仍由 deliveryReview 门控
        setDiff(nextDiff);
        setLoadedDiffPath(worktreePath);
        setStatus(nextStatus);
        setHealth(nextHealth);
        setLoadedHealthPath(worktreePath);
        setLedgerPending(nextHealth?.ledgerPending === true);
        reviewedShaRef.current = freezeReviewedSha(
          reviewedShaRef.current,
          nextHealth?.worktreeHead,
          !quiet,
        );
        setUnmerged(nextUnmerged);
        if (nextUnmerged.merging && nextUnmerged.files.length > 0) {
          setConflictFiles((current) =>
            current.length > 0 ? current : nextUnmerged.files,
          );
        }
        if (!quiet) setError(null);
        await freezing;
      } catch (reason) {
        if (seq !== refreshSeqRef.current) return;
        // 静默轮询失败不覆盖用户正在看的错误，避免留下清不掉的粘性横幅
        if (!quiet) setError(String(reason));
      } finally {
        if (seq === refreshSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [worktreePath],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 主文件夹「脏」若来自 Mesa 自有档案（.ccode/、.gitignore：设置页改规则、选文献来源都会写），
  // 评审前由 Mesa 自己提交——与开工前 commit_project_bootstrap 同一动作、同一提交信息。
  // 不提交的话「保存进项目」被「主文件夹里还有没保存的改动」拦住，要人去提交一份自己没碰过的文件。
  // 每个主仓每次打开评审只试一次；剩下的才是你的改动，照旧走提交面板。
  const cardCommitTriedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!health?.mainDirty || !repoPath) return;
    if (cardCommitTriedRef.current === repoPath) return;
    cardCommitTriedRef.current = repoPath;
    void invoke<{ committed: boolean }>("commit_project_bootstrap", { repoPath })
      .then((out) => {
        if (out.committed) void refresh(true);
      })
      .catch(() => {
        /* 提交不了就留给提交面板，由人处理 */
      });
  }, [health?.mainDirty, repoPath, refresh]);

  useEffect(() => {
    signatureRef.current = "";
    autoConflictRef.current = null;
    prTitleInitRef.current = null;
    suppressTrackRef.current = false;
    if (suppressTrackTimerRef.current !== null) {
      window.clearTimeout(suppressTrackTimerRef.current);
      suppressTrackTimerRef.current = null;
    }
    sectionRefs.current.clear();
    setMergedAt(null);
    setOpenedPath(null);
    setWsLoadedPath(null);
    setLoadedDiffPath(null);
    setLoadedHealthPath(null);
    setFileChecksPath(null);
    setArtifactsLoadedPath(null);
    setOutlineLoadedKey(null);
    setStepMesaLoadedKey(null);
    setWritingLoadedKey(null);
    setResearchContext(null);
    setResearchError(null);
    setMergeDone(false);
    setLedgerPending(false);
    setMergeVersionId(null);
    reviewedShaRef.current = null;
    deliveryReviewRef.current = null; setDeliveryReview(null); setDeliveryError(null); setDeliveryPreview(null); setDeliveryFollowup("");
    setNextStep(null);
    setCitations(null);
    setCiteExpanded(false);
    setChecks(null);
    setChecksExpanded(false);
    setArtifacts(null);
    setHumanClosing(null);
    setWsRow(null);
    setWritingHits([]);
    notesPathRef.current = worktreePath;
    notesLoadedRef.current = true;
    setReviewNotes(readStoredNotes(worktreePath));
    setStaleUpstream(null);
    setDistillError(null);
    setUnmerged(null);
    setConflictFiles([]);
    setConflictContents({});
    setConflictContentErrors({});
    setConflictChoices({});
    setConflictAdvice({});
    setFileQuery("");
    setActivePath(null);
    userPickedRef.current = false;
    autoPickKindRef.current = null;
    setRepoPath(null);
    setMainCommitOpen(false);
    initialActionRef.current = null;
  }, [worktreePath]);

  // 引用健康与 .ccode/checks/ 核验记录：打开评审即与 workspace_diff 并行读取，随内容版本推进（revision）或手动刷新（evidenceTick）重读
  useEffect(() => {
    let stale = false;
    invoke<CitationHealthDto>("check_citation_health", { path: worktreePath })
      .then((value) => {
        if (!stale) setCitations(value);
      })
      .catch(() => {
        if (!stale) setCitations(null);
      });
    invoke<ChecksDto>("research_checks_read", { path: worktreePath })
      .then((value) => {
        if (!stale) setChecks(value.items.length > 0 || value.skipped > 0 ? value : null);
      })
      .catch(() => {
        if (!stale) setChecks(null);
      })
      .finally(() => {
        if (!stale) setFileChecksPath(worktreePath);
      });
    return () => {
      stale = true;
    };
  }, [worktreePath, revision, evidenceTick]);

  // 工作区元数据、步骤与复现上下文、产物完成数：打开评审即按 worktreePath 与 workspace_diff 并行读取
  // （原先等 diff 回来再分两处调 list_workspaces → read_project_config → Mesa 核对，导致刚打开先闪「无待保存提交」与半截核验数）
  useEffect(() => {
    let stale = false;
    if (runId) {
      invoke<{ agent: string; profileId: string | null; models: string[] } | null>("research_run_producer", { runId })
        .then((run) => {
          if (!stale) setProducer(run);
        })
        .catch(() => {});
    } else {
      setProducer(null);
    }
    void (async () => {
      try {
        if (runId) {
          const rows = await invoke<RunArtifactDto[]>("run_artifacts", { runId }).catch(() => []);
          if (!stale) {
            const expectedRows = rows.filter((row) => row.expected);
            setArtifacts({
              produced: expectedRows.filter((row) => row.reviewStatus !== "not_started").length,
              total: expectedRows.length,
            });
            setArtifactsLoadedPath(worktreePath);
          }
        }
        const list = await invoke<WorkspaceDto[]>("list_workspaces").catch(() => [] as WorkspaceDto[]);
        if (stale) return;
        const workspace = list.find((entry) => samePath(entry.worktreePath, worktreePath, IS_WINDOWS)) ?? null;
        setMergedAt(workspace?.mergedAt ?? null);
        setRepoPath(workspace?.repoPath ?? null);
        setStaleUpstream(workspace?.staleUpstream ?? null);
        setWsRow(workspace);
        setWsLoadedPath(worktreePath);
        if (!workspace) {
          setResearchContext(null);
          setOpenedPath(worktreePath);
          if (!runId) setArtifactsLoadedPath(worktreePath);
          return;
        }
        const read = await invoke<ProjectConfigReadDto>("read_project_config", {
          path: workspace.repoPath,
        });
        if (stale) return;
        const step = read.config.steps.find(
          (s) => s.workspaceName === workspace.name,
        );
        setResearchError(null);
        setResearchContext(
          step
            ? {
                root: worktreePath,
                workspace,
                step,
                stepNo: read.config.steps.indexOf(step) + 1,
                artifactDir: read.config.artifactDir || "artifacts",
                hasReproduction:
                  reproductionEntrypoints(step).length > 0 ||
                  step.run.some((s) => /reproduc|复现|复算/i.test(s.name)),
              }
            : null,
        );
        setOpenedPath(worktreePath);
        if (step) {
          invoke<{ run: { name: string }[] }>("workspace_settings", { repoPath: workspace.repoPath }).then((settings) => {
            if (!stale && settings.run.some((s) => /reproduc|复现|复算/i.test(s.name))) {
              setResearchContext((context) => context?.root === worktreePath ? { ...context, hasReproduction: true } : context);
            }
          }).catch(() => { if (!stale) setResearchError("复现配置读取失败，请重新打开评审后重试。"); });
        }
        // 人工事项收尾提醒：步骤声明了人工事项才查（after 档未完成才提醒，同只提醒不阻断口径）
        if (step && (step.humanTasks?.length ?? 0) > 0) {
          invoke<HumanTaskStateDto[]>("list_human_task_states", {
            projectRoot: workspace.repoPath,
          })
            .then((states) => {
              if (stale) return;
              setHumanClosing(
                states
                  .filter(
                    (s) =>
                      s.step === step.name &&
                      s.timing === "after" &&
                      !s.done &&
                      !s.optional,
                  )
                  .map((s) => s.title),
              );
            })
            .catch(() => {});
        }
        if (!runId) {
          if (step && step.expectedArtifacts.length > 0) {
            const rows = await loadArtifactRows(step.expectedArtifacts, worktreePath);
            if (!stale) {
              setArtifacts({
                produced: rows.filter((row) => row.files.length > 0).length,
                total: rows.length,
              });
            }
          }
          if (!stale) setArtifactsLoadedPath(worktreePath);
        }
      } catch (reason) {
        if (!stale) {
          setWsLoadedPath(worktreePath);
          setOpenedPath(worktreePath);
          setArtifactsLoadedPath(worktreePath);
          setResearchError(`科研报告上下文读取失败：${String(reason)}`);
        }
      }
    })();
    return () => {
      stale = true;
    };
  }, [runId, worktreePath]);

  // 手动点刷新时同步刷新本步产物数与人工收尾状态（不动已更新的 mergedAt）
  useEffect(() => {
    if (evidenceTick === 0 || !activeContext) return;
    let stale = false;
    const { step, workspace } = activeContext;
    if ((step.humanTasks?.length ?? 0) > 0) {
      invoke<HumanTaskStateDto[]>("list_human_task_states", { projectRoot: workspace.repoPath })
        .then((states) => {
          if (stale) return;
          setHumanClosing(
            states
              .filter((s) => s.step === step.name && s.timing === "after" && !s.done && !s.optional)
              .map((s) => s.title),
          );
        })
        .catch(() => {});
    }
    if (!runId && step.expectedArtifacts.length > 0) {
      loadArtifactRows(step.expectedArtifacts, worktreePath)
        .then((rows) => {
          if (!stale) {
            setArtifacts({
              produced: rows.filter((row) => row.files.length > 0).length,
              total: rows.length,
            });
          }
        })
        .catch(() => {});
    }
    return () => {
      stale = true;
    };
  }, [activeContext, evidenceTick, runId, worktreePath]);

  useEffect(() => {
    if (loadedDiffPath !== worktreePath) return;
    const rel = writingFile;
    let stale = false;
    if (rel) {
      const key = `${worktreePath}\n${rel}`;
      invoke<{ text: string }>("read_file_preview", {
        path: absUnderRoot(worktreePath, rel),
        root: worktreePath,
      })
        .then((preview) => {
          if (stale) return;
          const isOutline = /(^|\/)outline\.md$/i.test(rel.replace(/\\/g, "/"));
          setWritingHits(
            scanWritingReview(preview.text, { allowGapIds: isOutline, allowNumberedHeadings: isOutline }),
          );
        })
        .catch(() => {
          if (!stale) setWritingHits([]);
        })
        .finally(() => {
          if (!stale) setWritingLoadedKey(key);
        });
    } else {
      setWritingHits([]);
    }
    return () => {
      stale = true;
    };
  }, [loadedDiffPath, writingFile, revision, worktreePath]);

  // 上次退回意见只在打开这一步时读一次，显示在意见框上面，不填进框里。
  useEffect(() => {
    let stale = false;
    setReviewNotes("");
    setLastNotes("");
    void invoke<{ text: string }>("read_file_preview", {
      path: `${worktreePath.replace(/[\\/]+$/, "")}/.ccode/review-notes.md`,
      root: worktreePath,
    })
      .then((preview) => {
        if (!stale) setLastNotes(preview.text.trim());
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [worktreePath]);

  // P1b §7.3：加载本步当前待办轮认领的待办清单，供评审页逐条对照与定向退回
  useEffect(() => {
    let stale = false;
    const step = researchContext?.step;
    if (!repoPath || !step) {
      setRoundInboxItems([]);
      return;
    }
    const stepKey = step.workspaceName || step.name;
    void invoke<OwnerInboxItemDto[]>("owner_inbox_list", {
      projectRoot: repoPath,
      stepKey,
    })
      .then((list) => {
        if (!stale) {
          setRoundInboxItems(list.filter((it) => it.status === "in_round"));
        }
      })
      .catch(() => {
        if (!stale) setRoundInboxItems([]);
      });
    return () => {
      stale = true;
    };
  }, [repoPath, researchContext?.step?.name, researchContext?.step?.workspaceName, revision]);

  // 合并成功后定位流水线下一步，同时检查本步是否有未处理的「后续建议」或刚解锁的「保存后可做」：
  // 当前步 = 与本工作区同名的步骤；下一步 = 其后第一个尚未开步的步骤。
  useEffect(() => {
    if (!mergeDone || !diff) {
      setSavedFollowup(null);
      return;
    }
    let stale = false;
    void (async () => {
      try {
        const list = await invoke<WorkspaceDto[]>("list_workspaces");
        const current = list.find((w) => w.id === diff.workspaceId);
        if (!current) throw new Error("工作区记录缺失");
        const read = await invoke<ProjectConfigReadDto>("read_project_config", {
          path: current.repoPath,
        });
        const steps = read.config.steps;
        const index = steps.findIndex(
          (s) => s.workspaceName === current.name,
        );
        const taken = new Set(
          list
            .filter((w) => w.repoPath === current.repoPath)
            .map((w) => w.name),
        );
        const next =
          index >= 0
            ? steps.slice(index + 1).find((s) => !taken.has(s.workspaceName))
            : undefined;
        let followup: {
          stepIndex: number;
          projectPath: string;
          summary: PostSaveFollowupSummary;
        } | null = null;
        if (index >= 0) {
          const savedStep = steps[index];
          const slug = nextActionStepSlug(savedStep.workspaceName || current.name || savedStep.name);
          let parsed = null;
          const candidates = [
            ...(slug ? [{ root: current.repoPath, rel: `.ccode/step-next/${slug}.json` }] : []),
            { root: current.worktreePath, rel: ".ccode/next-actions.json" },
          ];
          for (const c of candidates) {
            try {
              const res = await readResearchFile(c.root, c.rel);
              parsed = parseStepNextActions(res.text);
              if (parsed) break;
            } catch {
              /* 无此文件继续试下一路 */
            }
          }
          const summary = summarizePostSaveFollowup({
            stepName: savedStep.name,
            nextActions: parsed,
            doneIds: readNextActionChecks(current.repoPath, savedStep.name),
            afterSaveLabels: stepAfterSaveLabels(savedStep, skillProvides),
          });
          if (summary) {
            followup = { stepIndex: index, projectPath: current.repoPath, summary };
          }
        }
        if (!stale) {
          const nextIndex = next
            ? steps.findIndex((s) => s.workspaceName === next.workspaceName && s.name === next.name)
            : -1;
          setNextStep(
            next && nextIndex >= 0
              ? { step: next, stepIndex: nextIndex, cfg: read.config, projectPath: current.repoPath }
              : null,
          );
          setSavedFollowup(followup);
        }
      } catch {
        if (!stale) {
          setNextStep(null);
          setSavedFollowup(null);
        }
      }
    })();
    return () => {
      stale = true;
    };
  }, [mergeDone, diff, skillProvides]);

  /** 跳回项目群并直接打开下一步负责人的私聊，免去回到项目群再找人的多一步 */
  function openNextStepOwnerDm(target: { projectPath: string; stepIndex: number }) {
    const st = useAppStore.getState();
    st.setProjectSurfaceReq("group");
    st.setOwnerDmReq({
      projectRoot: target.projectPath,
      stepIndex: target.stepIndex,
      nonce: Date.now(),
    });
    setSelectProjectReq(target.projectPath);
    setPage("workspaces");
    setNextStep(null);
  }

  /** 把手写备注附进下一步任务书草稿（.ccode/drafts/<步骤>.md，不存在则新建）。
   *  写入失败时留在当前页并报错，不悄悄丢稿。 */
  async function saveDistillNote(andGoNext: boolean) {
    if (!nextStep || distillBusy) return;
    const content = distillText.trim();
    if (!content) {
      if (andGoNext) {
        openNextStepOwnerDm(nextStep);
      }
      return;
    }
    setDistillBusy(true);
    setDistillError(null);
    try {
      await invoke<string>("append_step_draft", {
        projectRoot: nextStep.projectPath,
        stepName: nextStep.step.name,
        heading: `上一步（${diff?.workspaceName ?? "未知步骤"}）评审备注`,
        content,
      });
      setDistillOpen(false);
      setDistillText("");
      if (andGoNext) {
        openNextStepOwnerDm(nextStep);
      } else {
        setDistillMsg(`已附进「${nextStep.step.name}」的任务书`);
      }
    } catch (reason) {
      setDistillError(`写入备注失败：${String(reason)}`);
    } finally {
      setDistillBusy(false);
    }
  }

  /** 回到刚保存的那一步，直接查看已展开的「后续建议」与「保存后可做」（不被自动切到下一步藏掉） */
  function goSavedStepFollowup() {
    if (!savedFollowup) return;
    useAppStore.getState().setProjectFocusReq({
      projectRoot: savedFollowup.projectPath,
      focus: "step",
      stepIndex: savedFollowup.stepIndex,
      token: Date.now(),
    });
    setSelectProjectReq(savedFollowup.projectPath);
    setPage("workspaces");
  }

  /** 「去下一步」：合并成功后把用户直接带到下一步负责人的私聊，先看任务书/决定/人工事项，
   *  准备好了再点「开工」。若备注框里有未保存内容，先可靠保存再跳转。 */
  async function goNextStep() {
    if (!nextStep || distillBusy) return;
    if (distillText.trim()) {
      await saveDistillNote(true);
      return;
    }
    openNextStepOwnerDm(nextStep);
  }

  function submitDistill(e: React.FormEvent) {
    e.preventDefault();
    void saveDistillNote(true);
  }

  /** 划选追加到意见框。不写盘，退回时才和手写意见一起落 review-notes。 */
  const addAnnotation = useCallback<ReviewAnnotate>(
    (excerpt, fileName, comment, markPath) => {
      const quote = excerpt.trim();
      if (!quote) return "先划一段文字";
      setReviewNotes((notes) =>
        appendReviewAnnotation(notes, { fileName, excerpt: quote, comment, markPath }),
      );
      setNotesOpen(true);
      return null;
    },
    [],
  );

  /** 核验清单一条加进意见（写成能照着改的一句），并打开意见栏 */
  const addCheckNote = useCallback((item: Parameters<typeof checkReviewNote>[0]) => {
    setReviewNotes((notes) => appendReviewLine(notes, checkReviewNote(item)));
    setNotesOpen(true);
  }, []);

  async function returnToAgent(rewrite: boolean) {
    if (!wsRow || returnBusy) return;
    const notes = reviewNotes.trim();
    if (
      rewrite &&
      !(await confirmDialog("将新开一轮，按你写的意见重写本步稿件。继续？", {
        confirmText: "按意见重写",
      }))
    ) {
      return;
    }
    setReturnBusy(true);
    setError(null);
    try {
      // 流程步骤退回修改前先把项目最新内容并进来（2026-11-06 流程贯通 §3）；编程等别的工作区不动
      let incoming: string[] = [];
      if (researchContext?.step) {
        const got = await bringLatest(wsRow, researchContext.step.name, confirmDialog, "退回修改");
        if (got === null) return;
        incoming = got;
      }
      const stored =
        notes ||
        writingHits.map((hit) => `- ${hit.label}`).join("\n") ||
        "按评审意见修改本步产物。";
      await invoke("write_review_notes", {
        worktreePath,
        content: stored,
      });
      // B1：步骤槽绑定优先于 wsLast 预填（rewrite 新会话分支生效；resume 分支以
      // 会话为准）。现读注册表（reader 槽同款口径），读不到按未绑定回落
      let stepL: { agentId: string; profileId: string; model: string } | null = null;
      const stepCtx = researchContext?.step;
      if (stepCtx && repoPath) {
        try {
          const b = await invoke<{ profile: string; model?: string | null } | null>(
            "get_project_agent_binding",
            { projectRoot: repoPath, slot: stepSlotKey(stepCtx.name) },
          );
          stepL = taskBindingLaunch(profiles, b);
        } catch {
          /* 读不到按未绑定回落 */
        }
      }
      const fresh = rewrite ? undefined : reviewerChoices.find((o) => reviewerOptionKey(o) === returnByKey);
      const prompt = writingReturnPrompt({ notes: stored, hits: writingHits, rewrite });
      const returnReq = await buildWorkspaceTerminalRequest(
        wsRow,
        withLatestNote(fresh ? `${FRESH_RETURN_LEAD}\n${prompt}` : prompt, incoming),
        fresh
          ? { autoStart: true, resumeSession: false, launch: { agentId: fresh.agentId, profileId: fresh.profileId, model: fresh.model } }
          : { autoStart: true, resumeSession: !rewrite, stepLaunch: stepL ?? undefined },
      );
      setPendingTerminal({
        ...returnReq,
        ...(researchContext
          ? {
              ownerReturn: {
                projectRoot: researchContext.root,
                stepIndex: Math.max(0, researchContext.stepNo - 1),
                shortName: shortStepName(researchContext.step.name),
              },
            }
          : {}),
      });
      setPage("terminal");
      // 意见已经写进 .ccode/review-notes.md 交出去了：本机草稿清掉，下次进来显示成「上次退回的意见」
      setReviewNotes("");
      setNotesOpen(false);
      onClose();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setReturnBusy(false);
    }
  }

  const producerInfo = producer
    ? { ...producer, profile: (profiles ?? []).find((p) => p.id === producer.profileId) ?? null }
    : null;
  const reviewerChoices = reviewerOptions(profiles ?? [], hiddenProfiles, producerInfo);
  const agentLabelOf = (id: string) => AGENTS.find((a) => a.id === id)?.label ?? id;
  const crossReviewer =
    (reviewerKey ? reviewerChoices.find((o) => reviewerOptionKey(o) === reviewerKey) : undefined) ??
    pickCrossReviewer(profiles ?? [], hiddenProfiles, producerInfo);
  const crossReviewerLabel = crossReviewer ? agentLabelOf(crossReviewer.agentId) : "";
  const returnBy = returnByKey ? reviewerChoices.find((o) => reviewerOptionKey(o) === returnByKey) ?? null : null;

  /** 请另一家复核：同一工作副本里另开一个标签，用另一家 Agent 只读复核，结果写进核验清单 */
  async function startCrossReview() {
    if (!wsRow || !crossReviewer || crossBusy) return;
    setCrossBusy(true);
    setError(null);
    try {
      const request = await buildWorkspaceTerminalRequest(
        wsRow,
        crossReviewPrompt(crossReviewer.agentId, wsRow.repoPath),
        { autoStart: true, launch: crossReviewer },
      );
      setPendingTerminal({
        ...request,
        title: `复核：${request.title ?? wsRow.name}`,
        reuseKey: crossReviewReuseKey(wsRow.worktreePath),
        focusSession: undefined,
        agentId: crossReviewer.agentId,
        profileId: crossReviewer.profileId,
        model: crossReviewer.model,
        autoLaunchProfileId: undefined,
        ...(researchContext
          ? {
              ownerReturn: {
                projectRoot: researchContext.root,
                stepIndex: Math.max(0, researchContext.stepNo - 1),
                shortName: shortStepName(researchContext.step.name),
              },
            }
          : {}),
      });
      setPage("terminal");
      onClose();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setCrossBusy(false);
    }
  }

  // 沉淀成功提示是瞬态反馈：10s 自动消退（同工作区创建横幅口径）
  useEffect(() => {
    if (!distillMsg) return;
    const t = setTimeout(() => setDistillMsg(null), 10_000);
    return () => clearTimeout(t);
  }, [distillMsg]);

  // 工作区列表的“在评审中创建 PR / 归档”只负责定位到此处；真正执行仍要求在覆盖层内确认。
  useEffect(() => {
    if (!initialAction || !diff) return;
    const key = `${initialActionKey ?? initialAction}:${initialAction}:${diff.workspaceId}`;
    if (initialActionRef.current === key) return;
    initialActionRef.current = key;
    if (initialAction === "pr") setPrOpen(true);
    else if (initialAction === "archive") setArchiveOpen(true);
  }, [diff, initialAction, initialActionKey]);

  // PR 标题只按工作区初始化一次，之后允许用户清空重写
  useEffect(() => {
    if (!diff || prTitleInitRef.current === diff.workspaceId) return;
    prTitleInitRef.current = diff.workspaceId;
    setPrTitle(diff.workspaceName);
  }, [diff]);

  // 「解决冲突」本身就是明确操作：工作区干净时直接准备最新基准两侧，
  // 不先展示容易被误认为当前 main 的普通 merge-base diff。
  // 自动准备只绑定「解决冲突」入口；普通「审阅」入口不得仅因打开就把 worktree 置入 MERGING。
  useEffect(() => {
    if (
      initialAction !== "resolve-conflict" ||
      !diff ||
      health?.conflict !== true ||
      !status ||
      !unmerged ||
      unmerged.merging ||
      status.files.length > 0 ||
      busy ||
      conflictBusy
    ) {
      return;
    }
    if (autoConflictRef.current === diff.workspaceId) return;
    autoConflictRef.current = diff.workspaceId;
    void startConflictResolution(false);
  }, [busy, conflictBusy, diff, health?.conflict, initialAction, status, unmerged]);

  usePolling(() => (busy || conflictBusy ? undefined : refresh(true)), 8000);

  useEffect(() => {
    if (!diff || !unmerged?.merging || unmerged.staleBase) return;
    const paths = conflictFiles.length > 0 ? conflictFiles : unmerged.files;
    const missing = paths.filter(
      (path) => !conflictContents[path] && !conflictContentErrors[path],
    );
    if (missing.length === 0) return;
    let cancelled = false;
    Promise.all(
      missing.map(async (path) => {
        try {
          const content = await invoke<ConflictContentDto>(
            "workspace_conflict_content",
            {
              id: diff.workspaceId,
              path,
            },
          );
          return { path, content, error: null };
        } catch (reason) {
          return { path, content: null, error: String(reason) };
        }
      }),
    ).then((results) => {
      if (cancelled) return;
      const entries = results
        .filter(
          (item): item is typeof item & { content: ConflictContentDto } =>
            !!item.content,
        )
        .map((item) => [item.path, item.content] as const);
      const errors = results
        .filter((item) => item.error)
        .map((item) => [item.path, item.error!] as const);
      if (entries.length > 0) {
        setConflictContents((current) => ({
          ...current,
          ...Object.fromEntries(entries),
        }));
      }
      if (errors.length > 0) {
        setConflictContentErrors((current) => ({
          ...current,
          ...Object.fromEntries(errors),
        }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [conflictContentErrors, conflictContents, conflictFiles, diff, unmerged]);

  // 主仓脏在外部被处理后（含本面板提交成功），收起内联快速提交面板
  useEffect(() => {
    if (mainCommitOpen && health && !health.mainDirty) setMainCommitOpen(false);
  }, [health, mainCommitOpen]);

  const blockers = blockerList(health);
  const conflictMode = unmerged?.merging === true;
  const staleBase = unmerged?.staleBase === true;
  const unresolvedFiles = unmerged?.files ?? [];
  const unresolvedSet = useMemo(
    () => new Set(unresolvedFiles),
    [unresolvedFiles],
  );
  const allConflictContentsLoaded =
    conflictFiles.length > 0 &&
    conflictFiles.every((path) => !!conflictContents[path]);
  // 与「保存进项目」实际提交的同口径：退回意见 review-notes.md 不进提交，只剩它时不算有未提交改动
  // （2026-11-11 HER：保存成功后按钮仍是「提交并保存进项目」，再点报「健康检查未通过」）
  const hasUncommitted = commitWorthyFiles(status?.files ?? []).length > 0;
  const hasCommitted = (health?.ahead ?? 0) > 0;
  const hasTaskChanges = (diff?.files.length ?? 0) > 0;
  const hardBlocked = blockers.length > 0;
  // 约定：merged_at && ahead == 0 时按钮显示禁用的「已保存进项目」，
  // 新提交令 ahead > 0 后恢复「保存进项目」；健康度与工作区记录未取齐前显示「检查中…」，不先闪「无待保存提交」
  const checkingSaveState =
    !readOnlyRunReview &&
    !hasUncommitted &&
    (loadedDiffPath !== worktreePath || loadedHealthPath !== worktreePath || wsLoadedPath !== worktreePath);
  const primaryLabel = reviewSavePrimaryLabel({
    hasUncommitted,
    hasCommitted,
    mergedAt,
    checking: checkingSaveState,
  });
  const canPrimary =
    !busy &&
    !hardBlocked && !deliveryError && !!deliveryReview &&
    // 提交信息可留空（v3.97）：finish 里留空走本地默认信息，按钮不再因空信息变灰
    (hasUncommitted || hasCommitted);
  const normalizedQuery = fileQuery.trim().toLocaleLowerCase();
  const reviewProfile = resolveStepReviewProfile(
    activeContext?.step ?? null,
    (diff?.files ?? []).map((file) => file.path),
  );
  const filteredFiles = useMemo(
    () =>
      (diff?.files ?? []).filter((file) => {
        if (reviewProfile.kind === "screening" && !isScreeningReviewFile(file.path)) return false;
        return (
          !normalizedQuery ||
          file.path.toLocaleLowerCase().includes(normalizedQuery)
        );
      }),
    [diff?.files, normalizedQuery, reviewProfile.kind],
  );
  const orderedFiles = useMemo(() => {
    if (!reviewProfile.groupFiles) return filteredFiles;
    const order =
      reviewProfile.kind === "screening"
        ? sortReviewPaths(filteredFiles.map((file) => file.path))
        : sortDeliveryPaths(filteredFiles.map((file) => file.path));
    const map = new Map(filteredFiles.map((file) => [file.path, file]));
    return order.map((path) => map.get(path)).filter((file): file is GitFileDto => !!file);
  }, [filteredFiles, reviewProfile.groupFiles, reviewProfile.kind]);
  const reviewFileGroups = useMemo(() => {
    if (!reviewProfile.groupFiles) return [];
    return reviewProfile.kind === "screening"
      ? groupReviewFiles(orderedFiles)
      : groupDeliveryFiles(orderedFiles);
  }, [orderedFiles, reviewProfile.groupFiles, reviewProfile.kind]);
  const tree = useMemo(() => buildChangeTree(filteredFiles), [filteredFiles]);
  const filteredConflictFiles = useMemo(
    () =>
      conflictFiles.filter(
        (path) =>
          !normalizedQuery ||
          path.toLocaleLowerCase().includes(normalizedQuery),
      ),
    [conflictFiles, normalizedQuery],
  );
  const displayedPaths = conflictMode
    ? filteredConflictFiles
    : orderedFiles.map((file) => file.path);
  const stackedFiles = useMemo(() => {
    if (conflictMode) return orderedFiles;
    if (reviewProfile.groupFiles) {
      const current = activePath
        ? orderedFiles.find((entry) => entry.path === activePath)
        : orderedFiles[0];
      return current ? [current] : [];
    }
    if (!reviewProfile.hideListDiffs) return orderedFiles;
    if (!activePath) return [];
    const file = orderedFiles.find((entry) => entry.path === activePath);
    return file ? [file] : [];
  }, [activePath, conflictMode, orderedFiles, reviewProfile.groupFiles, reviewProfile.hideListDiffs]);
  const [diffCacheTick, setDiffCacheTick] = useState(0);
  useEffect(() => {
    if (!diff || conflictMode) return;
    const prefix = `${worktreePath}\t`;
    const suffix = `\t${revision}`;
    for (const key of [...fileDiffCache.keys()]) {
      if (key.startsWith(prefix) && !key.endsWith(suffix)) fileDiffCache.delete(key);
    }
    let cancelled = false;
    const queue = diff.files.filter((file) => !isImagePath(file.path));
    let index = 0;
    const worker = async () => {
      while (index < queue.length && !cancelled) {
        const file = queue[index++];
        const key = fileDiffCacheKey(worktreePath, file.path, revision);
        if (fileDiffCache.has(key)) continue;
        try {
          const text = await invoke<string>("workspace_file_diff", {
            worktreePath,
            path: file.path,
          });
          if (cancelled) return;
          fileDiffCache.set(key, { text, rows: parseDiff(text) });
          setDiffCacheTick((tick) => tick + 1);
        } catch {
          /* 点开时再拉 */
        }
      }
    };
    void Promise.all([worker(), worker(), worker()]);
    return () => {
      cancelled = true;
    };
  }, [conflictMode, diff, revision, worktreePath]);
  const screeningReview = reviewProfile.kind === "screening";
  const paneTabs = reviewPaneTabs(
    reviewProfile.kind,
    (diff?.files ?? []).map((file) => file.path),
  );
  const contentReview = Boolean(paneTabs) && !conflictMode && !health?.conflict;
  const contentReady = !opening && contentReview && diff != null;
  // 保存进项目了：这一轮的意见草稿不再需要
  useEffect(() => {
    if (mergeDone) storeNotes(worktreePath, "");
  }, [mergeDone, worktreePath]);
  useEffect(() => {
    if (!contentReady || mergeDone) return;
    try {
      if (localStorage.getItem(REVIEW_COACH_KEY)) return;
    } catch {
      return;
    }
    setCoachStep((step) => step ?? 0);
  }, [contentReady, mergeDone]);
  const finishCoach = () => {
    setCoachStep(null);
    try {
      localStorage.setItem(REVIEW_COACH_KEY, "1");
    } catch {
      /* 存不了下次再出一遍 */
    }
  };
  // 没有内容页签（普通评审）或正处在冲突里（contentReview 为假）时，Git 对照 / 冲突区就是主区，必须显示；
  // 有内容页签的只在内容就绪后切到「文件」才显示（打开中不闪）。2026-11-10 HER：精读评审撞上冲突，主区一片空白
  const showGitFiles = !contentReview || (contentReady && reviewPane === "files");
  const deliveryPaths =
    reviewPane === "process"
      ? deliveryProcessPaths(displayedPaths)
      : deliveryContentPaths(displayedPaths);
  /** 固定副本里剔掉稿件脚手架：它们随「保存进项目」一起带回，但不是给人看的产物。
   *  「非 Git 产物」那条清单按这份算，不能按 deliveryReview.files 原样算——
   *  否则会标出一个「0 项」的条，看着像坏了。 */
  const deliveryFiles = useMemo(
    () =>
      (deliveryReview?.files ?? []).filter(
        (file) => !isManuscriptScaffold(file.path),
      ),
    [deliveryReview],
  );

  useEffect(() => {
    if (displayedPaths.length === 0) return;
    if (reviewProfile.hideListDiffs) {
      if (activePath && !displayedPaths.includes(activePath)) setActivePath(null);
      return;
    }
    // 自动选的那份按「当时的评审类型」选：刚打开时还不知道是哪一步（researchContext 没回来），按 git 顺序先选了
    // manuscript/sections.json；步骤认出来、换成稿件排序后它还在列表里，就一直停在它上面（2026-11-11 HER 大纲评审，
    // 点别的再进来还是它）。类型变了、人又没亲手点过，就按新类型重选
    if (
      activePath &&
      displayedPaths.includes(activePath) &&
      (userPickedRef.current || autoPickKindRef.current === reviewProfile.kind)
    ) {
      return;
    }
    const preferred =
      reviewProfile.kind === "files"
        ? preferredDeliveryPath(displayedPaths)
        : displayedPaths[0];
    autoPickKindRef.current = reviewProfile.kind;
    setActivePath(preferred ?? displayedPaths[0]);
  }, [activePath, displayedPaths, reviewProfile.hideListDiffs, reviewProfile.kind]);

  const registerSection = useCallback(
    (path: string, element: HTMLElement | null) => {
      if (element) sectionRefs.current.set(path, element);
      else sectionRefs.current.delete(path);
    },
    [],
  );

  function selectFile(path: string) {
    userPickedRef.current = true;
    setActivePath(path);
    suppressTrackRef.current = true;
    if (suppressTrackTimerRef.current !== null)
      window.clearTimeout(suppressTrackTimerRef.current);
    suppressTrackTimerRef.current = window.setTimeout(() => {
      suppressTrackRef.current = false;
      suppressTrackTimerRef.current = null;
    }, 600);
    if (!reviewProfile.groupFiles) {
      sectionRefs.current
        .get(path)
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  const trackActiveFile = useCallback(() => {
    if (suppressTrackRef.current) return;
    if (scrollFrameRef.current !== null) return;
    scrollFrameRef.current = window.requestAnimationFrame(() => {
      scrollFrameRef.current = null;
      const host = reviewMainRef.current;
      if (!host) return;
      const threshold = host.getBoundingClientRect().top + 56;
      let next: string | null = null;
      for (const [path, element] of sectionRefs.current) {
        const top = element.getBoundingClientRect().top;
        if (top <= threshold) next = path;
        else if (!next) {
          next = path;
          break;
        }
      }
      if (next) setActivePath((current) => (current === next ? current : next));
    });
  }, []);

  useEffect(
    () => () => {
      if (scrollFrameRef.current !== null)
        window.cancelAnimationFrame(scrollFrameRef.current);
      if (suppressTrackTimerRef.current !== null)
        window.clearTimeout(suppressTrackTimerRef.current);
    },
    [],
  );

  function retryConflictContent(path: string) {
    setConflictContentErrors((current) => {
      const next = { ...current };
      delete next[path];
      return next;
    });
    setConflictContents((current) => {
      const next = { ...current };
      delete next[path];
      return next;
    });
  }

  // 打开评审时体检一次（只报不拦）：替人处理掉的写进结果行，评审页自己没有入口的状态在顶上列出、带一键处理
  const [doctorFindings, setDoctorFindings] = useState<DoctorFinding[]>([]);
  const doctorRanRef = useRef<string | null>(null);
  useEffect(() => {
    if (!diff || diff.reviewOnly || doctorRanRef.current === diff.workspaceId) return;
    doctorRanRef.current = diff.workspaceId;
    void invoke<DoctorReport>("workspace_doctor", { id: diff.workspaceId, intent: "review" })
      .then((report) => {
        setDoctorFindings(report.findings.filter((f) => !REVIEW_HANDLED_CODES.has(f.code)));
        if (report.fixed.length > 0) {
          setResult(`已替你处理：${report.fixed.join("；")}`);
          void refresh(true);
        }
      })
      .catch(() => {
        /* 体检读不到不挡评审，下面的健康度照旧报 */
      });
  }, [diff, refresh]);
  async function runDoctorFix(f: DoctorFinding) {
    if (!diff || !f.fix || f.fix.kind !== "click") return;
    if (f.fix.confirm && !(await confirmDialog(f.fix.confirm, { confirmText: f.fix.label }))) return;
    setMainRepairBusy(true);
    setError(null);
    try {
      setResult(await invoke<string>("workspace_doctor_fix", { id: diff.workspaceId, code: f.code }));
      const next = await invoke<DoctorReport>("workspace_doctor", { id: diff.workspaceId, intent: "review" });
      setDoctorFindings(next.findings.filter((x) => !REVIEW_HANDLED_CODES.has(x.code)));
    } catch (reason) {
      setError(String(reason));
    } finally {
      setMainRepairBusy(false);
      void refresh();
    }
  }

  // 主文件夹的 git 卡住时的一键处理（后端动手前按当下状态复查）：锁文件、没做完的 git 操作、不在主分支上
  const [mainRepairBusy, setMainRepairBusy] = useState(false);
  async function repairMain(action: "clear_lock" | "abort_unfinished" | "switch_base") {
    if (!diff) return;
    const ask =
      action === "abort_unfinished"
        ? "放弃主文件夹里那次没做完的 git 操作，回到它开始之前？\n\n那次操作里已经做的选择会丢掉；平常的文件改动不受影响。"
        : action === "switch_base"
          ? `把主文件夹切回 ${diff.baseBranch}？\n\n现在所在分支上的提交仍保留在那个分支上。`
          : null;
    if (ask && !(await confirmDialog(ask, { danger: action === "abort_unfinished" }))) return;
    setMainRepairBusy(true);
    setError(null);
    setResult(null);
    try {
      setResult(await invoke<string>("workspace_repair_main", { id: diff.workspaceId, action }));
    } catch (reason) {
      setError(String(reason));
    } finally {
      setMainRepairBusy(false);
      void refresh();
    }
  }

  async function startConflictResolution(restart = false) {
    if (!diff) return;
    if (
      restart &&
      !(await confirmDialog(
        `按最新的 ${diff.baseBranch} 重新生成冲突？\n\n你已经选好但还没提交的会丢掉。`,
        { danger: true },
      ))
    ) {
      return;
    }
    setConflictBusy(true);
    setFinishMenu(null);
    setError(null);
    setResult(null);
    // 新一轮同步（restart，或从非 MERGING 状态首次进入）一律清掉上一轮
    // 选边与两侧内容，避免把上一轮的选边徽标带进新冲突
    if (restart || !unmerged?.merging) {
      setConflictFiles([]);
      setConflictContents({});
      setConflictContentErrors({});
      setConflictChoices({});
      setConflictAdvice({});
    }
    try {
      const output = await invoke<string>("workspace_sync_base", {
        id: diff.workspaceId,
        restart,
      });
      setResult(output);
    } catch (reason) {
      const state = await invoke<UnmergedDto>("workspace_unmerged_files", {
        id: diff.workspaceId,
      }).catch(() => null);
      if (!state?.merging) {
        setError(String(reason));
        return;
      }
      setUnmerged(state);
      setConflictFiles(state.files);
      setResult(
        `冲突已放在隔离工作区中，请逐个比较 ${diff.branch} 与 ${diff.baseBranch} 后选定版本`,
      );
    } finally {
      await refresh(true);
      setConflictBusy(false);
    }
  }

  async function chooseConflict(path: string, choice: ConflictChoice) {
    if (!diff) return;
    setConflictBusy(true);
    setError(null);
    try {
      const state = await invoke<UnmergedDto>("workspace_resolve_file", {
        id: diff.workspaceId,
        path,
        side: choice,
      });
      setUnmerged(state);
      setConflictChoices((current) => ({ ...current, [path]: choice }));
      await refresh(true);
    } catch (reason) {
      setError(String(reason));
      await refresh(true);
    } finally {
      setConflictBusy(false);
    }
  }

  async function chooseAll(choice: ConflictChoice) {
    if (!diff || unresolvedFiles.length === 0) return;
    if (
      choice === "theirs" &&
      !(await confirmDialog(
        `将全部冲突文件改为 ${diff.baseBranch} 版本，任务分支对应改动会被放弃。继续？`,
        { danger: true },
      ))
    )
      return;
    setConflictBusy(true);
    setError(null);
    try {
      let state = unmerged;
      for (const path of unresolvedFiles) {
        state = await invoke<UnmergedDto>("workspace_resolve_file", {
          id: diff.workspaceId,
          path,
          side: choice,
        });
        // 逐条更新选边，中途失败时已解决的文件仍保留徽标
        setConflictChoices((current) => ({ ...current, [path]: choice }));
      }
      setUnmerged(state);
      await refresh(true);
    } catch (reason) {
      setError(String(reason));
      await refresh(true);
    } finally {
      setConflictBusy(false);
    }
  }

  async function requestConflictAdvice() {
    if (!diff) return;
    setAdviceBusy(true);
    setError(null);
    try {
      const list = await invoke<ConflictAdviceDto[]>("ai_conflict_advice", {
        id: diff.workspaceId,
      });
      setConflictAdvice(
        Object.fromEntries(list.map((item) => [item.path, item])),
      );
    } catch (reason) {
      setError(`${reason}（AI 只给建议，不会自动选择版本）`);
    } finally {
      setAdviceBusy(false);
    }
  }

  async function applyConflictAdvice() {
    if (!diff) return;
    const choices = unresolvedFiles
      .map((path) => [path, effectiveAdvice[path]?.choice] as const)
      .filter(
        (entry): entry is readonly [string, ConflictChoice] =>
          entry[1] === "ours" || entry[1] === "theirs",
      );
    if (choices.length === 0) return;
    setConflictBusy(true);
    setError(null);
    try {
      let state = unmerged;
      for (const [path, choice] of choices) {
        state = await invoke<UnmergedDto>("workspace_resolve_file", {
          id: diff.workspaceId,
          path,
          side: choice,
        });
        // 逐条更新选边，中途失败时已解决的文件仍保留徽标
        setConflictChoices((current) => ({ ...current, [path]: choice }));
      }
      setUnmerged(state);
      await refresh(true);
    } catch (reason) {
      setError(String(reason));
      await refresh(true);
    } finally {
      setConflictBusy(false);
    }
  }

  /** 健康复查 + 保存进项目（merge_workspace）+ 成功态收尾；失败抛错由调用方渲染。
   *  finish 与冲突解决共用这一个重发体。
   *  healthFail 把健康未过的原因包装成各入口自己的话术；committedHash 供 finish 在
   *  复查通过后冻结新评审基线（与旧内联顺序一致）。 */
  async function mergeIntoProject(
    archive: boolean,
    opts: {
      healthFail: (reasons: string) => string;
      committedHash?: string | null;
    },
  ): Promise<WorkspaceMergeResultDto> {
    if (!diff) throw new Error("工作区数据未加载");
    const latest = await invoke<WorkspaceHealthDto>("workspace_health", {
      id: diff.workspaceId,
    });
    if (!latest.readyToMerge) {
      const reasons = blockerText(latest);
      if (latest.uncommitted) reasons.unshift("任务里还有没保存的改动");
      throw new Error(opts.healthFail(reasons.join("；") || "健康检查未通过"));
    }
    if (opts.committedHash) {
      reviewedShaRef.current = reviewedShaAfterCommit(
        opts.committedHash,
        latest.worktreeHead,
      );
    }
    const merged = await invoke<WorkspaceMergeResultDto>("merge_workspace", {
      id: diff.workspaceId,
      archive,
      expectDeliveryToken: deliveryReviewRef.current?.token ?? null,
      ...gitAdmissionPayload({
        retry: false,
        reviewedSha:
          reviewedShaRef.current ??
          latest.worktreeHead ??
          health?.worktreeHead ??
          null,
      }),
    });
    setDeliveryFollowup(deliveryFollowupText(merged.salvage));
    if (merged.failedPhase) throw new Error(merged.message);
    if (merged.merged && merged.ledgerWritten === false) {
      setLedgerPending(true);
      setMergeDone(true);
      setMergeVersionId(merged.versionId ?? null);
      setError(null);
      setResult(null);
      return merged;
    }
    setLedgerPending(false);
    setMergeVersionId(merged.versionId ?? null);
    setResult(merged.message);
    setMergedAt(new Date().toISOString());
    setMergeDone(true);
    setConflictFiles([]);
    setConflictContents({});
    setConflictContentErrors({});
    setConflictChoices({});
    setConflictAdvice({});
    return merged;
  }

  async function finishConflict(mergeAfter: boolean) {
    if (!diff) return;
    if (mergeAfter && !deliveryReviewRef.current) { setError(REVIEW_SAVE.needDelivery); return; }
    if (unresolvedFiles.length > 0) {
      setError(`还有 ${unresolvedFiles.length} 个冲突文件未选择版本`);
      return;
    }
    if (
      mergeAfter &&
      !(await confirmDialog(
        `将提交冲突解决结果并保存进项目，工作区保留且不推送。继续？`,
      ))
    )
      return;
    setConflictBusy(true);
    setError(null);
    setResult(null);
    setMergeDone(false);
    let resolvedCommitted = false;
    try {
      // 并入前 HEAD 必须是已审版本；新提交只多了人选边的结果，拿它的 HEAD 当已审版本保存
      // （原先不传，保存时报「你看过之后工作区又有新提交」，2026-11-10 HER）
      const head = await invoke<string>("workspace_finish_merge", {
        id: diff.workspaceId,
        expectHead: reviewedShaRef.current ?? null,
      });
      resolvedCommitted = true;
      if (!mergeAfter) {
        setResult("冲突解决结果已提交，可稍后继续审阅并保存进项目");
        await refresh();
        return;
      }
      await mergeIntoProject(false, {
        healthFail: (reasons) => reasons,
        committedHash: head,
      });
      await refresh(false, true);
    } catch (reason) {
      const raw = String(reason);
      const prefix = resolvedCommitted
        ? "解决结果已提交，但尚未保存进项目："
        : "";
      setError(`${prefix}${raw}`);
      await refresh(true);
    } finally {
      setConflictBusy(false);
    }
  }

  async function generateMessage() {
    setAiBusy(true);
    setError(null);
    try {
      setMessage(
        (
          await invoke<string>("ai_commit_message", { cwd: worktreePath })
        ).trim(),
      );
    } catch (reason) {
      setError(`${reason}（检查设置页「AI 专用配置」是否可用）`);
    } finally {
      setAiBusy(false);
    }
  }

  async function draftPr() {
    if (!diff) return;
    if (
      prBody.trim() &&
      !(await confirmDialog("将用 AI 起草覆盖当前 PR 描述，继续？", {
        danger: true,
      }))
    )
      return;
    setPrDrafting(true);
    setError(null);
    try {
      setPrBody(await invoke<string>("ai_draft_pr", { id: diff.workspaceId }));
    } catch (reason) {
      setError(`${reason}（检查设置页“AI 专用配置”是否可用）`);
    } finally {
      setPrDrafting(false);
    }
  }

  async function submitPr() {
    if (!diff || !prTitle.trim()) return;
    setPrBusy(true);
    setError(null);
    try {
      const created = await invoke<WorkspacePrResultDto>("create_pr", {
        id: diff.workspaceId,
        title: prTitle.trim(),
        body: prBody.trim() || null,
        skipPush: prPushed,
      });
      setPrPushed(created.pushed);
      if (created.prCreated && created.prUrl) {
        setPrUrl(created.prUrl);
        setResult("PR 已创建");
      } else {
        setError(created.message);
      }
    } catch (reason) {
      setError(String(reason));
    } finally {
      setPrBusy(false);
    }
  }

  function closePrDialog() {
    setPrOpen(false);
    setPrBody("");
    setPrPushed(false);
    setPrUrl(null);
    setPrCopied(false);
  }

  async function finish(mode: FinishMode) {
    if (readOnlyRunReview) {
      setError(REVIEW_SAVE.readonlyRun);
      return;
    }
    if (!diff || !status || !health) return;
    // 先体检：工作副本坏了、项目挪了、在 Mesa 外合并过……这里处理掉或点出口，不撞 git 原始报错
    const gateIntent = mode === "archive" ? "archive" : mode === "merge" || mode === "merge-archive" ? "save" : null;
    if (gateIntent && !(await doctorGate(diff.workspaceId, gateIntent, researchContext?.step.name ?? diff.branch))) return;
    // 点按钮这一刻重读工作区状态：打开评审后在清单里移出 / 恢复写的改动不在旧快照里，按旧快照会漏提交，
    // 提交完照样报「任务里还有没保存的改动」（2026-11-10 HER 实测）
    let current = status;
    try {
      current = await invoke<GitStatusDto>("git_status", { cwd: worktreePath });
      setStatus(current);
    } catch {
      /* 读不到就按已有快照 */
    }
    const commitFiles = commitWorthyFiles(current.files);
    const shouldCommit = commitFiles.length > 0;
    const shouldMerge = mode === "merge" || mode === "merge-archive";
    if (shouldMerge && !deliveryReviewRef.current) { setError(REVIEW_SAVE.needDelivery); return; }
    const shouldArchive = mode === "archive";
    const archive = mode === "merge-archive";
    // 带着没答的人工请求归档：问题文件不进 git、归档后收件箱不再列，恢复工作区也找不回来（2026-11-05 排查）。先问一句
    if (shouldArchive || archive) {
      const asking = useAppStore.getState().helpPending[diff.worktreePath] ?? 0;
      if (
        asking > 0 &&
        !(await confirmDialog(
          `这一步还有 ${asking} 个 AI 留的问题没回答。归档后这些问题会从「待处理」里消失，恢复工作区也找不回来。仍然归档？`,
          { confirmText: "仍然归档", danger: true },
        ))
      ) {
        return;
      }
    }
    // 提交信息可留空（v3.97，面向不懂编程的用户）：留空走本地规则默认信息
    // （chore: 更新 N 个文件），与主仓快速提交面板同口径；想写更好的点输入框旁 ◈ 让 AI 起草
    const commitMessage =
      message.trim() || defaultCommitMessage(commitFiles);
    if (
      shouldMerge &&
      !(await confirmDialog(
        REVIEW_SAVE.confirmSave(shouldCommit, archive),
      ))
    ) {
      return;
    }
    if (
      shouldArchive &&
      !archiveOpen &&
      !(await confirmDialog(
        `${shouldCommit ? "提交当前改动并归档" : "归档"}这个工作区？\n\n分支保留，之后可以恢复。`,
      ))
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    setResult(null);
    setMergeDone(false);
    let committed = false;
    let committedHash: string | null = null;
    try {
      if (shouldCommit) {
        const commitResult = await invoke<GitCommitResultDto>("git_commit", {
          cwd: worktreePath,
          message: commitMessage,
          push: false,
        });
        if (!commitResult.committed) throw new Error(commitResult.message);
        committed = true;
        committedHash = commitResult.hash;
        setMessage("");
      }
      if (shouldMerge) {
        const mergeResult = await mergeIntoProject(archive, {
          healthFail: (reasons) => REVIEW_SAVE.cannotSaveYet(reasons),
          committedHash: committed ? committedHash : null,
        });
        if (mergeResult.archived) {
          onClose();
          return;
        }
      } else if (shouldArchive) {
        await invoke("archive_workspace", { id: diff.workspaceId });
        setResult("工作区已归档，分支仍可恢复");
        onClose();
        return;
      } else {
        setResult("改动已提交，可继续审阅或稍后保存进项目");
      }
      await refresh(false, shouldMerge);
    } catch (reason) {
      const raw = String(reason);
      const prefix =
        committed && !raw.includes("提交已完成") ? "提交已完成；" : "";
      setError(`${prefix}${raw}`);
      await refresh(true);
    } finally {
      setBusy(false);
    }
  }

  // 「请 AI 看看 ▾」的三样（2026-11-11 收进一个菜单；条件与原来三个按钮一致）
  const askAiItems: ReviewAskAiItem[] = [];
  if (activeContext && !mergeDone) {
    const ctx = activeContext;
    // 评审前让项目助手只读过一遍（2026-11-08）：列出值得看的地方，不判通过、不打分；人点了才问、才花钱
    askAiItems.push({
      key: "assistant",
      label: "让项目助手先看一遍",
      desc: "只读这一步交的东西，列出值得你细看的地方：缺出处、数字对不上、改动大的段落。",
      onClick: () =>
        useAppStore.getState().openAssistant(
          ctx.workspace.repoPath,
          reviewPrereadQuestion(ctx.stepNo),
          reviewPrereadFocus(ctx.stepNo, ctx.step.name, {
            worktree: ctx.workspace.worktreePath,
            artifacts: ctx.step.expectedArtifacts,
          }),
        ),
    });
    const claims = contentReview && stepHasClaims(ctx.step.expectedArtifacts);
    // 研讨：写正文的步骤，加上大纲这种要人拿主意的一步（2026-11-11：复核不挂大纲后研讨被一起挡掉了，菜单只剩一项）；
    // 复核只给写正文的步骤——它逐条核对正文引用，大纲没有正文可核
    const consultable = claims || (contentReview && outlineRoots !== null);
    if (consultable) {
      if (claims && crossReviewer) {
        askAiItems.push({
          key: "cross",
          label: `请 ${crossReviewerLabel} 复核引用`,
          // 说明第一句写清这次用哪条连接、哪个模型（原来写在按钮悬停里）
          desc: `${reviewerOptionLabel(crossReviewer, crossReviewerLabel)}。对照原文摘录逐条核对，结论进核验清单，都标「待你判断」；只写核验清单，不改稿件。`,
          warn: crossReviewer.sameFamily,
          disabled: crossBusy || !wsRow,
          onClick: () => void startCrossReview(),
          // 换复核方：默认挑模型族不同的一家；同模型族、维护级的标在选项里，不禁止（两层小菜单，同聊天层换 Agent）
          trailing: (
            <AgentModelPicker
              options={reviewerChoices.map((o) => ({
                ...o,
                key: reviewerOptionKey(o),
                warn: o.sameFamily ? "与写稿同一模型族" : undefined,
              }))}
              selectedKey={reviewerOptionKey(crossReviewer)}
              onPick={(o) => setReviewerKey(o.key)}
              title="换复核方"
              hint="默认挑与写稿不同模型族的一家。"
              agentNote={(id) =>
                (TIER1_AGENTS as readonly string[]).includes(id)
                  ? null
                  : { short: "维护级", long: "维护级：复核指令未在这家验证过", warn: true }
              }
              ariaLabel="换复核方"
              triggerTitle="换一个复核的 Agent、连接或模型"
              triggerClassName="rounded-sm px-1 text-micro text-l4 hover:bg-hover hover:text-l1"
            >
              换一家
            </AgentModelPicker>
          ),
        });
      }
      // 请几家研讨（2026-11-11）：与复核分工——复核是一家逐条核对引用；研讨是几家不同模型只读各给判断再互相补充，结论由你记
      askAiItems.push({
        key: "consult",
        label: "请几家研讨",
        desc: "几家不同模型的 AI 各自给判断，再互相补充或反驳；记下什么由你定。",
        onClick: () => {
          const readRoot = ctx.workspace.worktreePath;
          // 只预填已经产出的文件（同步骤卡「请几家研讨」口径）；原地打开，看完回来接着评审
          void invoke<string[]>("consult_existing_files", { root: readRoot, paths: ctx.step.expectedArtifacts })
            .catch(() => [] as string[])
            .then((existing) => {
              useAppStore.getState().openConsult({
                projectRoot: ctx.root,
                question: claims
                  ? `第 ${ctx.stepNo} 步「${ctx.step.name}」交的东西里，哪些论断站不住或说过头了？哪些地方最需要我亲自看？`
                  : `第 ${ctx.stepNo} 步「${ctx.step.name}」这一版的框架和取舍里，哪些章节安排站不住？哪几节的证据最薄、最需要我亲自看？`,
                materials: existing.slice(0, CONSULT_MAX_MATERIALS).map((path) => ({ path, range: "" })),
                readRoot,
                readLabel: `第 ${ctx.stepNo} 步 · ${ctx.step.name}的工作副本`,
                // 记下是哪一步：研讨结论可「加进退回意见」回到这里
                step: ctx.step.name,
              });
            });
        },
      });
    }
  }
  const canReturn = contentReview && !mergeDone && !conflictMode;
  // 核验清单（2026-11-11 用户：展开后压在稿件上面，稿件只剩一小块没法对照）：内容页签时放左侧一栏，点位置跳到右边稿件那一节
  const checkListNode = checks ? (
        <CheckList
          bare={contentReady}
          onLocate={contentReady ? locateCheck : undefined}
          checks={checks}
          onAddNote={contentReview && !mergeDone ? addCheckNote : undefined}
          onAddAll={
            contentReview && !mergeDone
              ? (items) => {
                  setReviewNotes((notes) => {
                    const block = checkBatchNote(items.filter((item) => !checkNoted(notes, item)));
                    // 开头那句「请逐条判断」已经在了就不再写一遍
                    return appendReviewLine(
                      notes,
                      notes.includes(CHECK_BATCH_LEAD) ? block.split("\n").slice(1).join("\n") : block,
                    );
                  });
                  setNotesOpen(true);
                }
              : undefined
          }
          isNoted={(item) => checkNoted(reviewNotes, item)}
          onConsult={
            activeContext && !mergeDone
              ? (item) => {
                  // 待你判断的一条带进研讨（研讨二期）：成员读这一步的工作副本，只预填已存在的文件
                  const ctx = activeContext;
                  const readRoot = ctx.workspace.worktreePath;
                  const seed = checkConsultSeed(item);
                  void invoke<string[]>("consult_existing_files", { root: readRoot, paths: seed.materials.map((m) => m.path) })
                    .catch(() => [] as string[])
                    .then((existing) => {
                      useAppStore.getState().openConsult({
                        projectRoot: ctx.root,
                        question: seed.question,
                        materials: seed.materials.filter((m) => existing.includes(m.path)),
                        readRoot,
                        readLabel: `第 ${ctx.stepNo} 步 · ${ctx.step.name}的工作副本`,
                        step: ctx.step.name,
                      });
                    });
                }
              : undefined
          }
        >
          {outlineCheck && outlineCheck.rows.length > 0 && (
            <OutlineCoverageCompare rows={outlineCheck.rows} onJump={jumpToOutlineSection} compact={contentReady} />
          )}
        </CheckList>
  ) : null;
  /** 核验清单点位置：优先跳到稿件对应章节；过程文件、Git 改动文件或冻结的非 Git 产物直接切到对应页签或打开预览 */
  function locateCheck(item: { target?: { file: string; line?: number } }) {
    const file = item.target?.file?.replace(/\\/g, "/");
    if (!file) return;
    if (!deliveryContentPaths(displayedPaths).includes(file)) {
      if (paneTabs?.some((tab) => tab.id === "process") && deliveryProcessPaths(displayedPaths).includes(file)) {
        setReviewPane("process");
        userPickedRef.current = true;
        setActivePath(file);
        return;
      }
      if (displayedPaths.includes(file)) {
        if (paneTabs?.some((tab) => tab.id === "files")) setReviewPane("files");
        userPickedRef.current = true;
        setActivePath(file);
        return;
      }
      const frozen = deliveryFiles.find(
        (entry) => entry.path.replace(/\\/g, "/") === file && (entry.disposition === "copy" || entry.disposition === "skipped"),
      );
      if (frozen) {
        setDeliveryPreview(frozen.path);
        return;
      }
      toast(`${file} 本轮未改动，可在项目右侧「文件」栏查看`, "info");
      return;
    }
    setReviewPane("content");
    userPickedRef.current = true;
    setActivePath(file);
    const line = item.target?.line;
    if (!line) return;
    void invoke<{ text: string }>("read_file_preview", { path: absUnderRoot(worktreePath, file), root: worktreePath })
      .then((preview) => {
        const anchor = sectionAnchorForLine(preview.text, line);
        if (!anchor) return;
        let tries = 0;
        const attempt = () => {
          if (revealSectionText(document.querySelector("[data-review-doc]"), anchor) || ++tries > 20) return;
          window.setTimeout(attempt, 100);
        };
        window.setTimeout(attempt, 50);
      })
      .catch(() => {});
  }
  /** 覆盖检查对照里点节名：切到 outline.md、稿件页签，等预览渲染出来再跳到那一节 */
  function jumpToOutlineSection(label: string) {
    setReviewPane("content");
    userPickedRef.current = true;
    setActivePath("outline.md");
    let tries = 0;
    const attempt = () => {
      const host = document.querySelector<HTMLElement>("[data-review-doc]");
      if (jumpToSection(host, label) || ++tries > 20) return;
      window.setTimeout(attempt, 100);
    };
    window.setTimeout(attempt, 50);
  }

  /** 批注/上一轮验改清单点文件或摘录：diff=true 时直跳红绿改动视图，否则跳正文并滚到对应摘句 */
  function locateReviewItem(item: ReviewNoteItem, opts?: { diff?: boolean }) {
    const rawFile = item.file?.replace(/\\/g, "/");
    if (!rawFile) return;
    const normPaths = displayedPaths.map((p) => p.replace(/\\/g, "/"));
    const matched =
      normPaths.find((p) => p === rawFile) ??
      normPaths.find((p) => p.endsWith(`/${rawFile}`)) ??
      normPaths.find((p) => p.split("/").pop() === rawFile.split("/").pop()) ??
      rawFile;
    if (opts?.diff && normPaths.includes(matched)) {
      if (paneTabs?.some((t) => t.id === "files")) setReviewPane("files");
      userPickedRef.current = true;
      setActivePath(matched);
      return;
    }
    locateCheck({ target: { file: matched, line: item.line ?? undefined } });
    if (item.excerpt && !/^图\s+/.test(item.excerpt)) {
      const snippet = item.excerpt.split("…")[0].trim().slice(0, 60);
      if (snippet) {
        let tries = 0;
        const attempt = () => {
          if (revealSectionText(document.querySelector("[data-review-doc]"), snippet) || ++tries > 20) return;
          window.setTimeout(attempt, 100);
        };
        window.setTimeout(attempt, 80);
      }
    }
  }


  return (
    <div data-surface="canvas" className="absolute inset-0 z-30 flex min-h-0 flex-col bg-canvas">
      <header className="shrink-0 border-b border-hairline bg-strip">
        {/* 第一层（唯一导航与操作栏）：身份与紧凑统计 | 稿件/过程/文件主切签 | 请 AI 看看 / 刷新 / 退回修改 / 保存进项目 */}
        <div className="flex h-12 items-center gap-2.5 px-3">
          <button
            type="button"
            onClick={onClose}
            title="返回上一页"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-sm text-l3 hover:bg-hover hover:text-l1"
          >
            <ArrowLeft aria-hidden="true" className="h-4 w-4" />
          </button>
          <div
            className="flex min-w-0 items-center gap-2"
            title={
              diff
                ? [
                    `${diff.branch} → ${diff.baseBranch}`,
                    `${reviewProfile.kind === "screening" ? filteredFiles.length : diff.files.length} 个文件（+${diff.totalAdd} -${diff.totalDel}）`,
                    health && health.behind > 0 ? `主分支在你开工后新增 ${health.behind} 个保存点` : "",
                    reviewProfile.headerHint ?? "",
                    REVIEW_SAVE.localOnlyHint,
                  ]
                    .filter(Boolean)
                    .join("\n")
                : undefined
            }
          >
            <span className="shrink-0 text-sm font-medium text-l1">
              {conflictMode || health?.conflict ? "解决冲突" : "审阅"}
            </span>
            <span className="text-l4">/</span>
            <span className="truncate text-sm text-l2">
              {researchContext?.step && diff?.workspaceName
                ? `${shortStepName(researchContext.step.name)} · ${diff.workspaceName}`
                : (diff?.workspaceName ?? "加载中")}
            </span>
            {diff && !conflictMode && !hasUncommitted && (
              <span className="hidden shrink-0 items-center gap-1.5 text-micro text-l4 xl:inline-flex">
                <span>·</span>
                <span>
                  {reviewProfile.kind === "screening" ? filteredFiles.length : diff.files.length} 个文件
                </span>
                {!reviewProfile.headerHint && (
                  <>
                    <span className="font-mono text-add">+{diff.totalAdd}</span>
                    <span className="font-mono text-del">-{diff.totalDel}</span>
                  </>
                )}
                {health && health.behind > 0 && (
                  <span>· 主分支 +{health.behind}</span>
                )}
              </span>
            )}
          </div>

          {diff && !opening && contentReview && paneTabs && (
            <div
              role="tablist"
              aria-label="审阅视图"
              className="ml-1 inline-flex shrink-0 items-center rounded-md border border-hairline bg-inset/75 p-0.5 text-xs"
            >
              {paneTabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={reviewPane === tab.id}
                  onClick={() => setReviewPane(tab.id)}
                  className={`rounded-sm px-2.5 py-1 transition-colors ${
                    reviewPane === tab.id
                      ? "bg-seg-sel font-medium text-l1"
                      : "text-l3 hover:text-l1"
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          )}

          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {diff && !opening && askAiItems.length > 0 && (
              <span className="relative shrink-0">
                <ReviewAskAiMenu items={askAiItems} align="right" />
                {coachStep === 1 && (
                  <CoachTip
                    arrow="up"
                    arrowAt={264}
                    title="拿不准，请 AI 帮你看"
                    onClose={finishCoach}
                    className="absolute top-full right-0 z-50 mt-2 w-80"
                    actions={[
                      { label: "跳过", onClick: finishCoach },
                      { label: "下一条", onClick: () => setCoachStep(2) },
                    ]}
                  >
                    让项目助手先过一遍，或请另一家 AI 核对引用、请几家一起研讨。它们只看不改，结论由你定。
                  </CoachTip>
                )}
              </span>
            )}
            <button
              type="button"
              onClick={() => void refresh()}
              disabled={refreshing || busy || conflictBusy}
              title="刷新审阅数据"
              className="flex h-8 w-8 items-center justify-center rounded-sm text-l3 hover:bg-hover hover:text-l1 disabled:opacity-50"
            >
              <RefreshCw
                aria-hidden="true"
                className={["h-4 w-4", refreshing ? "animate-spin" : ""].join(
                  " ",
                )}
              />
            </button>

            {canReturn && (
              <span className="relative">
                <button
                  type="button"
                  aria-expanded={notesOpen}
                  onClick={() => setNotesOpen((v) => !v)}
                  title="展开批注与验改栏：查看上一轮逐条验改清单、管理本轮划字/框图/核验批注，或换一家模型精准修改"
                  className="flex h-8 items-center gap-1.5 rounded-sm border border-field px-2.5 text-xs text-l2 hover:bg-hover hover:text-l1"
                >
                  退回修改…
                  {reviewNotes.trim() && (
                    <span className="tabular-nums text-l4">{parseReviewItems(reviewNotes).length}</span>
                  )}
                  {unresolvedLastNotes > 0 && (
                    <span className="rounded-full bg-warn px-1.5 py-px text-micro tabular-nums text-warn-text">
                      待验改 {unresolvedLastNotes}
                    </span>
                  )}
                </button>
                {coachStep === 2 && (
                  <CoachTip
                    arrow="up"
                    arrowAt={268}
                    title="满意就保存，不满意就退回"
                    onClose={finishCoach}
                    className="absolute top-full right-0 z-50 mt-2 w-80"
                    actions={[{ label: "知道了", onClick: finishCoach }]}
                  >
                    在正文里划一段，或在核验清单里点「加进意见」，意见都收在右边一栏；点「退回修改」交给对应负责人接着改。满意就点「保存进项目」。
                  </CoachTip>
                )}
              </span>
            )}
            {diff && health?.conflict && !conflictMode ? (
              <button
                type="button"
                onClick={() =>
                  hasUncommitted
                    ? void finish("commit")
                    : void startConflictResolution()
                }
                // 提交信息可留空（同 finish 的口径）：留空走默认信息，不因空信息变灰
                disabled={conflictBusy || busy}
                title="两边改了同一个地方，需要你逐个文件选一边"
                className={primaryActionClass}
              >
                {busy || conflictBusy
                  ? "处理中…"
                  : hasUncommitted
                    ? "先提交改动"
                    : "开始解决冲突"}
              </button>
            ) : conflictMode ? (
              staleBase ? (
                <button
                  type="button"
                  onClick={() => void startConflictResolution(true)}
                  disabled={conflictBusy}
                  className={primaryActionClass}
                >
                  {conflictBusy
                    ? "重新同步中…"
                    : `重新同步最新 ${diff?.baseBranch ?? "主分支"}`}
                </button>
              ) : (
                <div className="flex">
                  <button
                    type="button"
                    onClick={() => void finishConflict(true)}
                    disabled={conflictBusy || unresolvedFiles.length > 0}
                    className="min-w-36 rounded-l border border-cta-bd bg-cta px-3 py-1.5 text-sm text-cta-text hover:brightness-110 disabled:opacity-50"
                  >
                    {conflictBusy ? (
                      "处理中…"
                    ) : unresolvedFiles.length > 0 ? (
                      <>还剩 {unresolvedFiles.length} 个冲突</>
                    ) : (
                      REVIEW_SAVE.finishConflict
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={(event) => {
                      const rect = event.currentTarget.getBoundingClientRect();
                      setFinishMenu({
                        x: rect.right - 190,
                        y: rect.bottom + 4,
                      });
                    }}
                    disabled={conflictBusy || unresolvedFiles.length > 0}
                    title="更多完成方式"
                    className="flex w-8 items-center justify-center rounded-r border-y border-r border-cta-bd bg-cta text-cta-text hover:brightness-110 disabled:opacity-50"
                  >
                    <ChevronDown aria-hidden="true" className="h-4 w-4" />
                  </button>
                </div>
              )
            ) : (
              <div className="flex">
                <button
                  type="button"
                  onClick={() => void finish("merge")}
                  disabled={!canPrimary}
                  title={hardBlocked ? blockerPrimaryText(blockers) : REVIEW_SAVE.localOnlyHint}
                  className="min-w-32 rounded-l border border-cta-bd bg-cta px-3 py-1.5 text-sm text-cta-text hover:brightness-110 disabled:opacity-50"
                >
                  {busy ? "处理中…" : primaryLabel}
                </button>
                <button
                  type="button"
                  onClick={(event) => {
                    const rect = event.currentTarget.getBoundingClientRect();
                    setFinishMenu({ x: rect.right - 190, y: rect.bottom + 4 });
                  }}
                  disabled={busy}
                  title="更多完成方式"
                  className="flex w-8 items-center justify-center rounded-r border-y border-r border-cta-bd bg-cta text-cta-text hover:brightness-110 disabled:opacity-50"
                >
                  <ChevronDown aria-hidden="true" className="h-4 w-4" />
                </button>
              </div>
            )}
          </div>
        </div>

        {/* P1b §7.3：本轮待办清单（单工作树只合并同类待办；评审页逐条列出来源并支持针对某项写退回意见） */}
        {roundInboxItems.length > 0 && (
          <div
            aria-label="本轮待办清单"
            title={PER_ITEM_RETURN_VERIFICATION_NOTE}
            className="flex flex-wrap items-center gap-2 border-t border-hairline bg-inset/40 px-3 py-1.5 text-micro"
          >
            <span className="shrink-0 font-medium text-l2">
              本轮合并处理 {roundInboxItems.length} 件待办：
            </span>
            <ul className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              {roundInboxItems.map((it) => (
                <li
                  key={it.id}
                  className="inline-flex max-w-[320px] items-center gap-1.5 rounded-md border border-hairline bg-canvas px-2 py-0.5 text-l2"
                >
                  <span className="shrink-0 text-l4">
                    {inboxSourceLabel(it.source)} · {inboxKindLabel(it.kind)}
                  </span>
                  <span className="truncate text-l1" title={it.summary}>
                    {it.summary}
                  </span>
                  {canReturn && (
                    <button
                      type="button"
                      onClick={() => {
                        setReviewNotes((cur) =>
                          appendReviewLine(cur, `[针对「${it.summary}」] `),
                        );
                        setNotesOpen(true);
                      }}
                      className="shrink-0 text-link hover:underline"
                    >
                      针对此项退回
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* P3 §9 / §7.7 / K12：只读审稿人意见组、转载许可提前提醒与「记住你的口径」沉淀卡 */}
        {activeContext && (
          <div className="space-y-2 border-t border-hairline px-3 py-2">
            <ReviewerGroupPanel
              projectRoot={activeContext.workspace.repoPath}
              stepName={activeContext.step.name}
              stepKey={activeContext.step.workspaceName || activeContext.step.name}
              stepKind={currentStepKind ?? "other"}
              worktreePath={activeContext.workspace.worktreePath}
              commitSha={reviewerRevisionKey(reviewedShaRef.current, activeContext.workspace.id, diff?.files ?? [])}
              changedFiles={(diff?.files ?? []).map((f) => f.path)}
              ownerRunning={ownerRunningHere}
              onPrefillRule={(text) => setPrefillRule(text)}
            />
            <RememberRuleCard
              projectRoot={activeContext.workspace.repoPath}
              stepName={activeContext.step.name}
              initialRule={prefillRule}
              onRequestSavePack={() => {
                void invoke<ProjectConfigReadDto>("read_project_config", {
                  path: activeContext.workspace.repoPath,
                })
                  .then((read) => setSavePackSteps(read.config.steps))
                  .catch(() => setSavePackSteps([activeContext.step]));
              }}
            />
            {savePackSteps && (
              <SavePackModal
                open
                title="另存为我的版本"
                onClose={() => setSavePackSteps(null)}
                steps={savePackSteps}
                initialName={`${activeContext.step.name} · 我的团`}
                intro="保存后即可在「记住你的口径」里勾选「也记进我的团」，把本步长期要求带到以后新开的课题。"
              />
            )}
          </div>
        )}

        {/* 条件工具行：仅冲突批量选边或有未提交改动需要写提交说明时展开；平时收进顶栏摘要，省去整行冗余 */}
        {diff && (conflictMode || hasUncommitted) && (
          <div className="flex min-h-9 items-center gap-3 border-t border-hairline px-3 py-1.5 text-xs">
            <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden whitespace-nowrap text-l3">
              <span
                className="flex min-w-0 shrink items-center gap-1.5"
                title={`${diff.branch} → ${diff.baseBranch}`}
              >
                <GitBranch aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate font-mono text-l2">
                  {diff.branch} <span className="text-l4">→</span> {diff.baseBranch}
                </span>
              </span>
              <span className="shrink-0 text-l4">
                {reviewProfile.kind === "screening" ? filteredFiles.length : diff.files.length} 个文件
              </span>
              <span className="shrink-0 font-mono text-add">+{diff.totalAdd}</span>
              <span className="shrink-0 font-mono text-del">-{diff.totalDel}</span>
              {health && health.behind > 0 && (
                <span
                  className="shrink-0 text-l4"
                  title={`相对主分支：这次多出 ${health.ahead} 个保存点，主分支在你开工后新增 ${health.behind} 个`}
                >
                  主分支新增 {health.behind} 个保存点
                </span>
              )}
            </div>

            {conflictMode ? (
              <div className="ml-auto flex shrink-0 flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                <span className="mr-1 text-l4">
                  {conflictFiles.length - unresolvedFiles.length}/
                  {conflictFiles.length} 已选择
                </span>
                <button
                  type="button"
                  onClick={() => void chooseAll("ours")}
                  disabled={
                    staleBase ||
                    conflictBusy ||
                    unresolvedFiles.length === 0 ||
                    !allConflictContentsLoaded
                  }
                  className="rounded-sm border border-field bg-inset px-2 py-1 text-l2 hover:bg-seg-sel hover:text-l1 disabled:opacity-50"
                >
                  全部任务版
                </button>
                <button
                  type="button"
                  onClick={() => void chooseAll("theirs")}
                  disabled={
                    staleBase ||
                    conflictBusy ||
                    unresolvedFiles.length === 0 ||
                    !allConflictContentsLoaded
                  }
                  className="rounded-sm border border-field bg-inset px-2 py-1 text-l2 hover:bg-seg-sel hover:text-l1 disabled:opacity-50"
                >
                  全部 {diff.baseBranch}
                </button>
                {/* ◈ AI 建议提级为主按钮：不确定选哪边时的推荐路径；逻辑不变，只提呈现层级 */}
                <button
                  type="button"
                  onClick={() => void requestConflictAdvice()}
                  disabled={
                    staleBase ||
                    adviceBusy ||
                    conflictBusy ||
                    unresolvedFiles.length === 0
                  }
                  className="rounded-sm border border-cta-bd bg-cta px-2 py-1 text-cta-text hover:brightness-110 disabled:opacity-50"
                >
                  {adviceBusy ? "◈ 分析中…" : "◈ AI 建议"}
                </button>
                {Object.keys(effectiveAdvice).length > 0 && (
                  <button
                    type="button"
                    onClick={() => void applyConflictAdvice()}
                    disabled={
                      staleBase || conflictBusy || !allConflictContentsLoaded
                    }
                    className="rounded-sm border border-cta-bd bg-cta px-2 py-1 text-cta-text hover:brightness-110 disabled:opacity-50"
                  >
                    按建议选择
                  </button>
                )}
                </div>
                <span className="text-micro text-l4">
                  不确定选哪边时可让 AI 按上下文建议；仍可逐文件手动改选
                </span>
              </div>
            ) : (
              <div className="ml-auto flex w-80 min-w-48 shrink flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <input
                    value={message}
                    onChange={(event) => setMessage(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && canPrimary)
                        void finish("merge");
                    }}
                    disabled={busy}
                    placeholder="这次改了什么（可留空，自动写一句）"
                    className="min-w-0 flex-1 rounded-sm border border-field bg-canvas px-2 py-1 text-xs text-l2 outline-none placeholder:text-l4 focus:border-l4"
                  />
                  <button
                    type="button"
                    onClick={() => void generateMessage()}
                    disabled={aiBusy || busy}
                    title="让 AI 看改动内容写一句；不写也行——留空会自动写「更新 N 个文件」"
                    className="flex h-7 shrink-0 items-center justify-center whitespace-nowrap rounded-sm px-1.5 text-l3 hover:bg-hover hover:text-l1 disabled:opacity-50"
                  >
                    {aiBusy ? "◈ 写着…" : "◈ AI 写"}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* 第二层（纯粹的检查状态条）：只报客观核验、引用、产物与人工收尾提醒，不再混放操作菜单或页签 */}
        {diff && !opening &&
          ((citations && citations.bibFound && citations.totalRefs > 0) ||
            checks ||
            (!checksReady && (contentReview || currentStepKind !== null)) ||
            (shownArtifacts && shownArtifacts.total > 0) ||
            (humanClosing && humanClosing.length > 0)) && (
            <div className="border-t border-hairline px-3 py-1.5 text-xs">
              <div className="flex min-h-6 flex-wrap items-center gap-x-2.5 gap-y-1">
                <span className="relative shrink-0">
                  <button
                    type="button"
                    onClick={() => setCoachStep(0)}
                    className="text-l4 hover:text-l1"
                    title={`${
                      reviewProfile.showReportDisclaimer
                        ? "只查机器数得清的事：引用键能不能解析、产物有没有产出、Mesa 和脚本的核对。这些都对，不代表内容已经通过；保存前仍要你核对证据与未决事项"
                        : "只查引用键和产物，不判断内容对不对、结论成不成立"
                    }\n点一下，再看一遍这一页怎么用`}
                  >
                    基础检查 ⓘ
                  </button>
                  {coachStep === 0 && (
                    <CoachTip
                      arrow="up"
                      arrowAt={28}
                      title="先看这几个标签"
                      onClose={finishCoach}
                      className="absolute top-full left-0 z-50 mt-2 w-80"
                      actions={[
                        { label: "跳过", onClick: finishCoach },
                        { label: "下一条", onClick: () => setCoachStep(1) },
                      ]}
                    >
                      核验、引用、产物是 Mesa 和脚本查出来的。红色「拦下」要先处理，黄色「待你判断」要你看一眼再定；点开核验能看每一条，觉得要改就点「加进意见」。
                    </CoachTip>
                  )}
                </span>
                {!checksReady && (contentReview || currentStepKind !== null) ? (
                  <span className="shrink-0 text-l4">
                    检查中…
                  </span>
                ) : (
                  <>
                    {checks && (
                      <button
                        type="button"
                        aria-expanded={checksExpanded}
                        onClick={() => setChecksExpanded((v) => !v)}
                        title="点开看每一条：拦下的、要你判断的、确认无误的；每条标了是谁查的（Mesa 核对、核验脚本、AI 判断）"
                        className={`shrink-0 rounded-full border border-hairline px-2 py-px transition-colors hover:bg-hover ${
                          countChecks(checks.items).blocked > 0
                            ? "border-err-text/30 text-err-text"
                            : countChecks(checks.items).needsHuman > 0 || checks.skipped > 0
                              ? "border-warn-text/30 text-warn-text"
                              : "text-l3"
                        }`}
                      >
                        {checkChipText(checks.items)}
                      </button>
                    )}
                    {citations && citations.bibFound && citations.totalRefs > 0 && (
                      citations.missing.length > 0 ? (
                        <button
                          type="button"
                          onClick={() => setCiteExpanded((v) => !v)}
                          title={`${citations.missing.length} 个引用键在 references.bib 里找不到，点开看是哪几个`}
                          className="shrink-0 rounded-full border border-warn-text/30 px-2 py-px text-warn-text hover:bg-hover"
                        >
                          引用 {citations.resolved}/{citations.totalRefs} · 缺 {citations.missing.length}
                        </button>
                      ) : (
                        <span
                          title="正文里的引用键都能在 references.bib 里找到"
                          className="shrink-0 tabular-nums text-l3"
                        >
                          引用 {citations.resolved}/{citations.totalRefs}
                        </span>
                      )
                    )}
                    {shownArtifacts && shownArtifacts.total > 0 && (
                      <span
                        title="任务书要交的文件，交了几份"
                        className={`shrink-0 tabular-nums ${
                          shownArtifacts.produced < shownArtifacts.total
                            ? "rounded-full border border-warn-text/30 px-2 py-px text-warn-text"
                            : "text-l3"
                        }`}
                      >
                        产物 {shownArtifacts.produced}/{shownArtifacts.total}
                      </span>
                    )}
                  </>
                )}
                {humanClosing && humanClosing.length > 0 && (
                  <span
                    className="ml-auto min-w-0 truncate text-warn-text"
                    title={`收尾人工事项未完成：${humanClosing.join("、")}`}
                  >
                    收尾：{humanClosing.join("、")}
                  </span>
                )}
              </div>
              {checksExpanded && checks && !contentReady && checkListNode}
              {citeExpanded && citations && citations.missing.length > 0 && (
                <p className="mt-1 break-all font-mono text-micro text-warn-text">
                  找不到的引用键：{citations.missing.join("、")}
                </p>
              )}
            </div>
          )}
        {diff && doctorFindings.length > 0 && (
          <div className="space-y-1 border-t border-hairline bg-inset px-3 py-1.5 text-xs text-warn-text">
            {doctorFindings.map((f) => (
              <div key={f.code} className="flex items-center gap-2">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn-text" />
                <span className="min-w-0 flex-1">{f.text}</span>
                {f.fix?.kind === "click" && (
                  <button
                    type="button"
                    disabled={mainRepairBusy}
                    onClick={() => void runDoctorFix(f)}
                    className="rounded-sm px-2 py-0.5 text-warn-text hover:bg-hover disabled:opacity-50"
                  >
                    {f.fix.label}
                  </button>
                )}
                {f.fix?.kind === "goto" && <span className="text-l3">{gotoHint(f.fix, researchContext?.step.name ?? diff.branch)}</span>}
              </div>
            ))}
          </div>
        )}
        {diff && !conflictMode && blockers.length > 0 && (
          <div className="border-t border-hairline bg-inset px-3 py-1.5 text-xs text-warn-text">
            <div className="flex items-center gap-2">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn-text" />
              <span className="min-w-0 flex-1">{blockerPrimaryText(blockers)}</span>
              {(
                [
                  ["stale-lock", "clear_lock", "清掉锁文件"],
                  ["main-unfinished", "abort_unfinished", "放弃那次操作"],
                  ["main-off-base", "switch_base", `切回 ${diff.baseBranch}`],
                ] as const
              )
                .filter(([key]) => blockers.some((b) => b.key === key))
                .map(([key, action, label]) => (
                  <button
                    key={key}
                    type="button"
                    disabled={mainRepairBusy}
                    onClick={() => void repairMain(action)}
                    className="rounded-sm px-2 py-0.5 text-warn-text hover:bg-hover disabled:opacity-50"
                  >
                    {label}
                  </button>
                ))}
              {blockers.some((b) => b.key === "main-dirty") && repoPath && (
                <button
                  type="button"
                  onClick={() => setMainCommitOpen((value) => !value)}
                  className="rounded-sm px-2 py-0.5 text-warn-text hover:bg-hover"
                >
                  {mainCommitOpen ? "收起提交面板" : "提交主文件夹的改动…"}
                </button>
              )}
              {blockers.length > 1 && (
                <button
                  type="button"
                  onClick={() => setShowBlockers((value) => !value)}
                  className="rounded-sm px-2 py-0.5 text-warn-text hover:bg-hover"
                >
                  {showBlockers ? "收起" : "全部"}
                </button>
              )}
            </div>
            {(showBlockers || mainCommitOpen) && (
              <div className="mt-1.5 border-t border-hairline pt-1.5 text-l3">
                {showBlockers && (
                  <ul className="space-y-1">
                    {blockers.map((blocker) => (
                      <li key={blocker.key}>• {blocker.text}</li>
                    ))}
                    {health?.conflict && health.conflictFiles.length > 0 && (
                      <li>• 冲突文件：{health.conflictFiles.join("、")}</li>
                    )}
                  </ul>
                )}
                {blockers.some((b) => b.key === "main-dirty") && (
                  <p className="text-micro text-l4">
                    提交 = 把主文件夹改动保存到项目主线历史；文件本身不会丢，保存后才能继续保存进项目。
                  </p>
                )}
                {mainCommitOpen && repoPath && (
                  <MainRepoCommitPanel
                    repoPath={repoPath}
                    onCommitted={() => {
                      setMainCommitOpen(false);
                      setResult("主文件夹的改动已保存到项目历史");
                      void refresh();
                    }}
                    onCancel={() => setMainCommitOpen(false)}
                  />
                )}
              </div>
            )}
          </div>
        )}
      </header>

      {!diff?.reviewOnly && deliveryError && <p role="alert" className="px-3 py-2 text-xs text-err-text">非 Git 产物未能冻结：{deliveryError}。请刷新评审后再保存进项目。</p>}
      {/* 固定副本清单：点条目看的就是「保存进项目」会带回的那一版。
          它有唯一的触发按钮（下面这条 button 的 onClick），删了这段预览弹窗就成死代码。
          可见口径按「哪些步骤整页显示、哪些只在『文件』页签里显示」定：
          检索/精读/写作一直是页签化的，贴在文件树上方看；没有页签的步骤整页显示。
          验收（acceptance）本来没有页签、整页显示，这次重构才给它加了「结果/过程/文件」——
          若按 showGitFiles 走，它会在打开时的「结果」页签上凭空消失，
          而「保存进项目」按钮在顶栏、每个页签都在，清单不该跟着页签隐掉。 */}
      {/* 冲突时不出：这时只该选边（2026-11-10 HER：冲突页顶上一大块截图清单看着像要处理）。主按钮直接保存时附带文件按已勾的带回
          （默认全勾）；要逐个勾掉，下拉选「仅保存解决结果」，回到评审再勾 */}
      {!diff?.reviewOnly && !conflictMode && !health?.conflict && (showGitFiles || !paneTabs || reviewProfile.kind === "acceptance") && deliveryFiles.length > 0 && <section aria-label="非 Git 产物评审" className={`${deliveryOpen ? "max-h-48 overflow-auto" : ""} shrink-0 border-b border-hairline px-3 py-1.5 text-xs`}>
        {/* 2026-10-24 用户：这一块占地方，而且不懂编程的人不知道该带什么。默认收成一行摘要；
            展开后「流程要用」的锁定带回，其余是 AI 过程中留的文件，给一句白话和「只带流程要用的」 */}
        {(() => {
          const kept = deliveryFiles.filter((f) => f.disposition === "copy");
          const required = kept.filter((f) => f.required);
          const optional = deliveryFiles.filter((f) => (f.disposition === "copy" || f.disposition === "skipped") && !f.required);
          const optionalKept = optional.filter((f) => f.disposition === "copy");
          return (
            <div className="flex min-h-6 items-center gap-2">
              <button
                type="button"
                onClick={() => setDeliveryOpen((v) => !v)}
                aria-expanded={deliveryOpen}
                className="flex min-w-0 items-center gap-1.5 rounded-sm text-left text-l2 hover:text-l1"
                title="Git 管不到的文件（PDF、Word、图片等）。保存进项目只带回勾着的那些；勾掉的留在工作区，归档时随工作区清掉"
              >
                <span aria-hidden="true" className="text-l4">{deliveryOpen ? "▾" : "▸"}</span>
                <span className="font-medium">附带文件</span>
                <span className="truncate text-l3">
                  带回 {kept.length} / {deliveryFiles.length} 项
                  {required.length > 0 && `（流程要用 ${required.length} 项）`}
                </span>
              </button>
              {optionalKept.length > 0 && (
                <button
                  type="button"
                  disabled={deliverySkipBusy !== null || busy}
                  onClick={() => void keepRequiredOnly(optionalKept.map((f) => f.path))}
                  className="ml-auto shrink-0 rounded-sm px-1.5 py-0.5 text-l3 hover:bg-hover hover:text-l1 disabled:opacity-50"
                  title="其余是 AI 干活时留下的截图、预览、中间结果，不带回也不影响下一步；勾掉的留在工作区，想要再勾回来"
                >
                  只带流程要用的
                </button>
              )}
            </div>
          );
        })()}
        {deliveryOpen && deliveryFiles.some((f) => !f.required && (f.disposition === "copy" || f.disposition === "skipped")) && (
          <p className="mt-0.5 text-micro text-l4">
            没标「流程要用」的是 AI 干活时留下的文件（截图、预览、中间结果），不带回也不影响下一步；拿不准就留着勾。
          </p>
        )}
        {deliveryOpen && <ul className="mt-0.5">{[...deliveryFiles].sort((a, b) => Number(!!b.required) - Number(!!a.required)).map((file) => {
          // 只有「带回 / 不带回」两态能勾；同名冲突、保护路径等本来就不带回，不给框；
          // 流程要用的（这一步的预期产物、papers/ 文献资料）锁定勾上（后端同样拒绝勾掉）
          const choosable = (file.disposition === "copy" || file.disposition === "skipped") && !file.required;
          const locked = file.disposition === "copy" && !!file.required;
          const kept = file.disposition === "copy";
          return <li key={file.path} className={`flex items-center gap-2 py-0.5 ${file.disposition === "skipped" ? "opacity-60" : ""}`}>
          {choosable ? (
            <Checkbox
              className="shrink-0"
              checked={kept}
              disabled={deliverySkipBusy !== null || busy}
              onChange={(next) => void toggleDeliverySkip(file.path, !next)}
              title={kept ? "取消勾选 = 不带回项目，留在工作区" : "勾上 = 保存进项目时带回"}
            />
          ) : locked ? (
            <Checkbox
              className="shrink-0"
              checked
              disabled
              onChange={() => {}}
              title="流程要用（这一步的预期产物或文献资料），必须带回"
            />
          ) : (
            <span aria-hidden="true" className="h-4 w-4 shrink-0" />
          )}
          <button type="button" className={`min-w-0 flex-1 truncate text-left text-l2 hover:underline disabled:text-l4 ${file.disposition === "skipped" ? "line-through" : ""}`} disabled={!(file.disposition === "copy" || file.disposition === "skipped")} onClick={() => setDeliveryPreview(file.path)}>{file.path}</button>
          {locked && <span className="shrink-0 text-micro text-l3" title="下一步要用、或「产物 N/N」按它数，不能不带回">流程要用</span>}
          <span
            className="shrink-0 text-micro tabular-nums text-l4"
            title={(file.disposition === "copy" || file.disposition === "skipped") && file.sha256 ? `SHA-256 ${file.sha256}` : undefined}
          >
            {file.disposition === "copy" ? formatDeliverySize(file.size) : file.disposition === "skipped" ? "不带回" : file.disposition === "conflict" ? "同名存在，不覆盖" : file.disposition === "protected" ? "保护路径跳过" : file.disposition === "too_large" ? "超出冻结预算" : "随 Git 提交"}
          </span>
        </li>;
        })}</ul>}
      </section>}
      {deliveryPreview && deliveryReview && <Suspense fallback={<p className="px-3 py-2 text-xs text-l3">加载固定副本预览…</p>}><OfficePreviewModal path={`${deliveryReview.payloadDir}/${deliveryPreview}`} root={deliveryReview.payloadDir} onClose={() => setDeliveryPreview(null)} /></Suspense>}
      {!diff?.reviewOnly && researchError && <p role="alert" className="px-3 py-2 text-xs text-err-text">{researchError}</p>}
      {!diff?.reviewOnly && researchContext?.root === worktreePath && reviewProfile.kind === "acceptance" && reviewPane === "content" && <div className="max-h-[42vh] shrink-0 overflow-y-auto border-b border-hairline px-3">
        {reviewProfile.evidence === "report" && (
          <ResearchEvidencePanel root={worktreePath} patterns={researchReportPatterns(researchContext.step, "acceptance")} kind="acceptance" />
        )}
        {reviewProfile.showReproduction && researchContext.hasReproduction &&
          <ResearchReproductionPanel key={`${worktreePath}:${researchContext.workspace.id}`} workspace={researchContext.workspace} step={researchContext.step} artifactDir={researchContext.artifactDir} onLaunched={onClose} onRun={(record) => setResearchRunId(record.id)} />}
        {reviewProfile.acceptance === "default" && (
          <ResearchAcceptancePanel workspace={researchContext.workspace} step={researchContext.step} runId={researchRunId} />
        )}
      </div>}

      {/* 上游漂移提醒（启发式，只提醒不阻断）：上游步骤晚于本步最后推进时间合并，
          本步合并后（merged_at 推进）自然恢复新鲜 */}
      {staleUpstream && !mergeDone && (
        <div className="flex shrink-0 items-center gap-2 border-b border-hairline bg-inset px-3 py-1.5 text-xs text-warn-text">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn-text" />
          <span>上游「{staleUpstream}」有更新，产物可能过期</span>
        </div>
      )}

      {diff && conflictMode && staleBase && (
        <div className="flex shrink-0 items-center gap-2 border-b border-hairline bg-inset px-3 py-1.5 text-xs text-warn-text">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn-text" />
          <span>
            {diff.baseBranch}{" "}
            已在本次冲突开始后更新；旧的基准侧已停止显示，请从右上角重新同步。
            两边改了同一个地方，同步后逐个文件选一边即可。
          </span>
        </div>
      )}
      {readOnlyRunReview && (
        <div className="flex flex-wrap items-center gap-2 border-b border-hairline bg-inset px-3 py-2 text-xs text-l3">
          <span className="min-w-0 flex-1">
            这是定时 Run 的只读评审视图：可查看改动和产物证据；不自动写入主仓。
          </span>

        </div>
      )}
      {deliveryFollowup && <InlineNotice tone="warn" className="px-3 py-2">{deliveryFollowup}</InlineNotice>}
      {ledgerPending && diff && (
        <div className="flex shrink-0 items-center gap-2 border-b border-hairline bg-inset px-3 py-1.5 text-xs text-err-text">
          <span className="min-w-0 truncate">
            ✗ {REVIEW_SAVE.ledgerPending}
          </span>
          <button
            type="button"
            className={secondaryActionClass}
            onClick={() => {
              void invoke<WorkspaceMergeResultDto>("merge_workspace", {
                id: diff.workspaceId,
                archive: false,
                ...gitAdmissionPayload({ retry: true }),
              }).then((merged) => {
                setDeliveryFollowup(deliveryFollowupText(merged.salvage));
                if (merged.ledgerWritten) {
                  setLedgerPending(false);
                  setError(null);
                  setMergeVersionId(merged.versionId ?? mergeVersionId);
                  setResult(merged.message);
                  setMergedAt(new Date().toISOString());
                } else {
                  setError(merged.message);
                }
              }).catch((reason) => setError(String(reason)));
            }}
          >
            继续接收 / 补记验收
          </button>
        </div>
      )}
      {result && !ledgerPending && (
        <div className="shrink-0 border-b border-hairline bg-inset px-3 py-1.5 text-xs text-l2">
          <div className="flex flex-wrap items-center gap-2">
            <CircleCheck size={13} strokeWidth={1.9} className="shrink-0 text-ok-text" aria-hidden="true" />
            <span
              className="min-w-0 truncate"
              title={mergeDone ? result : undefined}
            >
              {mergeDone
                ? mergeAdmissionText({
                    ledgerWritten: true,
                    versionId: mergeVersionId,
                  })
                : result}
            </span>
            {mergeDone && savedFollowup && (
              <button
                type="button"
                onClick={goSavedStepFollowup}
                title={`回到「${savedFollowup.summary.stepName}」查看：${savedFollowup.summary.summaryText}`}
                className="inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-md border border-field bg-surface px-2.5 text-xs font-medium text-l1 transition-colors hover:bg-hover"
              >
                先看本步收尾（{savedFollowup.summary.totalCount}）
              </button>
            )}
            {mergeDone && nextStep && (
              <button
                type="button"
                disabled={distillBusy}
                onClick={() => void goNextStep()}
                title={`到项目页看「${nextStep.step.name}」这一步，准备好了点「开始」`}
                className="inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-md border border-cta-bd bg-cta px-2.5 text-xs font-medium text-cta-text hover:brightness-110 disabled:opacity-50"
              >
                <ArrowRight size={13} strokeWidth={2} aria-hidden="true" />
                {distillText.trim()
                  ? `保存备注并去下一步：${nextStep.step.name}`
                  : `去下一步：${nextStep.step.name}`}
              </button>
            )}
            {mergeDone && nextStep && (
              <button
                type="button"
                aria-expanded={distillOpen}
                onClick={() => {
                  setDistillError(null);
                  setDistillOpen((v) => !v);
                }}
                title={`给「${nextStep.step.name}」留几句嘱咐（选填），会附进下一步任务书`}
                className={`inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-md border px-2.5 text-xs transition-colors ${
                  distillOpen
                    ? "border-field bg-seg-sel text-l1"
                    : "border-transparent text-l2 hover:bg-hover hover:text-l1"
                }`}
              >
                <StickyNote size={13} strokeWidth={1.8} aria-hidden="true" />
                {distillOpen ? "收起备注" : distillMsg ? "再补一条备注" : "给下一步留备注"}
              </button>
            )}
          </div>
          {mergeDone && savedFollowup && (
            <p className="mt-1 pl-[21px] text-micro text-l3">
              「{savedFollowup.summary.stepName}」{savedFollowup.summary.summaryText}；即使先去下一步，顶部也会保留回看入口。
            </p>
          )}
        </div>
      )}
      {distillOpen && mergeDone && nextStep && (
        <form
          onSubmit={submitDistill}
          className="shrink-0 border-b border-hairline bg-inset px-3 py-2.5"
        >
          <div className="max-w-3xl rounded-lg border border-hairline bg-canvas/70 p-2.5">
            <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-xs font-medium text-l1">
                写给「{nextStep.step.name}」的备注（选填）
              </span>
              <span className="text-micro text-l4">
                会附进下一步任务书；没有可直接去下一步
              </span>
            </div>
            {distillError && (
              <p role="alert" className="mb-1.5 flex items-center gap-1.5 text-xs text-err-text">
                <CircleX size={13} strokeWidth={1.9} className="shrink-0" aria-hidden="true" />
                <span>{distillError}</span>
              </p>
            )}
            <textarea
              className="w-full rounded-md border border-field bg-canvas px-2.5 py-2 text-xs leading-relaxed text-l1 outline-none placeholder:text-l4 focus:border-cta-bd"
              rows={3}
              placeholder="例如：优先精读哪几篇、哪些边缘文献仅作对照、需要注意的实验条件或口径…"
              value={distillText}
              onChange={(e) => {
                setDistillText(e.target.value);
                if (distillError) setDistillError(null);
              }}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void saveDistillNote(true);
                }
              }}
              autoFocus
            />
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={distillBusy || !distillText.trim()}
                className="inline-flex h-7 items-center justify-center gap-1 rounded-md border border-cta-bd bg-cta px-2.5 text-xs font-medium text-cta-text hover:brightness-110 disabled:opacity-50"
              >
                <ArrowRight size={13} strokeWidth={2} aria-hidden="true" />
                {distillBusy ? "保存中…" : "保存并去下一步"}
              </button>
              <button
                type="button"
                disabled={distillBusy || !distillText.trim()}
                onClick={() => void saveDistillNote(false)}
                className="inline-flex h-7 items-center justify-center rounded-md border border-field bg-surface px-2.5 text-xs text-l2 hover:bg-hover hover:text-l1 disabled:opacity-50"
              >
                仅保存
              </button>
              <button
                type="button"
                disabled={distillBusy}
                onClick={() => setDistillOpen(false)}
                className="inline-flex h-7 items-center justify-center rounded-md px-2 text-xs text-l3 hover:bg-hover hover:text-l1 disabled:opacity-50"
              >
                取消
              </button>
              <span className="ml-auto hidden text-micro text-l4 sm:inline">
                {IS_MAC ? "⌘" : "Ctrl"} + Enter 保存并去下一步
              </span>
            </div>
          </div>
        </form>
      )}
      {distillMsg && (
        <div className="flex shrink-0 items-center gap-2 border-b border-hairline bg-inset px-3 py-1.5 text-xs text-l2">
          <CircleCheck size={13} strokeWidth={1.9} className="shrink-0 text-ok-text" aria-hidden="true" />
          <span className="min-w-0 truncate" title={distillMsg}>{distillMsg}</span>
        </div>
      )}
      {error && (
        <div role="alert" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hairline bg-inset px-3 py-1.5 text-xs text-l2">
          <CircleX size={13} strokeWidth={1.9} className="shrink-0 text-err-text" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
        </div>
      )}

      {loading && !diff ? (
        <div className="mx-auto w-full max-w-3xl px-8 py-8">
          <LoadingRows />
        </div>
      ) : !diff ? (
        <div className="p-6 text-sm text-err-text">
          {error ?? "无法加载工作区审阅数据"}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
        {checksExpanded && contentReady && checkListNode && (
          // 核验清单在左、稿件在右（2026-11-11 用户：清单铺在稿件上面就没法对照看了）
          <aside aria-label="核验清单" className="flex w-96 shrink-0 flex-col border-r border-hairline bg-strip">
            <div className="flex h-8 shrink-0 items-center gap-2 border-b border-hairline px-3 text-xs">
              <span className="text-l2">{checks ? checkChipText(checks.items) : "核验"}</span>
              <button
                type="button"
                onClick={() => setChecksExpanded(false)}
                className="ml-auto rounded-sm px-1 text-micro text-l4 hover:bg-hover hover:text-l1"
              >
                收起
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto px-1 py-2">{checkListNode}</div>
          </aside>
        )}
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {opening && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-canvas text-sm text-l4">
            正在打开…
          </div>
        )}
        {contentReady && !showGitFiles && screeningReview && reviewPane === "process" && (
          <DeliveryReviewPane
            root={worktreePath}
            paths={["papers/screening.md"]}
            activePath="papers/screening.md"
            onSelect={() => {}}
            empty="还没有筛选记录。"
            onAnnotate={!mergeDone ? addAnnotation : undefined}
            quotes={reviewQuotes}
          />
        )}
        {contentReady && !showGitFiles && screeningReview && reviewPane !== "process" && researchContext?.root === worktreePath && (
          <div className="min-h-0 flex-1 overflow-auto">
            <ScreeningReviewPanel
              root={worktreePath}
              stepName={researchContext.step.name}
              projectRoot={researchContext.workspace.repoPath}
              onPendingCleared={() => {
                const step = researchContext.step.name;
                const projectRoot = researchContext.workspace.repoPath;
                const title = researchContext.step.humanTasks?.find((task) =>
                  task.title.includes("待确认"),
                )?.title;
                if (!title) return;
                void (async () => {
                  try {
                    const states = await invoke<HumanTaskStateDto[]>("list_human_task_states", {
                      projectRoot,
                    });
                    const task = states.find((row) => row.step === step && row.title === title);
                    if (task?.done || task?.explicitCancel) return;
                    await invoke("set_human_task_check", {
                      projectRoot,
                      step,
                      title,
                      checked: true,
                    });
                  } catch {
                    /* 勾不上时回到步骤卡仍可手勾 */
                  }
                })();
              }}
              pane="list"
              onOpenPdf={(path) => {
                const projectRoot = researchContext.workspace.repoPath;
                setSelectProjectReq(projectRoot);
                setFilePreviewReq({
                  projectRoot,
                  path,
                  token: Date.now(),
                });
                setPage("workspaces");
              }}
            />
          </div>
        )}
        {contentReady && !showGitFiles && reviewProfile.kind === "files" && (
          <DeliveryReviewPane
            root={worktreePath}
            paths={deliveryPaths}
            activePath={activePath}
            onSelect={(path) => {
              userPickedRef.current = true;
              setActivePath(path);
            }}
            empty={
              reviewPane === "process"
                ? "这一步没有需要看的过程记录。脚本和配置在「文件」。"
                : "没有稿件或笔记。"
            }
            onAnnotate={!mergeDone ? addAnnotation : undefined}
            quotes={reviewQuotes}
          />
        )}
        <div className={`flex min-h-0 flex-1 ${showGitFiles ? "" : "hidden"}`}>
          {reviewRailOpen && (
            <button
              type="button"
              aria-label="关闭文件列表"
              onClick={() => setReviewRailOpen(false)}
              className="ccode-review-rail-backdrop"
            />
          )}
          <aside
            className={[
              "ccode-review-rail flex w-60 shrink-0 flex-col border-r border-hairline bg-rail2",
              reviewRailOpen ? "ccode-review-rail-open" : "hidden",
            ].join(" ")}
          >
            <div className="flex h-8 shrink-0 items-center gap-1 border-b border-hairline px-2">
              <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm border border-field bg-inset px-2 py-0.5">
                <Search
                  aria-hidden="true"
                  className="h-3 w-3 shrink-0 text-l4"
                />
                <input
                  value={fileQuery}
                  onChange={(event) => setFileQuery(event.target.value)}
                  placeholder={`${conflictMode ? "筛选冲突文件" : "找文件"}（${
                    conflictMode
                      ? filteredConflictFiles.length
                      : filteredFiles.length
                  }）`}
                  className="min-w-0 flex-1 bg-transparent text-xs text-l1 outline-none placeholder:text-l4"
                />
                {fileQuery && (
                  <button
                    type="button"
                    onClick={() => setFileQuery("")}
                    className="text-l4 hover:text-l2"
                    title="清除筛选"
                  >
                    ×
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => setReviewRailOpen(false)}
                title="收起文件列表"
                aria-label="收起文件列表"
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-l3 hover:bg-hover hover:text-l1"
              >
                <PanelLeftClose aria-hidden="true" className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-auto py-1">
              {conflictMode ? (
                filteredConflictFiles.length === 0 ? (
                  <p className="px-3 py-2 text-xs text-l4">没有匹配文件</p>
                ) : (
                  filteredConflictFiles.map((path) => {
                    const unresolved = unresolvedSet.has(path);
                    const choice = conflictChoices[path];
                    return (
                      <button
                        key={path}
                        type="button"
                        onClick={() => selectFile(path)}
                        title={path}
                        className={[
                          "flex min-h-8 w-full items-center gap-2 border-l-2 px-3 py-1.5 text-left text-xs hover:bg-hover",
                          activePath === path
                            ? "border-cta bg-rail-sel"
                            : "border-transparent",
                        ].join(" ")}
                      >
                        <span
                          className={[
                            "font-mono",
                            unresolved ? "text-err-text" : "text-ok-text",
                          ].join(" ")}
                        >
                          {unresolved ? "U" : "✓"}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-mono text-l2">
                          {path}
                        </span>
                        {choice && (
                          <span className="shrink-0 text-l4">
                            {choice === "ours" ? "任务" : diff.baseBranch}
                          </span>
                        )}
                      </button>
                    );
                  })
                )
              ) : tree.length === 0 ? (
                <p className="px-3 py-2 text-xs text-l4">没有匹配文件</p>
              ) : reviewProfile.groupFiles ? (
                <GroupedReviewFiles
                  groups={reviewFileGroups}
                  onSelect={selectFile}
                  activePath={activePath}
                  expandAll={Boolean(normalizedQuery)}
                />
              ) : (
                <ChangeTree
                  nodes={tree}
                  onSelect={selectFile}
                  activePath={activePath}
                />
              )}
            </div>

            <div className="shrink-0 border-t border-hairline bg-strip px-3 py-2 text-micro text-l4">
              {conflictMode ? (
                <div className="flex items-center gap-2">
                  <span
                    className={[
                      "h-1.5 w-1.5 rounded-full",
                      staleBase
                        ? "bg-warn-text"
                        : unresolvedFiles.length
                          ? "bg-err-text"
                          : "bg-ok-text",
                    ].join(" ")}
                  />
                  <span>
                    {staleBase ? (
                      `${diff.baseBranch} 已更新，等待重新同步`
                    ) : unresolvedFiles.length ? (
                      <>还剩 {unresolvedFiles.length} 个文件未选择</>
                    ) : (
                      "全部冲突文件已选择"
                    )}
                  </span>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <span
                    className={[
                      "h-1.5 w-1.5 rounded-full",
                      hardBlocked ? "bg-warn-text" : "bg-ok-text",
                    ].join(" ")}
                  />
                  <span>
                    {hardBlocked ? blockerPrimaryText(blockers) : REVIEW_SAVE.footerReady}
                  </span>
                </div>
              )}
            </div>
          </aside>

          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {!reviewRailOpen && (
              <div className="flex h-8 shrink-0 items-center gap-2 border-b border-hairline bg-strip px-2 text-xs text-l3">
                <button
                  type="button"
                  onClick={() => setReviewRailOpen(true)}
                  title="展开文件列表"
                  aria-label="展开文件列表"
                  className="inline-flex h-6 items-center gap-1.5 rounded-sm px-1.5 text-l3 hover:bg-hover hover:text-l1"
                >
                  <PanelLeftOpen aria-hidden="true" className="h-3.5 w-3.5" />
                  <span>
                    {conflictMode ? "冲突文件" : "改动文件"}（
                    {conflictMode ? conflictFiles.length : reviewProfile.kind === "screening" ? filteredFiles.length : diff.files.length}）
                  </span>
                </button>
                {activePath && (
                  <span className="min-w-0 truncate font-mono text-micro text-l4">
                    {activePath}
                  </span>
                )}
              </div>
            )}
            <main
              ref={reviewMainRef}
              onScroll={trackActiveFile}
              className="min-w-0 flex-1 overflow-auto bg-canvas"
            >
              {conflictMode ? (
                staleBase ? (
                  <div className="flex h-full flex-col items-center justify-center gap-3 px-8 text-center">
                    <p className="text-sm text-l2">
                      当前冲突使用的是旧基准，已暂停展示两侧内容
                    </p>
                    <p className="max-w-xl text-xs text-l4">
                      重新同步后会基于最新 {diff.baseBranch} 生成新的任务版 /
                      基准版对照，避免看到一套内容、实际选择另一套内容。
                    </p>
                    <button
                      type="button"
                      onClick={() => void startConflictResolution(true)}
                      disabled={conflictBusy}
                      className={primaryActionClass}
                    >
                      {conflictBusy
                        ? "重新同步中…"
                        : `重新同步最新 ${diff.baseBranch}`}
                    </button>
                  </div>
                ) : conflictFiles.length === 0 ? (
                  <div className="flex h-full items-center justify-center text-sm text-l4">
                    正在读取冲突文件…
                  </div>
                ) : filteredConflictFiles.length === 0 ? (
                  <div className="flex h-full items-center justify-center text-sm text-l4">
                    没有匹配的冲突文件
                  </div>
                ) : (
                  filteredConflictFiles.map((path) => (
                    <ConflictFileSection
                      key={path}
                      path={path}
                      content={conflictContents[path] ?? null}
                      contentError={conflictContentErrors[path]}
                      branch={diff.branch}
                      baseBranch={diff.baseBranch}
                      unresolved={unresolvedSet.has(path)}
                      choice={conflictChoices[path]}
                      advice={effectiveAdvice[path]}
                      busy={conflictBusy || staleBase}
                      register={registerSection}
                      onChoose={(file, choice) =>
                        void chooseConflict(file, choice)
                      }
                      onRetry={retryConflictContent}
                    />
                  ))
                )
              ) : health?.conflict ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 px-8 text-center">
                  <p className="text-sm text-l2">
                    {hasUncommitted
                      ? "先提交任务改动，再准备最新主分支"
                      : conflictBusy
                        ? `正在同步最新 ${diff.baseBranch}…`
                        : error
                          ? "同步失败，请从右上角重试"
                          : `与 ${diff.baseBranch} 存在冲突，可从右上角开始解决`}
                  </p>
                  <p className="max-w-xl text-xs text-l4">两边改了同一个地方，需要你逐个文件选一边。</p>
                </div>
              ) : !hasTaskChanges ? (
                <div className="flex h-full items-center justify-center text-sm text-l4">
                  当前任务相对 {diff.baseBranch} 没有改动
                </div>
              ) : orderedFiles.length === 0 ? (
                <div className="flex h-full items-center justify-center text-sm text-l4">
                  没有匹配的改动文件
                </div>
              ) : stackedFiles.length === 0 ? (
                <div className="flex h-full items-center justify-center px-8 text-center text-sm text-l4">
                  纳入清单见上方表格。左侧可打开筛选记录或待获取原文。
                </div>
              ) : (
                stackedFiles.map((file) => (
                  <DiffFileSection
                    key={file.path}
                    file={file}
                    worktreePath={diff.worktreePath}
                    revision={revision}
                    register={registerSection}
                    unified={file.status === "A" || file.status === "??"}
                    cached={
                      diffCacheTick >= 0
                        ? fileDiffCache.get(fileDiffCacheKey(worktreePath, file.path, revision)) ?? null
                        : null
                    }
                  />
                ))
              )}
            </main>
          </div>
        </div>
        </div>
        {canReturn && notesOpen && (
          <ReviewNotesSidebar
            worktreePath={worktreePath}
            reviewNotes={reviewNotes}
            onChangeNotes={setReviewNotes}
            lastNotes={lastNotes}
            reviewerChoices={reviewerChoices}
            returnBy={returnBy}
            returnByKey={returnByKey}
            onChangeReturnByKey={setReturnByKey}
            returnBusy={returnBusy}
            canSubmit={Boolean(wsRow)}
            onReturn={(rewrite) => void returnToAgent(rewrite)}
            onClose={() => setNotesOpen(false)}
            onLocateItem={locateReviewItem}
            onUnresolvedCountChange={setUnresolvedLastNotes}
          />
        )}
        </div>
      )}

      {finishMenu && !staleBase && (
        <ContextMenu
          x={finishMenu.x}
          y={finishMenu.y}
          onClose={() => setFinishMenu(null)}
          items={
            conflictMode
              ? [
                  {
                    icon: Check,
                    label: "仅保存解决结果",
                    onSelect: () => void finishConflict(false),
                  },
                ]
              : [
                  ...(hasUncommitted
                    ? [
                        {
                          icon: GitCommitHorizontal,
                          label: "仅提交",
                          onSelect: () => void finish("commit"),
                        },
                      ]
                    : []),
                  ...(!hardBlocked
                    ? [
                        {
                          icon: GitMerge,
                          label: REVIEW_SAVE.keepWorkspace,
                          onSelect: () => void finish("merge"),
                        },
                        {
                          icon: Archive,
                          label: REVIEW_SAVE.saveAndArchive,
                          title:
                            "保存进项目后收起本步临时工作副本以释放空间；项目里的成果与历史分支全部保留，随时可恢复",
                          onSelect: () => void finish("merge-archive"),
                        },
                      ]
                    : []),
                  ...(hasCommitted
                    ? [
                        { separator: true },
                        {
                          label: "创建 PR",
                          icon: GitPullRequest,
                          onSelect: () => setPrOpen(true),
                        },
                      ]
                    : []),
                  ...(!health?.conflict && !unmerged?.merging
                    ? [
                        {
                          icon: Archive,
                          label: "归档工作区",
                          onSelect: () => setArchiveOpen(true),
                        },
                      ]
                    : []),
                ]
          }
        />
      )}

      {prOpen && diff && (
        <Modal
          open
          size="md"
          layer="overlay"
          title="创建 PR"
          description={
            <span
              className="block truncate font-mono"
              title={`${diff.branch} → ${diff.baseBranch}`}
            >
              {diff.branch} → {diff.baseBranch}
            </span>
          }
          // 请求在途时 Esc / 点遮罩都不关，避免关框重开导致重复建 PR
          dismissOnBackdrop={!prBusy}
          onClose={() => {
            if (!prBusy) closePrDialog();
          }}
          footer={
            <>
              <button
                type="button"
                onClick={closePrDialog}
                className={secondaryActionClass}
              >
                {prUrl ? "关闭" : "取消"}
              </button>
              {!prUrl && (
                // 提交钮在页脚、表单在正文：form 属性把它接回表单，回车提交照常
                <button
                  type="submit"
                  form="ccode-review-pr-form"
                  disabled={prBusy || !prTitle.trim()}
                  className={primaryActionClass}
                >
                  {prBusy ? "创建中…" : prPushed ? "重试创建 PR" : "创建 PR"}
                </button>
              )}
            </>
          }
        >
          <form
            id="ccode-review-pr-form"
            onSubmit={(event) => {
              event.preventDefault();
              void submitPr();
            }}
          >
            {prUrl ? (
              <div className="mb-4">
                <NoticeBar className="mb-2">PR 已创建</NoticeBar>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void openUrl(prUrl)}
                    title={prUrl}
                    className="min-w-0 flex-1 truncate text-left text-sm text-l1 underline decoration-l4 underline-offset-2 hover:decoration-l1"
                  >
                    {prUrl}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(prUrl).then(() => {
                        setPrCopied(true);
                        window.setTimeout(() => setPrCopied(false), 1500);
                      });
                    }}
                    className="shrink-0 rounded-sm px-2 py-0.5 text-xs text-l2 hover:bg-hover"
                  >
                    {prCopied ? "已复制" : "复制"}
                  </button>
                </div>
              </div>
            ) : (
              <>
                <label className="mb-3 block text-sm">
                  <span className="mb-1 block text-xs text-l3">标题</span>
                  <input
                    autoFocus
                    required
                    value={prTitle}
                    onChange={(event) => setPrTitle(event.target.value)}
                    className={fieldClass}
                  />
                </label>
                <label className="block text-sm">
                  <span className="mb-1 flex items-center justify-between">
                    <span className="text-xs text-l3">描述</span>
                    <button
                      type="button"
                      onClick={() => void draftPr()}
                      disabled={prDrafting}
                      title="AI 起草 PR 描述"
                      className="rounded-sm px-2 py-0.5 text-xs text-l2 hover:bg-hover disabled:opacity-50"
                    >
                      {prDrafting ? "◈ 起草中…" : "◈ AI 起草"}
                    </button>
                  </span>
                  <textarea
                    value={prBody}
                    onChange={(event) => setPrBody(event.target.value)}
                    placeholder="留空自动生成提交摘要"
                    className={`${fieldClass} h-24 resize-y`}
                  />
                </label>
                {error && <InlineNotice tone="err" className="mb-3">{error}</InlineNotice>}
              </>
            )}
          </form>
        </Modal>
      )}

      {archiveOpen && diff && (
        <Modal
          open
          size="md"
          layer="overlay"
          title={hasUncommitted ? "提交并归档" : "归档工作区"}
          description={
            hasUncommitted
              ? `先将改动提交到 ${diff.branch}，再移除工作树；分支仍保留以便恢复。`
              : "worktree 会被移除，分支仍保留以便恢复。"
          }
          // 请求在途时 Esc / 点遮罩都不关，避免关框重开导致重复提交/归档
          dismissOnBackdrop={!busy}
          onClose={() => {
            if (!busy) setArchiveOpen(false);
          }}
          footer={
            <>
              <button
                type="button"
                onClick={() => setArchiveOpen(false)}
                disabled={busy}
                className={secondaryActionClass}
              >
                取消
              </button>
              <button
                type="submit"
                form="ccode-review-archive-form"
                disabled={busy}
                className={primaryActionClass}
              >
                {busy
                  ? "处理中…"
                  : hasUncommitted
                    ? "提交并归档"
                    : "归档工作区"}
              </button>
            </>
          }
        >
          <form
            id="ccode-review-archive-form"
            onSubmit={(event) => {
              event.preventDefault();
              void finish("archive");
            }}
          >
            {hasUncommitted && (
              <label className="block">
                <span className="mb-1 block text-xs text-l3">
                  这次改了什么（可留空，自动写一句）
                </span>
                <input
                  autoFocus
                  value={message}
                  onChange={(event) => setMessage(event.target.value)}
                  disabled={busy}
                  placeholder={`chore: 保存 ${diff.workspaceName}`}
                  className={fieldClass}
                />
              </label>
            )}
            {error && <InlineNotice tone="err" className="mb-3">{error}</InlineNotice>}
          </form>
        </Modal>
      )}
    </div>
  );
}
