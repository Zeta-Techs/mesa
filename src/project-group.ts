/**
 * 项目群纯逻辑（docs/design-expert-roster.md P0）：
 * - Rust `project_group.rs` DTO 镜像类型；
 * - 步骤短名、防撞单字头像（与 Rust 侧同口径）；
 * - 实时状态叠加：后端只给落盘事实，前端把 `terminalRunInputs`（同 `run-blocker.ts` 唯一出处）
 *   叠加为「在做 / 等确认」，不在后端另算一套；
 * - 开场卡路线图与未填全局设定解析（复用 `setting-choices.ts`）；
 * - 是否有项目群判断（有流程步骤的科研项目）。
 */
import { pathWithin, samePath } from "./path-utils.ts";
import type { ProjectUsageDto } from "./types.ts";
import { parseSettingLine, type SettingField } from "./setting-choices.ts";
import { isSettingPlaceholder } from "./project-context.ts";
import type { RunOverviewInput } from "./run-overview.ts";

import type { OwnerFactStatsDto } from "./owner-inbox.ts";
import type { DelegationPromotionDto, PendingOrderDto } from "./delegation.ts";
import type { ExpertDto } from "./experts.ts";
import type { GroupScheduleThreadDto, SpecialistTaskDto } from "./p5-group.ts";

export interface GroupConsultMemberConclusionDto {
  name: string;
  agent: string;
  answered: boolean;
  conclusion: string;
}

export interface GroupConsultSummaryDto {
  id: string;
  title: string;
  question: string;
  updatedAt: string;
  memberCount: number;
  answeredCount: number;
  sameFamilyWarning: boolean;
  conclusions: GroupConsultMemberConclusionDto[];
}

export interface HandbackSummaryDto {
  did: string;
  needsDecision: string;
  downstreamImpact: string;
  reviewOnDesktop: boolean;
}

export interface PeerMailSummaryDto {
  pairKey: string;
  fromRun?: string;
  toRun?: string;
  fromLabel: string;
  toLabel: string;
  count: number;
  held: boolean;
  latestAt: string;
  preview: string;
}

export interface GroupActionChipDto {
  label: string;
  kind: "step" | "file" | "thread" | "review" | "rework" | "tag" | string;
  target?: string | null;
}

export interface GroupMemberDto {
  id: string;
  stepIndex: number;
  stepN: number;
  name: string;
  shortName: string;
  avatar: string;
  workspaceName: string;
  workspaceId?: string | null;
  worktreePath?: string | null;
  stepKind: string;
  kindGroup: "lit" | "data" | "write" | "other" | string;
  /** 落盘态：idle | open | review | conflict | failed | saved | archived；叠加实时态后可为 working | confirm */
  state: string;
  stateLabel: string;
  saved: boolean;
  archived: boolean;
  mergedAt?: string | null;
  staleUpstream?: string | null;
  checksPassed: number;
  checksBlocked: number;
  checksNeedsHuman: number;
  helpOpen: number;
  humanDone: number;
  humanTotal: number;
  connectionLabel?: string | null;
  expectedArtifacts: string[];
  failure?: string | null;
  hasUncommitted: boolean;
  ahead: number;
  /** P1b：待办箱当前待处理件数 */
  inboxPendingCount?: number;
  /** P1b / 拍板第 64 条：工位事实计数 */
  factStats?: OwnerFactStatsDto | null;
  /** P2 / K14：待评审时的交差固定三段 */
  handbackSummary?: HandbackSummaryDto | null;
  /** 前端叠加：当前活跃终端标签 id（点击直达） */
  liveTabId?: string | null;
  /** 前端叠加：阻塞/等待提示原文 */
  liveNote?: string | null;
}

export interface GroupThreadStepDto {
  stepN?: number | null;
  stepName: string;
  shortName: string;
  avatar: string;
  workspaceId?: string | null;
  workspaceName?: string | null;
  worktreePath?: string | null;
  connectionLabel?: string | null;
  status: "done" | "review" | "active" | "working" | "confirm" | "queued" | "skipped" | "stopped" | "failed" | string;
  statusLabel: string;
  startedAt?: string | null;
  savedAt?: string | null;
  checksPassed: number;
  checksBlocked: number;
  checksNeedsHuman: number;
  savedPaths: string[];
  queueReason?: string | null;
}

