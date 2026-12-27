/**
 * 「在主对话末尾打开模板设定」的轻量总线（2026-12-27）：输入框 `/模板`、AI 递的模板卡、写完接投稿都走这里，
 * 由 ResearchMainStartCard 接住。只打开卡片，不写项目。
 */
import { pathKey } from "./path-utils.ts";
import type { SubmissionMode } from "./pipeline-presets.ts";

export interface TemplateStartRequest {
  /** 内置模板 id；null = 打开起步卡自己挑 */
  templateId: string | null;
  /** 聊天里已经说清楚的主题；项目存过主题时不用它，除非是人在命令后面自己写的 */
  topic?: string | null;
  topicTyped?: boolean;
  submissionMode?: SubmissionMode;
}

export type PendingTemplateStart = TemplateStartRequest & { seq: number };

let seq = 0;
const pending = new Map<string, PendingTemplateStart>();
const listeners = new Set<() => void>();

export function requestTemplateStart(projectRoot: string, request: TemplateStartRequest, isWindows = false): void {
  const key = pathKey(projectRoot, isWindows);
  if (!key) return;
  seq += 1;
  pending.set(key, { ...request, seq });
  for (const listener of listeners) listener();
}

export function consumeTemplateStart(projectRoot: string, isWindows = false): PendingTemplateStart | null {
  const key = pathKey(projectRoot, isWindows);
  const hit = pending.get(key) ?? null;
  pending.delete(key);
  return hit;
}

export function subscribeTemplateStart(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const END = "，。；！？,;!?\\n「」《》“”\"";
const TOPIC_PATTERNS = [
  new RegExp(`(?:课题|选题|题目|研究方向|研究主题)\\s*(?:就是|是|叫|定为|为|[：:]|\\s)+[「《“"]?([^${END}]{2,60})`),
  new RegExp(`(?:关于|有关|围绕|针对)\\s*[「《“"]?([^${END}]{2,60}?)[」》”"]?\\s*(?:方向|领域|方面)?的?\\s*(?:英文|中文|文献|系统)*(?:综述|论文|文章|研究|review|paper)`, "i"),
  new RegExp(`(?:写|做)\\s*[「《“"]?([^${END}]{2,60}?)[」》”"]?\\s*(?:方向|领域|方面)?的?\\s*(?:英文|中文|文献|系统)*(?:综述|论文|review|paper)`, "i"),
  /\b(?:review|paper|thesis|manuscript)\s+(?:on|about)\s+([^.,;!?，。；！？\n]{3,80})/i,
];
/** 开头的「一篇」「关于」不是主题；只剩「SCI」「毕业」「英文」这类词就是没说主题 */
const LEAD = /^(?:[一两几这那](?:个|篇|份)|英文|中文|关于|有关|围绕|针对|\s)+/;
const GENERIC = /^(?:[一两几这那好的个篇份]|英文|中文|文献|系统|科研|研究|毕业|学位|硕士|博士|期刊|会议|高水平|自己|我|sci|\s)*$/i;

/** 从聊过的话里找主题（最近的在前）；找不准就给空，不硬猜 */
export function topicFromChat(texts: readonly string[]): string {
  for (const text of texts) {
    for (const pattern of TOPIC_PATTERNS) {
      const topic = (pattern.exec(text)?.[1] ?? "").replace(LEAD, "").trim();
      if (topic.length >= 2 && !GENERIC.test(topic)) return topic;
    }
  }
  return "";
}
