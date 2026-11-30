import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import {
  rebuildAcpPayload,
  splitEditableAcpPayload,
  type AcpQueueItem,
  type AcpQueueState,
  type EditableAttachmentLine,
} from "../acp-queue";
import { splitDocPaths, splitImagePaths } from "../chat-image";
import { splitImageGenDirective } from "../chat-image-gen";
import { createImeLock } from "../ime-guard";
import { ChatFileCard, ChatImageCard } from "./ChatMarkdown";
import ImageModelMark from "./ImageModelMark";

export interface AcpQueueActions {
  withdraw: (id: string) => void;
  startEdit: (id: string) => void;
  cancelEdit: () => void;
  commitEdit: (id: string, text: string) => void;
  sendNow: (id: string) => void;
  /** 支持中途 steer 的原生通道（Claude / Codex / OpenCode）：不打断当前轮，直接把这条发给 CLI 下一步并入 */
  steer?: (id: string) => void;
  /** 回合进行中按 ⌘/Ctrl+Enter：将新输入内容直接入队并立即停本轮发出 */
  sendImmediate?: (text: string) => Promise<string | null>;
}

const ACTION_BTN =
  "rounded-sm px-1 text-l3 underline decoration-dotted underline-offset-2 hover:bg-hover hover:text-l1 focus-visible:outline-2 focus-visible:outline-cta";

function InlineQueuedEditor({
  item,
  saveLabel,
  onSave,
  onCancel,
}: {
  item: AcpQueueItem;
  saveLabel: string;
  onSave: (nextPayload: string) => void;
  onCancel: () => void;
}) {
  const parts = useMemo(() => splitEditableAcpPayload(item.text), [item.text]);
  const [draft, setDraft] = useState(parts.bodyText);
  const [attachments, setAttachments] = useState<EditableAttachmentLine[]>(parts.attachments);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const imeRef = useRef(createImeLock());

  useEffect(() => {
    const ime = imeRef.current;
    return () => ime.dispose();
  }, []);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "0";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [draft]);

  const canSave = draft.trim().length > 0 || attachments.length > 0;
  function submitEdit() {
    if (!canSave) return;
    const rebuilt = rebuildAcpPayload(parts, draft, attachments);
    if (rebuilt) onSave(rebuilt);
  }

  return (
    <div
      data-acp-queued-editor={item.id}
      className="w-full max-w-[70%] rounded-2xl border border-l4 bg-chat-bubble ccode-chat-user px-3.5 py-2.5"
    >
      {parts.headLine && (
        <div className="mb-1.5 ccode-chat-meta text-l4" title={parts.headLine}>
          已保留出图模式指令
        </div>
      )}
      <textarea
        ref={textareaRef}
        value={draft}
        rows={2}
        aria-label="编辑排队消息"
        onChange={(e) => setDraft(e.target.value)}
        onCompositionStart={() => imeRef.current.onCompositionStart()}
        onCompositionEnd={() => imeRef.current.onCompositionEnd()}
        onKeyDown={(e) => {
          if (imeRef.current.blocksKey(e)) return;
          if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
            return;
          }
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            submitEdit();
          }
        }}
        className="block max-h-[220px] w-full resize-none bg-transparent text-sm leading-6 text-l1 caret-mesa-amber outline-none placeholder:text-l3"
        placeholder="修改要发送的内容"
      />
      {attachments.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {attachments.map((att, i) => {
            const base = att.path.split(/[\\/]/).pop() ?? att.path;
            return (
              <span
                key={`${att.raw}:${i}`}
                title={att.path}
                className="inline-flex max-w-full items-center gap-1 rounded-md border border-hairline bg-canvas px-2 py-0.5 text-micro text-l3"
              >
                <span className="min-w-0 truncate">
                  {att.label ? `${att.label}：${base}` : base}
                </span>
                <button
                  type="button"
                  aria-label={`移除附件 ${base}`}
                  onClick={() => setAttachments((cur) => cur.filter((_, idx) => idx !== i))}
                  className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-l4 hover:bg-hover hover:text-l1"
                >
                  <X size={11} strokeWidth={2} aria-hidden="true" />
                </button>
              </span>
            );
          })}
        </div>
      )}
      <div className="mt-2 flex items-center justify-between gap-2 text-micro">
        <span className="text-l4">Enter 保存 · Shift+Enter 换行 · Esc 取消</span>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-md px-2 py-0.5 text-l3 hover:bg-hover hover:text-l1"
          >
            取消
          </button>
          <button
            type="button"
            disabled={!canSave}
            onClick={submitEdit}
            className="rounded-md border border-cta-bd bg-cta px-2.5 py-0.5 font-medium text-cta-text hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {saveLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