export interface GroupTimelineItemDto {
  id: string;
  kind: "action" | "owner_reply" | "mesa_check" | "assistant_note" | string;
  at?: string | null;
  actor: "mesa" | "you" | "assistant" | "owner" | string;
  actorName: string;
  actorAvatar?: string | null;
  modelLabel?: string | null;
  stepN?: number | null;
  verb?: string | null;
  text: string;
  chips?: GroupActionChipDto[];
  checksPassed?: number | null;
  checksBlocked?: number | null;
  checksNeedsHuman?: number | null;
}

export interface GroupThreadSummaryDto {
  id: string;
  source: "rework" | "dispatch" | string;
  sourceLabel: string;
  title: string;
  reason: string;
  initiator: string;
  authBasis: string;
  status: "active" | "review" | "done" | "stopped" | "closed" | "failed" | string;
  statusLabel: string;
  createdAt?: string | null;
  updatedAt?: string | null;
  steps: GroupThreadStepDto[];
  latestAction?: GroupTimelineItemDto | null;
  costUsd?: number | null;
  mixedRound: boolean;
  closed: boolean;
  closedAt?: string | null;
  canStop: boolean;
  reviewStepN?: number | null;
  reviewWorkspaceId?: string | null;
  reworkRelPath?: string | null;
}

export interface GroupThreadDetailDto {
  summary: GroupThreadSummaryDto;
  topics: string[];
  clues?: string | null;
  scale?: number | null;
  reads: string[];
  relatedFiles: string[];
  timeline: GroupTimelineItemDto[];
  durationLabel?: string | null;
}

export interface GroupTodoItemDto {
  id: string;
  kind: "confirm" | "review" | "conflict" | "help" | "failed" | "resume" | "human" | string;
  priority: number;
  stepN?: number | null;
  stepName?: string | null;
  stepShortName?: string | null;
  stepAvatar?: string | null;
  workspaceId?: string | null;
  threadId?: string | null;
  threadTitle?: string | null;
  title: string;
  detail: string;
  actionLabel: string;
  at?: string | null;
  /** 实时确认项附带的终端标签 id */
  tabId?: string | null;
}

export interface GroupPendingResumeDto {
  key: string;
  threadId: string;
  threadTitle: string;
  fromStep: string;
  nextStep: string;
  nextStepN?: number | null;
  savedAt: string;
  summary: string;
}

export interface GroupOverviewDto {
  projectRoot: string;
  projectName: string;
  hasPipeline: boolean;
  isLegacyProject: boolean;
  welcomeDismissed: boolean;
  topic?: string | null;
  settings: string[];
  members: GroupMemberDto[];
  activeThreads: GroupThreadSummaryDto[];
  archivedThreads: GroupThreadSummaryDto[];
  todos: GroupTodoItemDto[];
  pendingResumes: GroupPendingResumeDto[];
  activeCount: number;
  todoCount: number;
  /** P2：授权清单是否已配置 */
  delegationConfigured?: boolean;
  /** P2：项目群「暂停自动」总开关 */
  delegationPaused?: boolean;
  /** P2：清单外或撞封顶的待批委派/补料单 */
  pendingOrders?: PendingOrderDto[];
  /** P2 / 拍板第 64 条：连续 3 次原样批准后的放开建议 */
  delegationPromotions?: DelegationPromotionDto[];
  /** P2 / §8.1：负责人间问事折叠行 */
  peerMailSummaries?: PeerMailSummaryDto[];
  /** P4 / §17.5：群里只读研讨线程卡 */
  consultThreads?: GroupConsultSummaryDto[];
  /** P4 / §17.7：项目已请的顾问与流程外专家 */
  experts?: ExpertDto[];
  /** P5 / §17.7 & §26.4：流程外专家单路任务与助手的活 */
  specialistTasks?: SpecialistTaskDto[];
  /** P5 / §17.8：挂到成员的定时职责最近动态 */
  scheduleThreads?: GroupScheduleThreadDto[];
}

/** 是否有项目群：P0–P5 仅对已套流程步骤的科研项目启用（拍板第 1、37 条） */
export function hasPipelineGroup(
  workMode: string | null | undefined,
  stepCount: number,
): boolean {
  return (workMode ?? "research") === "research" && stepCount > 0;
}

