/**
 * 负责人私聊（P1a，docs/design-expert-roster.md §17.4 / §20.1–20.3 / §22.3 / §23 K6–K7）：
 * 纯逻辑与 DTO 契约，不触 DOM / IO，供 `OwnerDmView`、`OwnerDmCards`、`OwnerStationPane` 与单测共用。
 */
import type { GroupMemberDto } from "./project-group.ts";
import { isSettingPlaceholder } from "./project-context.ts";
import { parseSettingLine } from "./setting-choices.ts";
import {
  decisionAsk,
  formatDecisionAnswer,
  parseDecisions,
  unansweredDecisions,
  upsertDecisions,
} from "./step-decisions.ts";
import type { ProjectConfigDto, ProjectStepDto, StepDecisionDto } from "./types";

export type OwnerDmEntryKind =
  | "qa"
  | "advisor"
  | "kickoff_ready"
  | "propose_task"
  | "draft_plan"
  | "decision_note"
  | "system";

export type OwnerDmCardStatus = "pending" | "accepted" | "dismissed";

export interface OwnerDmEntryDto {
  id: string;
  at: string;
  kind: OwnerDmEntryKind;
  actorName: string;
  actorAvatar?: string | null;
  modelLabel?: string | null;
  how?: string | null;
  question?: string | null;
  text: string;
  cardStatus?: OwnerDmCardStatus | null;
  payload?: Record<string, unknown> | null;
}

export interface OwnerDmEntryInput {
  kind: OwnerDmEntryKind;
  actorName: string;
  actorAvatar?: string | null;
  modelLabel?: string | null;
  how?: string | null;
  question?: string | null;
  text: string;
  cardStatus?: OwnerDmCardStatus | null;
  payload?: Record<string, unknown> | null;
}

export interface OwnerDmRunSegmentDto {
  runId: string;
  agent: string;
  agentLabel: string;
  modelLabel?: string | null;
  createdAt: string;
  closedAt?: string | null;
  status: string;
  roundLabel: string;
  sessionId?: string | null;
  sessionFilePath?: string | null;
  costUsd?: number | null;
  lastReplySnippet?: string | null;
  resumedSession: boolean;
}

export interface OwnerDmSnapshotDto {
  projectRoot: string;
  stepName: string;
  workspaceName: string;
  entries: OwnerDmEntryDto[];
  runs: OwnerDmRunSegmentDto[];
  historicalAvgCostUsd?: number | null;
  historicalRoundCount: number;
}

/** 运行中发送模式（§22.3 第 7 条，拍板第 42 / 66 条）：默认排到下一轮，不意外打断正在干活的会话 */
export type OwnerDmRunningMode = "queue" | "steer" | "aside";

export const OWNER_DM_RUNNING_MODES: readonly {
  id: OwnerDmRunningMode;
  label: string;
  hint: string;
}[] = [
  { id: "queue", label: "排到下一轮", hint: "等这一轮自然说完再交给它，不打断当前推理" },
  { id: "steer", label: "插一句", hint: "立刻把这句捎给正在干活的负责人" },
  { id: "aside", label: "只问不派", hint: "只读旁问，不打断干活也不写进原对话" },
];

export function ownerDmHowLabel(how: string | null | undefined): string | null {
  switch (how) {
    case "direct":
      return "直连只读";
    case "readonly":
      return "只读查文件";
    case "fork":
      return "分叉只读";
    case "copy":
      return "只读记忆";
    case "delegate":
      return "只读代答";
    case "text":
      return "按记录回答";
    default:
      return null;
  }
}

export function formatHistoricalCost(
  avgUsd: number | null | undefined,
  rounds: number,
): string | null {
  if (avgUsd == null || !Number.isFinite(avgUsd) || avgUsd <= 0 || rounds <= 0) {
    return null;
  }
  const formatted = avgUsd < 0.01 ? "<$0.01" : `$${avgUsd.toFixed(2)}`;
  return `历史同类约 ${formatted} / 轮（近 ${rounds} 轮）`;
}

// ===== K6「已定方向总表」（§23）：把项目级已定设置 + 本步已答决策汇总成单表 =====

export interface DecidedSummaryItem {
  key: string;
  label: string;
  value: string;
  source: "project" | "step" | "draft";
}

