/**
 * 唯一工作空间主对话流、引导卡、0-token 惰性回执卡、智能续聊/新开判断与交接包预览（M2a-2 / M2a-3，2026-12-14）。
 */

import { pathKey, pathWithin } from "./path-utils.ts";
import type { ProjectDto, WorkspaceDto } from "./types.ts";
export { buildExperienceBenchmarkReport, evaluateExperiencePath } from "./experience-benchmark.ts";
export type { BenchmarkSample, ExperienceBenchmarkReport, ExperiencePathInput, ExperiencePathResult } from "./experience-benchmark.ts";
export { buildJointDeliveryReport, evaluateUpgradeRecovery } from "./joint-delivery.ts";
export type { DeliveryEvidence, DeliveryEvidenceStatus, JointDeliveryReport, UpgradeRecoveryInput, UpgradeRecoveryResult } from "./joint-delivery.ts";

export interface ProjectEntryRoute {
  page: "terminal";
  permissionMode: "ask";
  pinMainConversation: boolean;
  workKind: "research" | "coding" | "office";
}

export interface GuidanceAction {
  id: "discuss_task" | "import_zotero" | "open_signoff" | "open_desk";
  label: string;
  hint: string;
}

export interface WorkspaceGuidanceCard {
  projectName: string;
  headline: string;
  actions: GuidanceAction[];
}

export interface LazyReceiptCard {
  runId: string;
  title: string;
  summary: string;
  deliverableCount: number;
  zeroToken: true;
  signoffReady: boolean;
}

export interface SessionContinuityAdvice {
  recommend: "resume" | "new_session";
  title: string;
  reason: string;
  needsHandoffPacket: boolean;
}

export interface HandoffBriefInput {
  target: string;
  goal: string;
  authorityDoc?: string;
  stopGate?: string;
  redLines?: readonly string[];
}

export type RecoveryTicketResolveAction =
  | "claim"
  | "dismiss"
  | "hot_handoff"
  | "cancel_handoff"
  | "confirm_handoff";

export interface RecoveryTicketItem {
  ticketId: string;
  runId: string;
  generation: number;
  projectRoot: string;
  agentId: string;
  profileId?: string | null;
  resumeAtMs: number;
  handoffOrderPath?: string | null;
  status:
    | "pending"
    | "claimed"
    | "draft_prepared"
    | "resumed"
    | "downgraded_manual"
    | "invalidated"
    | "dismissed"
    | string;
  preparedHandoffAgent?: string | null;
  preparedHandoffAt?: string | null;
  reason: string;
  createdAt: string;
  updatedAt: string;
}

export function describeRecoveryTicketStatus(ticket: Pick<RecoveryTicketItem, "status" | "preparedHandoffAgent">): string {
  if (ticket.status === "draft_prepared") {
    return ticket.preparedHandoffAgent
      ? `热接棒草稿已填（${ticket.preparedHandoffAgent}）`
      : "热接棒草稿已填";
  }
  if (ticket.status === "downgraded_manual") return "需人工确认";
  return "待恢复";
}

/** 唯一工作空间入口路由：科研/编程/目标项目统一进入运行页，主对话置顶且默认 ask 档 */
export function resolveProjectEntryRoute(project: Pick<ProjectDto, "workMode">): ProjectEntryRoute {
  const mode = (project.workMode ?? "").trim().toLowerCase();
  const workKind = mode === "coding" ? "coding" : mode === "office" ? "office" : "research";
  return {
    page: "terminal",
    permissionMode: "ask",
    pinMainConversation: true,
    workKind,
  };
}

export function resolveProjectRoot(
  cwd: string,
  projects: readonly string[],
  workspaces: readonly Pick<WorkspaceDto, "repoPath" | "worktreePath">[],
  isWindows: boolean,
): string | null {
  const roots = [
    ...workspaces.map((w) => ({ path: w.worktreePath, root: w.repoPath })),
    ...[...projects, ...workspaces.map((w) => w.repoPath)].map((p) => ({ path: p, root: p })),
  ];
  return roots.filter(({ path }) => pathWithin(cwd, path, isWindows))
    .sort((a, b) => pathKey(b.path, isWindows).length - pathKey(a.path, isWindows).length)[0]?.root ?? null;
}

