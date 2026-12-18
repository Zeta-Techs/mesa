/**
 * 主对话定时草案识别、可编辑表单状态、带时区下次运行推算、最小差异更新补丁与防重注册纯逻辑
 * （T18 / R4，验收 A40，预留 R28 跨项目计划复用）：
 * - 支持两条受控来源：
 *   1) 模型经 T14a 受控通道签发的 `schedule_draft` 原生操作卡；
 *   2) 用户在科研项目主对话显式输入的周期跟进意图（仅匹配 `role === "user"` 纯文本消息，绝不解析模型正文或代码块）；
 * - 时间显示统一带时区，支持注入固定 `now` 与 `timeZone` 供确定性单测（零墙钟依赖）；
 * - 修改已建计划时仅向 `update_schedule` 发送用户实际改动过的字段，未触碰的 `grant`、连接、模型、跟进授权与筛选条件原样保留；
 * - 识别机器睡眠/关机漏跑记录（`missed_asleep` / `missed_closed`），仅展示报告供人确认，绝不自动触发收费补跑。
 */

import { hhmm, INTERVAL_HOURS, SCHEDULE_FREQUENCIES } from "./schedule-tasks.ts";
import type { MainChatActionCardDto } from "./main-chat-actions.ts";
import { pathKey } from "./path-utils.ts";
import type { ChatMessageDto, GrantNetwork, RunRecordDto, ScheduleDto } from "./types.ts";

export const SCHEDULE_DATA_SOURCES = [
  { id: "arxiv", label: "arXiv" },
  { id: "openalex", label: "OpenAlex" },
  { id: "crossref", label: "Crossref" },
  { id: "web", label: "学术网页" },
] as const;

export type ScheduleDataSourceId = (typeof SCHEDULE_DATA_SOURCES)[number]["id"];

export interface ScheduleDraftFormState {
  draftKey: string;
  idempotencyKey: string;
  sourceKind: "action_card" | "user_intent";
  actionCardId: string | null;
  name: string;
  projectRoot: string;
  projectName: string;
  skill: string;
  sources: ScheduleDataSourceId[];
  keywordsText: string;
  timeZone: string;
  frequency: string;
  weekday: number;
  intervalHours: number;
  time: string;
  useAi: boolean;
  profileId: string;
  model: string;
  grantNetwork: GrantNetwork;
  budgetUsdText: string;
  resultLocation: string;
  pauseHint: string;
}

export interface ScheduleRiskBadge {
  id: string;
  label: string;
  tone: "warn" | "info" | "neutral";
}

export interface ScheduleRiskSummary {
  usesAi: boolean;
  usesNetwork: boolean;
  estimatedCostLabel: string;
  badges: ScheduleRiskBadge[];
}

export interface UserScheduleIntentMatch {
  turnIndex: number;
  rawText: string;
  draft: ScheduleDraftFormState;
}

const WEEKDAY_CHAR_TO_NUM: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  日: 7,
  天: 7,
};

const DEFAULT_SOURCES: ScheduleDataSourceId[] = ["arxiv", "openalex", "crossref"];
const DEFAULT_RESULT_LOCATION =
  "notes/inbox.md（新命中进入项目清单供纳入或忽略，未经确认不改动已采纳文献库）";
const DEFAULT_PAUSE_HINT = "创建后可随时在主对话定时卡或右栏「概览」停用、恢复或查看历史";

// 会话级防重与已取消意图记忆（按幂等键 / draftKey 索引，连点或重渲染绝不建出第二项）
const createdScheduleByIdemKey = new Map<string, ScheduleDto>();
const dismissedIntentKeys = new Set<string>();

export function getCreatedScheduleForIdemKey(idemKey: string): ScheduleDto | null {
  return createdScheduleByIdemKey.get(idemKey) ?? null;
}

export function rememberCreatedScheduleForIdemKey(idemKey: string, schedule: ScheduleDto): void {
  if (!idemKey) return;
  createdScheduleByIdemKey.set(idemKey, schedule);
}

export function isUserScheduleIntentDismissed(draftKey: string): boolean {
  return dismissedIntentKeys.has(draftKey);
}

export function dismissUserScheduleIntent(draftKey: string): void {
  if (!draftKey) return;
  dismissedIntentKeys.add(draftKey);
}