export function buildDecidedSummary(
  cfg: Pick<ProjectConfigDto, "settings"> | null | undefined,
  step: Pick<ProjectStepDto, "decisions"> | null | undefined,
  draftText: string,
): {
  items: DecidedSummaryItem[];
  unanswered: StepDecisionDto[];
  answeredMap: Map<string, string>;
} {
  const items: DecidedSummaryItem[] = [];
  const seenKeys = new Set<string>();

  // 1. 项目级 settings（跳过未填占位行）
  for (const raw of cfg?.settings ?? []) {
    const trimmed = raw.trim();
    if (!trimmed || isSettingPlaceholder(trimmed)) continue;
    const parsed = parseSettingLine(trimmed);
    const label = parsed.q.trim();
    const value = parsed.hint.trim();
    if (!label || !value || isSettingPlaceholder(value)) continue;
    const k = `project:${label}`;
    if (seenKeys.has(k)) continue;
    seenKeys.add(k);
    items.push({ key: k, label, value, source: "project" });
  }

  // 2. 本步决策与草稿「## 已定方向」
  const answeredMap = parseDecisions(draftText ?? "");
  const stepDecisions = step?.decisions ?? [];
  const declaredQs = new Set(stepDecisions.map((d) => d.q.trim()));

  for (const d of stepDecisions) {
    const q = d.q.trim();
    const ans = answeredMap.get(q);
    if (!ans) continue;
    items.push({
      key: `step:${q}`,
      label: decisionAsk(q),
      value: ans,
      source: "step",
    });
  }

  for (const [q, ans] of answeredMap) {
    if (declaredQs.has(q)) continue;
    items.push({
      key: `draft:${q}`,
      label: decisionAsk(q),
      value: ans,
      source: "draft",
    });
  }

  return {
    items,
    unanswered: unansweredDecisions(stepDecisions, answeredMap),
    answeredMap,
  };
}

// ===== 输入框解析（/开工、/停下、@其他成员）=====

export type ParsedOwnerComposer =
  | { kind: "empty" }
  | { kind: "kickoff"; note: string }
  | { kind: "stop" }
  | { kind: "mention"; target: GroupMemberDto; question: string }
  | { kind: "ask"; text: string };

export function parseOwnerComposerInput(
  raw: string,
  members: readonly GroupMemberDto[],
  selfStepIndex: number,
): ParsedOwnerComposer {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "empty" };
  if (trimmed === "/开工" || trimmed.startsWith("/开工 ")) {
    return { kind: "kickoff", note: trimmed.slice("/开工".length).trim() };
  }
  if (trimmed === "/停下" || trimmed === "/stop") {
    return { kind: "stop" };
  }
  const mentionMatch = /^@([^\s@]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (mentionMatch) {
    const token = mentionMatch[1].trim();
    const rest = (mentionMatch[2] ?? "").trim();
    const target = members.find(
      (m) =>
        m.stepIndex !== selfStepIndex &&
        (m.shortName === token || m.name === token || m.workspaceName === token),
    );
    if (target) {
      return { kind: "mention", target, question: rest };
    }
  }
  return { kind: "ask", text: trimmed };
}

/** 统计私聊末尾连续拉进来聊的轮数（超过 4 轮提示改走「研讨」，§20.2） */
export function consecutiveAdvisorTurns(entries: readonly OwnerDmEntryDto[]): number {
  let count = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].kind === "advisor") count += 1;
    else break;
  }
  return count;
}

// ===== 私聊时间线拼接：商量问答 / 卡片 与 真实干活轮次按时间顺序编排 =====

export type OwnerDmTimelineItem =
  | { kind: "entry"; at: string; entry: OwnerDmEntryDto }
  | { kind: "run"; at: string; run: OwnerDmRunSegmentDto };

export interface OwnerDmTimelineSection {
  id: string;
  heading: string;
  sublabel?: string;
  items: OwnerDmTimelineItem[];
}

export function buildDmTimelineSections(
  entries: readonly OwnerDmEntryDto[],
  runs: readonly OwnerDmRunSegmentDto[],
): OwnerDmTimelineSection[] {
  if (entries.length === 0 && runs.length === 0) return [];
  const merged: OwnerDmTimelineItem[] = [
    ...entries.map((entry) => ({ kind: "entry" as const, at: entry.at, entry })),
    ...runs.map((run) => ({ kind: "run" as const, at: run.createdAt, run })),
  ].sort((a, b) => a.at.localeCompare(b.at));

  const sections: OwnerDmTimelineSection[] = [];
  let current: OwnerDmTimelineSection | null = null;

  for (const item of merged) {
    if (item.kind === "run") {
      current = {
        id: `run:${item.run.runId}`,
        heading: item.run.roundLabel,
        sublabel: item.run.resumedSession
          ? "接着上一轮的对话"
          : "新开会话，从任务书读起",
        items: [item],
      };
      sections.push(current);
    } else {
      if (!current) {
        current = {
          id: "pre-kickoff",
          heading: "开工前商量",
          sublabel: "只读对话，不会直接改动文件",
          items: [],
        };
        sections.push(current);
      }
      current.items.push(item);
    }
  }
  return sections;
}