/** 首开项目的轻量引导卡：讨论任务书、导入文献、打开签字台或开启多栏协作 */
export function buildGuidanceCard(project: Pick<ProjectDto, "name" | "workMode">, stepCount: number): WorkspaceGuidanceCard {
  const route = resolveProjectEntryRoute(project);
  const actions: GuidanceAction[] = [
    {
      id: "discuss_task",
      label: stepCount > 0 ? "讨论本步任务书" : "商讨课题目标与任务书",
      hint: "在主对话里敲定目标、边界和交付要求，再决定是否新开子会话干活",
    },
  ];
  if (route.workKind === "research") {
    actions.push(
      {
        id: "import_zotero",
        label: "导入文献资料",
        hint: "原地从 Zotero 库按分类只读导入，或登记本地 PDF 目录与题录文件",
      },
      {
        id: "open_signoff",
        label: "打开科研签字台",
        hint: "在右侧栏独立重跑核验、看四段科学差异并决定采纳或返工",
      },
    );
  }
  actions.push({
    id: "open_desk",
    label: "开启多栏协作桌",
    hint: "需要多位 AI 并排商讨或分工时随时展开，切回列表不丢进展",
  });
  return {
    projectName: project.name || "当前项目",
    headline:
      route.workKind === "research"
        ? "当前位于唯一科研工作空间：主对话负责商讨与把关，子任务在隔离副本推进"
        : "当前位于统一工作空间主对话：直接沟通方案并按需派发子会话",
    actions,
  };
}

/** 0-token 惰性回执卡：子会话完工时只做本地状态汇总，绝不自动唤醒大模型 */
export function buildLazyReceiptCard(input: {
  runId: string;
  title: string;
  deliverables?: readonly string[];
  summary?: string;
}): LazyReceiptCard {
  const count = input.deliverables?.length ?? 0;
  return {
    runId: input.runId,
    title: input.title.trim() || "子会话已完工",
    summary:
      input.summary?.trim() ||
      (count > 0
        ? `已产出 ${count} 项候选文件，点击右侧「科研签字」独立核验并决定是否采纳。`
        : "子会话已结束，点击查看结果或进入签字台核对。"),
    deliverableCount: count,
    zeroToken: true,
    signoffReady: true,
  };
}

/** 智能「续聊 vs 新开清爽会话」建议：短会审续聊省缓存，跨大阶段或超过 24 轮写交接单开新桌 */
export function decideSessionContinuity(input: {
  turnCount: number;
  stageChanged: boolean;
  hasHandoffPacket: boolean;
}): SessionContinuityAdvice {
  if (input.stageChanged || input.turnCount >= 24) {
    return {
      recommend: "new_session",
      title: "建议带交接单新开清爽会话",
      reason: input.stageChanged
        ? "已切换大阶段，带书面交接单开新会话能避免旧上下文干扰并大幅省额度。"
        : `当前会话已累计 ${input.turnCount} 轮，上下文偏长，压缩交接单后新开一桌更轻快。`,
      needsHandoffPacket: !input.hasHandoffPacket,
    };
  }
  return {
    recommend: "resume",
    title: "适合在当前会话续聊收口",
    reason: "当前对话轮次精炼且处于同一阶段，续聊可直接复用上下文缓存。",
    needsHandoffPacket: false,
  };
}

/** 格式化磁盘交接单摘要，方便一键填进子会话或新开对话首句 */
export function formatHandoffBrief(input: HandoffBriefInput): string {
  const doc = input.authorityDoc?.trim() || "TASK.md";
  const stop = input.stopGate?.trim() || "产出 report.md 与 summary.json 后即停待验收";
  const lines = [
    `【派工交接单 · ${input.target.trim() || "子任务"}】`,
    `- 权威方案：${doc}`,
    `- 本阶段目标：${input.goal.trim()}`,
    `- 硬停止点：${stop}`,
  ];
  if (input.redLines && input.redLines.length > 0) {
    lines.push(`- 红线：${input.redLines.join("；")}`);
  }
  lines.push("- 纪律：跑耗时命令用单条阻塞脚本跑完再汇报，禁止短轮询反复唤醒模型。");
  return lines.join("\n");
}