/** 解析当前显示时区（带 UTC 偏移说明，如 `Asia/Shanghai (UTC+08:00)`；测试可显式注入固定时区）。 */
export function resolveDisplayTimeZone(explicitTz?: string | null, refDate: Date = new Date()): string {
  const trimmed = (explicitTz ?? "").trim();
  if (trimmed) {
    if (trimmed.includes("UTC")) return trimmed;
    if (trimmed === "Asia/Shanghai") return "Asia/Shanghai (UTC+08:00)";
    if (trimmed === "UTC" || trimmed === "Etc/UTC") return "UTC (UTC+00:00)";
    return trimmed;
  }
  let iana = "本地时区";
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (resolved) iana = resolved;
  } catch {
    /* 环境不支持 Intl 时回退本地偏移 */
  }
  const offsetMin = -refDate.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${iana} (UTC${sign}${hh}:${mm})`;
}

export function parseKeywordsList(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of text.split(/[\r\n,，;；、]+/)) {
    const kw = part.trim();
    if (!kw) continue;
    const lower = kw.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(kw);
  }
  return out;
}

function parseTimeText(time: string): { hour: number; minute: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!m) return null;
  const hour = Number.parseInt(m[1]!, 10);
  const minute = Number.parseInt(m[2]!, 10);
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }
  return { hour, minute };
}

function isoWeekday(d: Date): number {
  const jsDay = d.getDay(); // 0=Sun..6=Sat
  return jsDay === 0 ? 7 : jsDay;
}

/** 与后端 `scheduler.rs::next_slot` 同口径推算下一次运行本地时刻（纯函数，注入固定 `now` 可确定性测试）。 */
export function computeNextRunSlot(
  cadence: {
    frequency: string;
    weekday: number | null;
    intervalHours?: number | null;
    hour: number;
    minute: number;
  },
  now: Date,
): Date | null {
  if (cadence.frequency === "manual") return null;
  const h = Math.min(23, Math.max(0, Math.floor(cadence.hour)));
  const m = Math.min(59, Math.max(0, Math.floor(cadence.minute)));

  if (cadence.frequency === "hourly") {
    const step =
      cadence.intervalHours && INTERVAL_HOURS.includes(cadence.intervalHours)
        ? cadence.intervalHours
        : 1;
    for (let dayOffset = 0; dayOffset <= 2; dayOffset += 1) {
      for (let slotHour = 0; slotHour < 24; slotHour += step) {
        const cand = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate() + dayOffset,
          slotHour,
          m,
          0,
          0,
        );
        if (cand.getTime() > now.getTime()) return cand;
      }
    }
    return null;
  }

  for (let dayOffset = 0; dayOffset <= 14; dayOffset += 1) {
    const cand = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + dayOffset,
      h,
      m,
      0,
      0,
    );
    if (cand.getTime() <= now.getTime()) continue;
    const wd = isoWeekday(cand);
    if (cadence.frequency === "weekdays" && wd > 5) continue;
    if (cadence.frequency === "weekly") {
      const targetWd = cadence.weekday && cadence.weekday >= 1 && cadence.weekday <= 7 ? cadence.weekday : 1;
      if (wd !== targetWd) continue;
    }
    return cand;
  }
  return null;
}

function formatDateTimeLocal(d: Date): string {
  const yyyy = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mo}-${dd} ${hhmm(d.getHours(), d.getMinutes())}`;
}

/** 格式化带时区的下次运行说明（已停用或仅手动时明确说明不自动触发）。 */
export function formatNextRunWithTimeZone(
  slotOrIso: Date | string | null | undefined,
  timeZone: string,
  enabled = true,
): string {
  if (!enabled) return `已停用（时区：${timeZone}）`;
  if (!slotOrIso) return `仅手动运行（时区：${timeZone}）`;
  const d = typeof slotOrIso === "string" ? new Date(slotOrIso) : slotOrIso;
  if (Number.isNaN(d.getTime())) return `待计算（时区：${timeZone}）`;
  return `${formatDateTimeLocal(d)}（${timeZone}）`;
}

export function computeDraftNextRunDisplay(
  draft: Pick<ScheduleDraftFormState, "frequency" | "weekday" | "intervalHours" | "time" | "timeZone">,
  now: Date = new Date(),
): { nextSlot: Date | null; displayText: string } {
  const parsed = parseTimeText(draft.time) ?? { hour: 9, minute: 0 };
  const nextSlot = computeNextRunSlot(
    {
      frequency: draft.frequency,
      weekday: draft.frequency === "weekly" ? draft.weekday : null,
      intervalHours: draft.frequency === "hourly" ? draft.intervalHours : null,
      hour: parsed.hour,
      minute: parsed.minute,
    },
    now,
  );
  return {
    nextSlot,
    displayText: formatNextRunWithTimeZone(nextSlot, draft.timeZone, true),
  };
}

