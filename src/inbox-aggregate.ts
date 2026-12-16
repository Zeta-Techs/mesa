/**
 * 全局「待处理」收件箱纯聚合逻辑（原散落在 WorkspacesPage.tsx 内，依赖开机隐藏挂载项目页）：
 * 将工作区冲突/可合并、终端待确认、外部活跃会话、文献雷达命中、定时任务、待核验产物、
 * Agent 人工请求、技能适配、配置校验失败与缺失 Git 统一归并为 `InboxItem[]`。
 */

import { depInboxItem, type DepCheckDto } from "./dep-check.ts";
import { helpInboxLine, helpItemsSignature } from "./help-requests.ts";
import {
  inboxTaskLabel,
  inboxTaskLine,
  isHelpDismissed,
} from "./inbox.ts";
import {
  litInboxCandidates,
  litInboxForRegisteredProjects,
} from "./lit-watch.ts";
import { sanitizeDiagnosticSamplePayload } from "./log-tail-excerpt.ts";
import { pathKey, samePath } from "./path-utils.ts";
import {
  buildRunOverview,
  runIdForPath,
  workspaceAgentBusy,
  workspaceReviewInboxEligible,
  type RunOverviewInput,
} from "./run-overview.ts";
import {
  describeScheduleExecutionTransparency,
  evaluateScheduleNoAutoRebillGuard,
  scheduleInboxCandidates,
} from "./schedule-tasks.ts";
import type { InboxItem, SkillAdaptJob } from "./store.ts";
import type {
  HelpRequestDto,
  PendingArtifactDto,
  Profile,
  ScheduleDto,
  SessionMetaDto,
  WorkspaceDto,
} from "./types.ts";

export interface InboxProjectLite {
  path: string;
  name: string;
}

export interface InboxWsHealthLite {
  conflict?: boolean | null;
  staleBase?: boolean;
  readyToMerge?: boolean;
}

export interface AppInboxSnapshotDto {
  projects: InboxProjectLite[];
  workspaces: WorkspaceDto[];
  health: Record<string, InboxWsHealthLite>;
  artifactReady: PendingArtifactDto[];
  schedules: ScheduleDto[];
  helpRequests: HelpRequestDto[];
}