/** 构造侧边只读提问（chat_ask_aside）的上下文副本：确保未开工步骤也能看清步骤简报、已定方向与最近草稿 */
export function buildOwnerAsideFallbackTranscript(params: {
  step: ProjectStepDto;
  cfg: ProjectConfigDto | null;
  draftText: string;
  recentEntries: readonly OwnerDmEntryDto[];
}): string {
  const { step, cfg, draftText, recentEntries } = params;
  const parts: string[] = [
    `步骤：${step.name}（工作区：${step.workspaceName}）`,
  ];
  if (cfg?.topic?.trim()) {
    parts.push(`课题：${cfg.topic.trim()}`);
  }
  if (step.brief.trim()) {
    parts.push(`任务简报：\n${step.brief.trim()}`);
  }
  if (step.expectedArtifacts.length > 0) {
    parts.push(`预期产物：${step.expectedArtifacts.join("、")}`);
  }
  if (draftText.trim()) {
    parts.push(`任务书草稿：\n${draftText.trim().slice(0, 6000)}`);
  }
  const qaLines = recentEntries
    .filter((e) => e.kind === "qa" || e.kind === "advisor")
    .slice(-6)
    .map((e) => `${e.question ? `问：${e.question}\n` : ""}${e.actorName}：${e.text}`);
  if (qaLines.length > 0) {
    parts.push(`私聊最近记录：\n${qaLines.join("\n\n")}`);
  }
  parts.push(
    [
      "只读边界与可执行卡片约定：",
      "- 你现在处于只读商量态，不能直接改文件；回答务必简洁务实。",
      "- 仅当用户正在和你商量本步开工方案并需要把商定要点落进任务书草稿，或明确表示准备开工/执行某项具体任务时，才可在回答末尾另起一行附带一条结构化标记（正文不要提及标记本身）：",
      '  · 给出成型的本步方案、待拍板建议与任务书补充要点：[[DRAFT_PLAN:{"summary":"一句话概括这套方案","decisions":[{"q":"待拍板问题原文","answer":"建议选定的答案"}],"additions":"要补充写进任务书草稿的具体做法与边界（多行用 \\n 分隔）"}]]',
      '  · 尚未开工且前提齐备准备启动本步：[[KICKOFF_READY:{"summary":"一句话说明开工后要做的事"}]]',
      '  · 明确需要执行一项具体任务：[[PROPOSE_TASK:{"title":"简短标题","task":"具体做法","doneCriteria":"验收标准"}]]',
    ].join("\n"),
  );
  return parts.join("\n\n");
}

export interface DraftPlanPayload {
  summary: string;
  decisions: Array<{ q: string; answer: string }>;
  additions: string;
}

export interface ParsedOwnerAsideReply {
  cleanText: string;
  kickoffReady: { summary: string } | null;
  proposedTask: { title: string; task: string; doneCriteria: string } | null;
  draftPlan: DraftPlanPayload | null;
}

/** 从只读私聊回答里提取可选的结构化方案/开工/提议任务标记，并从展示正文里干净剥离 */
export function parseOwnerAsideReply(raw: string): ParsedOwnerAsideReply {
  let clean = raw;
  let kickoffReady: { summary: string } | null = null;
  let proposedTask: { title: string; task: string; doneCriteria: string } | null = null;
  let draftPlan: DraftPlanPayload | null = null;

  clean = clean.replace(/\[\[DRAFT_PLAN:(\{[\s\S]*?\})\]\]/g, (_match, jsonStr: string) => {
    try {
      const obj = JSON.parse(jsonStr) as Record<string, unknown>;
      const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
      const additions = typeof obj.additions === "string" ? obj.additions.trim() : "";
      const decisions = Array.isArray(obj.decisions)
        ? obj.decisions
            .map((d) => {
              if (!d || typeof d !== "object") return null;
              const rec = d as Record<string, unknown>;
              const q = typeof rec.q === "string" ? rec.q.trim() : "";
              const answer = typeof rec.answer === "string" ? rec.answer.trim() : "";
              return q && answer ? { q, answer } : null;
            })
            .filter((x): x is { q: string; answer: string } => Boolean(x))
        : [];
      if (summary || additions || decisions.length > 0) {
        draftPlan = {
          summary: summary || "本步商定方案",
          decisions,
          additions,
        };
      }
      return "";
    } catch {
      return _match;
    }
  });

  clean = clean.replace(/\[\[KICKOFF_READY:(\{[\s\S]*?\})\]\]/g, (_match, jsonStr: string) => {
    try {
      const obj = JSON.parse(jsonStr) as Record<string, unknown>;
      const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
      if (summary) kickoffReady = { summary };
      return "";
    } catch {
      return _match;
    }
  });

  clean = clean.replace(/\[\[PROPOSE_TASK:(\{[\s\S]*?\})\]\]/g, (_match, jsonStr: string) => {
    try {
      const obj = JSON.parse(jsonStr) as Record<string, unknown>;
      const title = typeof obj.title === "string" ? obj.title.trim() : "";
      const task = typeof obj.task === "string" ? obj.task.trim() : "";
      const doneCriteria = typeof obj.doneCriteria === "string" ? obj.doneCriteria.trim() : "";
      if (title && task) proposedTask = { title, task, doneCriteria };
      return "";
    } catch {
      return _match;
    }
  });

  return {
    cleanText: clean.trim() || raw.trim(),
    kickoffReady,
    proposedTask,
    draftPlan,
  };
}

