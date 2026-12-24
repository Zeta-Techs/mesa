import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  ChevronDown,
  CornerDownRight,
  Image as ImageIcon,
  Paperclip,
  Pencil,
  Trash2,
  X,
} from "lucide-react";
import {
  rebuildAcpPayload,
  splitEditableAcpPayload,
  type AcpQueueItem,
  type AcpQueueState,
  type EditableAttachmentLine,
} from "../acp-queue";
import { splitDocPaths, splitImagePaths } from "../chat-image";
import { splitImageGenDirective } from "../chat-image-gen";
import { parseDeskDecoratedUserText } from "../collab-desk";
import { IS_MAC } from "../hotkeys";
import { cachedImageUrl } from "../image-cache";
import { createImeLock } from "../ime-guard";
import { composerEnterAction, newlineKeyLabel, normalizeSendKey, sendKeyLabel } from "../send-key";
import { useAppStore } from "../store";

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

const ICON_BTN =
  "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1 focus-visible:outline-2 focus-visible:outline-cta";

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
  const sendKey = useAppStore((s) => normalizeSendKey(s.settings?.chatSendKey));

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
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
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
      className="my-0.5 w-full rounded-lg border border-l4 bg-canvas/85 px-2.5 py-2"
    >
      {parts.headLine && (
        <div className="mb-1 text-micro text-l4" title={parts.headLine}>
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
          if (composerEnterAction(e, sendKey, false)) {
            e.preventDefault();
            submitEdit();
          }
        }}
        className="block max-h-[180px] w-full resize-none bg-transparent text-sm leading-5 text-l1 caret-l1 outline-none focus:outline-none focus-visible:outline-none placeholder:text-l3"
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
                className="inline-flex max-w-full items-center gap-1 rounded-md border border-hairline bg-composer px-2 py-0.5 text-micro text-l3"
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
      <div className="mt-1.5 flex items-center justify-between gap-2 text-micro">
        <span className="text-l4">{sendKeyLabel(sendKey)} 保存 · {newlineKeyLabel(sendKey)} 换行 · Esc 取消</span>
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

function QueuedRowPreview({ text }: { text: string }) {
  const deskClean = parseDeskDecoratedUserText(text).body || text;
  const imageGen = splitImageGenDirective(deskClean);
  const said = imageGen ? imageGen.said : deskClean;
  const { text: afterImages, images } = splitImagePaths(said);
  const { text: userText, docs } = splitDocPaths(afterImages);
  const firstImg = images[0] ?? null;
  const thumbUrl = firstImg ? cachedImageUrl(firstImg) : undefined;
  const firstDoc = docs[0] ? (docs[0].split(/[\\/]/).pop() ?? docs[0]) : null;

  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      {firstImg && (
        <span
          title={images.join("\n")}
          className="relative flex size-6 shrink-0 items-center justify-center overflow-hidden rounded border border-hairline bg-canvas text-l3"
        >
          {thumbUrl ? (
            <img src={thumbUrl} alt="" className="size-full object-cover" />
          ) : (
            <ImageIcon size={12} strokeWidth={1.8} aria-hidden="true" />
          )}
          {images.length > 1 && (
            <span className="absolute bottom-0 right-0 rounded-tl bg-black/70 px-0.5 font-mono text-micro leading-tight text-white">
              {images.length}
            </span>
          )}
        </span>
      )}
      {imageGen && (
        <span className="shrink-0 rounded bg-hover px-1.5 py-0.5 text-micro text-l3">
          {imageGen.edit ? "改图" : "出图"}
        </span>
      )}
      {userText ? (
        <span className="line-clamp-2 min-w-0 flex-1 whitespace-pre-wrap break-words text-sm leading-5 text-l1">
          {userText}
        </span>
      ) : (
        <span className="min-w-0 flex-1 truncate text-xs text-l3">
          {firstDoc ?? (firstImg ? (firstImg.split(/[\\/]/).pop() ?? "图片附件") : "")}
        </span>
      )}
      {docs.length > 0 && userText && (
        <span
          title={docs.join("\n")}
          className="inline-flex shrink-0 items-center gap-0.5 rounded border border-hairline bg-canvas/70 px-1.5 py-0.5 text-micro text-l3"
        >
          <Paperclip size={10} strokeWidth={1.9} aria-hidden="true" />
          <span className="max-w-24 truncate">{firstDoc}</span>
          {docs.length > 1 && <span>+{docs.length - 1}</span>}
        </span>
      )}
    </div>
  );
}

/**
 * 停靠在输入框正上方的紧凑待发队列卡（全十家原生模式共用）：
 * 顶栏展示「待发队列 · 计数 · 发送时机」并可折叠；每条以图标操作支持插进这一轮（Claude / Codex / OpenCode）、
 * 立即发送 / 发送、原地编辑与撤回，不把未发送消息混进对话流。
 */