function extractNaturalCadence(text: string): {
  frequency: string;
  weekday: number;
  intervalHours: number;
  hour: number;
  minute: number;
} | null {
  const clean = text.replace(/```[\s\S]*?```/g, " ").trim();
  if (!clean) return null;

  let frequency: string | null = null;
  let weekday = 1;
  let intervalHours = 6;

  const weeklyMatch = /每周([一二三四五六日天])?/.exec(clean);
  const hourlyMatch = /每隔?\s*(12|8|6|4|3|2|1)\s*个?小时/.exec(clean);
  if (weeklyMatch) {
    frequency = "weekly";
    weekday = (weeklyMatch[1] && WEEKDAY_CHAR_TO_NUM[weeklyMatch[1]]) || 1;
  } else if (/每个?工作日|周一[到至]周五/.test(clean)) {
    frequency = "weekdays";
  } else if (hourlyMatch) {
    frequency = "hourly";
    intervalHours = Number.parseInt(hourlyMatch[1]!, 10) || 6;
  } else if (/每天|每日/.test(clean)) {
    frequency = "daily";
  }

  if (!frequency) return null;
  // 必须同时包含跟进/更新/检索/巡检类动作意图，避免普通学术讨论里提到「每天给药一次」误触发定时卡
  if (!/(更新|关注|找.*(?:论文|文献)|检索|巡检|追踪|跟进|监控|看看新|搜.*(?:论文|文献)|提醒)/.test(clean)) {
    return null;
  }

  let hour = 9;
  let minute = 0;
  const colonTime = /(上午|早上|下午|晚上)?\s*(\d{1,2})\s*[:：]\s*(\d{2})/.exec(clean);
  const cnTime = /(上午|早上|下午|晚上)?\s*(\d{1,2})\s*点(?:\s*(半|\d{1,2}\s*分?))?/.exec(clean);
  if (colonTime) {
    let h = Number.parseInt(colonTime[2]!, 10);
    const m = Number.parseInt(colonTime[3]!, 10);
    if ((colonTime[1] === "下午" || colonTime[1] === "晚上") && h < 12) h += 12;
    if (h >= 0 && h < 24 && m >= 0 && m < 60) {
      hour = h;
      minute = m;
    }
  } else if (cnTime) {
    let h = Number.parseInt(cnTime[2]!, 10);
    const mPart = cnTime[3]?.trim() ?? "";
    const m = mPart === "半" ? 30 : mPart ? Number.parseInt(mPart, 10) || 0 : 0;
    if ((cnTime[1] === "下午" || cnTime[1] === "晚上") && h < 12) h += 12;
    if (h >= 0 && h < 24 && m >= 0 && m < 60) {
      hour = h;
      minute = m;
    }
  }

  return { frequency, weekday, intervalHours, hour, minute };
}