function QueuedBubbleBody({ text, cwd }: { text: string; cwd?: string | null }) {
  const imageGen = splitImageGenDirective(text);
  const said = imageGen ? imageGen.said : text;
  const { text: afterImages, images } = splitImagePaths(said);
  const { text: userText, docs } = splitDocPaths(afterImages);
  return (
    <div className="my-0.5">
      {imageGen && (
        <div
          className="mb-1 flex flex-wrap items-center gap-x-1 ccode-chat-meta text-l4"
          title={
            imageGen.compare
              ? "按出图模式发的对比：这几个出图模型各出一版，AI 每个都要调出图工具"
              : "按出图模式发的：Mesa 在这句前面写明了用哪个出图模型，AI 要调出图工具来画"
          }
        >
          <span className="shrink-0">
            {imageGen.edit ? "改图" : "出图"}
            {imageGen.compare ? "对比" : ""}
          </span>
          {imageGen.models.map((m) => (
            <span key={m} className="flex min-w-0 items-center gap-1">
              <span aria-hidden="true">·</span>
              <ImageModelMark model={m} size={12} />
              <span className="min-w-0 truncate font-mono">{m}</span>
            </span>
          ))}
        </div>
      )}
      {userText && <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{userText}</div>}
      {images.map((p) => (
        <ChatImageCard key={p} path={p} cwd={cwd ?? undefined} />
      ))}
      {docs.map((p) => (
        <ChatFileCard key={p} path={p} cwd={cwd ?? undefined} />
      ))}
    </div>
  );
}

/**
 * 原生模式的 Mesa 侧排队气泡（画在滚动流最底、当前轮实时回复之后）：
 * 发出前支持气泡内原地编辑、撤回，队首支持「立即发送」（先停下当前轮再马上发出）或暂停态「发送」；
 * 支持中途 steer 的原生通道（Claude / Codex / OpenCode）额外提供「插进这一轮」（不打断当前轮直接送入下一步）。
 */
export default function AcpQueuedBubbles({
  queue,
  turnOpen,
  canSteer = false,
  cwd,
  actions,
}: {
  queue: AcpQueueState;
  turnOpen: boolean;
  canSteer?: boolean;
  cwd?: string | null;
  actions: AcpQueueActions;
}) {
  if (queue.items.length === 0) return null;
  const anySendingNow = queue.sendingNowId !== null;

  return (
    <div data-acp-queue="1" className="mt-2">
      {queue.items.map((item, idx) => {
        const isFirst = idx === 0;
        const isEditing = queue.editingId === item.id;
        const isSendingNow = queue.sendingNowId === item.id;
        const statusText = isSendingNow
          ? "正在停下这一轮，马上发送"
          : queue.paused
            ? isFirst
              ? "已暂停排队"
              : `已暂停排队 · 第 ${idx + 1} 条`
            : !turnOpen
              ? isFirst
                ? "待发送"
                : `排队中 · 第 ${idx + 1} 条`
              : isFirst
                ? "排队中 · 这一轮结束后发送"
                : `排队中 · 第 ${idx + 1} 条`;
        const statusTitle = isSendingNow
          ? "已请求停止当前回合，停下后立即发出这句"
          : queue.paused
            ? "当前轮已停止或出错，未自动发出；点「发送」继续，或编辑 / 撤回"
            : "暂存在 Mesa 队列里，这一轮结束后自动发送；发出前随时可以立即发送、编辑或撤回";
        const saveLabel = !turnOpen && !queue.paused && isFirst ? "保存并发送" : "保存";

        return (
          <div
            key={item.id}
            data-acp-queued-item={item.id}
            className="group/msg mb-4 flex flex-col items-end ccode-chat-user-row"
          >
            {isEditing ? (
              <InlineQueuedEditor
                item={item}
                saveLabel={saveLabel}
                onSave={(nextPayload) => actions.commitEdit(item.id, nextPayload)}
                onCancel={actions.cancelEdit}
              />
            ) : (
              <>
                <div className="relative max-w-[70%] rounded-2xl bg-chat-bubble ccode-chat-user px-3.5 py-2">
                  <QueuedBubbleBody text={item.text} cwd={cwd} />
                </div>
                <span className="mt-0.5 flex flex-wrap items-center justify-end gap-1.5 text-micro text-l4">
                  <span title={statusTitle}>{statusText}</span>
                  {isFirst && turnOpen && canSteer && !anySendingNow && actions.steer && (
                    <button
                      type="button"
                      onClick={() => actions.steer?.(item.id)}
                      title="不打断当前这一轮，立刻发给 AI 在下一步并入处理"
                      className={ACTION_BTN}
                    >
                      插进这一轮
                    </button>
                  )}
                  {isFirst && !anySendingNow && (
                    <button
                      type="button"
                      onClick={() => actions.sendNow(item.id)}
                      title={
                        turnOpen
                          ? "先停下这一轮，再马上发这句"
                          : "立即发出这句，并恢复后续排队消息的自动发送"
                      }
                      className={ACTION_BTN}
                    >
                      {turnOpen ? "立即发送" : "发送"}
                    </button>
                  )}
                  {!isSendingNow && (
                    <button
                      type="button"
                      onClick={() => actions.startEdit(item.id)}
                      title="在气泡内原地修改这条消息，不改变排队顺序"
                      className={ACTION_BTN}
                    >
                      编辑
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => actions.withdraw(item.id)}
                    title={isSendingNow ? "取消立即发送并从队列移除" : "从队列移除，不发送这条消息"}
                    className={ACTION_BTN}
                  >
                    撤回
                  </button>
                </span>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}