const BUILTIN_SHORT_NAMES: Record<string, string> = {
  文献检索与筛选: "检索",
  文献精读与笔记: "精读",
  精读与研究空白: "精读",
  综述大纲: "大纲",
  论文大纲: "大纲",
  综述初稿: "初稿",
  论文初稿: "初稿",
  润色与定稿: "定稿",
  润色与投稿准备: "定稿",
  格式与定稿: "定稿",
  定稿导出: "定稿",
  实验设计: "设计",
  实验执行: "实验",
  结果分析: "分析",
  结果分析与章节: "分析",
  数据登记与检查: "登记",
  清洗与整理: "清洗",
  探索性分析: "探索",
  分析报告: "报告",
  开题报告与综述: "开题",
  研究方法: "方法",
  期刊格式适配: "格式",
  投稿材料: "材料",
  搭建骨架: "骨架",
  章节写作: "写作",
  编译与排错: "编译",
};

/** 步骤短名（与 Rust `project_group::short_step_name` 同口径） */
export function shortStepName(name: string): string {
  const trimmed = name.trim();
  if (trimmed in BUILTIN_SHORT_NAMES) return BUILTIN_SHORT_NAMES[trimmed];
  const m = /^审稿意见回复（第(\d+)轮/.exec(trimmed);
  if (m) return `返修${m[1]}`;
  if (trimmed.startsWith("审稿意见回复")) return "返修";
  const chars = Array.from(trimmed);
  return chars.length <= 4 ? trimmed : chars.slice(0, 4).join("");
}

const AVATAR_SKIP = new Set([" ", "\t", "（", "）", "(", ")", "·", "-", "_", "/", "与", "和", "的"]);

/** 防撞单字头像（与 Rust `project_group::assign_avatars` 同口径） */
export function assignMemberAvatars(steps: readonly { shortName: string; name: string }[]): string[] {
  const used = new Set<string>();
  return steps.map((step, idx) => {
    const candidates = [...Array.from(step.shortName), ...Array.from(step.name)];
    let chosen: string | null = null;
    for (const ch of candidates) {
      if (AVATAR_SKIP.has(ch)) continue;
      if (!used.has(ch)) {
        chosen = ch;
        break;
      }
    }
    const avatar = chosen ?? String(idx + 1);
    used.add(avatar);
    return avatar;
  });
}

/**
 * 负责人状态 → 步骤卡流程线四态（工位「要你」区嵌步骤卡人工事项用，与 ProjectGroup `focusRunStatus` 同口径）：
 * 已保存算完成；待审、冲突走评审；有工作副本（含出错、实时在做 / 等确认）算进行中；没开工或没保存就归档算待开始。
 */
export function memberRunStatus(member: { state: string; saved: boolean }): "pending" | "active" | "review" | "done" {
  switch (member.state) {
    case "saved":
      return "done";
    case "review":
    case "conflict":
      return "review";
    case "open":
    case "failed":
    case "working":
    case "confirm":
      return "active";
    default:
      return member.saved ? "done" : "pending";
  }
}

/**
 * 把前端 `terminalRunInputs`（与 `run-blocker.ts` 同一出处）叠加到后端落盘概况上：
 * - 正在跑的成员标记 `working`；
 * - 停在确认/授权的成员标记 `confirm` 并立刻进入「要你」最顶端（拍板第 73 条）；
 * - 同步刷新在办线程对应步骤的实时状态。
 */
