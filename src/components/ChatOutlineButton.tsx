/**
 * 长对话问答快速跳转目录（Mesa 极简悬浮入口，仅在 ≥ 4 轮提问时出现）：
 * - 平时安静收成右上角一枚轻量「N 轮」小钮，不占对话正文宽度；
 * - 点开列出每轮用户提问并支持筛选，点任一轮直接经 focusMessage 定位（兼容虚拟窗口）。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDownToLine, List, Search } from "lucide-react";
import { CHAT_OUTLINE_MIN_TURNS, filterChatOutline, type ChatOutlineItem } from "../chat-outline";
import { createImeLock } from "../ime-guard";

export default function ChatOutlineButton({
  items,
  activeIndex,
  onJump,
  onJumpBottom,
}: {
  items: readonly ChatOutlineItem[];
  activeIndex: number;
  onJump: (messageIndex: number) => void;
  onJumpBottom: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const imeRef = useRef(createImeLock());

  useEffect(() => () => imeRef.current.dispose(), []);

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (imeRef.current.blocksKey(e)) return;
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const filtered = useMemo(() => filterChatOutline(items, query), [items, query]);

  if (items.length < CHAT_OUTLINE_MIN_TURNS) return null;

  return (
    <div ref={rootRef} className="absolute right-3 top-2.5 z-20">
      <button
        type="button"
        data-testid="chat-outline-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={`对话快速跳转目录（共 ${items.length} 轮提问）`}
        className={`inline-flex h-6 items-center gap-1 rounded-md border border-hairline px-2 text-micro tabular-nums transition-colors ${
          open
            ? "bg-seg-sel text-l1"
            : "bg-chat-canvas/90 text-l3 hover:bg-hover hover:text-l1"
        }`}
      >
        <List size={12} strokeWidth={1.8} aria-hidden="true" />
        <span>{items.length} 轮</span>
      </button>

      {open && (
        <div
          role="menu"
          aria-label="对话问答跳转目录"
          className="ccode-float-surface ccode-menu-surface absolute right-0 top-full mt-1.5 flex max-h-80 w-72 flex-col overflow-hidden rounded-xl border border-field p-1.5 text-xs"
        >
          <div className="mb-1 flex items-center justify-between gap-2 px-1.5 pt-0.5">
            <span className="text-micro font-medium text-l3">
              问答目录（{items.length} 轮）
            </span>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onJumpBottom();
              }}
              title="跳回对话最底部"
              className="inline-flex h-5 items-center gap-1 rounded-sm px-1.5 text-micro text-l4 transition-colors hover:bg-hover hover:text-l1"
            >
              <ArrowDownToLine size={11} strokeWidth={1.8} aria-hidden="true" />
              <span>最底</span>
            </button>
          </div>

          {items.length >= 8 && (
            <div className="relative mb-1.5 px-1">
              <Search
                size={12}
                strokeWidth={1.8}
                aria-hidden="true"
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-l4"
              />
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onCompositionStart={imeRef.current.onCompositionStart}
                onCompositionEnd={imeRef.current.onCompositionEnd}
                placeholder="搜关键词或输入轮号（如 5）…"
                aria-label="筛选问答目录"
                className="h-7 w-full rounded-md border border-field bg-canvas pl-7 pr-2 text-xs text-l1 outline-none placeholder:text-l4 focus:border-l3"
              />
            </div>
          )}

          <div className="ccode-chat-scroll min-h-0 flex-1 overflow-y-auto">
            {filtered.length === 0 ? (
              <p className="px-2 py-3 text-center text-micro text-l4">没有匹配的提问</p>
            ) : (
              <div className="space-y-0.5">
                {filtered.map((item) => {
                  const active = activeIndex === item.messageIndex;
                  return (
                    <button
                      key={`${item.turn}-${item.messageIndex}`}
                      type="button"
                      role="menuitem"
                      title={item.fullText}
                      onClick={() => {
                        setOpen(false);
                        onJump(item.messageIndex);
                      }}
                      className={`flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                        active
                          ? "bg-seg-sel text-l1"
                          : "text-l2 hover:bg-hover hover:text-l1"
                      }`}
                    >
                      <span className="mt-px w-5 shrink-0 font-mono text-micro tabular-nums text-l4">
                        {item.turn}.
                      </span>
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
