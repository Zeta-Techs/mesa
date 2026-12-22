/**
 * 普通对话撞限额/限流后的「手动预约重置后自动续发」纯逻辑（tests/quota-resume.test.ts）：
 * - 仅在用户亲手点击预约后生效，一次性触发，期间随时可取消，用户手动发送新消息时自动取消；
 * - 优先使用订阅余量接口里对应 Agent 窗口的精确重置时间，其次从报错原文解析相对/绝对时间，兜底支持快捷延时。
 */
import type { ChatMessageDto, PlanQuotaDto } from "./types.ts";
import { userSaid } from "./chat-relay.ts";

/** 重置后额外留 15 秒缓冲，避免卡在整秒边界仍被上游判定未刷新 */
export const RESUME_SAFETY_BUFFER_MS = 15_000;
/** 预约最长不超过 24 小时，防止跨天误触发 */
export const MAX_RESUME_DELAY_MS = 24 * 3_600_000;

const PLAN_AGENT_MAP: Record<string, string> = {
  claude: "claude-code",
  "claude-code": "claude-code",
  codex: "codex",
  openai: "codex",
  grok: "grok",
  kimi: "kimi",
  agy: "agy",
  antigravity: "agy",
};

/** 从订阅余量行里找到当前 Agent 最近一个已接近用满/限额窗口的未来重置时间戳（毫秒） */
export function planResetAtForAgent(
  rows: readonly PlanQuotaDto[],
  agentId: string | null | undefined,
  nowMs: number,
): number | null {
  if (!agentId) return null;
  const target = agentId.trim().toLowerCase();
  const candidates: number[] = [];
  for (const row of rows) {
    const mapped = PLAN_AGENT_MAP[row.provider.trim().toLowerCase()] ?? row.provider.trim().toLowerCase();
    if (mapped !== target) continue;
    for (const w of row.windows ?? []) {
      const ts = typeof w.resetsAt === "number" ? w.resetsAt : w.resetsAt ? Date.parse(String(w.resetsAt)) : NaN;
      if (!Number.isFinite(ts)) continue;
      const diff = ts - nowMs;
      if (diff > 5_000 && diff <= MAX_RESUME_DELAY_MS) {
        // 优先挑已经高占用（≥ 85%）的窗口；若都在低位则仍保留备用
        if (w.usedPercent >= 85) {
          candidates.push(ts + RESUME_SAFETY_BUFFER_MS);
        }
      }
    }
  }
  if (candidates.length > 0) {
    candidates.sort((a, b) => a - b);
    return candidates[0]!;
  }
  // 兜底：若该 Agent 只有一个较短窗口（≤ 6 小时）的重置时间也可用
  const shortCandidates: number[] = [];
  for (const row of rows) {
    const mapped = PLAN_AGENT_MAP[row.provider.trim().toLowerCase()] ?? row.provider.trim().toLowerCase();
    if (mapped !== target) continue;
    for (const w of row.windows ?? []) {
      const ts = typeof w.resetsAt === "number" ? w.resetsAt : w.resetsAt ? Date.parse(String(w.resetsAt)) : NaN;
      if (!Number.isFinite(ts)) continue;
      const diff = ts - nowMs;
      if (diff > 5_000 && diff <= 6 * 3_600_000) {
        shortCandidates.push(ts + RESUME_SAFETY_BUFFER_MS);
      }
    }
  }
  if (shortCandidates.length === 0) return null;
  shortCandidates.sort((a, b) => a - b);
  return shortCandidates[0]!;
}

