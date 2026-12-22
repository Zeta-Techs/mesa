/**
 * 右栏「项目概览」可扩展分区模型与同源数据装配纯逻辑（T18 / R4，验收 A41，预留阶段 B R28 扩展）：
 * - 分区采用开放描述符（`ProjectOverviewSection`），既支持科研项目七大标准分区（研究目标、阶段进展、同源资料数、
 *   已确认最近决定、需重核成果、带时区定时任务、人工事项），也支持编程/通用项目及后续 R28 注入跨项目计划、通知与诊断分区；
 * - 资料数量严格复用 T05 `ResearchChecklistSnapshot` 同源结果，绝不另算第二套数字；
 * - 最近决定仅采信 `project_memory` 的有效已确认条目（`state === "active"` 且无过期路径）与 `acceptance-log` 正式验收记录，
 *   绝不混入模型未确认推测；
 * - 需重核成果复用 T17a `ResearchImpactReportDto`（含 `freshness === "unknown"`「无法判断是否最新」原因）与来源已变更知识；
 * - 显式排除全局 Token 用量、订阅配额与活跃度热力图（留在随手聊空态卡或统计页）。
 */

import { shortVersionId } from "./acceptance-log.ts";
import type { MainChatReceiptInputDto } from "./main-chat-followup.ts";
import { pathKey, samePath } from "./path-utils.ts";
import type { ResearchChecklistSnapshot } from "./research-checklist.ts";
import type { ResearchImpactReportDto } from "./research-impact.ts";
import { isStepSavedToRoot } from "./research-signoff.ts";
import {
  deriveScheduleRiskSummary,
  extractUnackedMissedRun,
  formatNextRunWithTimeZone,
  resolveDisplayTimeZone,
  type ScheduleRiskBadge,
} from "./schedule-draft.ts";
import { frequencyLabel, schedulesForProject, skipReasonText } from "./schedule-tasks.ts";
import type {
  AcceptanceLogEntryDto,
  HumanTaskStateDto,
  Profile,
  ProjectConfigDto,
  ProjectDto,
  ScheduleDto,
  WorkspaceDto,
} from "./types.ts";

export type OverviewSectionKind =
  | "goal"
  | "stages"
  | "materials"
  | "decisions"
  | "stale_artifacts"
  | "schedules"
  | "human_tasks"
  | (string & {});

export type OverviewRowTarget =
  | { kind: "file"; relPath: string; line?: number | null }
  | { kind: "stage"; stepIndex: number; stepName: string; workspaceName: string }
  | { kind: "checklist"; focus: "tasks" | "signoff" }
  | { kind: "human_task"; step: string; title: string; targetRelPath?: string | null; done: boolean }
  | {
      kind: "schedule";
      scheduleId: string;
      runId?: string | null;
      hasUnreviewedRun: boolean;
      hasMissedRun: boolean;
    };

export interface ProjectOverviewRow {
  id: string;
  label: string;
  value?: string | null;
  meta?: string | null;
  tone?: "default" | "ok" | "warn" | "err" | "accent";
  badges?: ScheduleRiskBadge[];
  target?: OverviewRowTarget;
}

export interface ProjectOverviewSection {
  id: string;
  kind: OverviewSectionKind;
  title: string;
  subtitle?: string | null;
  emptyText: string;
  rows: ProjectOverviewRow[];
}

export interface ProjectOverviewRiskPrompt {
  id: string;
  kind: "missed_run" | "grant_request" | "auto_paused";
  scheduleId: string;
  scheduleName: string;
  title: string;
  detail: string;
}

export interface ProjectMemoryEntryLite {
  text: string;
  stalePaths?: string[];
  meta: {
    id: string;
    state: string;
    createdAt?: string;
    updatedAt?: string;
    sourcePath?: string | null;
  };
}

export interface BuildProjectOverviewInput {
  projectRoot: string;
  project: ProjectDto | null;
  config: ProjectConfigDto | null;
  taskBookGoalText?: string | null;
  workspaces: readonly WorkspaceDto[];
  checklist: ResearchChecklistSnapshot | null;
  memoryEntries: readonly ProjectMemoryEntryLite[];
  acceptanceLog: readonly AcceptanceLogEntryDto[];
  impactReport: ResearchImpactReportDto | null;
  schedules: readonly ScheduleDto[];
  humanTasks: readonly HumanTaskStateDto[];
  profiles?: readonly Pick<Profile, "id" | "name" | "agent">[];
  extraSections?: readonly ProjectOverviewSection[];
  now?: Date;
  timeZone?: string | null;
  isWindows?: boolean;
}

