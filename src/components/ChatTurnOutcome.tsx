import { useState } from "react";
import { RotateCcw } from "lucide-react";
import { channelOutcome, type ChatChannelSnapshot } from "../chat-channel";
import { describeTurnFailure } from "../turn-failure";

/** 一轮失败或中断后的那一行：中文原因、重试上一句、需要时展开原文 */
export default function ChatTurnOutcome({
  channel,
  onRetry,
}: {
  channel: ChatChannelSnapshot | null | undefined;
  /** 重发上一句；没有可重发的话、只读或已有别的续发入口时为 null */
  onRetry: (() => Promise<string | null> | void) | null;
}) {
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const text = channelOutcome(channel);
  if (!text) return null;
  const cancelled = channel?.turn?.status === "cancelled";
  const raw = cancelled ? null : describeTurnFailure(channel?.turn?.error).raw;

  async function retry() {
    if (!onRetry || sending) return;
    setSending(true);
    setProblem(null);
    try {
      setProblem((await onRetry()) ?? null);
    } catch (reason) {
      setProblem(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSending(false);
    }
  }

  return (
    <div role="status" className={`mb-2 text-xs ${cancelled ? "text-l3" : "text-l2"}`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="flex min-w-0 items-center gap-1.5">
          {cancelled ? (
            <span
              className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-full border border-field"
              aria-hidden="true"
            >
              <span className="size-1.5 rounded-xs bg-l3" />
            </span>
          ) : (
            <span className="size-1.5 shrink-0 rounded-full bg-warn-text" aria-hidden="true" />
          )}
          <span className="min-w-0 break-words">{text}</span>
        </span>
        {onRetry && (
          <button
            type="button"
            onClick={() => void retry()}
            disabled={sending}
            title="把你上一句原样再发一次"
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-field px-2 py-0.5 text-xs text-l2 hover:bg-hover hover:text-l1 disabled:opacity-50"
          >
            <RotateCcw size={11} strokeWidth={1.8} aria-hidden="true" />
            重试
          </button>
        )}
        {raw && (
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            className="shrink-0 rounded px-1 text-micro text-l3 hover:bg-hover hover:text-l1"
          >
            {open ? "收起原文" : "查看原文"}
          </button>
        )}
      </div>
      {problem && <p className="mt-1 text-micro text-err-text">没有重发成功：{problem}</p>}
      {raw && open && (
        <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-hairline bg-inset px-3 py-2 font-mono text-micro text-l3">
          {raw}
        </pre>
      )}
    </div>
  );
}
