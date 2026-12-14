import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { CheckCheck, X } from "lucide-react";
import {
  inboxBulkReadLabel,
  inboxUrgencyOf,
  type InboxGroup,
} from "../inbox";
import {
  moveSelection,
  queueKeyAction,
  resolveSelection,
  type QueueProjectGroup,
  type QueueRow,
} from "../workbench-queue";
import { signoffInboxCount } from "../research-signoff";
import type { InboxItem } from "../store";

/**
 * 收件箱悬浮列表（P1w §25.4 升级）：顶栏「待处理」胶囊（macOS / Windows）与页内条（Linux）共用。
 * - 接入原工作台拍板队列：按项目分组展示、支持行内「允许一次 / 拒绝」（5 秒可撤销）、
 *   浮层打开时支持键盘 J/K 或 ↑/↓ 移动、回车处理、A 允许、R 拒绝、E 收起、Esc 关闭。
 * - 当未传 queueGroups 时兼容原有按类别分组视图。
 */
export default function InboxPopover({
  groups,
  totalCount,
  bulkItems,
  queueRows,
  queueGroups,
  align = "right",
  onRunAction,
  onDismiss,
  onDismissBulk,
  onOpenQueueRow,
  onAnswerApproval,
  onDismissQueueRow,
  onClose,
  devPreviewActive = false,
  onExitDevPreview,
}: {
  groups: readonly InboxGroup<InboxItem>[];
  totalCount: number;
  bulkItems: readonly InboxItem[];
  /** P1w 拍板队列平铺行（用于键盘选行） */
  queueRows?: readonly QueueRow<InboxItem>[];
  /** P1w 按项目分组后的队列 */
  queueGroups?: readonly QueueProjectGroup<InboxItem>[];
  /** 顶栏靠右对齐，Linux 页内条靠左对齐 */
  align?: "right" | "left";
  onRunAction: (item: InboxItem) => void;
  onDismiss: (item: InboxItem) => void;
  onDismissBulk: (items: readonly InboxItem[]) => void;
  onOpenQueueRow?: (row: QueueRow<InboxItem>) => void;
  onAnswerApproval?: (row: QueueRow<InboxItem>, decision: "allow" | "deny") => void;
  onDismissQueueRow?: (row: QueueRow<InboxItem>) => void;
  onClose?: () => void;
  devPreviewActive?: boolean;
  onExitDevPreview?: () => void;
}) {
  const useQueueMode = Boolean(queueRows && queueGroups);
  const flatRows = queueRows ?? [];
  const [selectedKey, setSelectedKey] = useState<string | null>(
    flatRows[0]?.key ?? null,
  );
  const lastIdxRef = useRef(0);
  const containerRef = useRef<HTMLDivElement>(null);

  const selectedIndex = useQueueMode
    ? resolveSelection(flatRows, selectedKey, lastIdxRef.current)
    : -1;
  const selectedRow =
    selectedIndex >= 0 && selectedIndex < flatRows.length
      ? flatRows[selectedIndex]
      : null;

  useEffect(() => {
    if (selectedIndex >= 0) {
      lastIdxRef.current = selectedIndex;
      const key = flatRows[selectedIndex]?.key ?? null;
      if (key && key !== selectedKey) setSelectedKey(key);
    }
  }, [selectedIndex, flatRows, selectedKey]);

  // 打开浮层时自动聚焦容器以便直接按 J/K/Enter/A/R/E
  useEffect(() => {
    if (useQueueMode) {
      containerRef.current?.focus({ preventScroll: true });
    }
  }, [useQueueMode]);

  const effectiveTotal = useQueueMode ? flatRows.length : totalCount;
  const pendingSignoffCount = useQueueMode ? signoffInboxCount(flatRows) : signoffInboxCount(groups.flatMap((g) => g.items));
  const bulkLabel = inboxBulkReadLabel(bulkItems.length, effectiveTotal);

  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape" && onClose) {
      e.preventDefault();
      onClose();
      return;
    }

    if (useQueueMode) {
      const act = queueKeyAction(e, selectedRow);
      if (!act) return;
      e.preventDefault();
      if (act === "next") {
        const nextIdx = moveSelection(flatRows.length, selectedIndex, 1);
        if (nextIdx >= 0) setSelectedKey(flatRows[nextIdx].key);
        return;
      }
      if (act === "prev") {
        const prevIdx = moveSelection(flatRows.length, selectedIndex, -1);
        if (prevIdx >= 0) setSelectedKey(flatRows[prevIdx].key);
        return;
      }
      if (!selectedRow) return;
      if (act === "open") {
        if (onOpenQueueRow) onOpenQueueRow(selectedRow);
        else if (selectedRow.kind === "inbox") onRunAction(selectedRow.item);
      } else if (act === "allow") {
        onAnswerApproval?.(selectedRow, "allow");
      } else if (act === "deny") {
        onAnswerApproval?.(selectedRow, "deny");
      } else if (act === "dismiss") {
        if (onDismissQueueRow) onDismissQueueRow(selectedRow);
        else if (selectedRow.kind === "inbox") onDismiss(selectedRow.item);
      }
      return;
    }

    if (
      e.key !== "ArrowDown" &&
      e.key !== "ArrowUp" &&
      e.key !== "Home" &&
      e.key !== "End"
    ) {
      return;
    }
    e.preventDefault();
    const rows = Array.from(
      e.currentTarget.querySelectorAll<HTMLElement>("[data-inbox-row]"),
    );
    if (!rows.length) return;
    const idx = rows.indexOf(document.activeElement as HTMLElement);
    const next =
      e.key === "Home"
        ? rows[0]
        : e.key === "End"
          ? rows[rows.length - 1]
          : e.key === "ArrowDown"
            ? rows[(idx + 1 + rows.length) % rows.length]
            : rows[(idx - 1 + rows.length) % rows.length];
    next.focus();
  }

  const hasAnyInlineApproval = flatRows.some(
    (r) => r.kind === "inbox" && Boolean(r.approval),
  );

  return (
    <div
      ref={containerRef}
      tabIndex={useQueueMode ? -1 : undefined}
      role="region"
      aria-label="待处理列表"
      onKeyDown={onKeyDown}
      className={`ccode-float-surface ccode-composer-popover absolute ${align === "right" ? "right-0" : "left-0"} top-full z-40 mt-1.5 flex max-h-[min(28rem,72vh)] w-[392px] max-w-[90vw] flex-col overflow-hidden focus:outline-none`}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline/75 px-3 py-2">
        <span className="flex items-center gap-1.5 text-xs font-semibold text-l1">
          <span>待处理</span>
          <span className="rounded-full bg-l1/[0.06] px-1.5 py-px font-mono text-micro font-medium tabular-nums text-l3">
            {effectiveTotal}
          </span>
          {pendingSignoffCount > 0 && (
            <span className="rounded-full bg-amber-500/15 px-1.5 py-px text-micro font-medium text-amber-600 dark:text-amber-400">
              待你签 {pendingSignoffCount}
            </span>
          )}
          {devPreviewActive && (
            <span className="rounded-full bg-cta-pill px-1.5 py-px text-micro font-normal text-cta-pill-text">
              开发预览
            </span>
          )}
        </span>
        <div className="flex items-center gap-1">
          {devPreviewActive && onExitDevPreview && (
            <button
              type="button"
              onClick={onExitDevPreview}
              className="rounded-md px-2 py-0.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
            >
              退出预览
            </button>
          )}
          {bulkItems.length > 0 && (
            <button
              type="button"
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
              title="一键收起信息类通报（文献 / 可合并 / 待核验 / 手机 / 技能 / 项目助手）；冲突、待确认这类要你拍板的不受影响，被收起的条目状态一变还会回来"
              aria-label={`${bulkLabel}（仅信息类）`}
              onClick={() => onDismissBulk(bulkItems)}
            >
              <CheckCheck size={12} strokeWidth={1.8} aria-hidden="true" />
              <span>{bulkLabel}</span>
            </button>
          )}
        </div>
      </div>

      <div className="ccode-rail-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {useQueueMode && queueGroups ? (
          flatRows.length === 0 ? (
            <p className="px-3 py-6 text-center text-xs text-l4">现在没有待处理事项</p>
          ) : (
            <ul className="p-1.5" aria-label="按项目分组的待处理事项">
              {queueGroups.map((pg, grpIdx) => {
                const isBlockingGroup = pg.tier === "blocking";
                return (
                  <li
                    key={pg.project}
                    className={
                      grpIdx > 0 ? "mt-1.5 border-t border-hairline/70 pt-1.5" : ""
                    }
                  >
                    <div className="flex items-center justify-between px-2.5 pb-1 pt-0.5 text-micro">
                      <span
                        className={
                          isBlockingGroup
                            ? "font-medium text-l2"
                            : "text-l3"
                        }
                      >
                        {pg.project}
                      </span>
                      {pg.rows.length > 1 && (
                        <span className="font-mono tabular-nums text-l4">{pg.rows.length}</span>
                      )}
                    </div>
                    <div className="space-y-0.5">
                      {pg.rows.map((row) => {
                        const isSelected = selectedRow?.key === row.key;
                        const isBlocking = row.tier === "blocking";
                        const approval = row.kind === "inbox" ? row.approval : null;
                        return (
                          <div
                            key={row.key}
                            data-queue-row={row.key}
                            data-selected={isSelected ? "true" : undefined}
                            onMouseEnter={() => setSelectedKey(row.key)}
                            className={`group/row flex items-start gap-2.5 rounded-md px-2.5 py-2 transition-colors ${
                              isSelected ? "ccode-popover-row-active" : "hover:bg-hover/80"
                            }`}
                          >
                            <span
                              aria-hidden="true"
                              className={`mt-[5px] size-1.5 shrink-0 rounded-full ${row.dot}`}
                            />
                            <button
                              type="button"
                              data-inbox-row
                              title={approval?.detail ? `${row.text}\n${approval.detail}` : row.text}
                              onClick={() => {
                                if (onOpenQueueRow) onOpenQueueRow(row);
                                else if (row.kind === "inbox") onRunAction(row.item);
                              }}
                              className="min-w-0 flex-1 text-left focus:outline-none"
                            >
                              <span
                                className={`block text-xs leading-snug line-clamp-2 break-words ${
                                  isBlocking
                                    ? "font-medium text-l1"
                                    : row.tier === "decide"
                                      ? "text-l1"
                                      : "text-l2"
                                }`}
                              >
                                {approval ? approval.title : row.text}
                              </span>
                              {approval?.detail && (
                                <span className="mt-0.5 block truncate font-mono text-micro text-l4">
                                  {approval.detail}
                                </span>
                              )}
                            </button>
                            <div className="flex shrink-0 items-center gap-1">
                              {approval && onAnswerApproval ? (
                                <>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onAnswerApproval(row, "allow");
                                    }}
                                    className="ccode-inbox-action-blocking inline-flex h-6 shrink-0 items-center justify-center rounded-md px-2 text-micro font-medium transition-colors"
                                  >
                                    允许一次
                                  </button>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onAnswerApproval(row, "deny");
                                    }}
                                    className="inline-flex h-6 shrink-0 items-center justify-center rounded-md border border-hairline bg-l1/[0.03] px-2 text-micro text-l2 transition-colors hover:border-field hover:bg-hover hover:text-l1"
                                  >
                                    拒绝
                                  </button>
                                </>
                              ) : (
                                <>
                                  {row.kind === "inbox" && (
                                    <button
                                      type="button"
                                      title="收起（5 秒内可撤销，状态变化后会再出现）"
                                      aria-label={`忽略：${row.text}`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        if (row.dismissible && onDismissQueueRow) {
                                          onDismissQueueRow(row);
                                        } else {
                                          onDismiss(row.item);
                                        }
                                      }}
                                      className="hidden size-6 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1 focus:flex group-hover/row:flex group-focus-within/row:flex"
                                    >
                                      <X size={12} strokeWidth={1.8} aria-hidden="true" />
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      if (onOpenQueueRow) onOpenQueueRow(row);
                                      else if (row.kind === "inbox") onRunAction(row.item);
                                    }}
                                    className={`inline-flex h-6 shrink-0 items-center justify-center rounded-md px-2 text-micro transition-colors ${
                                      isBlocking
                                        ? "ccode-inbox-action-blocking font-medium"
                                        : "border border-hairline bg-l1/[0.03] text-l2 hover:border-field hover:bg-hover hover:text-l1"
                                    }`}
                                  >
                                    {row.kind === "review" ? "去验收" : row.item.actionLabel}
                                  </button>
                                </>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </li>
                );
              })}
            </ul>
          )
        ) : (
          <ul className="p-1.5">
            {groups.map((group, groupIndex) => {
              const groupUrgency = inboxUrgencyOf(group.items[0]?.key ?? "");
              const isBlockingGroup = groupUrgency === "blocking";
              return (
                <li
                  key={group.category}
                  className={
                    groupIndex > 0 ? "mt-1.5 border-t border-hairline/70 pt-1.5" : ""
                  }
                >
                  <div className="flex items-center justify-between px-2.5 pb-1 pt-0.5 text-micro">
                    <span
                      className={
                        isBlockingGroup ? "font-medium text-l2" : "text-l3"
                      }
                    >
                      {group.label}
                    </span>
                    {group.items.length > 1 && (
                      <span className="font-mono tabular-nums text-l4">
                        {group.items.length}
                      </span>
                    )}
                  </div>
                  <div className="space-y-0.5">
                    {group.items.map((item) => {
                      const urgency = inboxUrgencyOf(item.key);
                      const isBlocking = urgency === "blocking";
                      return (
                        <div
                          key={item.key}
                          className="group/row flex items-start gap-2.5 rounded-md px-2.5 py-2 transition-colors hover:bg-hover/80"
                        >
                          <span
                            aria-hidden="true"
                            className={`mt-[5px] size-1.5 shrink-0 rounded-full ${item.dot}`}
                          />
                          <button
                            type="button"
                            data-inbox-row
                            title={item.text}
                            onClick={() => onRunAction(item)}
                            className={`min-w-0 flex-1 text-left text-xs leading-snug line-clamp-2 break-words focus:outline-none ${
                              isBlocking
                                ? "font-medium text-l1"
                                : urgency === "decide"
                                  ? "text-l1"
                                  : "text-l2"
                            }`}
                          >
                            {item.text}
                          </button>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              title="忽略（状态变化后会重新出现）"
                              aria-label={`忽略：${item.text}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                onDismiss(item);
                              }}
                              className="hidden size-6 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1 focus:flex group-hover/row:flex group-focus-within/row:flex"
                            >
                              <X size={12} strokeWidth={1.8} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onRunAction(item);
                              }}
                              className={`inline-flex h-6 shrink-0 items-center justify-center rounded-md px-2 text-micro transition-colors ${
                                isBlocking
                                  ? "ccode-inbox-action-blocking font-medium"
                                  : "border border-hairline bg-l1/[0.03] text-l2 hover:border-field hover:bg-hover hover:text-l1"
                              }`}
                            >
                              {item.actionLabel}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {useQueueMode && flatRows.length > 0 && (
        <div className="flex shrink-0 flex-wrap items-center gap-x-2.5 gap-y-1 border-t border-hairline/75 bg-l1/[0.02] px-3 py-1.5 text-micro text-l4">
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded border border-hairline bg-l1/[0.04] px-1 py-px font-mono text-micro text-l3">J/K</kbd>
            移动
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded border border-hairline bg-l1/[0.04] px-1 py-px font-mono text-micro text-l3">↵</kbd>
            处理
          </span>
          {hasAnyInlineApproval && (
            <>
              <span className="inline-flex items-center gap-1">
                <kbd className="rounded border border-hairline bg-l1/[0.04] px-1 py-px font-mono text-micro text-l3">A</kbd>
                允许
              </span>
              <span className="inline-flex items-center gap-1">
                <kbd className="rounded border border-hairline bg-l1/[0.04] px-1 py-px font-mono text-micro text-l3">R</kbd>
                拒绝
              </span>
            </>
          )}
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded border border-hairline bg-l1/[0.04] px-1 py-px font-mono text-micro text-l3">E</kbd>
            收起
          </span>
        </div>
      )}
    </div>
  );
}

// ── 仅开发版（热更新窗口）用于预览收件箱三级配色与下拉样式，打包后的正式版永不触发 ──

const DEV_INBOX_KEY_PREFIX = "__dev_preview__:";
const EMPTY_PREVIEW: readonly InboxItem[] = [];

function buildDevInboxMockItems(): InboxItem[] {
  return [
    {
      key: `confirm:${DEV_INBOX_KEY_PREFIX}1`,
      dot: "bg-warn-text",
      text: "催化剂综述 · 文献精读任务等待你批准运行脚本（lit_records.py validate）",
      actionLabel: "去处理",
      action: { type: "profiles" },
    },
    {
      key: `ready:${DEV_INBOX_KEY_PREFIX}2`,
      dot: "bg-ok-text",
      text: "催化剂综述 · 综述大纲与章节结构已做完，可评审保存",
      actionLabel: "去评审",
      action: { type: "profiles" },
    },
    {
      key: `lit:${DEV_INBOX_KEY_PREFIX}3`,
      dot: "bg-ok-text",
      text: "电催化文献雷达有 4 篇高相关新命中（Nature Catal. / JACS 等）",
      actionLabel: "去查看",
      action: { type: "profiles" },
    },
    {
      key: `asst:${DEV_INBOX_KEY_PREFIX}4`,
      dot: "bg-ok-text",
      text: "项目助手派出的「补齐 Supporting Information 对照表」已完成",
      actionLabel: "看详情",
      action: { type: "profiles" },
    },
  ];
}

let devInboxItems: readonly InboxItem[] = EMPTY_PREVIEW;
const devInboxListeners = new Set<() => void>();

function emitDevInbox() {
  for (const fn of devInboxListeners) fn();
}

function subscribeDevInbox(fn: () => void) {
  devInboxListeners.add(fn);
  return () => {
    devInboxListeners.delete(fn);
  };
}

function getDevInboxSnapshot(): readonly InboxItem[] {
  return import.meta.env.DEV ? devInboxItems : EMPTY_PREVIEW;
}

export function useDevInboxPreview(): readonly InboxItem[] {
  return useSyncExternalStore(subscribeDevInbox, getDevInboxSnapshot, () => EMPTY_PREVIEW);
}

export function toggleDevInboxPreview(force?: boolean): boolean {
  if (!import.meta.env.DEV) return false;
  const next = force ?? devInboxItems.length === 0;
  devInboxItems = next ? buildDevInboxMockItems() : EMPTY_PREVIEW;
  emitDevInbox();
  return next;
}

export function dismissDevInboxPreviewItems(keys: readonly string[]) {
  if (!import.meta.env.DEV || !keys.length) return;
  const drop = new Set(keys);
  devInboxItems = devInboxItems.filter((item) => !drop.has(item.key));
  emitDevInbox();
}

export function isDevInboxPreviewItem(item: { key: string }): boolean {
  return item.key.includes(DEV_INBOX_KEY_PREFIX);
}
