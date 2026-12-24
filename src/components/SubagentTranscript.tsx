import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ChatMessageDto } from "../types";
import ConversationView from "./ConversationView";

/** 还在跑时隔多久重读一次 */
const REFRESH_MS = 3000;

/** 右栏「子 Agent」里展开的完整过程：只读，读它自己的会话记录（后端 sessions/subagent.rs）；没有单独记录的家说明一句 */
export default function SubagentTranscript({
  agent,
  filePath,
  callId,
  running,
  cwd,
}: {
  agent: string;
  filePath: string;
  callId: string;
  running: boolean;
  cwd: string | null;
}) {
  const [messages, setMessages] = useState<ChatMessageDto[] | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "missing">("loading");

  useEffect(() => {
    let stale = false;
    const read = () =>
      void invoke<ChatMessageDto[] | null>("get_subagent_conversation", { agent, filePath, callId })
        .then((list) => {
          if (stale) return;
          if (Array.isArray(list) && list.length > 0) {
            setMessages(list);
            setState("ready");
          } else setState((s) => (s === "ready" ? s : "missing"));
        })
        .catch(() => {
          if (!stale) setState((s) => (s === "ready" ? s : "missing"));
        });
    read();
    const timer = running ? window.setInterval(read, REFRESH_MS) : null;
    return () => {
      stale = true;
      if (timer !== null) window.clearInterval(timer);
    };
  }, [agent, filePath, callId, running]);

  if (state === "ready" && messages) {
    return (
      <div className="ccode-chat-scroll max-h-[60vh] overflow-y-auto pr-1">
        <ConversationView messages={messages} cwd={cwd} working={running} />
      </div>
    );
  }
  return (
    <p className="text-micro leading-4 text-l4">
      {state === "loading" ? "正在读取…" : running ? "还没有写下记录，稍等一下" : "没有找到它的完整记录"}
    </p>
  );
}
