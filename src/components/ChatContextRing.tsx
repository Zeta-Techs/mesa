import { useMemo, type ComponentProps } from "react";
import { contextTarget } from "../auto-compact";
import type { ChatChannelSnapshot } from "../chat-channel";
import {
  breakdownRequest,
  contextUsageSupported,
  estimateLocalBreakdown,
  type LocalBreakdownMessage,
} from "../context-breakdown";
import type { TabStatus } from "../pages/TerminalPage";
import ContextRing from "./ContextRing";

/** 聊天输入框里的上下文圆环：把标签状态、旁路快照和还没启动时选的连接拼成 ContextRing 要的参数 */
export default function ChatContextRing({
  used,
  window: win,
  messages,
  status,
  channel,
  tabId,
  pick,
  picking,
  ...ring
}: {
  used: number | null | undefined;
  window: number | null;
  messages: readonly LocalBreakdownMessage[];
  status: TabStatus | null;
  channel: ChatChannelSnapshot | null;
  tabId: string | null;
  /** 新对话 / 续接时选的连接与模型 */
  pick: { agentId: string; profileId?: string | null; model: string } | null | undefined;
  /** 正在选连接（还没启动）：阈值按选的这条显示 */
  picking: boolean;
} & Pick<
  ComponentProps<typeof ContextRing>,
  "running" | "busy" | "onCompact" | "snapshot" | "onMeterPreview" | "onMeterClear" | "onRelaunch"
>) {
  const agentId = pick?.agentId ?? status?.agentId ?? "";
  const local = useMemo(
    () => (used && used > 0 && messages.length > 0 ? estimateLocalBreakdown(messages, used, win) : null),
    [messages, used, win],
  );
  if (!win || !(used || contextUsageSupported(agentId))) return null;
  const pickTarget = pick?.profileId
    ? contextTarget(
        tabId,
        { profileId: pick.profileId, launchModel: pick.model.trim() || null, ptyId: null, running: false, startedAt: null },
        null,
      )
    : null;
  const live = contextTarget(tabId, status, channel);
  return (
    <ContextRing
      {...ring}
      showPercent
      ratio={Math.min(1, (used ?? 0) / win)}
      used={used ?? 0}
      window={win}
      agentId={agentId}
      target={picking ? (pickTarget ?? live) : (live ?? pickTarget)}
      breakdown={breakdownRequest(status)}
      localBreakdown={local}
      cost={channel?.extras?.cost}
    />
  );
}
