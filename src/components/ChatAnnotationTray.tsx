import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, CornerDownLeft, FileText, Image as ImageIcon, MessageSquareText, Pencil, Trash2, X } from "lucide-react";
import {
  annotationLocationLabel,
  annotationSummaryText,
  type ChatAnnotation,
} from "../chat-annotations";
import { createImeLock } from "../ime-guard";

/**
 * 聊天输入框上方的统一待发批注条（类似 AGY 的「N Comments」折叠条）：
 * - 汇总右侧文档（Markdown / 代码 / PDF）和图片区域批注，默认紧凑一行，点开可逐条修改意见、跳回定位或删除；
 * - 发出消息时随正文一起结构化提交给 AI，清空或发出后右侧文档高亮同步消掉。
 */
export default function ChatAnnotationTray({
  annotations,
  onUpdateComment,
  onRemove,
  onClear,
  onLocate,
}: {
  annotations: readonly ChatAnnotation[];
  onUpdateComment: (id: string, comment: string) => void;
  onRemove: (id: string) => void;
  onClear: () => void;
  onLocate?: (ann: ChatAnnotation) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const imeRef = useRef(createImeLock());

  useEffect(() => {
    const ime = imeRef.current;
    return () => ime.dispose();
  }, []);

  useEffect(() => {
    if (editingId) requestAnimationFrame(() => inputRef.current?.focus());
  }, [editingId]);

  useEffect(() => {
    if (editingId && !annotations.some((a) => a.id === editingId)) {
      setEditingId(null);
      setDraft("");
    }
    if (annotations.length === 0 && expanded) setExpanded(false);
  }, [annotations, editingId, expanded]);

  if (annotations.length === 0) return null;

  const latest = annotations[annotations.length - 1];

  function beginEdit(ann: ChatAnnotation) {
    setEditingId(ann.id);
    setDraft(ann.comment);
  }

  function saveEdit(id: string) {
    onUpdateComment(id, draft);
    setEditingId(null);
    setDraft("");
  }

  function cancelEdit() {
    setEditingId(null);
    setDraft("");
  }

  return (
    <div
      className="mb-2 overflow-hidden rounded-lg border border-hairline bg-inset text-xs text-l2"
      aria-label="待发批注"
    >
      <div className="flex items-center gap-1.5 px-2.5 py-1.5">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left transition-colors hover:text-l1 focus-visible:outline-2 focus-visible:outline-cta"
        >
          <MessageSquareText size={13} strokeWidth={1.9} className="shrink-0 text-cta" aria-hidden="true" />
          <span className="shrink-0 font-medium text-l1">
            {annotations.length} 条批注
          </span>
          {!expanded && (
            <span className="min-w-0 flex-1 truncate text-l3" title={annotationSummaryText(latest)}>
              {annotationSummaryText(latest)}
            </span>
          )}
          <span className="ml-auto inline-flex shrink-0 items-center text-l3">
            {expanded ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
          </span>
        </button>
        <button
          type="button"
          onClick={onClear}
          title="清空全部待发批注"
          className="shrink-0 rounded px-1.5 py-0.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1 focus-visible:outline-2 focus-visible:outline-cta"
        >
          清空
        </button>
      </div>
      {expanded && (
        <ul className="max-h-60 divide-y divide-hairline overflow-auto border-t border-hairline bg-canvas/55">
          {annotations.map((ann, idx) => {
            const loc = annotationLocationLabel(ann);
            const editing = editingId === ann.id;
            return (
              <li key={ann.id} className="group flex flex-col gap-1 px-2.5 py-2">
                <div className="flex items-center gap-1.5">
                  <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-cta/15 px-1 font-mono text-micro font-medium tabular-nums text-cta">
                    {idx + 1}
                  </span>
                  {ann.kind === "image" ? (
                    <ImageIcon size={11} className="shrink-0 text-l4" aria-hidden="true" />
                  ) : (
                    <FileText size={11} className="shrink-0 text-l4" aria-hidden="true" />
                  )}
                  <span className="min-w-0 truncate font-medium text-l2" title={ann.filePath ?? loc}>
                    {loc}
                  </span>
                  <span className="ml-auto flex shrink-0 items-center gap-0.5">
                    {ann.filePath && onLocate && (
                      <button
                        type="button"
                        onClick={() => onLocate(ann)}
                        title="在右侧文件栏跳到这处位置"
                        className="rounded px-1.5 py-0.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1 focus-visible:outline-2 focus-visible:outline-cta"
                      >
                        定位
                      </button>
                    )}
                    {!editing && (
                      <button
                        type="button"
                        onClick={() => beginEdit(ann)}
                        aria-label={`编辑第 ${idx + 1} 条批注`}
                        title="修改这条批注"
                        className="flex size-5 items-center justify-center rounded text-l3 transition-colors hover:bg-hover hover:text-l1 focus-visible:outline-2 focus-visible:outline-cta"
                      >
                        <Pencil size={11} strokeWidth={1.9} aria-hidden="true" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onRemove(ann.id)}
                      aria-label={`删除第 ${idx + 1} 条批注`}
                      title="删掉这条批注"
                      className="flex size-5 items-center justify-center rounded text-l3 transition-colors hover:bg-hover hover:text-err-text focus-visible:outline-2 focus-visible:outline-cta"
                    >
                      <Trash2 size={11} strokeWidth={1.9} aria-hidden="true" />
                    </button>
                  </span>
                </div>
                {ann.excerpt && (
                  <div className="line-clamp-2 border-l-2 border-hairline pl-2 text-micro leading-relaxed text-l3">
                    {ann.excerpt}
                  </div>
                )}
                {editing ? (
                  <div className="flex items-center gap-1 pt-0.5">
                    <input
                      ref={inputRef}
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onCompositionStart={imeRef.current.onCompositionStart}
                      onCompositionEnd={imeRef.current.onCompositionEnd}
                      onKeyDown={(e) => {
                        if (imeRef.current.blocksKey(e)) {
                          if (e.key === "Escape") e.stopPropagation();
                          return;
                        }
                        if (e.key === "Enter") {
                          e.preventDefault();
                          saveEdit(ann.id);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          cancelEdit();
                        }
                      }}
                      placeholder="写下批注意见…"
                      className="h-6 min-w-0 flex-1 rounded border border-field bg-canvas px-2 text-xs text-l1 outline-none focus:border-cta-bd"
                    />
                    <button
                      type="button"
                      onClick={() => saveEdit(ann.id)}
                      title="保存修改（Enter）"
                      className="inline-flex h-6 items-center gap-0.5 rounded bg-cta px-2 text-micro text-cta-text hover:brightness-110"
                    >
                      <CornerDownLeft size={10} aria-hidden="true" />
                      保存
                    </button>
                    <button
                      type="button"
                      onClick={cancelEdit}
                      aria-label="取消编辑"
                      className="flex size-6 items-center justify-center rounded text-l3 hover:bg-hover hover:text-l1"
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => beginEdit(ann)}
                    title="点击修改这条批注"
                    className="w-full rounded px-1 py-0.5 text-left text-xs leading-snug text-l1 transition-colors hover:bg-hover"
                  >
                    {ann.comment || <span className="text-l4">（点此补充意见）</span>}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