export interface ProjectOverviewModel {
  projectName: string;
  workMode: string;
  timeZone: string;
  riskPrompts: ProjectOverviewRiskPrompt[];
  sections: ProjectOverviewSection[];
}

function firstMeaningfulGoalLine(raw: string | null | undefined): string | null {
  if (!raw) return null;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/^#+\s*/, "").replace(/^[-*]\s*/, "").trim();
    if (!line) continue;
    if (/^(任务书|研究任务书|TASK\.md)$/i.test(line)) continue;
    return line.length > 140 ? `${line.slice(0, 139)}…` : line;
  }
  return null;
}

export function isStepCompleted(
  stepName: string,
  workspaceName: string,
  workspaces: readonly WorkspaceDto[],
  acceptanceLog: readonly AcceptanceLogEntryDto[],
): boolean {
  const ws = workspaces.find((w) => w.name === workspaceName);
  if (ws && isStepSavedToRoot({ workspaceStatus: ws.status, mergedAt: ws.mergedAt })) {
    return true;
  }
  return acceptanceLog.some((e) => {
    if (e.kind && e.kind !== "pipeline_merge" && e.kind !== "task_adopt") return false;
    const prefix = e.goalName.split(" / ")[0]?.trim() ?? "";
    return prefix === workspaceName || prefix === stepName || (ws && e.sceneRef === ws.id);
  });
}