export function overlayLiveGroupOverview(
  overview: GroupOverviewDto,
  runs: readonly RunOverviewInput[],
  isWindows = false,
): GroupOverviewDto {
  const liveByMember = new Map<number, { state: "confirm" | "working"; tabId: string; title: string }>();
  for (const m of overview.members) {
    if (!m.worktreePath) continue;
    const hits = runs.filter(
      (r) =>
        r.running &&
        !r.shell &&
        r.cwd &&
        pathWithin(r.cwd, m.worktreePath!, isWindows),
    );
    if (hits.length === 0) continue;
    const confirmHit = hits.find((r) => r.attention === "confirm");
    if (confirmHit) {
      liveByMember.set(m.stepN, {
        state: "confirm",
        tabId: confirmHit.tabId,
        title: confirmHit.title || m.shortName,
      });
    } else {
      const workingHit = hits.find((r) => r.attention === "working") ?? hits[0];
      if (workingHit.attention === "working" || m.state === "open") {
        liveByMember.set(m.stepN, {
          state: "working",
          tabId: workingHit.tabId,
          title: workingHit.title || m.shortName,
        });
      }
    }
  }

  if (liveByMember.size === 0) return overview;

  const members: GroupMemberDto[] = overview.members.map((m) => {
    const live = liveByMember.get(m.stepN);
    if (!live) return m;
    if (live.state === "confirm") {
      return {
        ...m,
        state: "confirm",
        stateLabel: "等你确认",
        liveTabId: live.tabId,
        liveNote: "AI 停下来等你确认操作",
      };
    }
    return {
      ...m,
      state: "working",
      stateLabel: "正在做",
      liveTabId: live.tabId,
      liveNote: "正在工作副本中运行",
    };
  });

  const confirmTodos: GroupTodoItemDto[] = [];
  for (const m of members) {
    if (m.state !== "confirm" || !m.liveTabId) continue;
    confirmTodos.push({
      id: `confirm:${m.stepN}`,
      kind: "confirm",
      priority: 0,
      stepN: m.stepN,
      stepName: m.name,
      stepShortName: m.shortName,
      stepAvatar: m.avatar,
      workspaceId: m.workspaceId,
      threadId: null,
      threadTitle: null,
      title: `${m.shortName} · 等你确认`,
      detail: "AI 在运行中停下来等待你的权限或选择确认",
      actionLabel: "去确认",
      at: null,
      tabId: m.liveTabId,
    });
  }

  const overlaySteps = (steps: GroupThreadStepDto[]): GroupThreadStepDto[] =>
    steps.map((s) => {
      if (s.stepN == null || s.status === "done" || s.status === "skipped" || s.status === "stopped") {
        return s;
      }
      const live = liveByMember.get(s.stepN);
      if (!live) return s;
      return live.state === "confirm"
        ? { ...s, status: "confirm", statusLabel: "等你确认" }
        : { ...s, status: "working", statusLabel: "正在做" };
    });

  const activeThreads = overview.activeThreads.map((t) => ({
    ...t,
    steps: overlaySteps(t.steps),
  }));

  const todos = [...confirmTodos, ...overview.todos].sort(
    (a, b) => a.priority - b.priority || (a.stepN ?? 999) - (b.stepN ?? 999),
  );

  return {
    ...overview,
    members,
    activeThreads,
    todos,
    todoCount: todos.length,
  };
}

/** 金额格式化：无记录返回空串，合轮加注「含合轮」（拍板第 74 条） */
/** 本项目今天的用量（设计稿附录 C.7：让「问一次 × N」看得见；与用量页同一口径，负责人工作区的用量已归到项目） */
export interface TodayUsage {
  sessions: number;
  /** 按量计费部分的估算；一行都没价格时为 null */
  costUsd: number | null;
  /** 有模型没价格、只算了一部分 */
  partial: boolean;
  /** 有订阅账号的用量（不按量计费） */
  subscription: boolean;
}

export function todayProjectUsage(
  rows: readonly Pick<ProjectUsageDto, "projectPath" | "sessions" | "costUsd" | "costPartial" | "official">[],
  projectRoot: string,
  isWindows = false,
): TodayUsage | null {
  const mine = rows.filter((r) => samePath(r.projectPath, projectRoot, isWindows));
  if (mine.length === 0) return null;
  let sessions = 0;
  let cost = 0;
  let priced = false;
  let partial = false;
  let subscription = false;
  for (const r of mine) {
    sessions += r.sessions;
    if (r.official) {
      subscription = true;
    } else if (r.costUsd != null && Number.isFinite(r.costUsd)) {
      cost += r.costUsd;
      priced = true;
      if (r.costPartial) partial = true;
    } else {
      partial = true;
    }
  }
  if (sessions === 0) return null;
  return { sessions, costUsd: priced ? cost : null, partial, subscription };
}

/** 概况末尾那一行：「今天 6 段对话 · 约 $1.20」 */
export function todayUsageLine(u: TodayUsage): string {
  const amount = u.costUsd == null ? null : u.costUsd < 0.1 ? u.costUsd.toFixed(3) : u.costUsd.toFixed(2);
  const money = amount == null ? null : (u.partial ? "至少 $" : "约 $") + amount;
  let tail: string;
  if (money && u.subscription) tail = money + " + 订阅额度";
  else if (money) tail = money;
  else if (u.subscription) tail = "订阅额度";
  else tail = "金额未知（模型没有价格）";
  return "今天 " + u.sessions + " 段对话 · " + tail;
}

