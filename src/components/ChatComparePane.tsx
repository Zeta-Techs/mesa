/**
 * 右侧临时「对照」面板（2026-12-10，方案 A）：
 * - 经 compareSlot portal 嵌入统一右侧工作栏（按需打开、不持久占栏），与左侧主对话并排独立滚动；
 * - 支持把 1 轮或多轮问答临时放进右侧完整呈现（复用 ChatMarkdown，代码块/表格/公式均可自由划词复制）；
 * - 与问答书签天然打通：一键载入全部已标记轮次，单轮支持复制、填入主输入框、定位原处与移出对照。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowDownLeft,
  Bookmark,
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  Copy,
  LocateFixed,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import {
  addCompareKeys,
  formatCompareTurnForCopy,
  formatCompareTurnsForCopy,
  formatOutlineTimestamp,
  removeCompareKey,
  resolveCompareTurns,
  type ChatOutlineItem,
  type OutlineTurnContent,
} from "../chat-outline";
import type { ChatMessageDto } from "../types";
import ChatMarkdown from "./ChatMarkdown";

/** 聊天层右侧临时「对照」页签状态与 portal 封装（与 useChatAside 同构，不膨胀 ChatSurface） */
export function useChatCompare({
  scopeKey,
  messages,
  outlineItems,
  markedKeys,
  cwd,
  slot,
  onRequestOpen,
  onCountChange,
  onToggleMark,
  onJumpToTurn,
  onInsertToMain,
}: {
  scopeKey: string | null;
  messages: readonly ChatMessageDto[];
  outlineItems: readonly ChatOutlineItem[];
  markedKeys: ReadonlySet<string>;
  cwd?: string | null;
  slot?: HTMLElement | null;
  onRequestOpen?: () => void;
  onCountChange?: (count: number) => void;
  onToggleMark?: (markKey: string) => void;
  onJumpToTurn?: (messageIndex: number) => void;
  onInsertToMain?: (text: string) => void;
}) {
  const [keys, setKeys] = useState<string[]>([]);
  const [focusTurn, setFocusTurn] = useState<{ key: string; seq: number } | null>(null);
  const prevScopeRef = useRef<string | null>(scopeKey);

  useEffect(() => {
    const prev = prevScopeRef.current;
    prevScopeRef.current = scopeKey;
    if (
      prev &&
      scopeKey &&
      prev !== scopeKey &&
      !(prev.startsWith("tab:") && scopeKey.startsWith("session:"))
    ) {
      setKeys([]);
      setFocusTurn(null);
    }
  }, [scopeKey]);

  const turns = useMemo(
    () => resolveCompareTurns(messages, outlineItems, keys),
    [messages, outlineItems, keys],
  );
  const comparedKeys = useMemo(() => new Set(turns.map((t) => t.markKey)), [turns]);

  useEffect(() => {
    onCountChange?.(turns.length);
  }, [turns.length, onCountChange]);

  const openTurn = useCallback(
    (markKey: string) => {
      if (!markKey) return;
      setKeys((prev) => addCompareKeys(prev, [markKey]));
      setFocusTurn((prev) => ({ key: markKey, seq: (prev?.seq ?? 0) + 1 }));
      onRequestOpen?.();
    },
    [onRequestOpen],
  );

  const openMarked = useCallback(() => {
    const marked = outlineItems.filter((it) => markedKeys.has(it.markKey)).map((it) => it.markKey);
    if (marked.length === 0) return;
    setKeys((prev) => addCompareKeys(prev, marked));
    setFocusTurn((prev) => ({ key: marked[0]!, seq: (prev?.seq ?? 0) + 1 }));
    onRequestOpen?.();
  }, [outlineItems, markedKeys, onRequestOpen]);

  const toggleKey = useCallback((markKey: string) => {
    setKeys((prev) => (prev.includes(markKey) ? removeCompareKey(prev, markKey) : addCompareKeys(prev, [markKey])));
  }, []);

  const removeKey = useCallback((markKey: string) => {
    setKeys((prev) => removeCompareKey(prev, markKey));
  }, []);

  const clearAll = useCallback(() => {
    setKeys([]);
    setFocusTurn(null);
  }, []);

  const pane = (
    <ChatComparePane
      slot={slot}
      turns={turns}
      allItems={outlineItems}
      markedKeys={markedKeys}
      cwd={cwd}
      focusTurn={focusTurn}
      onToggleCompareKey={toggleKey}
      onAddAllMarked={openMarked}
      onRemoveKey={removeKey}
      onClearAll={clearAll}
      onToggleMark={onToggleMark}
      onJumpToTurn={onJumpToTurn}
      onInsertToMain={onInsertToMain}
    />
  );

  return {
    comparedKeys,
    openTurn: onRequestOpen ? openTurn : undefined,
    openMarked: onRequestOpen ? openMarked : undefined,
    pane,
  };
}