/** 一键「和负责人商量本步方案」的开场问句：直指本步职责、待拍板项与风险点 */
export function buildStepDiscussOpeningQuestion(params: {
  topic?: string | null;
  step: Pick<ProjectStepDto, "name" | "brief" | "expectedArtifacts">;
  unanswered: readonly StepDecisionDto[];
}): string {
  const topicPart = params.topic?.trim() ? `围绕课题「${params.topic.trim()}」，` : "";
  const openQs = params.unanswered.map((d) => decisionAsk(d.q)).filter(Boolean);
  const lines = [
    `开工前先和你商量一下「${params.step.name}」的方案：${topicPart}请你结合本步任务简报和项目已有设定，给我一版简洁可落地的执行思路（先不改文件）。`,
  ];
  if (openQs.length > 0) {
    lines.push(
      `请顺便对这 ${openQs.length} 项待拍板问题给出明确建议与理由：${openQs.map((q, i) => `${i + 1}. ${q}`).join("；")}。`,
    );
  }
  lines.push("最后列 2–3 个最容易踩坑的边界点，方便我确认后写进任务书再开工。");
  return lines.join("\n");
}

/**
 * 把商量或研讨定下的方案写进本步任务书草稿（幂等替换同名 `## <sectionTitle>` 段，同时回填匹配的待拍板决定，不丢其他段落）。
 */
export function applyPlanToTaskDraft(
  currentDraft: string,
  params: {
    stepName?: string;
    decisions?: readonly { q: string; answer: string }[];
    sectionTitle: string;
    additions: string;
  },
): string {
  let next = currentDraft.trim()
    ? currentDraft.replace(/\r\n/g, "\n")
    : `# ${params.stepName ? `${params.stepName} · ` : ""}任务书草稿`;

  const decs = (params.decisions ?? [])
    .map((d) => ({ q: d.q.trim(), answer: d.answer.trim() }))
    .filter((d) => d.q && d.answer);
  if (decs.length > 0) {
    next = upsertDecisions(
      next,
      decs.map((d) => ({ q: d.q, answer: formatDecisionAnswer("approve", d.answer) })),
    );
  }

  const body = params.additions.trim();
  if (body) {
    const heading = `## ${params.sectionTitle.trim() || "商定方案"}`;
    const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const sectionRe = new RegExp(`(^|\\n)${escaped}\\n[\\s\\S]*?(?=\\n## |$)`);
    const replacementBlock = `${heading}\n\n${body}`;
    if (sectionRe.test(next)) {
      next = next.replace(sectionRe, (_m, lead: string) => `${lead}${replacementBlock}`);
    } else {
      next = `${next.trimEnd()}\n\n${replacementBlock}`;
    }
  }
  return `${next.trimEnd()}\n`;
}

// ===== 轮次记录展示清洗与同会话去重（2026-12-06）=====

/**
 * 清洗后端截断后的结尾回答正文，供展开态 ChatMarkdown 渲染：
 * - 去掉生硬的 `(前面省略) ...` 前缀与末尾孤立的 `...` 行；
 * - 修复截断造成的首行孤立反引号 / 孤立粗体符，避免整段 Markdown 错位。
 */
