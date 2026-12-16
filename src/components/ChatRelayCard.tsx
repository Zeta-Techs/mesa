import { useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Replace, ChevronDown, ChevronRight } from "lucide-react";
import { useAppStore } from "../store";
import { relayCardText, type RelayPrompt } from "../chat-relay";
import type { ChatMessageDto } from "../types";
import { AGENTS } from "../types";

interface RelaySegmentDto {
  parentAgent: string;
  parentSession: string;
  parentTitle: string | null;
  parentFile: string | null;
  kind: string;
  messages: ChatMessageDto[];
  moreBefore: boolean;
}

/**
 * 聊天里接力那一句前面的卡（docs/design-chat-relay.md §3.4）：「前面由 Codex 做」/「你离开期间 Codex 做了 2 轮」，
 * 点开摆前一段交出前的最后几轮（只读），旁边能看这次的交接简报。抬头本身不当人话显示。
 * 前一段里又有接力卡的，点开还能再往前看（一层一层按需取，不一次读全链）。
 * 「看完整记录」在对话页打开前一家那段原生会话（2026-11-16 用户问前一段的完整记录能不能看）
 */
export default function ChatRelayCard({
  prompt,
  cwd,
  renderMessages,
}: {
  prompt: RelayPrompt;
  cwd?: string | null;
  renderMessages: (messages: ChatMessageDto[]) => ReactNode;
}) {
  const setPreviewReq = useAppStore((s) => s.setPreviewReq);
  const setOpenSessionReq = useAppStore((s) => s.setOpenSessionReq);
  const setPage = useAppStore((s) => s.setPage);
  const [open, setOpen] = useState(false);
  const [seg, setSeg] = useState<RelaySegmentDto | null | "missing">(null);
  const [loading, setLoading] = useState(false);
  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && seg === null && prompt.briefName && !loading) {
      setLoading(true);
      invoke<RelaySegmentDto | null>("relay_segment", { briefName: prompt.briefName })
        .then((s) => setSeg(s ?? "missing"))
        .catch(() => setSeg("missing"))
        .finally(() => setLoading(false));
    }
  };
  const briefPath = prompt.briefName && cwd ? `${cwd.replace(/[\\/]+$/, "")}/.ccode/${prompt.briefName}` : null;
  const label = (id: string) => AGENTS.find((a) => a.id === id)?.label ?? id;
  const fallbackAgentId = prompt.from ? (AGENTS.find((a) => a.label === prompt.from)?.id ?? null) : null;
  const canOpenOriginal = Boolean(prompt.briefName || (fallbackAgentId && prompt.fromSession));

  const openOriginalConversation = () => {
    if (seg && seg !== "missing") {
      setOpenSessionReq({ agent: seg.parentAgent, sessionId: seg.parentSession });
      setPage("sessions");
      return;
    }
    if (prompt.briefName) {
      void invoke<RelaySegmentDto | null>("relay_segment", { briefName: prompt.briefName })
        .then((s) => {
          if (s) {
            setSeg(s);
            setOpenSessionReq({ agent: s.parentAgent, sessionId: s.parentSession });
            setPage("sessions");
            return;
          }
          setSeg("missing");
          if (fallbackAgentId && prompt.fromSession) {
            setOpenSessionReq({ agent: fallbackAgentId, sessionId: prompt.fromSession });
            setPage("sessions");
          }
        })
        .catch(() => {
          if (fallbackAgentId && prompt.fromSession) {
            setOpenSessionReq({ agent: fallbackAgentId, sessionId: prompt.fromSession });
            setPage("sessions");
          }
        });
      return;
    }
    if (fallbackAgentId && prompt.fromSession) {
      setOpenSessionReq({ agent: fallbackAgentId, sessionId: prompt.fromSession });
      setPage("sessions");
    }
  };

  return (
    <div className="my-1 ccode-chat-meta text-l4" data-testid="chat-relay-card">
      <div className="flex flex-wrap items-center gap-1.5">
        <Replace size={13} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
        <button
          type="button"
          onClick={toggle}
          title="展开前面那段"
          className="flex min-w-0 items-center gap-0.5 hover:text-l2"
        >
          <span className="truncate">{relayCardText(prompt)}</span>
          {open ? <ChevronDown size={13} strokeWidth={1.8} /> : <ChevronRight size={13} strokeWidth={1.8} />}
        </button>
        {canOpenOriginal && (
          <>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              data-testid="relay-open-original"
              className="shrink-0 underline decoration-dotted underline-offset-2 hover:text-l2"
              title="在对话页打开前一段完整原对话记录"
              onClick={openOriginalConversation}
            >
              查看原对话
            </button>
          </>
        )}
        {briefPath && (
          <>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              className="shrink-0 underline decoration-dotted underline-offset-2 hover:text-l2"
              title={briefPath}
              onClick={() => setPreviewReq({ path: briefPath, name: prompt.briefName ?? "", root: cwd ?? "" })}
            >
              {prompt.delta ? "补充简报" : "交接简报"}
            </button>
          </>
        )}
      </div>
      {open && (
        <div className="ccode-well mt-1.5 max-h-[28rem] overflow-auto rounded-xl border border-hairline px-3.5 py-2.5 shadow-[inset_0_1px_0_rgb(255_255_255/0.035)]">
          {loading && <p>读取中…</p>}
          {seg === "missing" && <p>前面那段的记录找不到了</p>}
          {seg && seg !== "missing" && (
            <>
              <p className="mb-1 flex items-center gap-1.5">
                <span>
                  {label(seg.parentAgent)} 交出前的最后 {seg.messages.length} 条
                </span>
                <span aria-hidden="true">·</span>
                <button
                  type="button"
                  className="shrink-0 underline decoration-dotted underline-offset-2 hover:text-l2"
                  title={`在对话页打开 ${label(seg.parentAgent)} 那段，从头看完整过程`}
                  onClick={() => {
                    setOpenSessionReq({ agent: seg.parentAgent, sessionId: seg.parentSession });
                    setPage("sessions");
                  }}
                >
                  查看原对话
                </button>
              </p>
              {seg.messages.length === 0 ? <p>没有可显示的记录</p> : renderMessages(seg.messages)}
            </>
          )}
        </div>
      )}
    </div>
  );
}
