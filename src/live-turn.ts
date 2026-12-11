/**
 * 原生活跃回合实时工具时间线（Topic 3 / P1-A）的纯逻辑：
 * - 从当前回合已落盘的对话消息里提取 callId，避免已写入会话文件的工具被重复画两遍；
 * - 将 `channel.liveTools` 拆成主会话步骤 + 按 parentId 归组的子 Agent 进展；
 * - 实时 diff 复用 `tool-activity.ts` 的 `lineDiff`。
 */
import type { ChannelLiveTool, ChannelLiveToolDiff } from "./chat-channel.ts";
import { lineDiff, type DiffLine } from "./tool-activity.ts";
import type { ChatMessageDto } from "./types.ts";

export interface LiveToolNode {
  tool: ChannelLiveTool;
  children: ChannelLiveTool[];
}

export interface LiveSubAgentGroup {
  parentId: string;
  children: ChannelLiveTool[];
}

export interface LiveTimelineModel {
  /** 主会话尚未落盘（或仍在进行 / 带有未落盘输出或 diff / 挂有子 Agent）的工具节点 */
  items: LiveToolNode[];
  /** 没找到主会话父工具的独立子 Agent 进展组（如 ACP v2 子 sessionId） */
  orphanSubAgents: LiveSubAgentGroup[];
  /** 当前最末一条正在跑的顶层步骤 callId，供统一 M▁ 单主角光标领衔；无运行中步骤为 null */
  leadRunningCallId: string | null;
  runningCount: number;
  failedCount: number;
  totalCount: number;
}

/** 收集对话尾部当前回合（最后一条 user 之后）已经落盘到会话文件的工具 callId */
export function persistedCurrentTurnCallIds(messages: readonly ChatMessageDto[]): Set<string> {
  const ids = new Set<string>();
  let start = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      // 只把真正的用户提问当回合分界，跳过工具结果 / 本地命令输出
      const isUserPrompt = messages[i].blocks.some((b) => b.kind === "text" && b.text.trim().length > 0);
      if (isUserPrompt) {
        start = i + 1;
        break;
      }
    }
    start = i;
  }
  for (let i = start; i < messages.length; i++) {
    for (const b of messages[i].blocks) {
      if ((b.kind === "tool_use" || b.kind === "tool_result") && b.callId) {
        ids.add(b.callId);
      }
    }
  }
  return ids;
}

/** 将原生通道实时工具列表整理为前端渲染模型 */
export function buildLiveTimeline(
  tools: readonly ChannelLiveTool[] | null | undefined,
  persistedIds: ReadonlySet<string>,
): LiveTimelineModel {
  if (!tools || tools.length === 0) {
    return {
      items: [],
      orphanSubAgents: [],
      leadRunningCallId: null,
      runningCount: 0,
      failedCount: 0,
      totalCount: 0,
    };
  }
  const topOrder: ChannelLiveTool[] = [];
  const childrenByParent = new Map<string, ChannelLiveTool[]>();
  const topIds = new Set<string>();

  for (const t of tools) {
    if (t.parentId) {
      const list = childrenByParent.get(t.parentId) ?? [];
      list.push(t);
      childrenByParent.set(t.parentId, list);
    } else {
      topOrder.push(t);
      topIds.add(t.callId);
    }
  }

  const items: LiveToolNode[] = [];
  let runningCount = 0;
  let failedCount = 0;
  let leadRunningCallId: string | null = null;

  for (const t of topOrder) {
    const children = childrenByParent.get(t.callId) ?? [];
    const hasActiveChild = children.some((c) => c.status === "running");
    const hasRichLive = Boolean(t.diff) || Boolean(t.outputTail?.trim());
    const alreadyPersisted = persistedIds.has(t.callId);
    // 已落盘且已结束、又没有未落盘的实时 diff / 子任务活跃项时让位给 ConversationView，不重复画
    if (alreadyPersisted && t.status !== "running" && !hasActiveChild && !hasRichLive) {
      continue;
    }
    items.push({ tool: t, children });
    if (t.status === "running" || hasActiveChild) {
      runningCount += 1;
      leadRunningCallId = t.callId;
    }
    if (t.status === "failed") failedCount += 1;
  }

  const orphanSubAgents: LiveSubAgentGroup[] = [];
  for (const [parentId, children] of childrenByParent.entries()) {
    if (topIds.has(parentId) || children.length === 0) continue;
    orphanSubAgents.push({ parentId, children });
    if (children.some((c) => c.status === "running")) runningCount += 1;
    if (children.some((c) => c.status === "failed")) failedCount += 1;
  }

  return {
    items,
    orphanSubAgents,
    leadRunningCallId,
    runningCount,
    failedCount,
    totalCount: items.length + orphanSubAgents.length,
  };
}

/** 计算实时工具差异行（复用 tool-activity.ts lineDiff） */
export function liveDiffLines(diff: ChannelLiveToolDiff): DiffLine[] {
  return lineDiff(diff.oldText ?? "", diff.newText ?? "");
}

/** 实时输出尾段截成紧凑展示行（最多保留最后 maxLines 行） */
export function liveOutputTailLines(output: string, maxLines = 40): { text: string; omitted: number } {
  const lines = output.replace(/\r\n/g, "\n").split("\n");
  if (lines.length <= maxLines) return { text: lines.join("\n"), omitted: 0 };
  return {
    text: lines.slice(-maxLines).join("\n"),
    omitted: lines.length - maxLines,
  };
}