export function buildProjectOverviewModel(input: BuildProjectOverviewInput): ProjectOverviewModel {
  const isWin = input.isWindows ?? false;
  const now = input.now ?? new Date();
  const tz = resolveDisplayTimeZone(input.timeZone, now);
  const workMode = (input.config?.workMode ?? input.project?.workMode ?? "research").trim() || "research";
  const isResearch = workMode === "research";
  const projectName =
    input.project?.name?.trim() ||
    input.projectRoot.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ||
    "当前项目";

  // 1. 研究目标 / 项目目标
  const goalFromTaskBook = firstMeaningfulGoalLine(input.taskBookGoalText);
  const goalFromTopic = (input.config as { topic?: string | null } | null)?.topic?.trim() || null;
  const goalText = goalFromTaskBook || goalFromTopic;
  const goalRows: ProjectOverviewRow[] = goalText
    ? [
        {
          id: "goal-main",
          label: goalText,
          meta: goalFromTaskBook ? "来源：任务书（TASK.md）" : "来源：项目设定",
          target: { kind: "file", relPath: "TASK.md" },
        },
      ]
    : [
        {
          id: "goal-placeholder",
          label: `${projectName}（点击查看或补充任务书目标）`,
          meta: "TASK.md",
          target: { kind: "file", relPath: "TASK.md" },
        },
      ];

  // 2. 已完成、当前、下一阶段
  const steps = input.config?.steps ?? [];
  const projWorkspaces = input.workspaces.filter((w) => samePath(w.repoPath, input.projectRoot, isWin));
  const completedNames: { idx: number; name: string; ws: string }[] = [];
  let currentStep: { idx: number; name: string; ws: string; running: boolean } | null = null;
  let nextStep: { idx: number; name: string; ws: string } | null = null;

  steps.forEach((st, idx) => {
    const done = isStepCompleted(st.name, st.workspaceName, projWorkspaces, input.acceptanceLog);
    const activeUnmerged = projWorkspaces.some(
      (w) => w.name === st.workspaceName && w.status === "active" && !w.mergedAt,
    );
    if (done && !activeUnmerged) {
      completedNames.push({ idx, name: st.name, ws: st.workspaceName });
    } else if (!currentStep) {
      currentStep = { idx, name: st.name, ws: st.workspaceName, running: activeUnmerged };
    } else if (!nextStep) {
      nextStep = { idx, name: st.name, ws: st.workspaceName };
    }
  });

  const stageRows: ProjectOverviewRow[] = [];
  if (steps.length > 0) {
    const lastCompleted = completedNames[completedNames.length - 1];
    stageRows.push({
      id: "stage-completed",
      label: "已完成阶段",
      value:
        completedNames.length > 0
          ? completedNames.map((s) => s.name).join("、")
          : "尚无已验收阶段",
      tone: completedNames.length > 0 ? "ok" : "default",
      target: lastCompleted
        ? {
            kind: "stage",
            stepIndex: lastCompleted.idx,
            stepName: lastCompleted.name,
            workspaceName: lastCompleted.ws,
          }
        : { kind: "checklist", focus: "tasks" },
    });
    if (currentStep) {
      const cur: { idx: number; name: string; ws: string; running: boolean } = currentStep;
      stageRows.push({
        id: "stage-current",
        label: "当前阶段",
        value: cur.name,
        meta: cur.running ? "进行中 / 有活跃工作区" : "待推进",
        tone: "accent",
        target: {
          kind: "stage",
          stepIndex: cur.idx,
          stepName: cur.name,
          workspaceName: cur.ws,
        },
      });
    }
    if (nextStep) {
      const nxt: { idx: number; name: string; ws: string } = nextStep;
      stageRows.push({
        id: "stage-next",
        label: "下一阶段",
        value: nxt.name,
        target: {
          kind: "stage",
          stepIndex: nxt.idx,
          stepName: nxt.name,
          workspaceName: nxt.ws,
        },
      });
    }
  }

  // 3. 资料数量（严格复用 T05 同源计算，绝不自行二次统计）
  const materialRows: ProjectOverviewRow[] = [];
  const cl = input.checklist;
  if (isResearch && cl) {
    if (cl.status === "error") {
      materialRows.push({
        id: "mat-error",
        label: "资料清单读取异常",
        value: cl.error || "读取失败",
        tone: "err",
        target: { kind: "file", relPath: "papers/included.json" },
      });
    } else {
      materialRows.push(
        {
          id: "mat-included",
          label: "已纳入",
          value: `${cl.includedCount} 篇`,
          meta: cl.candidateDiff?.hasChanges ? `候选另有未合入变更` : "项目正式清单",
          target: { kind: "file", relPath: "papers/included.json" },
        },
        {
          id: "mat-fulltext",
          label: "有全文",
          value: `${cl.fulltextCount} 篇`,
          target: { kind: "file", relPath: "papers/included.json" },
        },
        {
          id: "mat-abstract",
          label: "仅摘要",
          value: `${cl.abstractOnlyCount} 篇`,
          target: { kind: "file", relPath: "papers/to-fetch.md" },
        },
        {
          id: "mat-tofetch",
          label: "待获取",
          value: `${cl.missingFulltextCount} 篇`,
          tone: cl.missingFulltextCount > 0 ? "warn" : "default",
          target: { kind: "file", relPath: "papers/to-fetch.md" },
        },
      );
      if (cl.pendingConfirmCount > 0) {
        materialRows.push({
          id: "mat-pending-confirm",
          label: "待确认题录",
          value: `${cl.pendingConfirmCount} 篇`,
          tone: "warn",
          target: { kind: "checklist", focus: "tasks" },
        });
      }
    }
  }

  // 4. 最近决定（仅已确认项目知识与正式验收记录，绝不混入模型未确认推测或过期项）
  const decisionRows: ProjectOverviewRow[] = [];
  const confirmedMemories = input.memoryEntries.filter(
    (e) => e.meta?.state === "active" && (!e.stalePaths || e.stalePaths.length === 0) && e.text.trim().length > 0,
  );
  for (const mem of confirmedMemories.slice(-4).reverse()) {
    const cleanText = mem.text.replace(/\s+/g, " ").trim();
    const srcRel = mem.meta.sourcePath?.trim() || "TASK.md";
    decisionRows.push({
      id: `dec-mem-${mem.meta.id}`,
      label: cleanText.length > 96 ? `${cleanText.slice(0, 95)}…` : cleanText,
      meta: "已确认项目知识",
      target: { kind: "file", relPath: srcRel },
    });
  }
  const confirmedAccepts = input.acceptanceLog
    .filter((e) => !e.kind || e.kind === "pipeline_merge" || e.kind === "task_adopt")
    .slice(-4)
    .reverse();
  for (let i = 0; i < confirmedAccepts.length && decisionRows.length < 6; i += 1) {
    const acc = confirmedAccepts[i]!;
    const firstPath = acc.paths?.[0] || "TASK.md";
    const ver = acc.versionId ? ` · ${shortVersionId(acc.versionId)}` : "";
    decisionRows.push({
      id: `dec-acc-${acc.decidedAt}-${i}`,
      label: acc.note?.trim() || `已验收保存「${acc.goalName}」`,
      meta: `核验验收记录${ver}`,
      target: { kind: "file", relPath: firstPath },
    });
  }

  // 5. 需重核的成果（复用 T17a 影响清单 +「无法判断是否最新」+ 知识过期路径）
  const staleRows: ProjectOverviewRow[] = [];
  const impact = input.impactReport;
  if (impact?.diff.freshness === "unknown") {
    staleRows.push({
      id: "stale-unknown-freshness",
      label: impact.diff.freshnessLabel || "无法判断是否最新",
      meta: impact.diff.freshnessReason || "缺少验收提交或历史基线，请核对文献清单",
      tone: "warn",
      target: { kind: "file", relPath: "papers/included.json" },
    });
  }
  for (const grp of impact?.groups ?? []) {
    for (const item of grp.items) {
      if (staleRows.length >= 10) break;
      const firstLoc = item.locations?.[0];
      const relPath = firstLoc?.file || "papers/included.json";
      const locLine = firstLoc?.line ?? null;
      staleRows.push({
        id: `stale-impact-${grp.key}-${item.id}`,
        label: item.title || relPath,
        value: locLine ? `${relPath}:L${locLine}` : relPath,
        meta: item.basis,
        tone: item.advisoryOnly ? "default" : "warn",
        target: { kind: "file", relPath, line: locLine },
      });
    }
  }
  for (const mem of input.memoryEntries) {
    if (mem.meta?.state === "active" && mem.stalePaths && mem.stalePaths.length > 0) {
      const firstStale = mem.stalePaths[0]!;
      staleRows.push({
        id: `stale-mem-${mem.meta.id}`,
        label: `待重新确认：${mem.text.replace(/\s+/g, " ").trim().slice(0, 64)}`,
        value: firstStale,
        meta: `来源文件已变化（${mem.stalePaths.join("、")}）`,
        tone: "warn",
        target: { kind: "file", relPath: firstStale },
      });
    }
  }

  // 6. 定时任务（带时区下次运行、上次结果、风险/成本标识与项目内可处理提示）
  const profileMap = new Map(
    (input.profiles ?? []).map((p) => [p.id, `${p.name}（${p.agent}）`]),
  );
  const projSchedules = schedulesForProject(input.schedules as ScheduleDto[], input.projectRoot, isWin);
  const scheduleRows: ProjectOverviewRow[] = [];
  const riskPrompts: ProjectOverviewRiskPrompt[] = [];

  for (const sched of projSchedules) {
    const missed = extractUnackedMissedRun(sched);
    const latestOk = sched.history.find((r) => r.status === "ok");
    const hasUnreviewedRun = Boolean(
      latestOk && !latestOk.adopted && !latestOk.noop && latestOk.runId,
    );
    const usesAi = !sched.event || sched.event.mode === "run";
    const risk = deriveScheduleRiskSummary({
      useAi: usesAi,
      grantNetwork: sched.grant?.network ?? "academic",
      profileLabel: sched.profileId ? (profileMap.get(sched.profileId) ?? sched.profileId) : null,
      model: sched.model ?? null,
      budgetUsd: sched.grant?.budgetUsd ?? null,
    });

    const cadenceText = sched.event
      ? `事件触发（${sched.event.mode === "run" ? "调用 AI" : "仅记录"}）`
      : frequencyLabel(
          sched.frequency,
          sched.weekday,
          sched.hour,
          sched.minute,
          sched.intervalHours,
        );
    const nextText = formatNextRunWithTimeZone(sched.nextRunAt ?? null, tz, sched.enabled);
    const statusLabel = sched.runningRunId
      ? "运行中"
      : !sched.enabled
        ? sched.pausedReason
          ? "自动暂停"
          : "已停用"
        : missed
          ? "有漏跑待确认"
          : hasUnreviewedRun
            ? "有结果待处理"
            : "已启用";

    const lastRec = sched.history[0];
    const lastBrief = missed
      ? `漏跑报告（${skipReasonText(missed.skipReason)}）：未自动补跑收费任务`
      : hasUnreviewedRun
        ? `上次结果待处理${latestOk?.newEntries != null ? `（新命中 ${latestOk.newEntries} 篇）` : ""}`
        : lastRec
          ? `上次：${lastRec.summary?.split(/\r?\n/)[0]?.slice(0, 48) || lastRec.status}`
          : "尚无运行记录";

    scheduleRows.push({
      id: `sched-${sched.id}`,
      label: sched.name,
      value: statusLabel,
      meta: `${cadenceText} · 下次：${nextText} · ${lastBrief}`,
      tone:
        missed || sched.grantRequest || sched.pausedReason
          ? "warn"
          : hasUnreviewedRun
            ? "accent"
            : sched.enabled
              ? "ok"
              : "default",
      badges: risk.badges,
      target: {
        kind: "schedule",
        scheduleId: sched.id,
        runId: latestOk?.runId ?? lastRec?.runId ?? null,
        hasUnreviewedRun,
        hasMissedRun: Boolean(missed),
      },
    });

    if (missed) {
      riskPrompts.push({
        id: `prompt-missed-${sched.id}`,
        kind: "missed_run",
        scheduleId: sched.id,
        scheduleName: sched.name,
        title: `「${sched.name}」在${skipReasonText(missed.skipReason)}期间漏跑`,
        detail: "唤醒后未自动补跑收费模型任务；可由你确认现在补跑一次或忽略本次漏跑。",
      });
    }
    if (sched.grantRequest) {
      riskPrompts.push({
        id: `prompt-grant-${sched.id}`,
        kind: "grant_request",
        scheduleId: sched.id,
        scheduleName: sched.name,
        title: `「${sched.name}」有联网或权限范围待确认`,
        detail: `上次运行被授权范围拦下：${sched.grantRequest.blocked.slice(0, 2).join("、") || "外部访问"}`,
      });
    } else if (!sched.enabled && sched.pausedReason) {
      riskPrompts.push({
        id: `prompt-paused-${sched.id}`,
        kind: "auto_paused",
        scheduleId: sched.id,
        scheduleName: sched.name,
        title: `「${sched.name}」已自动暂停`,
        detail: sched.pausedReason,
      });
    }
  }

  // 7. 人工事项
  const humanRows: ProjectOverviewRow[] = input.humanTasks.map((ht) => ({
    id: `ht-${ht.step}-${ht.title}`,
    label: ht.title,
    value: ht.done ? "已完成" : "待处理",
    meta: [ht.step, ht.target ? `落点：${ht.target}` : null].filter(Boolean).join(" · "),
    tone: ht.done ? "ok" : "warn",
    target: {
      kind: "human_task",
      step: ht.step,
      title: ht.title,
      targetRelPath: ht.target ?? null,
      done: ht.done,
    },
  }));

  const sections: ProjectOverviewSection[] = [
    {
      id: "sec-goal",
      kind: "goal",
      title: isResearch ? "研究目标" : "项目目标",
      emptyText: "尚未写入目标说明",
      rows: goalRows,
    },
    {
      id: "sec-stages",
      kind: "stages",
      title: "阶段进展",
      emptyText: "当前项目未配置分阶段流程",
      rows: stageRows,
    },
    ...(isResearch
      ? [
          {
            id: "sec-materials",
            kind: "materials" as const,
            title: "资料数量",
            subtitle: "与顶栏清单同源计算",
            emptyText: "尚无文献清单记录",
            rows: materialRows,
          },
        ]
      : []),
    {
      id: "sec-decisions",
      kind: "decisions",
      title: "最近决定",
      subtitle: "仅展示已确认决定与验收记录",
      emptyText: "暂无已确认决定（模型未确认推测不在此展示）",
      rows: decisionRows,
    },
    {
      id: "sec-stale",
      kind: "stale_artifacts",
      title: "需重核的成果",
      emptyText: "当前无待重核的成果或过期引用",
      rows: staleRows,
    },
    {
      id: "sec-schedules",
      kind: "schedules",
      title: "定时任务",
      subtitle: `时区：${tz}`,
      emptyText: "当前项目暂无定时任务",
      rows: scheduleRows,
    },
    {
      id: "sec-human-tasks",
      kind: "human_tasks",
      title: "人工事项",
      emptyText: "当前项目无待办人工事项",
      rows: humanRows,
    },
    ...(input.extraSections ?? []),
  ];

  return {
    projectName,
    workMode,
    timeZone: tz,
    riskPrompts,
    sections,
  };
}

/** 构造在项目概览处理完人工事项或定时结果后写入主对话的 T11 原生 Mesa 状态回执（不写 CLI 会话文件）。 */
export function buildOverviewActionReceiptInput(opts: {
  projectRoot: string;
  actionType: "human_task_done" | "human_task_reopened" | "schedule_result_adopted" | "schedule_missed_resolved";
  subjectLabel: string;
  summary: string;
  sourceRef: string;
  nonce?: string | number;
  isWindows?: boolean;
}): MainChatReceiptInputDto {
  const projKey = pathKey(opts.projectRoot, opts.isWindows ?? false);
  const stamp = opts.nonce ?? Date.now();
  return {
    idempotencyKey: `overview::${projKey}::${opts.actionType}::${opts.sourceRef}::${stamp}`,
    kind: "action_executed",
    taskLabel: opts.subjectLabel,
    workspaceName: null,
    worktreePath: null,
    runId: null,
    sourceKind: "action_card",
    sourceRef: opts.sourceRef,
    title: `已在项目概览处理：${opts.subjectLabel}`,
    summary: opts.summary,
    occurredAt: new Date().toISOString(),
  };
}