export default function AcpQueuedBubbles({
  queue,
  turnOpen,
  canSteer = false,
  actions,
}: {
  queue: AcpQueueState;
  turnOpen: boolean;
  canSteer?: boolean;
  cwd?: string | null;
  actions: AcpQueueActions;
}) {
  const [collapsed, setCollapsed] = useState(false);

  if (queue.items.length === 0) return null;
  const anySendingNow = queue.sendingNowId !== null;
  // 进入编辑态（例如空输入框按 ↑）自动展开，避免编辑器藏在折叠面板里
  const isCollapsed = collapsed && !queue.editingId;
  const modKey = IS_MAC ? "⌘" : "Ctrl+";

  const headerStatus = anySendingNow
    ? "正在停下这一轮，马上发送"
    : queue.paused
      ? "已暂停排队"
      : !turnOpen
        ? "待发送"
        : "本轮结束后发送";
  const headerTitle = anySendingNow
    ? "已请求停止当前回合，停下后立即发出"
    : queue.paused
      ? "当前轮已停止或出错，未自动发出；点发送按钮继续，或编辑 / 撤回"
      : "暂存在 Mesa 待发队列，本轮结束后按顺序自动发出";

  return (
    <div
      data-acp-queue="1"
      className="mb-2 overflow-hidden rounded-xl border border-composer-edge bg-composer/95"
    >
      <button
        type="button"
        aria-expanded={!isCollapsed}
        onClick={() => setCollapsed((v) => !v)}
        title={headerTitle}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-hover/40"
      >
        <span className="shrink-0 font-medium text-l2">待发队列</span>
        <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-hover px-1 font-mono text-micro tabular-nums text-l2">
          {queue.items.length}
        </span>
        <span className="min-w-0 truncate text-l4">{headerStatus}</span>
        <ChevronDown
          size={13}
          strokeWidth={1.8}
          aria-hidden="true"
          className={`ml-auto shrink-0 text-l4 transition-transform ${isCollapsed ? "-rotate-90" : ""}`}
        />
      </button>

      {!isCollapsed && (
        <div className="max-h-48 space-y-0.5 overflow-y-auto border-t border-hairline/70 px-1.5 py-1">
          {queue.items.map((item, idx) => {
            const isFirst = idx === 0;
            const isEditing = queue.editingId === item.id;
            const isSendingNow = queue.sendingNowId === item.id;
            const saveLabel = !turnOpen && !queue.paused && isFirst ? "保存并发送" : "保存";

            return (
              <div key={item.id} data-acp-queued-item={item.id}>
                {isEditing ? (
                  <InlineQueuedEditor
                    item={item}
                    saveLabel={saveLabel}
                    onSave={(nextPayload) => actions.commitEdit(item.id, nextPayload)}
                    onCancel={actions.cancelEdit}
                  />
                ) : (
                  <div className="group/qrow flex items-center gap-2 rounded-lg px-2 py-1 transition-colors hover:bg-hover/50">
                    <QueuedRowPreview text={item.text} />
                    <div className="flex shrink-0 items-center gap-0.5">
                      {isSendingNow ? (
                        <span className="mr-1 text-micro text-cta-pill-text">发送中…</span>
                      ) : (
                        <>
                          {turnOpen && canSteer && !anySendingNow && actions.steer && (
                            <button
                              type="button"
                              onClick={() => actions.steer?.(item.id)}
                              aria-label="插进这一轮"
                              title="插进这一轮：不打断当前轮，下一步直接交给它处理"
                              className={ICON_BTN}
                            >
                              <CornerDownRight size={13} strokeWidth={1.9} aria-hidden="true" />
                            </button>
                          )}
                          {!anySendingNow && (
                            <button
                              type="button"
                              onClick={() => actions.sendNow(item.id)}
                              aria-label={turnOpen ? "立即发送" : "发送"}
                              title={
                                turnOpen
                                  ? isFirst
                                    ? `立即发送：先停下这一轮，马上发这条（${modKey}↩）`
                                    : "立即发送：先停下这一轮，马上发这条"
                                  : "立即发出这条，并恢复后续排队自动发送"
                              }
                              className={ICON_BTN}
                            >
                              <ArrowRight size={13} strokeWidth={1.9} aria-hidden="true" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => actions.startEdit(item.id)}
                            aria-label="编辑"
                            title="编辑这条消息（空框按 ↑ 快捷编辑最新一条）"
                            className={ICON_BTN}
                          >
                            <Pencil size={12.5} strokeWidth={1.8} aria-hidden="true" />
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => actions.withdraw(item.id)}
                        aria-label="撤回"
                        title={isSendingNow ? "取消立即发送并从队列移除" : "撤回，不发送这条消息"}
                        className={ICON_BTN}
                      >
                        <Trash2 size={12.5} strokeWidth={1.8} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
