import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import MultipartyRosterBar from "./MultipartyRosterBar";
import MultipartyTurnPlanBar from "./MultipartyTurnPlanBar";
import MultipartyMemberPicker from "./MultipartyMemberPicker";
import {
  buildHostContextPrefix,
  buildHostRecentTranscript,
  groupMultipartyTurns,
  parseMultipartyMentions,
  type ActiveMultipartyTurn,
  type MultipartyAskRes,
  type MultipartyMemberDto,
  type MultipartyMemberStreamEvent,
  type MultipartyMessageDto,
  type MultipartyStateDto,
  type MultipartyTurnDoneEvent,
  type MultipartyTurnPlanEvent,
} from "../multiparty";
import type { ChatMessageDto } from "../types";

/**
 * 聊天层多人对话（第一期）挂载在现有主对话上的完整控制器 Hook：
 * - 单聊零开销：members 为空且无历史消息时不渲染成员条与计划条；
 * - 仅案 B：interceptSend 在命中 `@已挂成员` 时走只读并发问答，未命中时走主对话并自动附带未注入成员观点；
 * - 监听后端 `multiparty:turn-plan` / `multiparty:member-stream` / `multiparty:turn-done` 实时更新。
 */
export function useMultipartyRoom({
  agentId,
  sessionId,
  cwd,
  messages,
  readOnly,
  onInsertMention,
  onOpenFile,
  onScrollBottom,
}: {
  agentId?: string | null;
  sessionId?: string | null;
  cwd?: string | null;
  messages: readonly ChatMessageDto[];
  readOnly?: boolean;
  onInsertMention: (text: string) => void;
  onOpenFile?: (file: { path: string; root: string; line: number | null }) => void;
  onScrollBottom: () => void;
}) {
  const [members, setMembers] = useState<MultipartyMemberDto[]>([]);
  const [mpMessages, setMpMessages] = useState<MultipartyMessageDto[]>([]);
  const [activeTurn, setActiveTurn] = useState<ActiveMultipartyTurn | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);

  // 未产生 sessionId 前若用户先预选了成员，待 sessionId 出现时自动落库
  const pendingMembersRef = useRef<MultipartyMemberDto[] | null>(null);
  const membersRef = useRef(members);
  membersRef.current = members;
  const mpMessagesRef = useRef(mpMessages);
  mpMessagesRef.current = mpMessages;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  const hostAgent = agentId?.trim() ?? "";

  // 会话切换时读取该主对话挂靠的成员与历史冒泡
  useEffect(() => {
    const sid = sessionId?.trim() ?? "";
    if (!hostAgent || !sid) {
      if (!pendingMembersRef.current) setMembers([]);
      setMpMessages([]);
      setActiveTurn(null);
      return;
    }
    let alive = true;
    const pending = pendingMembersRef.current;
    if (pending && pending.length > 0) {
      pendingMembersRef.current = null;
      invoke<MultipartyMemberDto[]>("multiparty_set_members", {
        hostAgent,
        hostSessionId: sid,
        members: pending,
      })
        .then((saved) => {
          if (alive) setMembers(saved);
        })
        .catch(() => {});
    }
    invoke<MultipartyStateDto>("multiparty_get_state", {
      hostAgent,
      hostSessionId: sid,
    })
      .then((state) => {
        if (!alive) return;
        if (!pending) setMembers(state.members ?? []);
        setMpMessages(state.messages ?? []);
      })
      .catch(() => {
        if (!alive) return;
        if (!pending) setMembers([]);
        setMpMessages([]);
      });
    return () => {
      alive = false;
    };
  }, [hostAgent, sessionId]);

  // 订阅本会话的计划条、成员流式输出与收尾事件
  useEffect(() => {
    const sid = sessionId?.trim() ?? "";
    if (!hostAgent || !sid) return;
    let disposed = false;
    const cleanups: Array<() => void> = [];

    const bind = async () => {
      const u1 = await listen<MultipartyTurnPlanEvent>("multiparty:turn-plan", (ev) => {
        const p = ev.payload;
        if (p.hostAgent !== hostAgent || p.hostSessionId !== sid) return;
        setActiveTurn((prev) =>
          prev && prev.turnId === p.turnId
            ? { ...prev, targets: p.targets, createdAt: p.createdAt }
            : {
                turnId: p.turnId,
                question: prev?.question ?? "",
                createdAt: p.createdAt,
                targets: p.targets,
                streams: {},
              },
        );
      });
      const u2 = await listen<MultipartyMemberStreamEvent>("multiparty:member-stream", (ev) => {
        const p = ev.payload;
        if (p.hostAgent !== hostAgent || p.hostSessionId !== sid) return;
        setActiveTurn((prev) => {
          if (!prev || prev.turnId !== p.turnId) return prev;
          const cur = prev.streams[p.memberId] ?? { text: "", step: null };
          return {
            ...prev,
            streams: {
              ...prev.streams,
              [p.memberId]: {
                text: typeof p.text === "string" ? p.text : cur.text,
                step: p.step !== undefined ? p.step : cur.step,
              },
            },
          };
        });
      });
      const u3 = await listen<MultipartyTurnDoneEvent>("multiparty:turn-done", (ev) => {
        const p = ev.payload;
        if (p.hostAgent !== hostAgent || p.hostSessionId !== sid) return;
        setActiveTurn((prev) => (prev && prev.turnId === p.turnId ? null : prev));
      });
      if (disposed) {
        u1();
        u2();
        u3();
      } else {
        cleanups.push(u1, u2, u3);
      }
    };
    void bind();

    return () => {
      disposed = true;
      cleanups.forEach((fn) => fn());
    };
  }, [hostAgent, sessionId]);

  const persistMembers = useCallback(
    async (next: MultipartyMemberDto[]): Promise<string | null> => {
      const sid = sessionId?.trim() ?? "";
      if (!hostAgent || !sid) {
        pendingMembersRef.current = next;
        setMembers(next);
        return null;
      }
      try {
        const saved = await invoke<MultipartyMemberDto[]>("multiparty_set_members", {
          hostAgent,
          hostSessionId: sid,
          members: next,
        });
        setMembers(saved);
        return null;
      } catch (e) {
        return String(e);
      }
    },
    [hostAgent, sessionId],
  );

  const handleAddMember = useCallback(
    (member: MultipartyMemberDto) => persistMembers([...membersRef.current, member]),
    [persistMembers],
  );

  const handleRemoveMember = useCallback(
    (memberId: string) => {
      const next = membersRef.current.filter((m) => m.id !== memberId);
      void persistMembers(next);
    },
    [persistMembers],
  );

  const handleCancelTurn = useCallback((turnId: string) => {
    setActiveTurn((prev) => (prev && prev.turnId === turnId ? { ...prev, cancelling: true } : prev));
    void invoke("multiparty_cancel", { turnId }).catch(() => {});
  }, []);

  /**
   * 案 B 发送拦截器：
   * - 若输入命中 `@已挂成员` → 拦截并并发只读提问，不发给主对话；
   * - 否则 → 若存在未注入主对话的只读成员观点，自动拼成有界参考前缀后发给主对话，成功即标记已带入。
   */
  const interceptSend = useCallback(
    async (
      rawText: string,
      sendToHost: (finalText: string) => Promise<string | null>,
    ): Promise<string | null> => {
      const roster = membersRef.current;
      const targets = parseMultipartyMentions(rawText, roster);
      if (targets.length > 0) {
        const sid = sessionId?.trim() ?? "";
        if (!hostAgent || !sid) {
          return "请先向主对话发第一句建立会话，再使用 @ 向只读成员提问";
        }
        if (activeTurn) {
          return "上一轮成员还在作答，请等完成或先点「停止本轮」";
        }
        const turnId = `mp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const now = new Date().toISOString();
        // 立刻展示计划条（问谁先显示，无需等网络往返）
        setActiveTurn({
          turnId,
          question: rawText,
          createdAt: now,
          targets: targets.map((m) => ({
            id: m.id,
            name: m.name,
            agent: m.agent,
            model: m.model,
          })),
          streams: {},
        });
        onScrollBottom();
        try {
          const res = await invoke<MultipartyAskRes>("multiparty_ask_members", {
            req: {
              hostAgent,
              hostSessionId: sid,
              cwd: cwd ?? null,
              question: rawText,
              targetMemberIds: targets.map((m) => m.id),
              hostRecentTranscript: buildHostRecentTranscript(messagesRef.current),
              turnId,
            },
          });
          setMpMessages((prev) => [...prev, res.userMessage, ...res.replies]);
          setActiveTurn((prev) => (prev && prev.turnId === turnId ? null : prev));
          onScrollBottom();
          return null;
        } catch (e) {
          setActiveTurn((prev) => (prev && prev.turnId === turnId ? null : prev));
          return String(e);
        }
      }

      // 普通发言走主对话：若有未带入的只读成员观点，自动作为上下文前置带入
      const { prefix, consumedIds } = buildHostContextPrefix(mpMessagesRef.current);
      const err = await sendToHost(prefix ? `${prefix}${rawText}` : rawText);
      if (!err && consumedIds.length > 0 && hostAgent && sessionId?.trim()) {
        const idSet = new Set(consumedIds);
        setMpMessages((prev) =>
          prev.map((m) => (idSet.has(m.id) ? { ...m, injectedToHost: true } : m)),
        );
        void invoke("multiparty_mark_injected", {
          hostAgent,
          hostSessionId: sessionId.trim(),
          messageIds: consumedIds,
        }).catch(() => {});
      }
      return err;
    },
    [hostAgent, sessionId, cwd, activeTurn, onScrollBottom],
  );

  const turns = useMemo(
    () => groupMultipartyTurns(mpMessages, activeTurn),
    [mpMessages, activeTurn],
  );

  const busyMemberIds = useMemo(
    () => new Set(activeTurn?.targets.map((t) => t.id) ?? []),
    [activeTurn],
  );

  const rosterBar =
    members.length > 0 ? (
      <MultipartyRosterBar
        members={members}
        busyMemberIds={busyMemberIds}
        hasSessionId={Boolean(sessionId?.trim())}
        disabled={Boolean(readOnly)}
        onMention={(m) => onInsertMention(`@${m.name} `)}
        onRemove={handleRemoveMember}
        onInvite={() => setPickerOpen(true)}
      />
    ) : null;

  const timeline =
    turns.length > 0 ? (
      <MultipartyTurnPlanBar
        turns={turns}
        cwd={cwd}
        onCancelTurn={handleCancelTurn}
        onOpenFile={onOpenFile}
      />
    ) : null;

  const pickerModal = readOnly ? null : (
    <MultipartyMemberPicker
      open={pickerOpen}
      cwd={cwd}
      existingMembers={members}
      onClose={() => setPickerOpen(false)}
      onAddMember={handleAddMember}
    />
  );

  return {
    members,
    hasMultipartyContent: turns.length > 0,
    openPicker: () => setPickerOpen(true),
    rosterBar,
    timeline,
    pickerModal,
    interceptSend,
  };
}