/** 从 CLI / 网关报错原文里解析重置或重试等待时间（毫秒时间戳）；解析不出返回 null */
export function parseResetTimestampFromError(message: string | null | undefined, nowMs: number): number | null {
  if (!message) return null;
  const text = message.trim();
  if (!text) return null;

  // 1. ISO 时间戳（如 2026-12-07T18:30:00Z）
  const iso = /\b(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/.exec(text);
  if (iso) {
    const ts = Date.parse(iso[1]!);
    if (Number.isFinite(ts) && ts - nowMs > 5_000 && ts - nowMs <= MAX_RESUME_DELAY_MS) {
      return ts + RESUME_SAFETY_BUFFER_MS;
    }
  }

  // 2. 相对时长（英文：in 2h 15m / after 45 minutes / 90s；中文：2 小时 10 分钟后 / 15 分钟后 / 30 秒后）
  const relEn =
    /\b(?:in|after|wait)\s+(?:(\d+)\s*(?:h|hr|hrs|hour|hours))?\s*(?:(\d+)\s*(?:m|min|mins|minute|minutes))?\s*(?:(\d+)\s*(?:s|sec|secs|second|seconds))?\b/i.exec(
      text,
    );
  if (relEn && (relEn[1] || relEn[2] || relEn[3])) {
    const ms =
      (Number(relEn[1] || 0) * 3600 + Number(relEn[2] || 0) * 60 + Number(relEn[3] || 0)) * 1000;
    if (ms >= 5_000 && ms <= MAX_RESUME_DELAY_MS) {
      return nowMs + ms + RESUME_SAFETY_BUFFER_MS;
    }
  }
  const relZh =
    /(?:(\d+)\s*小时)?\s*(?:(\d+)\s*分(?:钟)?)?\s*(?:(\d+)\s*秒)?后(?:重置|恢复|重试|可用)/.exec(text);
  if (relZh && (relZh[1] || relZh[2] || relZh[3])) {
    const ms =
      (Number(relZh[1] || 0) * 3600 + Number(relZh[2] || 0) * 60 + Number(relZh[3] || 0)) * 1000;
    if (ms >= 5_000 && ms <= MAX_RESUME_DELAY_MS) {
      return nowMs + ms + RESUME_SAFETY_BUFFER_MS;
    }
  }
  return null;
}

/** 抽取对话里最后一条用户发出的非空文字（用于明示即将续发的那一句） */
export function extractLastUserPrompt(messages: readonly ChatMessageDto[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== "user") continue;
    const text = m.blocks
      .filter((b) => b.kind === "text")
      .map((b) => userSaid(b.text).trim())
      .filter(Boolean)
      .join("\n")
      .trim();
    if (text) return text;
  }
  return null;
}

/** 能原样重发的上一句：最后一条人说的话是纯文字才给；带图片或附件的重发会丢内容，不给 */
export function retryableUserPrompt(messages: readonly ChatMessageDto[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "user") continue;
    if (!m.blocks.some((b) => b.kind === "text" && userSaid(b.text).trim())) continue;
    if (m.blocks.some((b) => b.kind !== "text" || /\[Image #\d+\]|\[图片[^\]]*\]/.test(b.text))) return null;
    return extractLastUserPrompt([m]);
  }
  return null;
}

/** 把剩余时间格式化成易读中文倒计时 */
export function formatResumeCountdown(targetAtMs: number, nowMs: number): string {
  const sec = Math.max(0, Math.ceil((targetAtMs - nowMs) / 1000));
  if (sec <= 3) return "即将续发";
  if (sec < 60) return `${sec} 秒后`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) {
    return remSec > 0 ? `${mins} 分 ${remSec} 秒后` : `${mins} 分钟后`;
  }
  const hours = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin > 0 ? `${hours} 小时 ${remMin} 分后` : `${hours} 小时后`;
}

/** 格式化本地 HH:MM 时刻 */
export function formatLocalClock(tsMs: number): string {
  const d = new Date(tsMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function previewPromptSnippet(prompt: string, maxChars = 28): string {
  const one = prompt.replace(/\s+/g, " ").trim();
  const chars = Array.from(one);
  if (chars.length <= maxChars) return one;
  return `${chars.slice(0, maxChars).join("")}…`;
}