function extractNaturalKeywords(text: string, fallback: string): string {
  const quoted = Array.from(text.matchAll(/[「『“"]([^」』”"\r\n]{2,60})[」』”"]/g))
    .map((m) => m[1]!.trim())
    .filter(Boolean);
  if (quoted.length > 0) return quoted.join("，");
  const about = /(?:关注|检索|追踪|找关于|搜)\s*([^\s，。！？,.;；]{2,40}?)(?:的?(?:新论文|新文献|进展|方向|论文|文献))?$/.exec(
    text.trim(),
  );
  if (about?.[1] && !/这个方向|这方面|本方向|该方向|最新/.test(about[1])) {
    return about[1].trim();
  }
  return fallback;
}

/**
 * 从主对话消息列表中识别最新一条尚未取消的用户周期定时请求：
 * - 严格只读取 `msg.role === "user"` 的文本块，忽略一切 `assistant` 消息、工具块与代码块；
 * - 按消息轮次生成稳定 `draftKey` 与幂等键：取消第 1 次后，用户再发一条新的请求会生成新轮次草案。
 */
export function detectUserScheduleIntent(
  messages: readonly ChatMessageDto[],
  opts: {
    projectRoot: string;
    projectName: string;
    defaultTopic?: string | null;
    timeZone?: string | null;
    isWindows?: boolean;
  },
): UserScheduleIntentMatch | null {
  const projKey = pathKey(opts.projectRoot, opts.isWindows ?? false);
  if (!projKey) return null;
  const tz = resolveDisplayTimeZone(opts.timeZone);
  const fallbackKw = (opts.defaultTopic ?? "").trim() || opts.projectName.trim() || "当前研究方向";

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== "user") continue;
    const userText = (msg.blocks ?? [])
      .filter((b) => b.kind === "text" && typeof b.text === "string")
      .map((b) => b.text.trim())
      .filter(Boolean)
      .join("\n")
      .trim();
    if (!userText) continue;

    const cadence = extractNaturalCadence(userText);
    if (!cadence) continue;

    const draftKey = `user-schedule-intent::${projKey}::turn-${i}`;
    if (isUserScheduleIntentDismissed(draftKey)) {
      return null;
    }
    const idempotencyKey = `${projKey}::schedule_draft::lit-watch::r${i + 1}::user-turn-${i}`;
    const keywordsText = extractNaturalKeywords(userText, fallbackKw);

    return {
      turnIndex: i,
      rawText: userText,
      draft: {
        draftKey,
        idempotencyKey,
        sourceKind: "user_intent",
        actionCardId: null,
        name: `${opts.projectName || "项目"}文献定时巡检`,
        projectRoot: opts.projectRoot,
        projectName: opts.projectName || "当前项目",
        skill: "lit-watch",
        sources: [...DEFAULT_SOURCES],
        keywordsText,
        timeZone: tz,
        frequency: cadence.frequency,
        weekday: cadence.weekday,
        intervalHours: cadence.intervalHours,
        time: hhmm(cadence.hour, cadence.minute),
        useAi: true,
        profileId: "",
        model: "",
        grantNetwork: "academic",
        budgetUsdText: "",
        resultLocation: DEFAULT_RESULT_LOCATION,
        pauseHint: DEFAULT_PAUSE_HINT,
      },
    };
  }
  return null;
}

/** 从 T14a 受控 `schedule_draft` 操作卡提取可编辑定时草案初始状态。 */
export function buildScheduleDraftFromActionCard(
  card: MainChatActionCardDto,
  opts: {
    projectRoot: string;
    projectName: string;
    defaultTopic?: string | null;
    timeZone?: string | null;
  },
): ScheduleDraftFormState {
  const payload = (card.payload ?? {}) as Record<string, unknown>;
  const tz = resolveDisplayTimeZone(
    typeof payload.timeZone === "string" ? payload.timeZone : opts.timeZone,
  );
  const rawFreq = typeof payload.frequency === "string" ? payload.frequency : "";
  const natural = extractNaturalCadence(`${card.title} ${card.proposedChanges}`);
  const frequency = SCHEDULE_FREQUENCIES.some((f) => f.id === rawFreq)
    ? rawFreq
    : (natural?.frequency ?? "weekly");
  const weekday =
    typeof payload.weekday === "number" && payload.weekday >= 1 && payload.weekday <= 7
      ? payload.weekday
      : (natural?.weekday ?? 1);
  const intervalHours =
    typeof payload.intervalHours === "number" && INTERVAL_HOURS.includes(payload.intervalHours)
      ? payload.intervalHours
      : (natural?.intervalHours ?? 6);
  const hour =
    typeof payload.hour === "number" && payload.hour >= 0 && payload.hour < 24
      ? payload.hour
      : (natural?.hour ?? 9);
  const minute =
    typeof payload.minute === "number" && payload.minute >= 0 && payload.minute < 60
      ? payload.minute
      : (natural?.minute ?? 0);

  const rawSources = Array.isArray(payload.sources)
    ? payload.sources.filter(
        (s): s is ScheduleDataSourceId =>
          typeof s === "string" && SCHEDULE_DATA_SOURCES.some((d) => d.id === s),
      )
    : [];
  const rawKeywords = Array.isArray(payload.keywords)
    ? payload.keywords.filter((k): k is string => typeof k === "string" && k.trim().length > 0).join("，")
    : typeof payload.keywords === "string" && payload.keywords.trim()
      ? payload.keywords.trim()
      : (opts.defaultTopic ?? "").trim() || opts.projectName || "当前研究方向";

  const grantNet: GrantNetwork =
    payload.grantNetwork === "mesa_only" || payload.grantNetwork === "open" || payload.grantNetwork === "academic"
      ? payload.grantNetwork
      : "academic";

  return {
    draftKey: `action-card::${card.cardId}`,
    idempotencyKey: card.idempotencyKey,
    sourceKind: "action_card",
    actionCardId: card.cardId,
    name:
      (typeof payload.name === "string" && payload.name.trim()) ||
      card.title.trim() ||
      `${opts.projectName || "项目"}文献定时巡检`,
    projectRoot: opts.projectRoot,
    projectName: opts.projectName || "当前项目",
    skill: (typeof payload.skill === "string" && payload.skill.trim()) || "lit-watch",
    sources: rawSources.length > 0 ? rawSources : [...DEFAULT_SOURCES],
    keywordsText: rawKeywords,
    timeZone: tz,
    frequency,
    weekday,
    intervalHours,
    time: hhmm(hour, minute),
    useAi: payload.useAi !== false,
    profileId: typeof payload.profileId === "string" ? payload.profileId : "",
    model: typeof payload.model === "string" ? payload.model : "",
    grantNetwork: grantNet,
    budgetUsdText:
      typeof payload.budgetUsd === "number" && payload.budgetUsd > 0 ? String(payload.budgetUsd) : "",
    resultLocation:
      (typeof payload.resultLocation === "string" && payload.resultLocation.trim()) ||
      DEFAULT_RESULT_LOCATION,
    pauseHint: DEFAULT_PAUSE_HINT,
  };
}

