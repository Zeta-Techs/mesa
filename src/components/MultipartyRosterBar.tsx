import { History, Plus, Users, X } from "lucide-react";
import { MAX_MULTIPARTY_MEMBERS, type MultipartyMemberDto } from "../multiparty";

/**
 * 聊天层多人对话顶部成员条（仅在挂入 ≥ 1 位成员时渲染，单聊占 0 像素）。
 * 展示已挂只读成员、思考态点、已有会话标，支持点击快速插入 `@名字 `、移除与继续 `+ 拉人`。
 */
export default function MultipartyRosterBar({
  members,
  busyMemberIds,
  hasSessionId,
  disabled,
  onMention,
  onRemove,
  onInvite,
}: {
  members: readonly MultipartyMemberDto[];
  busyMemberIds: ReadonlySet<string>;
  hasSessionId: boolean;
  disabled?: boolean;
  onMention: (member: MultipartyMemberDto) => void;
  onRemove: (memberId: string) => void;
  onInvite: () => void;
}) {
  if (members.length === 0) return null;
  const canAddMore = members.length < MAX_MULTIPARTY_MEMBERS;

  return (
    <div
      data-multiparty-roster="1"
      aria-label="本对话只读成员"
      className="relative z-20 shrink-0 border-b border-hairline/70 bg-chat-canvas/95 px-4"
    >
      <div className="ccode-chat-column mx-auto flex min-h-8 w-full flex-wrap items-center gap-1.5 py-1.5">
        <span className="inline-flex shrink-0 items-center gap-1 text-micro text-l4">
          <Users size={11.5} strokeWidth={1.8} aria-hidden="true" />
          <span>只读成员</span>
        </span>
        {members.map((m) => {
          const busy = busyMemberIds.has(m.id);
          return (
            <span
              key={m.id}
              data-multiparty-member={m.id}
              className="inline-flex max-w-[16rem] items-center gap-1 rounded-full border border-hairline bg-inset/75 py-0.5 pl-2 pr-1 text-micro text-l2 transition-colors hover:border-field"
              title={
                m.note
                  ? `${m.name}（${m.model || m.agent}）· ${m.note}；点击快速 @ 提问`
                  : `${m.name}（${m.model || m.agent}）；点击快速 @ 提问`
              }
            >
              <span
                aria-hidden="true"
                className={`size-1.5 shrink-0 rounded-full ${
                  busy ? "animate-pulse bg-cta" : "bg-done"
                }`}
              />
              <button
                type="button"
                disabled={Boolean(disabled)}
                onClick={() => onMention(m)}
                className="inline-flex min-w-0 items-center gap-1 truncate text-left hover:text-l1 disabled:opacity-50"
              >
                <span className="truncate font-medium text-l1">@{m.name}</span>
                {m.model && (
                  <span className="hidden max-w-[7rem] truncate font-mono text-micro text-l4 sm:inline">
                    {m.model}
                  </span>
                )}
                {m.sourceSession && (
                  <span
                    className="inline-flex shrink-0 items-center gap-0.5 rounded bg-canvas/80 px-1 text-micro text-l3"
                    title={`带入已有会话摘录：${m.sourceSession.title || m.sourceSession.sessionId}`}
                  >
                    <History size={9.5} strokeWidth={1.8} aria-hidden="true" />
                    <span>已有会话</span>
                  </span>
                )}
              </button>
              <button
                type="button"
                disabled={Boolean(disabled || busy)}
                onClick={() => onRemove(m.id)}
                aria-label={`移除成员 ${m.name}`}
                title={busy ? "正在回答，稍后再移除" : `从本对话移除 ${m.name}`}
                className="ml-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full text-l4 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-35"
              >
                <X size={10.5} strokeWidth={2} aria-hidden="true" />
              </button>
            </span>
          );
        })}
        {canAddMore && !disabled && (
          <button
            type="button"
            onClick={onInvite}
            data-multiparty-invite="1"
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-dashed border-hairline px-2 text-micro text-l3 transition-colors hover:border-field hover:bg-hover hover:text-l1"
          >
            <Plus size={11} strokeWidth={2} aria-hidden="true" />
            <span>拉人</span>
          </button>
        )}
        {!hasSessionId && (
          <span className="ml-auto text-micro text-l4">
            发首句开启主对话后即可 @ 提问
          </span>
        )}
      </div>
    </div>
  );
}