export interface ChatComparePaneProps {
  /** 统一右栏按标签分配的 portal 挂载点；未传或为 null 时不渲染 */
  slot?: HTMLElement | null;
  turns: readonly OutlineTurnContent[];
  allItems: readonly ChatOutlineItem[];
  markedKeys: ReadonlySet<string>;
  cwd?: string | null;
  /** 最近点中/加入的轮次，用于自动滚到并展开该卡 */
  focusTurn?: { key: string; seq: number } | null;
  onToggleCompareKey: (markKey: string) => void;
  onAddAllMarked: () => void;
  onRemoveKey: (markKey: string) => void;
  onClearAll: () => void;
  onToggleMark?: (markKey: string) => void;
  onJumpToTurn?: (messageIndex: number) => void;
  onInsertToMain?: (text: string) => void;
}

export default function ChatComparePane({
  slot = null,
  turns,
  allItems,
  markedKeys,
  cwd,
  focusTurn = null,
  onToggleCompareKey,
  onAddAllMarked,
  onRemoveKey,
  onClearAll,
  onToggleMark,
  onJumpToTurn,
  onInsertToMain,
}: ChatComparePaneProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  const pickerBtnRef = useRef<HTMLButtonElement>(null);
  const cardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const copyTimerRef = useRef<number | null>(null);

  const comparedSet = useMemo(() => new Set(turns.map((t) => t.markKey)), [turns]);
  const availableMarkedCount = useMemo(
    () => allItems.filter((it) => markedKeys.has(it.markKey)).length,
    [allItems, markedKeys],
  );
  const unloadedMarkedCount = useMemo(
    () => allItems.filter((it) => markedKeys.has(it.markKey) && !comparedSet.has(it.markKey)).length,
    [allItems, markedKeys, comparedSet],
  );

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!pickerOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (pickerRef.current?.contains(target) || pickerBtnRef.current?.contains(target)) return;
      setPickerOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setPickerOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [pickerOpen]);

  useEffect(() => {
    if (!focusTurn) return;
    setCollapsed((prev) => (prev[focusTurn.key] ? { ...prev, [focusTurn.key]: false } : prev));
    const raf = window.requestAnimationFrame(() => {
      const node = cardRefs.current.get(focusTurn.key);
      node?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [focusTurn]);

  function copyText(id: string, text: string) {
    if (!text) return;
    void navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopiedId(id);
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedId((cur) => (cur === id ? null : cur));
        }, 1400);
      })
      .catch(() => {});
  }

  function scrollToCard(markKey: string) {
    setCollapsed((prev) => (prev[markKey] ? { ...prev, [markKey]: false } : prev));
    const node = cardRefs.current.get(markKey);
    node?.scrollIntoView?.({ block: "start", behavior: "smooth" });
  }

  const content = (
    <div
      data-testid="chat-compare-pane"
      className="flex min-h-0 flex-1 flex-col bg-chat-canvas text-l1"
    >
      {/* 顶栏：计数、按需挑选轮次、导入已标记与整组复制/清空 */}
      <div className="relative flex h-9 shrink-0 items-center justify-between gap-2 border-b border-hairline bg-strip/40 px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0 text-xs font-medium tabular-nums text-l2">
            {turns.length > 0 ? `已放 ${turns.length} 轮` : "临时对照"}
          </span>
          {allItems.length > 0 && (
            <button
              ref={pickerBtnRef}
              type="button"
              data-testid="chat-compare-pick-btn"
              aria-expanded={pickerOpen}
              onClick={() => setPickerOpen((v) => !v)}
              className={`inline-flex h-6 shrink-0 items-center gap-1 rounded-md border px-2 text-micro transition-colors ${
                pickerOpen
                  ? "border-field bg-seg-sel text-l1"
                  : "border-hairline bg-canvas/70 text-l2 hover:border-field hover:bg-hover hover:text-l1"
              }`}
            >
              <Plus size={11} strokeWidth={2} aria-hidden="true" />
              <span>选轮次</span>
            </button>
          )}
          {unloadedMarkedCount > 0 && (
            <button
              type="button"
              data-testid="chat-compare-load-marked"
              onClick={onAddAllMarked}
              title="把本对话里所有带书签的轮次一次放进右侧对照"
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-cta/12 px-2 text-micro font-medium text-cta transition-colors hover:bg-cta/20"
            >
              <Bookmark size={11} strokeWidth={2} fill="currentColor" aria-hidden="true" />
              <span>载入已标记 {unloadedMarkedCount}</span>
            </button>
          )}
        </div>

        {turns.length > 0 && (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              data-testid="chat-compare-copy-all"
              onClick={() => copyText("__all__", formatCompareTurnsForCopy(turns))}
              title="复制右侧全部对照问答（Markdown）"
              className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
            >
              {copiedId === "__all__" ? (
                <>
                  <Check size={12} strokeWidth={2} className="text-ok-text" aria-hidden="true" />
                  <span className="text-ok-text">已复制</span>
                </>
              ) : (
                <>
                  <Copy size={12} strokeWidth={1.8} aria-hidden="true" />
                  <span>复制全部</span>
                </>
              )}
            </button>
            <button
              type="button"
              data-testid="chat-compare-clear"
              onClick={onClearAll}
              title="清空对照列表（不影响原对话和书签）"
              aria-label="清空对照列表"
              className="inline-flex size-6 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1"
            >
              <Trash2 size={12} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </div>
        )}

        {pickerOpen && (
          <div
            ref={pickerRef}
            data-testid="chat-compare-picker"
            className="ccode-float-surface ccode-menu-surface absolute left-3 top-full z-30 mt-1 flex max-h-72 w-[min(20rem,calc(100%-1.5rem))] flex-col overflow-hidden rounded-xl border border-field"
          >
            <div className="flex items-center justify-between gap-2 border-b border-hairline/70 px-3 py-2 text-micro text-l3">
              <span>勾选要并排对照的轮次（共 {allItems.length} 轮）</span>
              <button
                type="button"
                onClick={() => setPickerOpen(false)}
                aria-label="关闭轮次选择"
                className="flex size-5 items-center justify-center rounded text-l4 hover:bg-hover hover:text-l1"
              >
                <X size={11} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>
            <div className="overflow-y-auto p-1.5">
              {allItems.map((it) => {
                const picked = comparedSet.has(it.markKey);
                const marked = markedKeys.has(it.markKey);
                return (
                  <button
                    key={it.markKey}
                    type="button"
                    data-compare-pick-turn={it.turn}
                    onClick={() => onToggleCompareKey(it.markKey)}
                    className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors ${
                      picked ? "bg-cta/10 text-l1" : "text-l2 hover:bg-hover hover:text-l1"
                    }`}
                  >
                    <span
                      className={`flex size-4 shrink-0 items-center justify-center rounded border ${
                        picked ? "border-cta bg-cta text-cta-text" : "border-field bg-canvas"
                      }`}
                    >
                      {picked && <Check size={10} strokeWidth={2.5} aria-hidden="true" />}
                    </span>
                    <span className="w-8 shrink-0 tabular-nums text-micro text-l4">#{it.turn}</span>
                    <span className="min-w-0 flex-1 truncate">{it.promptPreview}</span>
                    {marked && (
                      <Bookmark
                        size={11}
                        strokeWidth={2}
                        fill="currentColor"
                        className="shrink-0 text-cta"
                        aria-hidden="true"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* 多轮快捷切换条（>=2 轮时出现，点哪轮滚到哪张卡） */}
      {turns.length >= 2 && (
        <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-hairline/70 bg-strip/20 px-3 py-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {turns.map((turn) => (
            <div
              key={turn.markKey}
              className="group/chip flex shrink-0 items-center rounded-md border border-hairline bg-canvas/70 text-micro text-l2 transition-colors hover:border-field hover:text-l1"
            >
              <button
                type="button"
                onClick={() => scrollToCard(turn.markKey)}
                className="px-2 py-0.5 tabular-nums"
              >
                第 {turn.turn} 轮
              </button>
              <button
                type="button"
                onClick={() => onRemoveKey(turn.markKey)}
                aria-label={`移出第 ${turn.turn} 轮`}
                title="移出对照"
                className="flex size-4 items-center justify-center pr-1 text-l4 opacity-65 hover:text-l1 hover:opacity-100"
              >
                <X size={10} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* 主内容区：自由划词、完整 Markdown 渲染 */}
      {turns.length === 0 ? (
        <div className="m-auto flex max-w-[19rem] flex-col items-center gap-3 px-5 py-8 text-center">
          <Columns2 size={22} strokeWidth={1.6} className="text-l4" aria-hidden="true" />
          <p className="text-xs leading-relaxed text-l3">
            点消息底栏或左侧圆点预览卡里的分栏图标，把一轮或几轮问答临时放进这里，和左侧主对话并排对照、自由复制粘贴。
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {availableMarkedCount > 0 && (
              <button
                type="button"
                data-testid="chat-compare-empty-load-marked"
                onClick={onAddAllMarked}
                className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-cta px-3 text-xs font-medium text-cta-text transition-opacity hover:opacity-90"
              >
                <Bookmark size={12} strokeWidth={2} fill="currentColor" aria-hidden="true" />
                <span>载入已标记的 {availableMarkedCount} 轮</span>
              </button>
            )}
            {allItems.length > 0 && (
              <button
                type="button"
                onClick={() => setPickerOpen(true)}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-field bg-canvas px-3 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
              >
                <Plus size={12} strokeWidth={2} aria-hidden="true" />
                <span>挑选轮次</span>
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3">
          {turns.map((turn) => {
            const isCollapsed = Boolean(collapsed[turn.markKey]);
            const isMarked = markedKeys.has(turn.markKey);
            const tsText = formatOutlineTimestamp(turn.timestamp);
            const copyKey = `turn:${turn.markKey}`;
            const turnCopyText = formatCompareTurnForCopy(turn);
            return (
              <section
                key={turn.markKey}
                ref={(el) => {
                  if (el) cardRefs.current.set(turn.markKey, el);
                  else cardRefs.current.delete(turn.markKey);
                }}
                data-compare-turn={turn.turn}
                className="overflow-hidden rounded-xl border border-hairline bg-canvas/75"
              >
                <header className="flex items-center justify-between gap-2 border-b border-hairline/70 bg-strip/45 px-2.5 py-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      setCollapsed((prev) => ({ ...prev, [turn.markKey]: !prev[turn.markKey] }))
                    }
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                    title={isCollapsed ? "展开这轮内容" : "收起这轮内容"}
                  >
                    {isCollapsed ? (
                      <ChevronRight size={13} strokeWidth={1.9} className="shrink-0 text-l4" aria-hidden="true" />
                    ) : (
                      <ChevronDown size={13} strokeWidth={1.9} className="shrink-0 text-l4" aria-hidden="true" />
                    )}
                    <span className="shrink-0 text-xs font-medium tabular-nums text-l1">
                      第 {turn.turn} 轮
                    </span>
                    {tsText && (
                      <span className="min-w-0 truncate text-micro tabular-nums text-l4">{tsText}</span>
                    )}
                  </button>

                  <div className="flex shrink-0 items-center gap-0.5">
                    {onToggleMark && (
                      <button
                        type="button"
                        aria-pressed={isMarked}
                        aria-label={isMarked ? "取消标记这轮问答" : "标记这轮问答"}
                        title={isMarked ? "取消标记" : "加入书签标记"}
                        onClick={() => onToggleMark(turn.markKey)}
                        className={`inline-flex size-6 items-center justify-center rounded-md transition-colors ${
                          isMarked
                            ? "text-cta hover:bg-cta/12"
                            : "text-l4 hover:bg-hover hover:text-l1"
                        }`}
                      >
                        <Bookmark
                          size={12}
                          strokeWidth={1.9}
                          fill={isMarked ? "currentColor" : "none"}
                          aria-hidden="true"
                        />
                      </button>
                    )}
                    <button
                      type="button"
                      data-compare-copy={turn.turn}
                      aria-label={`复制第 ${turn.turn} 轮`}
                      title="复制这轮完整问答（Markdown）；也可直接划词复制任意片段"
                      onClick={() => copyText(copyKey, turnCopyText)}
                      className="inline-flex size-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
                    >
                      {copiedId === copyKey ? (
                        <Check size={12} strokeWidth={2} className="text-ok-text" aria-hidden="true" />
                      ) : (
                        <Copy size={12} strokeWidth={1.8} aria-hidden="true" />
                      )}
                    </button>
                    {onInsertToMain && (
                      <button
                        type="button"
                        data-compare-insert={turn.turn}
                        aria-label={`把第 ${turn.turn} 轮填入主输入框`}
                        title="填入左侧主输入框（不自动发送）"
                        onClick={() => onInsertToMain(turnCopyText)}
                        className="inline-flex size-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
                      >
                        <ArrowDownLeft size={13} strokeWidth={1.9} aria-hidden="true" />
                      </button>
                    )}
                    {onJumpToTurn && (
                      <button
                        type="button"
                        data-compare-jump={turn.turn}
                        aria-label={`定位到原对话第 ${turn.turn} 轮`}
                        title="在左侧主对话定位到这一轮"
                        onClick={() => onJumpToTurn(turn.messageIndex)}
                        className="inline-flex size-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
                      >
                        <LocateFixed size={12} strokeWidth={1.8} aria-hidden="true" />
                      </button>
                    )}
                    <button
                      type="button"
                      data-compare-remove={turn.turn}
                      aria-label={`将第 ${turn.turn} 轮移出对照`}
                      title="移出对照（不影响原对话和书签）"
                      onClick={() => onRemoveKey(turn.markKey)}
                      className="inline-flex size-6 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1"
                    >
                      <X size={12} strokeWidth={2} aria-hidden="true" />
                    </button>
                  </div>
                </header>

                {!isCollapsed && (
                  <div className="space-y-2.5 px-3 py-2.5">
                    <div className="rounded-lg bg-chat-bubble/80 px-2.5 py-2">
                      <div className="mb-0.5 text-micro font-medium text-l4">问</div>
                      <p className="select-text whitespace-pre-wrap break-words text-xs leading-relaxed text-l1">
                        {turn.promptText}
                      </p>
                    </div>
                    {turn.replyMarkdown ? (
                      <div className="md-body md-chat select-text text-[13px] leading-relaxed text-l1">
                        <ChatMarkdown text={turn.replyMarkdown} cwd={cwd} suppressMentionedMedia />
                      </div>
                    ) : (
                      <p className="text-xs text-l4">这一轮暂无文字回复</p>
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );

  if (!slot) return null;
  return createPortal(content, slot);
}