/** 汇总定时任务涉及的 AI 调用、外部联网与费用预估风险标识（概览与草案卡共用）。 */
export function deriveScheduleRiskSummary(
  input: {
    useAi: boolean;
    grantNetwork: GrantNetwork;
    profileLabel?: string | null;
    model?: string | null;
    budgetUsd?: number | null;
  },
): ScheduleRiskSummary {
  const badges: ScheduleRiskBadge[] = [];
  const connText = input.profileLabel?.trim() || "跟随项目默认连接";
  const modelSuffix = input.model?.trim() ? ` · ${input.model.trim()}` : "";

  if (input.useAi) {
    badges.push({
      id: "ai",
      label: `使用 AI（${connText}${modelSuffix}）`,
      tone: "warn",
    });
  } else {
    badges.push({
      id: "no-ai",
      label: "仅记录事件（不调用 AI、不产生模型费用）",
      tone: "neutral",
    });
  }

  const usesNetwork = input.grantNetwork !== "mesa_only";
  if (input.grantNetwork === "open") {
    badges.push({ id: "net-open", label: "联网：开放外部网络", tone: "warn" });
  } else if (input.grantNetwork === "academic") {
    badges.push({ id: "net-academic", label: "联网：仅学术与开放获取源", tone: "info" });
  } else {
    badges.push({ id: "net-off", label: "不联网（仅本机目录）", tone: "neutral" });
  }

  const budget = input.budgetUsd && input.budgetUsd > 0 ? input.budgetUsd : null;
  const estimatedCostLabel = !input.useAi
    ? "0（不调用收费模型）"
    : budget
      ? `按单次运行计费（单次上限 $${budget.toFixed(2)}）`
      : "按所选连接单次巡检 Token 用量计费（睡眠漏跑不自动补跑）";

  if (budget) {
    badges.push({
      id: "budget",
      label: `单次预算上限 $${budget.toFixed(2)}`,
      tone: "info",
    });
  }

  return {
    usesAi: input.useAi,
    usesNetwork,
    estimatedCostLabel,
    badges,
  };
}

/**
 * 构造传给 `create_schedule` 的入参；若选择「不使用 AI（仅记录）」，则创建 `mode: "record"` 的事件记录计划。
 */