function pathBaseName(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export interface BuildAppInboxInput {
  snapshot: AppInboxSnapshotDto;
  terminalRunInputs: readonly RunOverviewInput[];
  sessions: readonly SessionMetaDto[];
  liveTail: Record<string, string>;
  helpDismissed: Record<string, string>;
  skillAdaptJobs: Record<string, SkillAdaptJob>;
  profileIssues: Record<string, { name: string; agent?: string; reason: string }>;
  profiles: readonly Profile[];
  depCheck: DepCheckDto | null;
  isWindows: boolean;
  nowMs?: number;
}

/** 汇总全站 11 类待处理事项为统一的 `InboxItem[]`（尚未过 inboxDismissed 过滤） */
export function buildAppInboxItems(input: BuildAppInboxInput): InboxItem[] {
  const {
    snapshot,
    terminalRunInputs,
    sessions,
    liveTail,
    helpDismissed,
    skillAdaptJobs,
    profileIssues,
    profiles,
    depCheck,
    isWindows,
    nowMs,
  } = input;

  const active = snapshot.workspaces.filter((w) => w.status !== "archived");
  const health = snapshot.health;
  const projects = snapshot.projects;
  const runItems = buildRunOverview([...terminalRunInputs]).items;
  const litCandidates = litInboxCandidates(snapshot.schedules, nowMs);
  const schedCandidates = scheduleInboxCandidates(snapshot.schedules);
  const depItem = depInboxItem(depCheck);
  // R28（V28A）：同一轮定时运行（相同 runId 或同一隔离工作树 isolationPath）在雷达命中、定时产物与工作区待评审间只计 1 个待办
  const claimedScheduleRunKeys = new Set<string>();
  const claimedScheduleWorktrees = new Set<string>();
  const claimScheduledRunOnce = (
    scheduleId: string,
    runId?: string | null,
    isolationPath?: string | null,
  ): boolean => {
    const cleanRun = runId?.trim() || "";
    const cleanIso = isolationPath?.trim() ? pathKey(isolationPath.trim(), isWindows) : "";
    if (cleanRun && claimedScheduleRunKeys.has(`run:${cleanRun}`)) return false;
    if (cleanIso && claimedScheduleWorktrees.has(cleanIso)) return false;
    const schedSlotKey = `sched:${scheduleId}:${cleanRun || cleanIso}`;
    if ((cleanRun || cleanIso) && claimedScheduleRunKeys.has(schedSlotKey)) return false;
    if (cleanRun) claimedScheduleRunKeys.add(`run:${cleanRun}`);
    if (cleanIso) claimedScheduleWorktrees.add(cleanIso);
    if (cleanRun || cleanIso) claimedScheduleRunKeys.add(schedSlotKey);
    return true;
  };

  return [
    ...active
      .filter((w) => health[w.id]?.conflict)
      .map((w): InboxItem => ({
        key: `conflict:${w.id}`,
        dot: "bg-warn-text",
        text: health[w.id]?.staleBase
          ? inboxTaskLine(w.name, "需重新同步")
          : inboxTaskLine(w.name, "有冲突"),
        actionLabel: health[w.id]?.staleBase ? "重新同步" : "解决冲突",
        action: {
          type: "review",
          worktreePath: w.worktreePath,
          runId: runIdForPath(terminalRunInputs, w.worktreePath, isWindows),
          intent: "resolve-conflict",
        },
      })),
    ...runItems
      .filter((it) => it.attention === "confirm")
      .map((it): InboxItem => ({
        key: `confirm:${it.runId ?? it.tabId}`,
        dot: "bg-warn-text",
        text: inboxTaskLine(
          inboxTaskLabel({ title: it.title, cwdLabel: it.cwdLabel }),
          "待确认",
        ),
        actionLabel: "去处理",
        action: it.runId
          ? { type: "run", runId: it.runId }
          : { type: "run", tabId: it.tabId },
      })),
    ...sessions
      .filter(
        (s) =>
          s.live &&
          !s.internal &&
          liveTail[`${s.agent}:${s.sessionId}`] === "confirm",
      )
      .map((s): InboxItem => ({
        key: `live:${s.agent}:${s.sessionId}`,
        dot: "bg-warn-text",
        text: inboxTaskLine(
          inboxTaskLabel({
            title: s.customTitle ?? s.title,
            cwdLabel: pathBaseName(s.projectPath),
          }),
          "待确认",
        ),
        actionLabel: "去查看",
        action: {
          type: "session",
          agent: s.agent,
          sessionId: s.sessionId,
        },
      })),
    ...litInboxForRegisteredProjects(
      litCandidates,
      projects.map((p) => p.path),
      isWindows,
    )
      .filter((c) => claimScheduledRunOnce(c.scheduleId, c.runId, c.isolationPath))
      .map((c): InboxItem => {
      const projectName =
        projects.find((p) => samePath(p.path, c.projectRoot, isWindows))?.name ??
        pathBaseName(c.projectRoot);
      if (c.isolationPath && !c.adopted) {
        return {
          key: `lit:${c.scheduleId}:${c.at}`,
          dot: "bg-ok-text",
          text: inboxTaskLine(projectName, `有${c.count}条新命中待评审`),
          actionLabel: "去评审",
          action: {
            type: "review",
            worktreePath: c.isolationPath,
            runId: c.runId ?? null,
          },
        };
      }
      return {
        key: `lit:${c.scheduleId}:${c.at}`,
        dot: "bg-ok-text",
        text: inboxTaskLine(projectName, `有${c.count}条新命中`),
        actionLabel: "去看看",
        action: { type: "litWatch", projectRoot: c.projectRoot },
      };
    }),
    ...schedCandidates
      .filter((c) => projects.some((p) => samePath(p.path, c.projectRoot, isWindows)))
      .filter((c) =>
        c.kind === "review"
          ? claimScheduledRunOnce(c.scheduleId, c.runId, c.isolationPath)
          : true,
      )
      .map((c): InboxItem => {
        const projectName =
          projects.find((p) => samePath(p.path, c.projectRoot, isWindows))?.name ??
          pathBaseName(c.projectRoot);
        if (c.kind === "stalled") {
          return {
            key: `sched:stalled:${c.scheduleId}`,
            dot: "bg-warn-text",
            text: inboxTaskLine(projectName, `「${c.scheduleName}」可能卡住了：${c.count} 分钟没有动静`),
            actionLabel: "去看看",
            action: { type: "schedules", projectRoot: c.projectRoot },
          };
        }
        if (c.kind === "paused") {
          return {
            key: `sched:paused:${c.scheduleId}`,
            dot: "bg-warn-text",
            text: inboxTaskLine(projectName, `「${c.scheduleName}」已自动暂停`),
            actionLabel: "去看看",
            action: { type: "schedules", projectRoot: c.projectRoot },
          };
        }
        return {
          key: `sched:review:${c.scheduleId}:${c.runId ?? ""}`,
          dot: "bg-ok-text",
          text: inboxTaskLine(
            projectName,
            `「${c.scheduleName}」有新产物待评审${c.count ? `（评审完另有 ${c.count} 批事件接着处理）` : ""}`,
          ),
          actionLabel: "去评审",
          action: {
            type: "review",
            worktreePath: c.isolationPath ?? "",
            runId: c.runId ?? null,
          },
        };
      }),
    ...active
      .filter(
        (w) =>
          !claimedScheduleWorktrees.has(pathKey(w.worktreePath, isWindows)) &&
          workspaceReviewInboxEligible({
          readyToMerge: health[w.id]?.readyToMerge,
          conflict: health[w.id]?.conflict,
          agentBusy: workspaceAgentBusy(
            w.worktreePath,
            terminalRunInputs,
            isWindows,
          ),
        }),
      )
      .map((w): InboxItem => ({
        key: `ready:${w.id}`,
        dot: "bg-ok-text",
        text: inboxTaskLine(w.name, "待评审"),
        actionLabel: "去评审",
        action: {
          type: "review",
          worktreePath: w.worktreePath,
          runId: runIdForPath(terminalRunInputs, w.worktreePath, isWindows),
        },
      })),
    ...snapshot.artifactReady
      .filter((a) => {
        const h = health[a.workspaceId];
        return !h?.readyToMerge && !h?.conflict;
      })
      .map((a): InboxItem => ({
        key: `artifacts:${a.workspaceId}`,
        dot: "bg-ok-text",
        text: inboxTaskLine(a.workspaceName, "待核验"),
        actionLabel: "去核验",
        action: { type: "artifacts", workspaceId: a.workspaceId },
      })),
    ...snapshot.helpRequests
      .flatMap((h) => {
        const line = helpInboxLine(h);
        return line ? [{ h, line }] : [];
      })
      .filter(
        ({ h }) => !isHelpDismissed(helpDismissed, h.root, helpItemsSignature(h.items)),
      )
      .map(({ h, line }): InboxItem => ({
        key: `help:${h.root}`,
        dot: "bg-warn-text",
        text: inboxTaskLine(h.workspaceName ?? "主仓", line),
        actionLabel: "去回答",
        dismissSignature: helpItemsSignature(h.items),
        action: { type: "help", projectRoot: h.root },
      })),
    ...Object.values(skillAdaptJobs)
      .filter((job) => job.status !== "running" && !job.opened)
      .map((job): InboxItem => ({
        key: `skill:${job.skillId}`,
        dot: job.status === "ready" ? "bg-ok-text" : "bg-warn-text",
        text: inboxTaskLine(
          job.skillName,
          job.status === "ready" ? "适配稿已生成" : "适配稿生成失败",
        ),
        actionLabel: "去查看",
        action: { type: "skillAdapt", skillId: job.skillId },
      })),
    ...Object.entries(profileIssues)
      .filter(([id]) => profiles.some((p) => p.id === id))
      .map(([id, issue]): InboxItem => ({
        key: `profile:${id}`,
        dot: "bg-warn-text",
        text: `配置「${issue.name}」验证失败：${issue.reason}`,
        actionLabel: "去修复",
        action: { type: "profiles" },
      })),
    ...(depItem
      ? [
          {
            key: depItem.key,
            dot: "bg-warn-text",
            text: depItem.text,
            actionLabel: "去处理",
            action: { type: "settings" as const, section: "diag" as const },
          },
        ]
      : []),
  ];
}

/**
 * R28（V28A / V28B）：跨主对话回执卡与全局通知收件箱统一去重计数——同一轮定时运行在主对话与通知只计 1 个待办，
 * 附带计划透明摘要与诊断样本脱敏快照。
 */
export function buildUnifiedScheduleTodoAndDiagReport(input: {
  inboxItems: readonly InboxItem[];
  mainChatReceiptRunIds: readonly string[];
  schedules: readonly ScheduleDto[];
  rawDiagnosticSample?: Record<string, unknown>;
  now?: Date;
  timeZone?: string;
}): {
  uniqueTodoKeys: string[];
  scheduleOverviews: ReturnType<typeof describeScheduleExecutionTransparency>[];
  noRebillOnDuplicateNotification: ReturnType<typeof evaluateScheduleNoAutoRebillGuard>;
  sanitizedDiagnosticSample: Record<string, unknown>;
} {
  const seenRunIds = new Set<string>();
  const uniqueTodoKeys: string[] = [];
  const isoToRunId = new Map<string, string>();
  for (const s of input.schedules) {
    for (const r of s.history ?? []) {
      if (r.isolationPath && r.runId) {
        isoToRunId.set(pathKey(r.isolationPath, false), r.runId);
        isoToRunId.set(pathKey(r.isolationPath, true), r.runId);
      }
    }
  }

  for (const item of input.inboxItems) {
    if (item.action.type === "review") {
      const resolvedRunId =
        item.action.runId ||
        (item.action.worktreePath ? isoToRunId.get(pathKey(item.action.worktreePath, false)) : undefined) ||
        (item.action.worktreePath ? isoToRunId.get(pathKey(item.action.worktreePath, true)) : undefined);
      if (resolvedRunId) {
        if (seenRunIds.has(resolvedRunId)) continue;
        seenRunIds.add(resolvedRunId);
      }
    }
    uniqueTodoKeys.push(item.key);
  }

  for (const rid of input.mainChatReceiptRunIds) {
    const clean = rid.trim();
    if (!clean || seenRunIds.has(clean)) continue;
    seenRunIds.add(clean);
    uniqueTodoKeys.push(`main-receipt:${clean}`);
  }

  const scheduleOverviews = input.schedules.map((s) =>
    describeScheduleExecutionTransparency(s, {
      now: input.now,
      timeZone: input.timeZone,
    }),
  );

  const noRebillOnDuplicateNotification = evaluateScheduleNoAutoRebillGuard({
    trigger: "duplicate_notification",
    candidateSlotOrRunId: input.mainChatReceiptRunIds[0] ?? "slot-0",
    alreadyBilledIds: seenRunIds,
  });

  return {
    uniqueTodoKeys,
    scheduleOverviews,
    noRebillOnDuplicateNotification,
    sanitizedDiagnosticSample: sanitizeDiagnosticSamplePayload(
      input.rawDiagnosticSample ?? {},
    ),
  };
}

