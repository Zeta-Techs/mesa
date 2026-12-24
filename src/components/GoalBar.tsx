import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Target } from "lucide-react";
import type { ChannelGoal, ChatChannelSnapshot } from "../chat-channel";
import { fmtTokensZh } from "../token-format";

const STATUS: Record<ChannelGoal["status"], string> = {
  active: "进行中",
  paused: "已暂停",
  blocked: "卡住了",
  limited: "用量到上限",
  complete: "已完成",
};

function duration(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

const BTN =
  "shrink-0 rounded-md px-1.5 py-0.5 text-micro text-l2 hover:bg-hover hover:text-l1 disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-cta";

/** 输入框上方的目标条：目标进行中 CLI 会自己一轮接一轮做，所以用了多少一直摆着，随时能暂停 */
export default function GoalBar({ channel }: { channel: ChatChannelSnapshot | null | undefined }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const goal = channel?.connection === "connected" ? channel.extras?.goal : undefined;
  if (!channel || !goal) return null;

  async function act(action: "pause" | "resume" | "clear") {
    setBusy(true);
    setError(null);
    try {
      await invoke("chat_channel_goal", { tabId: channel!.tabId, action });
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  const spent = [
    goal.tokensUsed ? `${fmtTokensZh(goal.tokensUsed)}${goal.tokenBudget ? ` / ${fmtTokensZh(goal.tokenBudget)}` : ""} token` : "",
    goal.seconds ? duration(goal.seconds) : "",
  ].filter(Boolean);

  return (
    <div className="ccode-chat-column mx-auto w-full pb-1.5">
      <section aria-label="目标" className="flex items-center gap-2 rounded-lg border border-hairline bg-raised px-2.5 py-1.5 text-xs">
        <Target size={13} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
        <span className="min-w-0 flex-1 truncate text-l1" title={goal.objective}>
          {goal.objective}
        </span>
        <span className="shrink-0 text-micro text-l3" title={goal.reason}>
          {[STATUS[goal.status], ...spent].join(" · ")}
        </span>
        {goal.status === "active" ? (
          <button type="button" className={BTN} disabled={busy} onClick={() => void act("pause")} title="做完手上这一轮就停，不再自己接着做">
            暂停
          </button>
        ) : goal.status !== "complete" ? (
          <button type="button" className={BTN} disabled={busy} onClick={() => void act("resume")} title="接着做，会继续消耗用量">
            继续
          </button>
        ) : null}
        <button type="button" className={BTN} disabled={busy} onClick={() => void act("clear")}>
          清除
        </button>
      </section>
      {error && (
        <p role="alert" className="mt-1 px-1 text-micro text-err-text">
          {error}
        </p>
      )}
    </div>
  );
}