export function buildCreateSchedulePayload(
  draft: ScheduleDraftFormState,
): Record<string, unknown> | string {
  const parsedTime = parseTimeText(draft.time);
  if (!parsedTime) return "时间格式不正确，请使用 HH:MM（00:00–23:59）";
  const budgetNum = Number.parseFloat(draft.budgetUsdText);
  const budgetUsd = Number.isFinite(budgetNum) && budgetNum > 0 ? budgetNum : null;

  const base: Record<string, unknown> = {
    name: draft.name.trim() || `${draft.projectName}文献定时巡检`,
    projectRoot: draft.projectRoot,
    skill: draft.skill || "lit-watch",
    profileId: draft.profileId.trim() || null,
    model: draft.model.trim() || null,
    frequency: draft.useAi ? draft.frequency : "manual",
    weekday: draft.useAi && draft.frequency === "weekly" ? draft.weekday : null,
    intervalHours: draft.useAi && draft.frequency === "hourly" ? draft.intervalHours : null,
    hour: parsedTime.hour,
    minute: parsedTime.minute,
    grant: {
      network: draft.grantNetwork,
      budgetUsd,
    },
  };

  if (!draft.useAi) {
    base.event = {
      kind: "folder",
      folder: "papers",
      exts: ["pdf", "bib", "ris"],
      mode: "record",
      weeklyCapUsd: null,
    };
  }
  return base;
}

export interface ScheduleInlineEditValues {
  name: string;
  frequency: string;
  weekday: number;
  intervalHours: number;
  time: string;
  profileId?: string;
  model?: string;
  grantNetwork?: GrantNetwork;
  budgetUsdText?: string;
}

/**
 * 构造最小差异 `update_schedule` 补丁（A40 硬约束）：
 * - 只写入用户本次实际改动的字段；
 * - 未改动的 `grant`（含既有联网范围、预算、一次性放宽 `grantRequest` 状态）、`profileId`、`model`、
 *   `followup`、`skipIfUnreviewed`、`timeoutMinutes` 等授权与过滤字段一律不塞进 `patch`，确保后端原样保留。
 */
export function buildMinimalScheduleUpdatePatch(
  existing: ScheduleDto,
  edited: ScheduleInlineEditValues,
): Record<string, unknown> | string {
  const parsedTime = parseTimeText(edited.time);
  if (!parsedTime) return "时间格式不正确，请使用 HH:MM（00:00–23:59）";

  const patch: Record<string, unknown> = {};
  const trimmedName = edited.name.trim();
  if (trimmedName && trimmedName !== existing.name) {
    patch.name = trimmedName;
  }

  if (!existing.event) {
    if (edited.frequency !== existing.frequency) {
      patch.frequency = edited.frequency;
    }
    const targetWeekday = edited.frequency === "weekly" ? edited.weekday : null;
    if (
      edited.frequency === "weekly" &&
      (targetWeekday !== (existing.weekday ?? 1) || edited.frequency !== existing.frequency)
    ) {
      patch.weekday = edited.weekday;
    }
    if (
      edited.frequency === "hourly" &&
      (edited.intervalHours !== (existing.intervalHours ?? 1) || edited.frequency !== existing.frequency)
    ) {
      patch.intervalHours = edited.intervalHours;
    }
    if (parsedTime.hour !== existing.hour) {
      patch.hour = parsedTime.hour;
    }
    if (parsedTime.minute !== existing.minute) {
      patch.minute = parsedTime.minute;
    }
  }

  if (edited.profileId !== undefined && edited.profileId !== (existing.profileId ?? "")) {
    patch.profileId = edited.profileId;
  }
  if (edited.model !== undefined && edited.model !== (existing.model ?? "")) {
    patch.model = edited.model;
  }

  const origNetwork: GrantNetwork = existing.grant?.network ?? "academic";
  const origBudget = existing.grant?.budgetUsd ?? null;
  const nextNetwork = edited.grantNetwork ?? origNetwork;
  const parsedBudget =
    edited.budgetUsdText !== undefined
      ? (() => {
          const n = Number.parseFloat(edited.budgetUsdText);
          return Number.isFinite(n) && n > 0 ? n : null;
        })()
      : origBudget;

  if (nextNetwork !== origNetwork || parsedBudget !== origBudget) {
    patch.grant = {
      ...existing.grant,
      network: nextNetwork,
      budgetUsd: parsedBudget,
    };
  }

  return patch;
}

/** 提取尚未被用户确认/忽略的机器睡眠或应用关闭漏跑记录（唤醒后只报告，不自行补跑收费任务）。 */
export function extractUnackedMissedRun(schedule: ScheduleDto): RunRecordDto | null {
  return (
    schedule.history.find(
      (r) =>
        r.status === "skipped" &&
        !r.noop &&
        (r.skipReason === "missed_asleep" ||
          r.skipReason === "missed_closed" ||
          r.skipReason === "missed"),
    ) ?? null
  );
}
