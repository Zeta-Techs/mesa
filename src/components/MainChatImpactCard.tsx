/**
 * 科研主对话 S12 补料版本差异与下游影响清单状态卡（T17a / R4，验收 A37、A38）：
 * - 属于 Mesa 原生界面状态卡（显式标 `Mesa` 系统标识），绝不伪装为模型回答气泡、绝不写入任何 CLI 会话文件；
 * - 卡片与清单数字每次均经后端只读命令 `research_downstream_impact` 由原始数据现算，不缓存数字作为正式依据；
 * - 采纳前（`candidate_vs_formal`）：主对话锚定项目根正式篇数（如 104），单独展示候选差异（如「候选比正式多 15 篇，待审」）；
 * - 采纳后（`formal_vs_previous`）：
 *   1. 若缺少验收记录或 Git 历史提交不可读，明确显示「无法判断是否最新」与具体原因，不猜测；
 *   2. 对比成功时显示「正式清单 104 → 119：新增 15、补齐 2、删除 1」、需你确认的歧义项、
 *      按「精读笔记 / 大纲 / 稿件」分组的可展开影响清单（精确到文件与行号，支持点开定位），
 *      以及默认只勾「精读新增」与「补读并复核」的跟进勾选项（仅记下选择供 T17b 建链消费，绝不伪装成已开工或静默改稿）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileText,
  GitCompareArrows,
} from "lucide-react";
import { shortVersionId } from "../acceptance-log";
import { subscribeAdoptionInviteChanged } from "../adoption-outcome";
import {
  sharedEvidenceJumpReturnStack,
  type LibraryPdfAssetSnapshot,
  type ProvenanceLinkRecord,
  type ViewReturnBookmark,
} from "../evidence-provenance";
import { auditProvenanceLinksOnMaterialUpdate } from "../research-checks";
import { IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import { isProjectMainKeyFor } from "../quick-chat";
import {
  createResearchFollowupChain,
  fetchResearchFollowupStatus,
  subscribeResearchFollowupChanged,
  type FollowupChainStatusDto,
} from "../research-followup";
import {
  fetchResearchDownstreamImpact,
  outlineRemovedCitations,
  readImpactFollowupSelection,
  resolveInitialCheckedOptionIds,
  subscribeResearchImpactChanged,
  writeImpactFollowupSelection,
  type ImpactGroupDto,
  type ImpactItemDto,
  type ResearchImpactReportDto,
} from "../research-impact";
import { safeListen } from "../safe-listen";
import { useAppStore } from "../store";
import type { ProjectDto } from "../types";
import { requestResearchSignoff } from "../research-signoff-request";
import { resolveProjectEntryRoute } from "../workspace-flow";
import {
  compactPrimaryActionClass,
  quietActionClass,
  secondaryActionClass,
} from "./PageFrame";
import FollowupChainStatusPanel from "./FollowupChainStatusPanel";

function joinProjectRelPath(projectRoot: string, relPath: string): string {
  if (/^(?:[a-zA-Z]:[\\/]|\/)/.test(relPath)) return relPath;
  const sep = projectRoot.includes("\\") && !projectRoot.includes("/") ? "\\" : "/";
  const cleanRoot = projectRoot.replace(/[\\/]+$/, "");
  const cleanRel = relPath.replace(/^[\\/]+/, "");
  return `${cleanRoot}${sep}${sep === "\\" ? cleanRel.replace(/\//g, "\\") : cleanRel}`;
}

function itemKindLabel(kind: string, advisoryOnly: boolean): { text: string; tone: string } {
  if (advisoryOnly || kind === "manual_review_advisory") {
    return { text: "建议人工复核", tone: "bg-inset text-l3" };
  }
  switch (kind) {
    case "added_need_read":
      return { text: "新增待补读", tone: "bg-ok/40 text-ok-text" };
    case "completed_need_reread":
      return { text: "补齐待复核", tone: "bg-cta-pill/75 text-cta-pill-text" };
    case "removed_residual":
      return { text: "已删残留", tone: "bg-warn/45 text-warn-text" };
    case "removed_citation":
      return { text: "已删仍被引用", tone: "bg-err/45 text-err-text" };
    case "number_changed":
      return { text: "数字对不上", tone: "bg-err/45 text-err-text" };
    case "figure_source_removed":
      return { text: "图用了已删文献", tone: "bg-err/45 text-err-text" };
    case "figure_data_changed":
      return { text: "图的数据变了", tone: "bg-warn/45 text-warn-text" };
    case "missing_file":
      return { text: "文件缺失/已改名", tone: "bg-warn/50 text-warn-text" };
    case "insufficient_evidence":
      return { text: "证据不足", tone: "bg-warn/45 text-warn-text" };
    default:
      return { text: "受影响项", tone: "bg-inset text-l2" };
  }
}

export default function MainChatImpactCard({
  cwd,
  tabId = null,
  reuseKey = null,
  active = true,
  onOpenFile,
  onActiveChange,
}: {
  cwd?: string | null;
  tabId?: string | null;
  reuseKey?: string | null;
  active?: boolean;
  onOpenFile?: (file: { path: string; root: string; line: number | null }) => void;
  onActiveChange?: (hasActiveCard: boolean) => void;
}) {
  const terminalRunInputs = useAppStore((s) => s.terminalRunInputs);
  const projectsVersion = useAppStore((s) => s.projectsVersion);
  const humanTasksTick = useAppStore((s) => s.humanTasksTick);

  const storeReuseKey = useMemo(
    () => (tabId ? (terminalRunInputs.find((r) => r.tabId === tabId)?.reuseKey ?? null) : null),
    [tabId, terminalRunInputs],
  );
  const effectiveReuseKey = reuseKey ?? storeReuseKey;
  const isMainChatKey = Boolean(
    cwd &&
      effectiveReuseKey &&
      effectiveReuseKey.startsWith("project-main:") &&
      isProjectMainKeyFor(effectiveReuseKey, cwd, IS_WINDOWS),
  );

  const [researchRoot, setResearchRoot] = useState<string | null>(null);
  const [report, setReport] = useState<ResearchImpactReportDto | null>(null);
  const [cardCollapsed, setCardCollapsed] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [checkedOptionIds, setCheckedOptionIds] = useState<string[]>([]);
  const [selectionSavedNotice, setSelectionSavedNotice] = useState<string | null>(null);
  const [dismissedForVersion, setDismissedForVersion] = useState(false);
  const [followupChain, setFollowupChain] = useState<FollowupChainStatusDto | null>(null);
  const [creatingChain, setCreatingChain] = useState(false);
  const [chainCreateError, setChainCreateError] = useState<string | null>(null);
  const [lastJumpOrigin, setLastJumpOrigin] = useState<{
    relFile: string;
    line: number | null;
  } | null>(null);
  const [returnBookmark, setReturnBookmark] = useState<ViewReturnBookmark | null>(null);

  const currentRootRef = useRef<string | null>(null);
  currentRootRef.current = researchRoot;
  const loadSeqRef = useRef(0);

  // 确认当前主对话归属已登记科研项目（随手聊、编程项目、普通子会话一律不挂载）
  useEffect(() => {
    let alive = true;
    if (!isMainChatKey || !cwd) {
      setResearchRoot(null);
      setReport(null);
      return;
    }
    void invoke<ProjectDto[] | null>("list_projects")
      .then((list) => {
        if (!alive) return;
        const safe = Array.isArray(list) ? list : [];
        const hit = safe.find((p) => samePath(p.path, cwd, IS_WINDOWS)) ?? null;
        if (hit && resolveProjectEntryRoute(hit).workKind === "research") {
          setResearchRoot(hit.path);
        } else {
          setResearchRoot(null);
          setReport(null);
        }
      })
      .catch(() => {
        if (alive) {
          setResearchRoot(null);
          setReport(null);
        }
      });
    return () => {
      alive = false;
    };
  }, [isMainChatKey, cwd, projectsVersion]);

  const reloadImpact = useCallback(async (targetRoot: string) => {
    const seq = ++loadSeqRef.current;
    const isStale = () =>
      seq !== loadSeqRef.current ||
      !currentRootRef.current ||
      !samePath(currentRootRef.current, targetRoot, IS_WINDOWS);

    const [nextReport, nextChain] = await Promise.all([
      fetchResearchDownstreamImpact(targetRoot).catch(() => null),
      fetchResearchFollowupStatus(targetRoot).catch(() => null),
    ]);
    if (isStale()) return;

    if (!nextReport || !nextReport.diff) {
      setReport(null);
      setFollowupChain(null);
      return;
    }

    const { diff } = nextReport;
    const shouldDisplay =
      (diff.mode === "candidate_vs_formal" && diff.hasChanges) ||
      (diff.mode === "formal_vs_previous" &&
        ((diff.freshness === "compared" && diff.hasChanges) ||
          diff.freshness === "unknown"));

    if (!shouldDisplay) {
      setReport(null);
      return;
    }

    setReport(nextReport);

    if (diff.mode === "formal_vs_previous" && diff.freshness === "compared") {
      const matchedChain =
        nextChain &&
        (!nextChain.sourceVersionId ||
          !diff.currentVersionId ||
          nextChain.sourceVersionId === diff.currentVersionId)
          ? nextChain
          : null;
      setFollowupChain(matchedChain);
      setChainCreateError(null);
      const saved = readImpactFollowupSelection(
        targetRoot,
        diff.currentVersionId ?? null,
        IS_WINDOWS,
      );
      setDismissedForVersion(Boolean(saved?.dismissed));
      const initialIds = matchedChain
        ? matchedChain.selectedOptionIds
        : resolveInitialCheckedOptionIds(nextReport.followupOptions, saved);
      setCheckedOptionIds(initialIds);
      if (saved?.confirmed && !matchedChain) {
        const pickedLabels = nextReport.followupOptions
          .filter((o) => initialIds.includes(o.id))
          .map((o) => o.label);
        setSelectionSavedNotice(
          pickedLabels.length > 0
            ? `已记下所选跟进范围（${pickedLabels.join("、")}）；点击「按所选范围建立跟进链」即可按序跟进，当前未启动后台任务。`
            : "已记下「暂不启动下游跟进」选择；当前未启动后台任务。",
        );
      } else {
        setSelectionSavedNotice(null);
      }
      setExpandedGroups((prev) => {
        const next: Record<string, boolean> = { ...prev };
        for (const grp of nextReport.groups) {
          if (next[grp.key] === undefined) {
            const hasDirectHit = grp.items.some((i) => !i.advisoryOnly);
            next[grp.key] = hasDirectHit && grp.items.length <= 8;
          }
        }
        return next;
      });
    } else {
      setFollowupChain(null);
      setChainCreateError(null);
      setDismissedForVersion(false);
      setSelectionSavedNotice(null);
    }
  }, []);

  useEffect(() => {
    if (!researchRoot || !active) return;
    void reloadImpact(researchRoot);
  }, [researchRoot, active, humanTasksTick, projectsVersion, reloadImpact]);

  // 稿件、数据和工作区可能在离开这段时间被改过：卡片重新出现（切回标签或页面）、窗口重新获得焦点时重读一次
  const [cardEl, setCardEl] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!researchRoot || !active || !cardEl) return;
    let shown = true;
    const refresh = () => {
      if (shown) void reloadImpact(researchRoot);
    };
    window.addEventListener("focus", refresh);
    const io =
      typeof IntersectionObserver === "undefined"
        ? null
        : new IntersectionObserver((entries) => {
            const next = entries[entries.length - 1]?.isIntersecting ?? false;
            if (next === shown) return;
            shown = next;
            refresh();
          });
    io?.observe(cardEl);
    return () => {
      window.removeEventListener("focus", refresh);
      io?.disconnect();
    };
  }, [researchRoot, active, cardEl, reloadImpact]);

  useEffect(() => {
    if (!researchRoot) return;
    const unsubInvite = subscribeAdoptionInviteChanged((changedRoot) => {
      if (samePath(changedRoot, researchRoot, IS_WINDOWS)) {
        void reloadImpact(researchRoot);
      }
    });
    const unsubImpact = subscribeResearchImpactChanged((changedRoot) => {
      if (samePath(changedRoot, researchRoot, IS_WINDOWS)) {
        void reloadImpact(researchRoot);
      }
    });
    const unsubFollowup = subscribeResearchFollowupChanged((changedRoot) => {
      if (samePath(changedRoot, researchRoot, IS_WINDOWS)) {
        void reloadImpact(researchRoot);
      }
    });
    const offPapers = safeListen<{ projectRoot?: string }>("inst-papers-changed", (e) => {
      if (!e.payload?.projectRoot || samePath(e.payload.projectRoot, researchRoot, IS_WINDOWS)) {
        void reloadImpact(researchRoot);
      }
    });
    const offRelay = safeListen<{ projectRoot?: string }>("inst-pdf-relayed", (e) => {
      if (!e.payload?.projectRoot || samePath(e.payload.projectRoot, researchRoot, IS_WINDOWS)) {
        void reloadImpact(researchRoot);
      }
    });
    const offWsArchived = safeListen<{ repoPath?: string }>("ws-archived", (e) => {
      if (!e.payload?.repoPath || samePath(e.payload.repoPath, researchRoot, IS_WINDOWS)) {
        void reloadImpact(researchRoot);
      }
    });
    return () => {
      unsubInvite();
      unsubImpact();
      unsubFollowup();
      offPapers();
      offRelay();
      offWsArchived();
    };
  }, [researchRoot, reloadImpact]);

  const showCard = Boolean(researchRoot && report && !dismissedForVersion);

  useEffect(() => {
    onActiveChange?.(showCard);
  }, [onActiveChange, showCard]);

  useEffect(() => {
    return () => {
      onActiveChange?.(false);
    };
  }, [onActiveChange]);

  if (!showCard || !researchRoot || !report) return null;

  const { diff } = report;
  const versionId = diff.currentVersionId ?? null;
  const shortVer = versionId ? shortVersionId(versionId) : "";
  const updatedBibKeys = [
    ...diff.added.map((r) => r.bibKey || r.recordKey),
    ...diff.completed.map((c) => c.target.bibKey || c.target.recordKey),
    ...diff.removed.map((r) => r.bibKey || r.recordKey),
  ].filter(Boolean);
  const updatedRecords = [...diff.added, ...diff.completed.map((c) => c.target)];
  const pdfByBibKey = new Map<string, string>();
  const libraryPdfs: LibraryPdfAssetSnapshot[] = [];
  for (const r of updatedRecords) {
    if (!r.pdf) continue;
    const key = r.bibKey || r.recordKey;
    if (key) pdfByBibKey.set(key, r.pdf);
    libraryPdfs.push({
      pdfPath: r.pdf,
      version: versionId ?? "current",
      sha256: "",
      totalPages: 0,
      doi: r.doi || null,
    });
  }
  const provenanceLinks: ProvenanceLinkRecord[] = [];
  for (const group of report.groups) {
    for (const item of group.items) {
      const bibKey = item.bibKey || item.recordKey;
      if (!bibKey) continue;
      const loc = item.locations[0];
      provenanceLinks.push({
        linkId: `${group.key}:${item.id}`,
        manuscript: {
          anchorId: `${group.key}:${item.id}`,
          filePath: loc?.file ?? group.key,
          version: versionId ?? "current",
          line: loc?.line ?? 1,
          requiresFulltextDetail: item.changeKind === "insufficient_evidence",
        },
        evidence: {
          bibKey,
          pdfPath: pdfByBibKey.get(bibKey) ?? null,
          boundVersion: diff.previousVersionId ?? versionId ?? "baseline",
          depth: item.changeKind === "insufficient_evidence" ? "abstract_only" : "fulltext",
        },
      });
    }
  }
  const provenanceAudit = auditProvenanceLinksOnMaterialUpdate({
    links: provenanceLinks,
    libraryPdfs,
    deliveredManuscripts: {},
    updatedBibKeys,
    isWindows: IS_WINDOWS,
  });
  const pendingVerifyCount = provenanceAudit.verdicts.filter(
    (v) => v.verdict.status === "pending_verify",
  ).length;

  function toggleGroup(key: string) {
    setExpandedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  function handleToggleOption(optionId: string, checked: boolean) {
    if (!researchRoot || !report) return;
    const nextIds = checked
      ? [...new Set([...checkedOptionIds, optionId])]
      : checkedOptionIds.filter((id) => id !== optionId);
    setCheckedOptionIds(nextIds);
    setSelectionSavedNotice(null);
    writeImpactFollowupSelection(
      researchRoot,
      versionId,
      {
        versionId: versionId ?? "current",
        selectedOptionIds: nextIds,
        confirmed: false,
        dismissed: false,
        updatedAt: new Date().toISOString(),
      },
      IS_WINDOWS,
    );
  }

  function handleConfirmSelection() {
    if (!researchRoot || !report) return;
    writeImpactFollowupSelection(
      researchRoot,
      versionId,
      {
        versionId: versionId ?? "current",
        selectedOptionIds: checkedOptionIds,
        confirmed: true,
        dismissed: false,
        updatedAt: new Date().toISOString(),
      },
      IS_WINDOWS,
    );
    const pickedLabels = report.followupOptions
      .filter((o) => checkedOptionIds.includes(o.id))
      .map((o) => o.label);
    setSelectionSavedNotice(
      pickedLabels.length > 0
        ? `已记下所选跟进范围（${pickedLabels.join("、")}）；点击「按所选范围建立跟进链」即可按序跟进，当前未启动后台任务，也不会修改任何稿件。`
        : "已记下「暂不跟进」选择；当前未启动后台任务。",
    );
  }

  async function handleCreateFollowupChain() {
    if (!researchRoot || !report || creatingChain) return;
    if (checkedOptionIds.length === 0) {
      handleConfirmSelection();
      return;
    }
    setCreatingChain(true);
    setChainCreateError(null);
    setSelectionSavedNotice(null);
    writeImpactFollowupSelection(
      researchRoot,
      versionId,
      {
        versionId: versionId ?? "current",
        selectedOptionIds: checkedOptionIds,
        confirmed: true,
        dismissed: false,
        updatedAt: new Date().toISOString(),
      },
      IS_WINDOWS,
    );
    try {
      const created = await createResearchFollowupChain(researchRoot, checkedOptionIds, {
        sourceVersionId: versionId,
      });
      setFollowupChain(created);
      // 建链时后端按现在的文件重算过范围，清单也跟着重读，免得上面写 3 段、下面写 4 段
      void reloadImpact(researchRoot);
    } catch (err) {
      setChainCreateError(String(err instanceof Error ? err.message : err));
    } finally {
      setCreatingChain(false);
    }
  }

  function handleDismissPostAdoption() {
    if (!researchRoot) return;
    writeImpactFollowupSelection(
      researchRoot,
      versionId,
      {
        versionId: versionId ?? "current",
        selectedOptionIds: checkedOptionIds,
        confirmed: Boolean(selectionSavedNotice),
        dismissed: true,
        updatedAt: new Date().toISOString(),
      },
      IS_WINDOWS,
    );
    setDismissedForVersion(true);
  }

  function openImpactLocation(relFile: string, line?: number | null) {
    if (!researchRoot) return;
    if (
      lastJumpOrigin &&
      (lastJumpOrigin.relFile !== relFile || lastJumpOrigin.line !== (line ?? null))
    ) {
      const bm = sharedEvidenceJumpReturnStack.pushOrigin({
        filePath: lastJumpOrigin.relFile,
        version: versionId ?? "current",
        line: lastJumpOrigin.line ?? 1,
        cellAnchor: null,
        scrollTop: 0,
        selectionText: null,
      });
      setReturnBookmark(bm);
    }
    setLastJumpOrigin({ relFile, line: line ?? null });
    const absPath = joinProjectRelPath(researchRoot, relFile);
    if (onOpenFile) {
      onOpenFile({ path: absPath, root: researchRoot, line: line ?? null });
      return;
    }
    useAppStore.getState().setPreviewReq({
      path: absPath,
      name: relFile.split(/[\\/]/).pop() ?? relFile,
      root: researchRoot,
      line: line ?? undefined,
    });
  }

  function popBackToPreviousImpactLocation() {
    if (!researchRoot) return;
    const prev = sharedEvidenceJumpReturnStack.popReturnLocation();
    setReturnBookmark(sharedEvidenceJumpReturnStack.peekLatest());
    if (!prev) return;
    setLastJumpOrigin({ relFile: prev.filePath, line: prev.line });
    const absPath = joinProjectRelPath(researchRoot, prev.filePath);
    if (onOpenFile) {
      onOpenFile({ path: absPath, root: researchRoot, line: prev.line });
      return;
    }
    useAppStore.getState().setPreviewReq({
      path: absPath,
      name: prev.filePath.split(/[\\/]/).pop() ?? prev.filePath,
      root: researchRoot,
      line: prev.line,
    });
  }

  function renderImpactItem(item: ImpactItemDto) {
    const tag = itemKindLabel(item.changeKind, item.advisoryOnly);
    return (
      <li
        key={item.id}
        data-impact-item={item.id}
        data-impact-change-kind={item.changeKind}
        className="space-y-1 rounded-md border border-hairline bg-canvas/80 px-2.5 py-2"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <span className={`rounded px-1.5 py-0.5 text-micro font-medium ${tag.tone}`}>
            {tag.text}
          </span>
          <span className="font-medium text-l1">{item.title}</span>
        </div>
        <p className="text-micro leading-relaxed text-l3">{item.basis}</p>
        {item.locations.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            {item.locations.map((loc, idx) => {
              const locLabel = loc.line ? `${loc.file}:${loc.line}（第 ${loc.line} 行）` : loc.file;
              return loc.exists ? (
                <button
                  key={`${loc.file}-${loc.line ?? 0}-${idx}`}
                  type="button"
                  data-impact-file-link={loc.file}
                  data-impact-file-line={loc.line ? String(loc.line) : ""}
                  onClick={() => openImpactLocation(loc.file, loc.line)}
                  className="inline-flex items-center gap-1 rounded border border-field bg-strip px-2 py-0.5 font-mono text-micro text-l2 transition-colors hover:bg-hover hover:text-l1"
                  title={loc.snippet ? `${locLabel} — ${loc.snippet}` : `打开 ${locLabel}`}
                >
                  <FileText size={10} aria-hidden="true" />
                  <span>{locLabel}</span>
                </button>
              ) : (
                <span
                  key={`${loc.file}-missing-${idx}`}
                  data-impact-file-missing={loc.file}
                  className="inline-flex items-center gap-1 rounded border border-warn-text/30 bg-warn/25 px-2 py-0.5 font-mono text-micro text-warn-text"
                >
                  <AlertTriangle size={10} aria-hidden="true" />
                  <span>{loc.file}（文件不存在或已改名）</span>
                </span>
              );
            })}
          </div>
        )}
      </li>
    );
  }

  function renderImpactGroup(group: ImpactGroupDto) {
    const expanded = Boolean(expandedGroups[group.key]);
    return (
      <div
        key={group.key}
        data-impact-group={group.key}
        className="rounded-lg border border-hairline bg-inset/35"
      >
        <button
          type="button"
          data-impact-group-toggle={group.key}
          onClick={() => toggleGroup(group.key)}
          disabled={group.items.length === 0}
          className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs hover:bg-hover/40 disabled:cursor-default disabled:hover:bg-transparent"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            {group.items.length > 0 ? (
              expanded ? (
                <ChevronDown size={13} className="shrink-0 text-l3" aria-hidden="true" />
              ) : (
                <ChevronRight size={13} className="shrink-0 text-l3" aria-hidden="true" />
              )
            ) : (
              <span className="inline-block w-[13px] shrink-0" aria-hidden="true" />
            )}
            <span className="shrink-0 font-medium text-l1">{group.label}</span>
            <span className="truncate text-micro text-l3">· {group.summary}</span>
          </div>
          <span className="shrink-0 tabular-nums text-micro text-l3">
            {group.items.length} 项
          </span>
        </button>
        {expanded && group.items.length > 0 && (
          <ul className="space-y-1.5 border-t border-hairline px-3 py-2">
            {group.items.map(renderImpactItem)}
          </ul>
        )}
      </div>
    );
  }

  // 1. 采纳前：正式数保持不变，单独显示候选差异
  if (diff.mode === "candidate_vs_formal") {
    return (
      <div ref={setCardEl} data-research-impact-wrap="1" className="relative z-10 shrink-0 px-4 pt-2">
        <div className="ccode-chat-column mx-auto w-full">
          <section
            data-research-impact-card="1"
            data-mesa-system-card="1"
            data-impact-phase="pre_adoption"
            data-impact-formal-count={String(diff.formalCount)}
            aria-label="补料候选与正式版本差异"
            className="space-y-2 rounded-xl border border-hairline ccode-well px-3.5 py-2.5 text-xs text-l2"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded bg-inset px-1.5 py-0.5 font-mono text-micro font-medium text-l2">
                  Mesa
                </span>
                {(provenanceAudit.affectedAnchorIds.length > 0 || pendingVerifyCount > 0) && (
                  <span
                    data-testid="r27-provenance-audit-badge"
                    className="rounded bg-warn/45 px-1.5 py-0.5 text-micro text-warn-text"
                    title="新材料到达仅生成待复核提示，已交付/已采纳正式稿件字节未被自动改写"
                  >
                    证据溯源：{pendingVerifyCount > 0 ? `${pendingVerifyCount} 处待核对` : `${provenanceAudit.affectedAnchorIds.length} 处锚点受影响`}（原稿零自动改写）
                  </span>
                )}
                <span className="rounded bg-warn/45 px-1.5 py-0.5 text-micro font-medium text-warn-text">
                  补料候选待审
                </span>
                <span className="tabular-nums font-medium text-l1">
                  当前正式清单 {diff.formalCount} 篇
                </span>
                <span
                  data-impact-candidate-diff="1"
                  className="tabular-nums text-warn-text"
                >
                  · {diff.headline}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setCardCollapsed((v) => !v)}
                className={quietActionClass}
              >
                {cardCollapsed ? "展开" : "收起"}
              </button>
            </div>
            {!cardCollapsed && (
              <>
                <div className="flex flex-wrap items-center gap-2 text-micro text-l3">
                  <span>候选副本纳入 {diff.candidateCount ?? 0} 篇</span>
                  <span>· 新增 {diff.added.length}</span>
                  {diff.completed.length > 0 && <span>· 补齐全文 {diff.completed.length}</span>}
                  {diff.removed.length > 0 && <span>· 删除 {diff.removed.length}</span>}
                  {diff.ambiguous.length > 0 && (
                    <span className="text-warn-text">· 需你确认 {diff.ambiguous.length}</span>
                  )}
                </div>
                <p className="text-micro text-l3">
                  采纳前下游步骤（精读笔记、大纲、初稿）继续使用正式清单（{diff.formalCount} 篇），审阅并保存进项目后才切换正式版本并生成影响清单。
                </p>
                <div className="flex items-center gap-2 pt-0.5">
                  <button
                    type="button"
                    data-impact-open-signoff="1"
                    onClick={() =>
                      requestResearchSignoff({
                        projectRoot: researchRoot,
                        stepName: diff.stepName,
                        workspaceName: diff.workspaceName,
                        worktreePath: diff.candidateWorktreePath,
                      })
                    }
                    className={secondaryActionClass}
                  >
                    去审阅候选
                  </button>
                </div>
              </>
            )}
          </section>
        </div>
      </div>
    );
  }

  // 2. 无法读取上一版正式清单：明确显示「无法判断是否最新」与原因，绝不猜测
  if (diff.freshness === "unknown") {
    return (
      <div ref={setCardEl} data-research-impact-wrap="1" className="relative z-10 shrink-0 px-4 pt-2">
        <div className="ccode-chat-column mx-auto w-full">
          <section
            data-research-impact-card="1"
            data-mesa-system-card="1"
            data-impact-phase="unknown_freshness"
            data-impact-freshness="unknown"
            data-impact-formal-count={String(diff.formalCount)}
            aria-label="版本状态无法判断是否最新"
            className="space-y-2 rounded-xl border border-warn-text/30 ccode-well px-3.5 py-2.5 text-xs text-l2"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded bg-inset px-1.5 py-0.5 font-mono text-micro font-medium text-l2">
                  Mesa
                </span>
                {(provenanceAudit.affectedAnchorIds.length > 0 || pendingVerifyCount > 0) && (
                  <span
                    data-testid="r27-provenance-audit-badge"
                    className="rounded bg-warn/45 px-1.5 py-0.5 text-micro text-warn-text"
                    title="新材料到达仅生成待复核提示，已交付/已采纳正式稿件字节未被自动改写"
                  >
                    证据溯源：{pendingVerifyCount > 0 ? `${pendingVerifyCount} 处待核对` : `${provenanceAudit.affectedAnchorIds.length} 处锚点受影响`}（原稿零自动改写）
                  </span>
                )}
                <span className="inline-flex items-center gap-1 rounded bg-warn/50 px-1.5 py-0.5 text-micro font-medium text-warn-text">
                  <AlertTriangle size={11} aria-hidden="true" />
                  无法判断是否最新
                </span>
                <span className="tabular-nums text-l1">
                  当前正式清单 {diff.formalCount} 篇
                </span>
              </div>
              <button
                type="button"
                onClick={() => setCardCollapsed((v) => !v)}
                className={quietActionClass}
              >
                {cardCollapsed ? "展开" : "收起"}
              </button>
            </div>
            {!cardCollapsed && (
              <p data-impact-unknown-reason="1" className="text-micro leading-relaxed text-l3">
                原因：{diff.freshnessReason || "缺少上一版正式清单记录，系统不会猜测差异"}
              </p>
            )}
          </section>
        </div>
      </div>
    );
  }

  // 选了「只改受影响的几段」、初稿这一项还没验收时，提醒先改大纲
  const revisionStep = followupChain?.steps.find((s) => s.scopeMode === "draft_local_revision");
  const outlineFirst =
    checkedOptionIds.includes("revise_affected_passages") && revisionStep?.status !== "done"
      ? outlineRemovedCitations(report)
      : [];

  // 3. 采纳后：正式版本差异 + 需你确认歧义 + 按笔记/大纲/稿件分组影响清单 + 跟进范围勾选
  return (
    <div ref={setCardEl} data-research-impact-wrap="1" className="relative z-10 shrink-0 px-4 pt-2">
      <div className="ccode-chat-column mx-auto w-full">
        <section
          data-research-impact-card="1"
          data-mesa-system-card="1"
          data-impact-phase="post_adoption"
          data-impact-formal-count={String(diff.formalCount)}
          aria-label="补料版本差异与下游影响清单"
          className="space-y-2.5 rounded-xl border border-hairline ccode-well px-3.5 py-3 text-xs text-l2"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded bg-inset px-1.5 py-0.5 font-mono text-micro font-medium text-l2">
                  Mesa
                </span>
                {(provenanceAudit.affectedAnchorIds.length > 0 || pendingVerifyCount > 0) && (
                  <span
                    data-testid="r27-provenance-audit-badge"
                    className="rounded bg-warn/45 px-1.5 py-0.5 text-micro text-warn-text"
                    title="新材料到达仅生成待复核提示，已交付/已采纳正式稿件字节未被自动改写"
                  >
                    证据溯源：{pendingVerifyCount > 0 ? `${pendingVerifyCount} 处待核对` : `${provenanceAudit.affectedAnchorIds.length} 处锚点受影响`}（原稿零自动改写）
                  </span>
                )}
                <span className="inline-flex items-center gap-1 rounded bg-ok/40 px-1.5 py-0.5 text-micro font-medium text-ok-text">
                  <GitCompareArrows size={11} aria-hidden="true" />
                  补料影响清单
                </span>
                {shortVer && (
                  <span className="font-mono text-micro text-l3">· {shortVer}</span>
                )}
              </div>
              <p
                data-impact-headline="1"
                className="tabular-nums text-sm font-medium text-l1"
              >
                {diff.headline}
              </p>
              {report.reuseUnchangedNote && (
                <p data-impact-reuse-note="1" className="text-micro text-l3">
                  {report.reuseUnchangedNote}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={() => setCardCollapsed((v) => !v)}
              className={quietActionClass}
            >
              {cardCollapsed ? "展开" : "收起"}
            </button>
          </div>

          {!cardCollapsed && (
            <>
              {diff.ambiguous.length > 0 && (
                <div
                  data-impact-ambiguous="1"
                  className="space-y-1.5 rounded-lg border border-warn-text/30 bg-warn/25 p-2.5"
                >
                  <p className="inline-flex items-center gap-1 text-micro font-medium text-warn-text">
                    <AlertTriangle size={12} aria-hidden="true" />
                    需你确认（{diff.ambiguous.length} 条记录存在标识冲突或仅标题/文件名相近，未自动合并）
                  </p>
                  <ul className="space-y-1 text-micro text-l2">
                    {diff.ambiguous.map((amb, idx) => (
                      <li
                        key={`${amb.kind}-${idx}`}
                        data-impact-ambiguous-item={amb.kind}
                        className="rounded border border-warn-text/30 bg-canvas/75 px-2 py-1.5"
                      >
                        <p className="font-medium text-l1">{amb.reason}</p>
                        <p className="mt-0.5 font-mono text-l3">
                          上一版：{amb.base?.recordKey || "—"}
                          {amb.base?.bibKey ? ` (@${amb.base.bibKey})` : ""}
                          {" → "}
                          当前版：{amb.target?.recordKey || "—"}
                          {amb.target?.bibKey ? ` (@${amb.target.bibKey})` : ""}
                        </p>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-micro font-medium text-l3">
                    下游影响清单（只读核对，不自动改动任何笔记、大纲或稿件）
                  </p>
                  {returnBookmark && (
                    <button
                      type="button"
                      data-impact-return-prev="1"
                      onClick={popBackToPreviousImpactLocation}
                      className={quietActionClass}
                    >
                      返回上一位置（{returnBookmark.filePath}:{returnBookmark.line}）
                    </button>
                  )}
                </div>
                {report.groups.map(renderImpactGroup)}
              </div>

              {report.followupOptions.length > 0 && (
                <div
                  data-impact-followup-section="1"
                  className="space-y-2 rounded-lg border border-hairline bg-canvas/65 p-2.5"
                >
                  <p className="text-micro font-medium text-l2">建议的跟进项（勾选要处理的范围）</p>
                  <div className="space-y-1.5">
                    {report.followupOptions.map((opt) => {
                      const checked = checkedOptionIds.includes(opt.id);
                      return (
                        <label
                          key={opt.id}
                          className="flex cursor-pointer items-start gap-2 rounded px-1.5 py-1 hover:bg-hover/40"
                        >
                            <input
                              type="checkbox"
                              data-impact-option={opt.id}
                              checked={checked}
                              disabled={Boolean(
                                followupChain && followupChain.chainStatus === "active",
                              )}
                              onChange={(e) => handleToggleOption(opt.id, e.target.checked)}
                              className="mt-0.5 size-3.5 accent-[var(--color-cta)] disabled:opacity-60"
                            />
                          <span className="min-w-0 flex-1">
                            <span className="font-medium text-l1">{opt.label}</span>
                            <span className="ml-1.5 text-micro text-l3">{opt.description}</span>
                          </span>
                        </label>
                      );
                    })}
                  </div>

                  {outlineFirst.length > 0 && (
                    <div
                      data-impact-outline-first="1"
                      className="space-y-1.5 rounded border border-warn-text/30 bg-warn/30 px-2.5 py-1.5 text-micro text-warn-text"
                    >
                      <p className="flex items-start gap-1.5">
                        <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
                        <span>
                          大纲还引用着已移出的文献：
                          {outlineFirst
                            .slice(0, 3)
                            .map((c) => (c.line ? `${c.key}（第 ${c.line} 行）` : c.key))
                            .join("、")}
                          {outlineFirst.length > 3 ? ` 等 ${outlineFirst.length} 篇` : ""}
                          。初稿保存前会按大纲核对拟引用的文献，只改初稿可能存不进项目，建议先改大纲。
                        </span>
                      </p>
                      <button
                        type="button"
                        data-impact-open-outline="1"
                        onClick={() => openImpactLocation(outlineFirst[0]!.file, outlineFirst[0]!.line)}
                        className={secondaryActionClass}
                      >
                        先改大纲
                      </button>
                    </div>
                  )}

                  {selectionSavedNotice && (
                    <div
                      data-impact-t17b-notice="1"
                      className="flex items-start gap-1.5 rounded border border-hairline bg-inset/60 px-2.5 py-1.5 text-micro text-l2"
                    >
                      <CheckCircle2 size={12} className="mt-0.5 shrink-0 text-done" aria-hidden="true" />
                      <span>{selectionSavedNotice}</span>
                    </div>
                  )}

                  {chainCreateError && (
                    <div
                      data-impact-chain-error="1"
                      className="flex items-start gap-1.5 rounded border border-err-text/30 bg-err/30 px-2.5 py-1.5 text-micro text-err-text"
                    >
                      <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
                      <span>{chainCreateError}</span>
                    </div>
                  )}

                  {followupChain ? (
                    <FollowupChainStatusPanel
                      projectRoot={researchRoot}
                      chain={followupChain}
                      impact={report}
                      onChainUpdated={setFollowupChain}
                    />
                  ) : (
                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      <button
                        type="button"
                        data-impact-create-chain="1"
                        disabled={creatingChain || checkedOptionIds.length === 0}
                        onClick={() => void handleCreateFollowupChain()}
                        className={compactPrimaryActionClass}
                      >
                        {creatingChain ? "建立跟进链中…" : "按所选范围建立跟进链"}
                      </button>
                      <button
                        type="button"
                        data-impact-confirm-selection="1"
                        disabled={creatingChain}
                        onClick={handleConfirmSelection}
                        className={secondaryActionClass}
                      >
                        仅记下勾选
                      </button>
                      <button
                        type="button"
                        data-impact-dismiss="1"
                        onClick={handleDismissPostAdoption}
                        className={quietActionClass}
                      >
                        稍后收起
                      </button>
                    </div>
                  )}

                  {followupChain && (
                    <div className="flex items-center justify-end pt-0.5">
                      <button
                        type="button"
                        data-impact-dismiss="1"
                        onClick={handleDismissPostAdoption}
                        className={quietActionClass}
                      >
                        收起卡片
                      </button>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
