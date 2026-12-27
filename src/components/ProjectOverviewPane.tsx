/**
 * 右栏「项目概览」可扩展面板（T18 / R4，验收 A41，预留阶段 B R28 跨项目计划/通知/诊断扩展）：
 * - 入口：对话顶栏的整体进度（ResearchProgressButton）、右栏顶条「＋ → 概览」或右栏空态启动页；
 * - 分区展示：研究/项目目标、整体进度（ProjectProgressSection：整条流程逐步列出）、文献数（复用 T05 `useResearchChecklist`）、
 *   最近决定（仅已确认记录与验收台账，不含模型推测）、需重核成果（复用 T17a `research_downstream_impact`）、
 *   定时任务（带时区下次运行、上次结果、AI/联网/费用标识与漏跑报告）、人工事项；
 * - 每行点击在当前工作空间直达对应文件、人工事项或定时结果子视图，关闭后回到概览原处；
 * - 处理人工事项或定时结果后向主对话写入一条 T11 原生 Mesa 状态回执（不写 CLI 会话文件）；
 * - 绝不抢占主对话输入框焦点、绝不覆盖用户正在编辑的草稿，不包含全局 Token 用量与活跃度热力图。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  ArrowLeft,
  CalendarClock,
  ChevronRight,
  FileText,
  LayoutList,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import { stepOutputFiles } from "../flow-resume";
import { IS_WINDOWS } from "../hotkeys";
import { buildUnifiedScheduleTodoAndDiagReport } from "../inbox-aggregate";
import { samePath } from "../path-utils";
import {
  buildOverviewActionReceiptInput,
  buildProjectOverviewModel,
  type OverviewRowTarget,
  type ProjectMemoryEntryLite,
  type ProjectOverviewRow,
  type ProjectOverviewSection,
} from "../project-overview";
import {
  fetchResearchDownstreamImpact,
  subscribeResearchImpactChanged,
  type ResearchImpactReportDto,
} from "../research-impact";
import { safeListen } from "../safe-listen";
import {
  extractUnackedMissedRun,
  formatNextRunWithTimeZone,
} from "../schedule-draft";
import { skipReasonText } from "../schedule-tasks";
import { useAppStore } from "../store";
import type {
  AcceptanceLogEntryDto,
  HumanTaskStateDto,
  Profile,
  ProjectConfigReadDto,
  ProjectDto,
  ScheduleDto,
  WorkspaceDto,
} from "../types";
import {
  notifyProjectChecklistChanged,
  requestResearchPaneTab,
  useResearchChecklist,
} from "../use-research-checklist";
import { requestResearchSignoff } from "../research-signoff-request";
import { triggerMainChatFollowupCheck } from "./MainChatReceiptCards";
import ProjectProgressSection from "./ProjectProgressSection";
import {
  compactPrimaryActionClass,
  fieldClass,
  quietActionClass,
  secondaryActionClass,
} from "./PageFrame";

interface WatchReviewEntryLite {
  id: string;
  title: string;
  authors: string;
  journal: string;
  pubDate: string | null;
  url: string;
  relevance: string;
  zhSummary: string;
  decision: string;
}

interface ReadDocPreview {
  text?: string | null;
  content?: string | null;
}

type OverviewSubView =
  | {
      kind: "file_inline";
      relPath: string;
      absPath: string;
      line: number | null;
      previewText: string | null;
    }
  | {
      kind: "human_task";
      step: string;
      title: string;
      targetRelPath: string | null;
    }
  | {
      kind: "schedule";
      scheduleId: string;
      runId: string | null;
    };

function joinProjectPath(root: string, rel: string, isWin: boolean): string {
  const cleanRoot = root.replace(/[\\/]+$/, "");
  const cleanRel = rel.replace(/^[\\/]+/, "");
  const sep = isWin || cleanRoot.includes("\\") ? "\\" : "/";
  return `${cleanRoot}${sep}${sep === "\\" ? cleanRel.replace(/\//g, "\\") : cleanRel}`;
}

export default function ProjectOverviewPane({
  projectRoot,
  active = true,
  now,
  timeZone = null,
  extraSections,
  onOpenFile,
  onOpenResearchChecklist,
  onOpenSchedules,
}: {
  projectRoot: string;
  active?: boolean;
  now?: Date;
  timeZone?: string | null;
  extraSections?: readonly ProjectOverviewSection[];
  onOpenFile?: (file: { path: string; root: string; line: number | null; fromOverview?: boolean }) => void;
  onOpenResearchChecklist?: (tab: "tasks" | "signoff") => void;
  onOpenSchedules?: () => void;
}) {
  const projectsVersion = useAppStore((s) => s.projectsVersion);
  const humanTasksTick = useAppStore((s) => s.humanTasksTick);
  const storeProfiles = useAppStore((s) => s.profiles);
  const [fallbackProfiles, setFallbackProfiles] = useState<Profile[]>([]);
  const profiles = storeProfiles.length > 0 ? storeProfiles : fallbackProfiles;

  const { snapshot: checklist, refresh: refreshChecklist } = useResearchChecklist(projectRoot, {
    enabled: active,
  });

  const [project, setProject] = useState<ProjectDto | null>(null);
  const [cfgRead, setCfgRead] = useState<ProjectConfigReadDto | null>(null);
  const [taskBookText, setTaskBookText] = useState<string | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceDto[]>([]);
  const [memoryEntries, setMemoryEntries] = useState<ProjectMemoryEntryLite[]>([]);
  const [acceptanceLog, setAcceptanceLog] = useState<AcceptanceLogEntryDto[]>([]);
  const [impactReport, setImpactReport] = useState<ResearchImpactReportDto | null>(null);
  const [schedules, setSchedules] = useState<ScheduleDto[]>([]);
  const [humanTasks, setHumanTasks] = useState<HumanTaskStateDto[]>([]);
  const [existingFiles, setExistingFiles] = useState<ReadonlySet<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState(false);

  const [subView, setSubView] = useState<OverviewSubView | null>(null);
  const [expandedSections, setExpandedSections] = useState<ReadonlySet<string>>(new Set());
  const toggleSection = (id: string) =>
    setExpandedSections((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const [lastOpenedFileBanner, setLastOpenedFileBanner] = useState<{
    relPath: string;
    line: number | null;
  } | null>(null);

  // 子视图本地编辑草稿（后台刷新时绝不被覆盖）
  const [localTaskNoteByKey, setLocalTaskNoteByKey] = useState<Record<string, string>>({});
  const [watchEntries, setWatchEntries] = useState<WatchReviewEntryLite[]>([]);
  const [watchLoading, setWatchLoading] = useState(false);
  const [confirmingAdoptRunId, setConfirmingAdoptRunId] = useState<string | null>(null);

  const loadSeqRef = useRef(0);
  const receiptNonceRef = useRef(0);
  const currentRootRef = useRef(projectRoot);
  currentRootRef.current = projectRoot;

  useEffect(() => {
    if (storeProfiles.length > 0) return;
    let alive = true;
    void invoke<Profile[] | null>("list_profiles")
      .then((list) => {
        if (alive && Array.isArray(list)) setFallbackProfiles(list);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [storeProfiles.length]);

  const reloadOverviewData = useCallback(
    async (opts?: { showSpinner?: boolean }) => {
      const targetRoot = currentRootRef.current;
      if (!targetRoot) return;
      const seq = ++loadSeqRef.current;
      if (opts?.showSpinner) setLoading(true);

      const taskMdAbs = joinProjectPath(targetRoot, "TASK.md", IS_WINDOWS);
      const [
        projList,
        cfgRes,
        taskDocRes,
        wsRes,
        memRes,
        accRes,
        impactRes,
        schedRes,
        htRes,
      ] = await Promise.all([
        invoke<ProjectDto[] | null>("list_projects").catch(() => null),
        invoke<ProjectConfigReadDto | null>("read_project_config", { path: targetRoot }).catch(
          () => null,
        ),
        invoke<ReadDocPreview | string | null>("read_file_preview", {
          path: taskMdAbs,
          root: targetRoot,
        }).catch(() => null),
        invoke<WorkspaceDto[] | null>("list_workspaces").catch(() => null),
        invoke<{ entries?: ProjectMemoryEntryLite[] } | null>("project_memory_read", {
          path: targetRoot,
        }).catch(() => null),
        invoke<AcceptanceLogEntryDto[] | null>("read_acceptance_log", { path: targetRoot }).catch(
          () => null,
        ),
        fetchResearchDownstreamImpact(targetRoot).catch(() => null),
        invoke<ScheduleDto[] | null>("list_schedules").catch(() => null),
        invoke<HumanTaskStateDto[] | null>("list_human_task_states", {
          projectRoot: targetRoot,
        }).catch(() => null),
      ]);

      if (seq !== loadSeqRef.current || !samePath(currentRootRef.current, targetRoot, IS_WINDOWS)) {
        return;
      }

      const matchedProj = Array.isArray(projList)
        ? (projList.find((p) => samePath(p.path, targetRoot, IS_WINDOWS)) ?? null)
        : null;
      setProject(matchedProj);
      setCfgRead(cfgRes);
      const parsedTaskText =
        typeof taskDocRes === "string"
          ? taskDocRes
          : (taskDocRes?.text ?? taskDocRes?.content ?? null);
      setTaskBookText(parsedTaskText);
      setWorkspaces(Array.isArray(wsRes) ? wsRes : []);
      setMemoryEntries(Array.isArray(memRes?.entries) ? memRes!.entries! : []);
      setAcceptanceLog(Array.isArray(accRes) ? accRes : []);
      setImpactReport(impactRes);
      setSchedules(Array.isArray(schedRes) ? schedRes : []);
      setHumanTasks(Array.isArray(htRes) ? htRes : []);
      const outputs = await invoke<{ path: string }[] | null>("existing_files", {
        cwd: targetRoot, paths: stepOutputFiles(cfgRes?.config.steps ?? []),
      }).catch(() => null);
      if (seq !== loadSeqRef.current) return;
      setExistingFiles(new Set((outputs ?? []).map((file) => file.path)));
      setLoading(false);
    },
    [],
  );

  useEffect(() => {
    setSubView(null);
    setLastOpenedFileBanner(null);
    setActionError(null);
  }, [projectRoot]);

  useEffect(() => {
    if (!active || !projectRoot) return;
    void reloadOverviewData();
  }, [active, projectRoot, projectsVersion, humanTasksTick, reloadOverviewData]);

  useEffect(() => {
    if (!projectRoot) return;
    const unsubImpact = subscribeResearchImpactChanged((changedRoot) => {
      if (samePath(changedRoot, projectRoot, IS_WINDOWS)) {
        void reloadOverviewData();
      }
    });
    const unsubSched = safeListen<{ projectRoot?: string }>("scheduler-run-done", (e) => {
      if (!e.payload?.projectRoot || samePath(e.payload.projectRoot, projectRoot, IS_WINDOWS)) {
        void reloadOverviewData();
      }
    });
    const unsubWs = safeListen("ws-archived", () => {
      void reloadOverviewData();
    });
    return () => {
      unsubImpact();
      unsubSched();
      unsubWs();
    };
  }, [projectRoot, reloadOverviewData]);

  const model = useMemo(
    () =>
      buildProjectOverviewModel({
        projectRoot,
        project,
        config: cfgRead?.config ?? null,
        taskBookGoalText: taskBookText,
        workspaces,
        checklist,
        memoryEntries,
        acceptanceLog,
        impactReport,
        schedules,
        humanTasks,
        existingFiles,
        profiles,
        extraSections,
        now,
        timeZone,
        isWindows: IS_WINDOWS,
      }),
    [
      projectRoot,
      project,
      cfgRead,
      taskBookText,
      workspaces,
      checklist,
      memoryEntries,
      acceptanceLog,
      impactReport,
      schedules,
      humanTasks,
      existingFiles,
      profiles,
      extraSections,
      now,
      timeZone,
    ],
  );

  const emitOverviewMesaReceipt = useCallback(
    async (
      actionType:
        | "human_task_done"
        | "human_task_reopened"
        | "schedule_result_adopted"
        | "schedule_missed_resolved",
      subjectLabel: string,
      summary: string,
      sourceRef: string,
    ) => {
      receiptNonceRef.current += 1;
      const entry = buildOverviewActionReceiptInput({
        projectRoot,
        actionType,
        subjectLabel,
        summary,
        sourceRef,
        nonce: receiptNonceRef.current,
        isWindows: IS_WINDOWS,
      });
      await invoke("record_main_chat_receipts", {
        projectRoot,
        entries: [entry],
      }).catch(() => {});
      await triggerMainChatFollowupCheck(projectRoot);
    },
    [projectRoot],
  );

  const loadWatchEntriesForRun = useCallback(async (runId: string | null) => {
    if (!runId) {
      setWatchEntries([]);
      return;
    }
    setWatchLoading(true);
    try {
      const rows = await invoke<WatchReviewEntryLite[] | null>("watch_run_entries", { runId });
      setWatchEntries(Array.isArray(rows) ? rows : []);
    } catch {
      setWatchEntries([]);
    } finally {
      setWatchLoading(false);
    }
  }, []);

  const openFileTarget = useCallback(
    async (relPath: string, line: number | null = null) => {
      const absPath = joinProjectPath(projectRoot, relPath, IS_WINDOWS);
      if (onOpenFile) {
        setLastOpenedFileBanner({ relPath, line });
        onOpenFile({ path: absPath, root: projectRoot, line, fromOverview: true });
        return;
      }
      const doc = await invoke<ReadDocPreview | string | null>("read_file_preview", {
        path: absPath,
        root: projectRoot,
      }).catch(() => null);
      const previewText =
        typeof doc === "string" ? doc : (doc?.text ?? doc?.content ?? "（无法读取文件预览）");
      setSubView({
        kind: "file_inline",
        relPath,
        absPath,
        line,
        previewText,
      });
    },
    [projectRoot, onOpenFile],
  );

  const handleRowClick = useCallback(
    (target: OverviewRowTarget | undefined) => {
      if (!target) return;
      setActionError(null);
      switch (target.kind) {
        case "file":
          void openFileTarget(target.relPath, target.line ?? null);
          return;
        case "checklist": {
          requestResearchPaneTab(target.focus);
          onOpenResearchChecklist?.(target.focus);
          return;
        }
        case "human_task":
          setSubView({
            kind: "human_task",
            step: target.step,
            title: target.title,
            targetRelPath: target.targetRelPath ?? null,
          });
          return;
        case "schedule":
          setConfirmingAdoptRunId(null);
          setSubView({
            kind: "schedule",
            scheduleId: target.scheduleId,
            runId: target.runId ?? null,
          });
          void loadWatchEntriesForRun(target.runId ?? null);
          return;
      }
    },
    [openFileTarget, onOpenResearchChecklist, loadWatchEntriesForRun],
  );

  const handleToggleHumanTask = async (step: string, title: string, nextChecked: boolean) => {
    setBusyAction(true);
    setActionError(null);
    try {
      await invoke("set_human_task_check", {
        projectRoot,
        step,
        title,
        checked: nextChecked,
      });
      useAppStore.getState().bumpHumanTasks();
      notifyProjectChecklistChanged(projectRoot);
      await Promise.all([reloadOverviewData(), refreshChecklist()]);
      await emitOverviewMesaReceipt(
        nextChecked ? "human_task_done" : "human_task_reopened",
        title,
        nextChecked
          ? `已完成步骤「${step}」人工事项「${title}」`
          : `已重新打开步骤「${step}」人工事项「${title}」`,
        `human-task:${step}:${title}`,
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleDecideWatchEntry = async (
    runId: string,
    entryId: string,
    decision: "included" | "excluded" | "",
  ) => {
    setBusyAction(true);
    setActionError(null);
    try {
      await invoke("watch_run_decide", { runId, entryId, decision });
      setWatchEntries((prev) =>
        prev.map((row) => (row.id === entryId ? { ...row, decision } : row)),
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleAdoptWatchRun = async (sched: ScheduleDto, runId: string) => {
    setBusyAction(true);
    setActionError(null);
    try {
      await invoke("adopt_watch_run", { runId });
      setConfirmingAdoptRunId(null);
      notifyProjectChecklistChanged(projectRoot);
      await Promise.all([reloadOverviewData(), refreshChecklist()]);
      await emitOverviewMesaReceipt(
        "schedule_result_adopted",
        sched.name,
        `已采纳定时任务「${sched.name}」的巡检结果进入项目清单（未经确认未改动正式文献库）`,
        `watch-run:${runId}`,
      );
      setSubView(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleResolveScheduleMissed = async (sched: ScheduleDto, replay: boolean) => {
    setBusyAction(true);
    setActionError(null);
    try {
      await invoke("schedule_missed_resolve", { id: sched.id, replay });
      await reloadOverviewData();
      await emitOverviewMesaReceipt(
        "schedule_missed_resolved",
        sched.name,
        replay
          ? `已确认手动补跑一次定时任务「${sched.name}」`
          : `已确认忽略定时任务「${sched.name}」睡眠/关闭期间的漏跑记录（未触发收费运行）`,
        `schedule-missed:${sched.id}`,
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleResolveGrantRequest = async (sched: ScheduleDto, allowOnce: boolean) => {
    setBusyAction(true);
    setActionError(null);
    try {
      await invoke(allowOnce ? "schedule_grant_once" : "schedule_grant_dismiss", {
        id: sched.id,
      });
      await reloadOverviewData();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  // ===== 子视图渲染（关闭后回到概览原处） =====
  if (subView?.kind === "file_inline") {
    return (
      <div
        data-testid="project-overview-pane"
        data-overview-subview="file_inline"
        className="flex min-h-0 flex-1 flex-col bg-canvas text-xs"
      >
        <div className="flex items-center gap-2 border-b border-hairline px-3 py-2">
          <button
            type="button"
            data-testid="overview-subview-back"
            onClick={() => setSubView(null)}
            className={quietActionClass}
          >
            <ArrowLeft size={13} />
            返回概览
          </button>
          <span className="min-w-0 flex-1 truncate font-medium text-l1">
            {subView.relPath}
            {subView.line ? `:L${subView.line}` : ""}
          </span>
        </div>
        <pre
          data-testid="overview-inline-file-content"
          className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap p-3 font-mono text-xs leading-5 text-l2"
        >
          {subView.previewText}
        </pre>
      </div>
    );
  }

  if (subView?.kind === "human_task") {
    const liveTask = humanTasks.find(
      (h) => h.step === subView.step && h.title === subView.title,
    );
    const done = Boolean(liveTask?.done);
    const noteKey = `${subView.step}::${subView.title}`;
    const noteVal = localTaskNoteByKey[noteKey] ?? "";

    return (
      <div
        data-testid="project-overview-pane"
        data-overview-subview="human_task"
        className="flex min-h-0 flex-1 flex-col bg-canvas text-xs"
      >
        <div className="flex items-center gap-2 border-b border-hairline px-3 py-2">
          <button
            type="button"
            data-testid="overview-subview-back"
            onClick={() => setSubView(null)}
            className={quietActionClass}
          >
            <ArrowLeft size={13} />
            返回概览
          </button>
          <span className="min-w-0 flex-1 truncate text-l3">{subView.step}</span>
        </div>
        <div
          data-testid="overview-human-task-detail"
          className="min-h-0 flex-1 space-y-3 overflow-auto p-3.5"
        >
          <div className="rounded-lg border border-hairline bg-strip p-3">
            <div className="text-sm font-medium text-l1">{subView.title}</div>
            {liveTask?.guidance && (
              <p className="mt-1 leading-5 text-l2">{liveTask.guidance}</p>
            )}
            <div className="mt-1.5 flex items-center gap-2">
              <span
                data-testid="overview-human-task-status"
                className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-micro ${
                  done ? "bg-ok/40 text-ok-text" : "bg-warn/45 text-warn-text"
                }`}
              >
                {done ? "已完成" : "待处理"}
              </span>
              {subView.targetRelPath && (
                <button
                  type="button"
                  data-testid="overview-human-task-open-target"
                  onClick={() => void openFileTarget(subView.targetRelPath!)}
                  className={quietActionClass}
                >
                  <FileText size={12} />
                  打开 {subView.targetRelPath}
                </button>
              )}
            </div>

            <label className="mt-3 block">
              <span className="mb-1 block text-micro text-l3">备注</span>
              <input
                data-testid="overview-human-task-note-input"
                className={fieldClass}
                value={noteVal}
                onChange={(e) =>
                  setLocalTaskNoteByKey((prev) => ({ ...prev, [noteKey]: e.target.value }))
                }
                placeholder="可不填"
              />
            </label>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busyAction}
                data-testid="overview-human-task-toggle-btn"
                onClick={() => void handleToggleHumanTask(subView.step, subView.title, !done)}
                className={done ? secondaryActionClass : compactPrimaryActionClass}
              >
                {busyAction
                  ? "处理中…"
                  : done
                    ? "改回待处理"
                    : "标记完成"}
              </button>
            </div>
          </div>

          {actionError && (
            <div className="rounded-md bg-err/35 px-2.5 py-1.5 text-err-text">
              {actionError}
            </div>
          )}
        </div>
      </div>
    );
  }

  if (subView?.kind === "schedule") {
    const sched = schedules.find((s) => s.id === subView.scheduleId) ?? null;
    const missed = sched ? extractUnackedMissedRun(sched) : null;
    const targetRunId =
      subView.runId ?? sched?.history.find((r) => r.status === "ok")?.runId ?? null;
    const targetRunRec = sched?.history.find((r) => r.runId === targetRunId) ?? null;
    const schedTransparency = sched
      ? buildUnifiedScheduleTodoAndDiagReport({
          inboxItems: [],
          mainChatReceiptRunIds: targetRunId ? [targetRunId] : [],
          schedules: [sched],
          timeZone: model.timeZone,
        }).scheduleOverviews[0] ?? null
      : null;

    return (
      <div
        data-testid="project-overview-pane"
        data-overview-subview="schedule"
        className="flex min-h-0 flex-1 flex-col bg-canvas text-xs"
      >
        <div className="flex items-center gap-2 border-b border-hairline px-3 py-2">
          <button
            type="button"
            data-testid="overview-subview-back"
            onClick={() => setSubView(null)}
            className={quietActionClass}
          >
            <ArrowLeft size={13} />
            返回概览
          </button>
          <span className="min-w-0 flex-1 truncate font-medium text-l1">
            {sched?.name ?? "定时任务结果"}
          </span>
          {onOpenSchedules && (
            <button
              type="button"
              onClick={onOpenSchedules}
              className={quietActionClass}
            >
              管理全部
            </button>
          )}
        </div>
        <div
          data-testid="overview-schedule-detail"
          className="min-h-0 flex-1 space-y-3 overflow-auto p-3.5"
        >
          {!sched ? (
            <p className="text-l3">未找到该定时任务</p>
          ) : (
            <>
              <div className="rounded-lg border border-hairline bg-strip p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-l1">{sched.name}</span>
                  <span className="text-micro text-l3">
                    下次：{formatNextRunWithTimeZone(sched.nextRunAt, model.timeZone, sched.enabled)}
                  </span>
                </div>
                {schedTransparency && (
                  <div
                    data-testid="overview-schedule-transparency"
                    className="mt-1.5 space-y-0.5 text-micro text-l3"
                  >
                    <div>执行环境：{schedTransparency.environmentLabel}</div>
                    <div>补跑规则：{schedTransparency.catchupRuleLabel}</div>
                    <div>计费规则：{schedTransparency.feeRuleLabel}</div>
                  </div>
                )}
                {missed && (
                  <div
                    data-testid="overview-schedule-missed-box"
                    className="mt-2.5 rounded-md border border-warn-text/30 bg-warn/25 p-2.5"
                  >
                    <p className="text-l1">
                      漏跑报告：因{skipReasonText(missed.skipReason)}错过了计划时刻，未自动补跑收费模型任务。
                    </p>
                    <div className="mt-2 flex gap-2">
                      <button
                        type="button"
                        disabled={busyAction || !sched.enabled}
                        data-testid="overview-schedule-missed-replay"
                        onClick={() => void handleResolveScheduleMissed(sched, true)}
                        className={compactPrimaryActionClass}
                      >
                        现在补跑一次
                      </button>
                      <button
                        type="button"
                        disabled={busyAction}
                        data-testid="overview-schedule-missed-dismiss"
                        onClick={() => void handleResolveScheduleMissed(sched, false)}
                        className={secondaryActionClass}
                      >
                        忽略本次漏跑
                      </button>
                    </div>
                  </div>
                )}

                {targetRunId && (
                  <div className="mt-3 border-t border-hairline pt-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-l1">本次定时运行结果</span>
                      {targetRunRec?.adopted ? (
                        <span className="rounded bg-ok/40 px-1.5 py-0.5 text-micro text-ok-text">
                          已采纳
                        </span>
                      ) : confirmingAdoptRunId === targetRunId ? (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={busyAction}
                            data-testid="overview-schedule-adopt-confirm"
                            onClick={() => void handleAdoptWatchRun(sched, targetRunId)}
                            className={compactPrimaryActionClass}
                          >
                            确认采纳进清单
                          </button>
                          <button
                            type="button"
                            disabled={busyAction}
                            onClick={() => setConfirmingAdoptRunId(null)}
                            className={quietActionClass}
                          >
                            取消
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={busyAction}
                          data-testid="overview-schedule-adopt-btn"
                          onClick={() => setConfirmingAdoptRunId(targetRunId)}
                          className={compactPrimaryActionClass}
                        >
                          采纳本轮结果
                        </button>
                      )}
                    </div>
                    {targetRunRec?.summary && (
                      <p className="mt-1 text-l2">{targetRunRec.summary}</p>
                    )}

                    {watchLoading ? (
                      <p className="mt-2 text-micro text-l4">正在读取巡检新命中…</p>
                    ) : watchEntries.length > 0 ? (
                      <ul
                        data-testid="overview-watch-entries"
                        className="mt-2 space-y-1.5"
                      >
                        {watchEntries.map((ent) => (
                          <li
                            key={ent.id}
                            data-testid={`overview-watch-entry-${ent.id}`}
                            className="rounded-md border border-hairline bg-inset/45 p-2"
                          >
                            <div className="font-medium text-l1">{ent.title}</div>
                            {ent.zhSummary && (
                              <div className="mt-0.5 text-micro text-l3">{ent.zhSummary}</div>
                            )}
                            {!targetRunRec?.adopted && (
                              <div className="mt-1.5 flex items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={busyAction}
                                  data-testid={`overview-watch-keep-${ent.id}`}
                                  onClick={() =>
                                    void handleDecideWatchEntry(targetRunId, ent.id, "included")
                                  }
                                  className={
                                    ent.decision === "included"
                                      ? compactPrimaryActionClass
                                      : secondaryActionClass
                                  }
                                >
                                  留下
                                </button>
                                <button
                                  type="button"
                                  disabled={busyAction}
                                  data-testid={`overview-watch-ignore-${ent.id}`}
                                  onClick={() =>
                                    void handleDecideWatchEntry(targetRunId, ent.id, "excluded")
                                  }
                                  className={
                                    ent.decision === "excluded"
                                      ? compactPrimaryActionClass
                                      : quietActionClass
                                  }
                                >
                                  忽略
                                </button>
                              </div>
                            )}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-hairline bg-strip p-3">
                <div className="mb-1.5 font-medium text-l1">历史运行记录</div>
                {sched.history.length === 0 ? (
                  <p className="text-micro text-l4">尚无历史记录</p>
                ) : (
                  <ul className="space-y-1">
                    {sched.history.slice(0, 6).map((h, i) => (
                      <li
                        key={`${h.at}-${i}`}
                        className="flex items-center justify-between gap-2 border-b border-hairline/50 py-1 last:border-b-0"
                      >
                        <span className="min-w-0 flex-1 truncate text-l2">
                          [{h.status}] {h.summary || "已完成"}
                        </span>
                        <span className="shrink-0 font-mono text-micro text-l4">{h.at}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          )}

          {actionError && (
            <div className="rounded-md bg-err/35 px-2.5 py-1.5 text-err-text">
              {actionError}
            </div>
          )}
        </div>
      </div>
    );
  }

  // ===== 主概览分区列表视图 =====
  const renderRowTone = (tone: ProjectOverviewRow["tone"]) => {
    switch (tone) {
      case "ok":
        return "text-ok-text";
      case "warn":
        return "text-warn-text";
      case "err":
        return "text-err-text";
      case "accent":
        return "text-cta-pill-text";
      default:
        return "text-l2";
    }
  };

  const renderStat = (row: ProjectOverviewRow) => (
    <button
      key={row.id}
      type="button"
      data-testid={`overview-row-${row.id}`}
      onClick={() => handleRowClick(row.target)}
      title={row.meta ?? undefined}
      className="flex min-w-16 flex-col items-start gap-0.5 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-hover"
    >
      <span className="text-micro text-l3">{row.label}</span>
      <span className={`text-sm font-medium tabular-nums ${row.tone === "default" || !row.tone ? "text-l1" : renderRowTone(row.tone)}`}>
        {row.value}
      </span>
    </button>
  );

  const renderRow = (row: ProjectOverviewRow) => (
    <li key={row.id}>
      <button
        type="button"
        data-testid={`overview-row-${row.id}`}
        onClick={() => handleRowClick(row.target)}
        className="flex w-full flex-col gap-0.5 rounded-md px-1.5 py-1.5 text-left transition-colors hover:bg-hover"
      >
        <div className="flex w-full items-baseline justify-between gap-3">
          <span className="min-w-0 flex-1 truncate text-l1" title={row.label}>
            {row.label}
          </span>
          {row.value && (
            <span
              title={row.value}
              className={`max-w-[65%] truncate text-micro tabular-nums ${renderRowTone(row.tone)}`}
            >
              {row.value}
            </span>
          )}
        </div>
        {row.meta && <div className="w-full truncate text-micro text-l3">{row.meta}</div>}
        {row.badges && row.badges.length > 0 && (
          <div className="flex flex-wrap items-center gap-1 pt-0.5">
            {row.badges.map((b) => (
              <span
                key={b.id}
                className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-micro ${
                  b.tone === "warn"
                    ? "bg-warn/45 text-warn-text"
                    : b.tone === "info"
                      ? "bg-cta-pill text-cta-pill-text"
                      : "bg-inset text-l3"
                }`}
              >
                {b.tone === "warn" ? <ShieldAlert size={10} /> : <CalendarClock size={10} />}
                {b.label}
              </span>
            ))}
          </div>
        )}
      </button>
    </li>
  );

  return (
    <div
      data-testid="project-overview-pane"
      data-overview-work-mode={model.workMode}
      className="flex min-h-0 flex-1 flex-col bg-canvas text-xs"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <LayoutList size={14} className="shrink-0 text-l3" aria-hidden="true" />
          <span className="truncate font-medium text-l1">{model.projectName} · 概览</span>
        </div>
        <button
          type="button"
          data-testid="project-overview-refresh-btn"
          onClick={() => {
            void reloadOverviewData({ showSpinner: true });
            void refreshChecklist();
          }}
          title="刷新项目概览"
          className={quietActionClass}
        >
          <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-auto p-3">
        {lastOpenedFileBanner && (
          <div
            data-testid="overview-opened-file-banner"
            className="flex items-center justify-between gap-2 rounded-md border border-hairline bg-inset/60 px-2.5 py-1.5 text-micro text-l2"
          >
            <span className="truncate">
              已打开 {lastOpenedFileBanner.relPath}
              {lastOpenedFileBanner.line ? `:L${lastOpenedFileBanner.line}` : ""}
            </span>
            <button
              type="button"
              onClick={() => setLastOpenedFileBanner(null)}
              className={quietActionClass}
            >
              知道了
            </button>
          </div>
        )}

        {/* 项目内可处理的风险与漏跑提示（不弹全局打断） */}
        {model.riskPrompts.map((prompt) => {
          const sched = schedules.find((s) => s.id === prompt.scheduleId);
          return (
            <div
              key={prompt.id}
              data-testid={`overview-risk-prompt-${prompt.kind}`}
              className="rounded-lg border border-warn-text/30 bg-warn/25 p-2.5"
            >
              <div className="flex items-start gap-1.5">
                <AlertTriangle size={13} className="mt-0.5 shrink-0 text-warn-text" />
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-l1">{prompt.title}</div>
                  <div className="mt-0.5 text-micro text-l2">{prompt.detail}</div>
                </div>
              </div>
              {sched && prompt.kind === "missed_run" && (
                <div className="mt-2 flex items-center gap-1.5 pl-5">
                  <button
                    type="button"
                    disabled={busyAction || !sched.enabled}
                    onClick={() => void handleResolveScheduleMissed(sched, true)}
                    className={compactPrimaryActionClass}
                  >
                    现在补跑一次
                  </button>
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() => void handleResolveScheduleMissed(sched, false)}
                    className={secondaryActionClass}
                  >
                    忽略本次漏跑
                  </button>
                </div>
              )}
              {sched && prompt.kind === "grant_request" && (
                <div className="mt-2 flex items-center gap-1.5 pl-5">
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() => void handleResolveGrantRequest(sched, true)}
                    className={compactPrimaryActionClass}
                  >
                    放宽联网重跑一次
                  </button>
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() => void handleResolveGrantRequest(sched, false)}
                    className={secondaryActionClass}
                  >
                    保持原授权
                  </button>
                </div>
              )}
            </div>
          );
        })}

        {model.sections.map((sec) => {
          const more = sec.moreRows ?? [];
          const expanded = expandedSections.has(sec.id);
          return (
            <section
              key={sec.id}
              data-testid={`overview-section-${sec.kind}`}
              className="border-b border-hairline pb-3 last:border-b-0"
            >
              <div className="mb-1 flex items-baseline justify-between gap-2 px-1.5">
                <h3 className="text-micro font-medium text-l3">{sec.title}</h3>
                <div className="flex items-center gap-2">
                  {sec.subtitle && <span className="text-micro text-l4">{sec.subtitle}</span>}
                  {sec.kind === "schedules" && onOpenSchedules && (
                    <button
                      type="button"
                      data-testid="overview-open-schedules-btn"
                      onClick={onOpenSchedules}
                      className="text-micro font-medium text-l3 transition-colors hover:text-l1"
                    >
                      管理
                    </button>
                  )}
                </div>
              </div>
              {sec.progress ? (
                <ProjectProgressSection
                  progress={sec.progress}
                  onOpenFile={(relPath) => void openFileTarget(relPath)}
                  onOpenStep={(item) => item.state === "active"
                    ? requestResearchSignoff({ projectRoot, stepName: item.name })
                    : handleRowClick({ kind: "checklist", focus: "tasks" })}
                />
              ) : sec.layout === "stats" ? (
                <div className="flex flex-wrap gap-x-1">{sec.rows.map(renderStat)}</div>
              ) : (
                <ul>{sec.rows.map(renderRow)}</ul>
              )}
              {more.length > 0 && (
                <>
                  <button
                    type="button"
                    data-testid={`overview-more-${sec.kind}`}
                    aria-expanded={expanded}
                    onClick={() => toggleSection(sec.id)}
                    className="flex items-center gap-1 rounded-md px-1.5 py-1 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
                  >
                    <ChevronRight
                      size={11}
                      aria-hidden="true"
                      className={`transition-transform ${expanded ? "rotate-90" : ""}`}
                    />
                    {sec.moreLabel}
                  </button>
                  {expanded && <ul>{more.map(renderRow)}</ul>}
                </>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