export function cleanRunReplyBody(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const omitRe = /^\(前面省略\)\s*(?:\.\.\.|…)\s*/;
  const wasTrimmed = omitRe.test(trimmed);
  let text = trimmed.replace(omitRe, "");
  text = text.replace(/\n+(?:\.\.\.|…)\s*$/, "").trim();
  if (!text) return "";

  if (wasTrimmed) {
    const nl = text.indexOf("\n");
    let firstLine = nl >= 0 ? text.slice(0, nl) : text;
    const rest = nl >= 0 ? text.slice(nl) : "";
    // 截断落在行内代码中间（首行反引号个数为奇数）：把前半截孤立片段收口
    const tickMatches = firstLine.match(/`/g);
    if (tickMatches && tickMatches.length % 2 === 1) {
      const firstTick = firstLine.indexOf("`");
      const afterTick = firstLine.slice(firstTick + 1).trimStart();
      // 若前半截是半个英文字/参数（如 `y quotes --coverage`），直接从闭合反引号后可读正文接起
      const beforeTick = firstLine.slice(0, firstTick).trim();
      if (afterTick.length >= 10 && /^[a-z0-9_./\-\s]+$/i.test(beforeTick) && beforeTick.length <= 40) {
        firstLine = afterTick;
      } else {
        firstLine = firstLine.slice(0, firstTick) + firstLine.slice(firstTick + 1);
      }
    }
    // 截断落在粗体中间（首行 ** 个数为奇数）：剥掉首行第一个孤立 **
    const boldMatches = firstLine.match(/\*\*/g);
    if (boldMatches && boldMatches.length % 2 === 1) {
      firstLine = firstLine.replace(/\*\*/, "");
    }
    firstLine = firstLine.replace(/^[：:，,、;；)\]]+\s*/, "").trimStart();
    if (firstLine && !/^(?:#{1,6}\s|[-*]\s|\d+\.\s|…)/.test(firstLine)) {
      firstLine = `…${firstLine}`;
    }
    text = `${firstLine}${rest}`.trim();
  }
  return text;
}

/**
 * 折叠态轮次摘要：把 Markdown 标记洗成干净可读的纯文本，不露出 `**` / `###` / 反引号。
 */
export function formatRunPreviewSnippet(raw: string): string {
  const body = cleanRunReplyBody(raw);
  if (!body) return "";
  return body
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s*#{1,6}\s+/, "")
        .replace(/^\s*>\s?/, "")
        .replace(/^\s*[-*]\s+/, "· ")
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/__([^_]+)__/g, "$1")
        .replace(/\*\*/g, "")
        .replace(/`/g, "")
        .trim(),
    )
    .filter((line) => line !== "" && line !== "..." && line !== "…")
    .join("\n");
}

export interface RunCardDedupeMeta {
  continuedInRoundLabel?: string;
  hideDuplicateCost?: boolean;
  hideDuplicateSnippet?: boolean;
}

/**
 * 连续多轮复用同一会话时（后端按会话返回累计费用与最新结尾），早先轮次不再重复贴同一段摘要与同一笔累计费用，
 * 而是标注「沿用同一会话，汇总在下一轮」，避免视觉重复和误以为花了两份钱。
 */
export function dedupeRunCardDisplay(
  runs: readonly OwnerDmRunSegmentDto[],
): Map<string, RunCardDedupeMeta> {
  const out = new Map<string, RunCardDedupeMeta>();
  if (runs.length < 2) return out;
  for (let i = 0; i < runs.length - 1; i++) {
    const cur = runs[i];
    // 找同会话的最后一轮；没有 sessionId 时只在紧邻下一轮明确 resumedSession 且摘要完全相同时合并
    let latest: OwnerDmRunSegmentDto | null = null;
    if (cur.sessionId) {
      for (let j = runs.length - 1; j > i; j--) {
        if (runs[j].sessionId === cur.sessionId) {
          latest = runs[j];
          break;
        }
      }
    } else {
      const next = runs[i + 1];
      if (
        next.resumedSession &&
        cur.lastReplySnippet &&
        next.lastReplySnippet === cur.lastReplySnippet
      ) {
        latest = next;
      }
    }
    if (!latest) continue;
    const sameSnippet = Boolean(
      cur.lastReplySnippet &&
        latest.lastReplySnippet &&
        cur.lastReplySnippet.trim() === latest.lastReplySnippet.trim(),
    );
    const sameCost =
      cur.costUsd != null &&
      latest.costUsd != null &&
      Math.abs(cur.costUsd - latest.costUsd) < 0.0001;
    if (sameSnippet || sameCost) {
      out.set(cur.runId, {
        continuedInRoundLabel: latest.roundLabel,
        hideDuplicateSnippet: sameSnippet,
        hideDuplicateCost: sameCost,
      });
    }
  }
  return out;
}