export function formatThreadCost(costUsd: number | null | undefined, mixedRound: boolean): string | null {
  if (costUsd == null || !Number.isFinite(costUsd) || costUsd <= 0) return null;
  const formatted = costUsd < 0.1 ? `$${costUsd.toFixed(3)}` : `$${costUsd.toFixed(2)}`;
  return mixedRound ? `${formatted} · 含合轮` : formatted;
}

/** 头像按步骤类型分组的柔和色（沿用设计令牌，不硬写彩虹色） */
export function memberAvatarTone(kindGroup: string): string {
  switch (kindGroup) {
    case "lit":
      return "bg-inset text-l1 border border-hairline";
    case "data":
      return "bg-inset text-l1 border border-hairline";
    case "write":
      return "bg-inset text-l1 border border-hairline";
    default:
      return "bg-inset text-l2 border border-hairline";
  }
}

/** 开场卡的路线图条目（纯由花名册成员派生，不写人设） */
export interface WelcomeRoadmapItem {
  stepN: number;
  shortName: string;
  fullName: string;
  avatar: string;
  deliverable: string;
  saved: boolean;
}

export function buildWelcomeRoadmap(members: readonly GroupMemberDto[]): WelcomeRoadmapItem[] {
  return members.map((m) => ({
    stepN: m.stepN,
    shortName: m.shortName,
    fullName: m.name,
    avatar: m.avatar,
    deliverable: m.expectedArtifacts.length > 0 ? m.expectedArtifacts.slice(0, 2).join("、") : "按步骤任务书交付",
    saved: m.saved,
  }));
}

export interface UnfilledSettingItem {
  index: number;
  rawLine: string;
  field: SettingField;
}

/** 挑出还没填答案的全局设定行（答案为空或仍是括号提示） */
export function unfilledProjectSettings(settings: readonly string[]): UnfilledSettingItem[] {
  const out: UnfilledSettingItem[] = [];
  settings.forEach((raw, index) => {
    if (!isSettingPlaceholder(raw)) return;
    const field = parseSettingLine(raw);
    if (!field.q) return;
    out.push({ index, rawLine: raw, field });
  });
  return out;
}

/** 把某一条全局设定的回答写回 settings 数组（不丢其他项） */
export function applySettingAnswer(
  settings: readonly string[],
  index: number,
  q: string,
  answer: string,
): string[] {
  const trimmed = answer.trim();
  if (!trimmed || index < 0 || index >= settings.length) return [...settings];
  return settings.map((line, i) => (i === index ? `${q}：${trimmed}` : line));
}

/** 项目群状态映射到 22px 无字步进器圆圈类名（与 ProjectGroup.tsx 100% 一致，拍板第 69 条） */
export function groupStepperCircleClass(member: GroupMemberDto): {
  circleClass: string;
  pulsing: boolean;
  done: boolean;
  statusLine: string;
} {
  if (member.saved || member.archived) {
    return {
      circleClass: "border-[1.5px] border-l2 bg-transparent",
      pulsing: false,
      done: true,
      statusLine: "已保存",
    };
  }
  if (member.state === "confirm" || member.state === "conflict" || member.state === "failed" || member.helpOpen > 0) {
    return {
      circleClass: "bg-warn-text",
      pulsing: member.state === "confirm",
      done: false,
      statusLine: member.stateLabel || "要你处理",
    };
  }
  if (member.state === "review") {
    return {
      circleClass: "bg-warn-text",
      pulsing: false,
      done: false,
      statusLine: "等你审",
    };
  }
  if (member.state === "working") {
    return {
      circleClass: "bg-cta",
      pulsing: true,
      done: false,
      statusLine: "正在做",
    };
  }
  if (member.state === "open") {
    return {
      circleClass: "bg-cta",
      pulsing: false,
      done: false,
      statusLine: member.stateLabel || "进行中",
    };
  }
  // 待开始：不写状态字（拍板第 69 条）
  return {
    circleClass: "bg-l4",
    pulsing: false,
    done: false,
    statusLine: "",
  };
}
