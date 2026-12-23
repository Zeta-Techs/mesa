import { useState } from "react";
import {
  Check,
  ChevronDown,
  Columns3,
  Crown,
  FileText,
  History,
  List,
  MessageCircleQuestion,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Scale,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  UserPlus,
  Users,
  X,
  Zap,
} from "lucide-react";
import {
  MAX_DESK_PANES,
  UNLIMITED_DESK_ROUNDS,
  type DeskActiveDelivery,
  type DeskHistoryEntry,
  type DeskMode,
  type DeskPendingDelivery,
  type DeskPendingQuestion,
  type PersistedDeskDeliveryDto,
} from "../collab-desk";
import CollabDeskHistoryPopover from "./CollabDeskHistoryPopover";
import type { CostAccountingSummaryDto } from "../cost-accounting";
import { UndeliveredMessagesBanner } from "./IndependentReviewPanel";
import {
  reviewStageLabel,
  type IndependentReviewRecordDto,
  type UnifiedMessageRecordDto,
} from "../independent-review";
import { buildBlindComparisonCard, type BlindReviewEntry, type SpaceViewMode } from "../space-layout";

export interface DeskHiddenMemberItem {
  tabId: string;
  alias: string;
  model?: string;
  running?: boolean;
  busy?: boolean;
  awaitingConfirm?: boolean;
}

/**
 * 多栏协作桌顶部控制条（36px，仅在开启协作桌 ≥ 2 栏时渲染，单聊占 0 像素）。
 * 保持极简：左侧实时跨栏动态，右侧仅留「先放行/自动」「跨栏次数与记录」「暂停」「+加一栏」「更多设置」「退出」。
 */
export default function CollabDeskBar({
  paneCount,
  listMode = false,
  viewMode = "auto",
  hiddenMembers = [],
  canJoinCurrentTab = false,
  focusedBusy = false,
  blindEntries = [],
  blindRevealed = false,
  onRevealBlind,
  singleModelWarning = false,
  activeReview = null,
  onOpenReviewPanel,
  undeliveredRecords = [],
  onDismissUndelivered,
  onToggleViewMode,
  onChangeViewMode,
  onSelectHiddenMember,
  onJoinCurrentTab,
  onStopFocusedTask,
  mode,
  allowAllCommand,
  paused,
  roundCount,
  maxRounds,
  budgetUsd = null,
  costUsd = null,
  costSummary = null,
  pendingCount,
  openQuestions = [],
  interruptedDeliveries = [],
  awaitingPanes = [],
  activeDeliveries,
  history = [],
  onModeChange,
  onToggleAllowAll,
  onChangeMaxRounds,
  onChangeBudgetUsd,
  onTogglePause,
  onFocusPane,
  onResumeInterrupted,
  onDismissInterrupted,
  onAddPane,
  onOpenLauncher,
  onOpenSummary,
  onExitDesk,
}: {
  paneCount: number;
  listMode?: boolean;
  viewMode?: SpaceViewMode;
  hiddenMembers?: readonly DeskHiddenMemberItem[];
  canJoinCurrentTab?: boolean;
  focusedBusy?: boolean;
  blindEntries?: readonly BlindReviewEntry[];
  blindRevealed?: boolean;
  onRevealBlind?: () => void;
  singleModelWarning?: boolean;
  activeReview?: IndependentReviewRecordDto | null;
  onOpenReviewPanel?: () => void;
  undeliveredRecords?: readonly UnifiedMessageRecordDto[];
  onDismissUndelivered?: (messageId: string) => void;
  onToggleViewMode?: () => void;
  onChangeViewMode?: (mode: SpaceViewMode) => void;
  onSelectHiddenMember?: (tabId: string) => void;
  onJoinCurrentTab?: () => void;
  onStopFocusedTask?: () => void;
  mode: DeskMode;
  allowAllCommand: boolean;
  paused: boolean;
  roundCount: number;
  maxRounds: number;
  budgetUsd?: number | null;
  costUsd?: number | null;
  costSummary?: CostAccountingSummaryDto | null;
  pendingCount: number;
  openQuestions?: readonly DeskPendingQuestion[];
  interruptedDeliveries?: readonly PersistedDeskDeliveryDto[];
  awaitingPanes?: readonly { tabId: string; alias: string }[];
  activeDeliveries: readonly DeskActiveDelivery[];
  history?: readonly DeskHistoryEntry[];
  onModeChange: (mode: DeskMode) => void;
  onToggleAllowAll: () => void;
  onChangeMaxRounds: (nextCap: number) => void;
  onChangeBudgetUsd?: (nextUsd: number | null) => void;
  onTogglePause: () => void;
  onFocusPane?: (tabId: string) => void;
  onResumeInterrupted?: () => void;
  onDismissInterrupted?: () => void;
  onAddPane?: () => void;
  onOpenLauncher: () => void;
  onOpenSummary?: () => void;
  onExitDesk: () => void;
}) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [hiddenOpen, setHiddenOpen] = useState(false);
  if (paneCount < 2) return null;
  const activeOne = activeDeliveries[0] ?? null;
  const isUnlimited = maxRounds >= UNLIMITED_DESK_ROUNDS;
  const overBudget = Boolean(
    budgetUsd &&
      budgetUsd > 0 &&
      ((costUsd != null && costUsd >= budgetUsd) || costSummary?.costPartial),
  );
  const nearCap = (!isUnlimited && roundCount >= maxRounds) || overBudget;

  return (
    <div
      data-collab-desk-bar="1"
      aria-label="多栏协作桌控制条"
      className="ccode-desk-bar flex min-h-9 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-hairline bg-strip/90 px-3 py-1 text-xs"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <Columns3 size={13.5} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-cta" />
        <span className="font-medium text-l1">
          协作桌 · {paneCount} 栏
        </span>
        {listMode && (
          <span className="ccode-desk-label truncate text-micro text-l3">
            协作进行中 · 第 {roundCount} 轮
          </span>
        )}
        {hiddenMembers.length > 0 && (
          <div className="relative">
            <button
              type="button"
              data-desk-hidden-members="1"
              aria-expanded={hiddenOpen}
              onClick={() => {
                setHistoryOpen(false);
                setMoreOpen(false);
                setHiddenOpen((v) => !v);
              }}
              title="点击选择并切换到当前未并排显示的协作桌成员（隐藏期间继续运行）"
              className="inline-flex items-center gap-1 rounded-full border border-field bg-canvas/85 px-2 py-0.5 text-micro font-medium text-l2 transition-colors hover:bg-hover hover:text-l1"
            >
              {hiddenMembers.some((m) => m.awaitingConfirm || m.busy) && (
                <span
                  aria-hidden="true"
                  className={`size-1.5 animate-pulse rounded-full ${
                    hiddenMembers.some((m) => m.awaitingConfirm) ? "bg-warn-text" : "bg-cta"
                  }`}
                />
              )}
              <span>另有 {hiddenMembers.length} 位</span>
              <ChevronDown size={10.5} strokeWidth={1.9} aria-hidden="true" />
            </button>
            {hiddenOpen && (
              <div
                role="menu"
                data-desk-hidden-menu="1"
                onMouseLeave={() => setHiddenOpen(false)}
                className="ccode-float-surface absolute left-0 top-full z-50 mt-1.5 min-w-52 rounded-xl border border-field p-1 shadow-xl"
              >
                <p className="px-2.5 py-1 text-micro text-l4">后台运行中的协作成员（点击切入视图）：</p>
                {hiddenMembers.map((m) => (
                  <button
                    key={m.tabId}
                    type="button"
                    role="menuitem"
                    data-desk-hidden-pick={m.tabId}
                    onClick={() => {
                      setHiddenOpen(false);
                      if (onSelectHiddenMember) onSelectHiddenMember(m.tabId);
                      else onFocusPane?.(m.tabId);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
                  >
                    <span
                      aria-hidden="true"
                      className={`size-1.5 shrink-0 rounded-full ${
                        m.awaitingConfirm
                          ? "animate-pulse bg-warn-text"
                          : m.busy
                            ? "animate-pulse bg-cta"
                            : "bg-done"
                      }`}
                    />
                    <span className="min-w-0 flex-1 truncate font-medium text-l1">{m.alias}</span>
                    {m.model && (
                      <span className="max-w-24 truncate font-mono text-micro text-l4">{m.model}</span>
                    )}
                    <span className="shrink-0 rounded bg-inset px-1.5 py-0.5 text-micro text-l3">
                      {m.awaitingConfirm ? "等你批准" : m.busy ? "运行中" : m.running ? "运行中" : "待命"}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {activeReview ? (() => {
          const submittedCount = activeReview.ledger.filter((e) => e.status === "submitted").length;
          const totalReviewers = activeReview.members.filter((m) => m.role === "reviewer").length;
          const isLimited = Boolean(activeReview.outcome?.isLimitedOpinion);
          return (
            <button
              type="button"
              data-desk-active-review={activeReview.reviewId}
              onClick={() => onOpenReviewPanel?.()}
              title="点击查看独立会审意见台账、授权推进阶段或查阅结构化结果"
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-micro font-medium transition-colors ${
                isLimited
                  ? "border-warn-text/30 bg-warn/60 text-warn-text hover:brightness-105"
                  : "border-cta/45 bg-cta/12 text-cta hover:bg-cta/18"
              }`}
            >
              <Scale size={11} strokeWidth={1.9} aria-hidden="true" />
              <span>
                独立会审 · {isLimited ? "有限意见" : reviewStageLabel(activeReview.stage)}（
                {submittedCount}/{totalReviewers}）
              </span>
            </button>
          );
        })() : blindEntries.length > 0 && (() => {
          const card = buildBlindComparisonCard(blindEntries);
          return (
            <>
              {blindRevealed ? (
                <details>
                  <summary className="cursor-pointer text-micro text-cta">查看盲审对照</summary>
                  {card.items.map((item) => (
                    <p key={item.tabId} className="max-w-prose whitespace-pre-wrap text-micro">
                      <strong>{item.alias}</strong> {item.visibleSummary}
                    </p>
                  ))}
                </details>
              ) : (
                <button type="button" disabled={!card.unlocked} onClick={onRevealBlind} className="rounded-full bg-cta-pill px-2 py-0.5 text-micro text-cta-pill-text disabled:opacity-70">
                  {card.unlocked ? "揭晓盲审结果" : `盲审隔离中（${card.submittedCount}/${card.totalCount}）`}
                </button>
              )}
            </>
          );
        })()}
        {(singleModelWarning || activeReview?.singleVendorWarning) && (
          <span className="text-micro text-warn-text">单模型降级提醒：盲审两席使用同一家 CLI</span>
        )}
        {paused ? (
          <span className="rounded-full border border-warn-text/30 bg-warn/50 px-2 py-0.5 text-micro text-warn-text">
            已暂停
          </span>
        ) : awaitingPanes.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1">
            {awaitingPanes.map((p) => (
              <button
                key={p.tabId}
                type="button"
                data-desk-awaiting-jump={p.tabId}
                onClick={() => onFocusPane?.(p.tabId)}
                title={`点击立刻跳到「${p.alias}」栏批准工具操作`}
                className="inline-flex items-center gap-1 rounded-full border border-warn-text/30 bg-warn/70 px-2 py-0.5 text-micro font-medium text-warn-text transition-colors hover:brightness-105"
              >
                <span className="size-1.5 animate-pulse rounded-full bg-warn-text" aria-hidden="true" />
                <span>{p.alias} 等你批准 →</span>
              </button>
            ))}
          </div>
        ) : openQuestions.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1">
            {openQuestions.map((q) => (
              <button
                key={q.questionId}
                type="button"
                data-desk-question-jump={q.questionId}
                onClick={() => onFocusPane?.(q.targetTabId)}
                title={`「${q.fromAlias}」向「${q.targetAlias}」中途提问：${q.question}`}
                className="inline-flex items-center gap-1 rounded-full border border-cta/50 bg-cta/12 px-2 py-0.5 text-micro font-medium text-cta transition-colors hover:bg-cta/18"
              >
                <MessageCircleQuestion size={11} strokeWidth={1.9} aria-hidden="true" />
                <span>{q.fromAlias} 提问待答 →</span>
              </button>
            ))}
          </div>
        ) : pendingCount > 0 ? (
          <span className="inline-flex items-center gap-1 rounded-full border border-cta/40 bg-cta/12 px-2 py-0.5 text-micro font-medium text-cta">
            <span className="size-1.5 animate-pulse rounded-full bg-cta" aria-hidden="true" />
            <span>{pendingCount} 条跨栏指令待放行</span>
          </span>
        ) : activeDeliveries.length > 1 ? (
          <button
            type="button"
            onClick={() => onFocusPane?.(activeDeliveries[0]!.targetTabId)}
            title="点击聚焦正在并行运行的同伴栏"
            className="inline-flex items-center gap-1 rounded-full border border-cta/35 bg-cta/10 px-2 py-0.5 text-micro font-medium text-cta transition-colors hover:bg-cta/15"
          >
            <span className="size-1.5 animate-pulse rounded-full bg-cta" aria-hidden="true" />
            <span>
              {activeDeliveries[0]!.fromAlias} → {activeDeliveries.length} 路并行中
            </span>
          </button>
        ) : activeOne ? (
          <button
            type="button"
            onClick={() => onFocusPane?.(activeOne.targetTabId)}
            title={`点击聚焦「${activeOne.targetAlias}」栏`}
            className="inline-flex items-center gap-1 rounded-full border border-hairline bg-canvas/80 px-2 py-0.5 text-micro text-l2 transition-colors hover:border-field hover:text-l1"
          >
            <span className="size-1.5 animate-pulse rounded-full bg-cta" aria-hidden="true" />
            <span>
              {activeOne.fromAlias} → {activeOne.targetAlias} · 第 {activeOne.roundNumber} 次
            </span>
          </button>
        ) : allowAllCommand ? (
          <span className="hidden rounded-full border border-cta/30 bg-cta/10 px-2 py-0.5 text-micro text-cta md:inline">
            全员互发
          </span>
        ) : null}
      </div>

      <div className="ml-auto flex flex-wrap items-center gap-1.5">
        {/* 放行方式：先放行 / 自动 */}
        <div
          role="group"
          aria-label="跨栏派活放行方式"
          className="inline-flex items-center rounded-md border border-hairline bg-inset/70 p-0.5 text-micro"
        >
          <button
            type="button"
            data-desk-mode="confirm"
            aria-pressed={mode === "confirm"}
            onClick={() => onModeChange("confirm")}
            title="AI 跨栏发消息前先在目标栏顶出横幅，由你点放行才发送"
            className={`inline-flex items-center gap-1 rounded px-2 py-0.5 transition-colors ${
              mode === "confirm" ? "bg-canvas font-medium text-l1 shadow-xs" : "text-l3 hover:text-l1"
            }`}
          >
            <ShieldCheck size={11} strokeWidth={1.8} aria-hidden="true" />
            <span>先放行</span>
          </button>
          <button
            type="button"
            data-desk-mode="auto"
            aria-pressed={mode === "auto"}
            onClick={() => onModeChange("auto")}
            title="AI 跨栏发消息直接送达并回传结果（高风险操作仍会在目标栏弹审批卡）"
            className={`inline-flex items-center gap-1 rounded px-2 py-0.5 transition-colors ${
              mode === "auto" ? "bg-canvas font-medium text-l1 shadow-xs" : "text-l3 hover:text-l1"
            }`}
          >
            <Zap size={11} strokeWidth={1.8} aria-hidden="true" />
            <span>自动</span>
          </button>
        </div>

        {/* AI 跨栏互发次数（点开看往来记录 + 一键设 20/50/不限） */}
        <div className="relative">
          <button
            type="button"
            data-desk-rounds="1"
            aria-expanded={historyOpen}
            onClick={() => {
              setMoreOpen(false);
              setHistoryOpen((v) => !v);
            }}
            className={`inline-flex h-6 items-center gap-1 rounded-md border border-hairline bg-canvas/60 px-2 text-micro tabular-nums transition-colors hover:bg-hover ${
              nearCap ? "border-warn-text/30 font-medium text-warn-text" : "text-l2 hover:text-l1"
            }`}
            title="查看本桌跨栏往来记录，或一键调整跨栏互发上限（20 次 / 50 次 / 不限）"
          >
            <History size={10.5} strokeWidth={1.8} aria-hidden="true" />
            <span>
              跨栏 {roundCount}
              {isUnlimited ? " 次" : `/${maxRounds} 次`}
              {costUsd != null && costUsd > 0
                ? budgetUsd && budgetUsd > 0
                  ? ` · ${costSummary?.costPartial ? "≥" : ""}$${costUsd.toFixed(2)}/$${budgetUsd}`
                  : ` · ${costSummary?.costPartial ? "≥" : ""}$${costUsd.toFixed(2)}`
                : costSummary?.pricingCompleteness === "all_unknown"
                  ? budgetUsd && budgetUsd > 0
                    ? ` · 价格未知/限$${budgetUsd}`
                    : " · 价格未知"
                  : budgetUsd && budgetUsd > 0
                    ? ` · 限$${budgetUsd}`
                    : ""}
            </span>
          </button>
          {historyOpen && (
            <CollabDeskHistoryPopover
              entries={history}
              maxRounds={maxRounds}
              budgetUsd={budgetUsd}
              costUsd={costUsd}
              costSummary={costSummary}
              onChangeMaxRounds={onChangeMaxRounds}
              onChangeBudgetUsd={onChangeBudgetUsd}
              onFocusPane={(tid) => onFocusPane?.(tid)}
              onClose={() => setHistoryOpen(false)}
            />
          )}
        </div>

        {/* 一键暂停 / 继续 */}
        <button
          type="button"
          data-desk-pause="1"
          aria-label={paused ? "继续" : "暂停"}
          onClick={onTogglePause}
          className={`inline-flex h-6 items-center gap-1 rounded-md border px-2 text-micro font-medium transition-colors ${
            paused
              ? "border-cta-bd bg-cta text-cta-text hover:brightness-105"
              : "border-hairline bg-canvas/60 text-l2 hover:border-warn-text/50 hover:text-warn-text"
          }`}
          title={paused ? "恢复本桌跨栏指挥" : "立即暂停本桌跨栏派活"}
        >
          {paused ? (
            <>
              <Play size={10.5} strokeWidth={2} aria-hidden="true" />
              <span className="ccode-desk-label">继续</span>
            </>
          ) : (
            <>
              <Pause size={10.5} strokeWidth={2} aria-hidden="true" />
              <span className="ccode-desk-label">暂停</span>
            </>
          )}
        </button>

        {/* 真直接在右边加一栏（≤4 栏时露） */}
        {canJoinCurrentTab && onJoinCurrentTab && paneCount < MAX_DESK_PANES && (
          <button
            type="button"
            data-desk-join-current="1"
            onClick={onJoinCurrentTab}
            className="inline-flex h-6 items-center gap-1 rounded-md border border-cta/45 bg-cta/10 px-2 text-micro font-medium text-cta transition-colors hover:bg-cta/18"
            title="把当前正在查看的这段对话显式加入本轮协作桌"
          >
            <UserPlus size={11} strokeWidth={1.9} aria-hidden="true" />
            <span>加入协作</span>
          </button>
        )}
        {paneCount < MAX_DESK_PANES && (
          <button
            type="button"
            data-desk-add-pane="1"
            aria-label="加一栏"
            onClick={() => (onAddPane ? onAddPane() : onOpenLauncher())}
            className="inline-flex h-6 items-center gap-1 rounded-md border border-dashed border-hairline px-2 text-micro text-l3 transition-colors hover:border-field hover:bg-hover hover:text-l1"
            title="新建一段独立对话并加入本轮协作桌（不打断现有成员）"
          >
            <Plus size={11} strokeWidth={2} aria-hidden="true" />
            <span className="ccode-desk-label">加一栏</span>
          </button>
        )}
        {focusedBusy && onStopFocusedTask && (
          <button
            type="button"
            data-desk-stop-focused="1"
            onClick={onStopFocusedTask}
            className="inline-flex h-6 items-center gap-1 rounded-md border border-warn-text/30 bg-warn/35 px-2 text-micro font-medium text-warn-text transition-colors hover:bg-warn/60"
            title="只停止当前选中对话的执行（不影响其他成员，不结束协作）"
          >
            <Square size={9.5} strokeWidth={2.2} aria-hidden="true" />
            <span>停止任务</span>
          </button>
        )}

        {/* 更多设置（收拢低频项：全员互发 + 重新布桌） */}
        <div className="relative">
          <button
            type="button"
            data-desk-more="1"
            aria-label="协作桌更多设置"
            aria-expanded={moreOpen}
            onClick={() => {
              setHistoryOpen(false);
              setMoreOpen((v) => !v);
            }}
            title="全员互发开关、重新布桌与常用桌预设"
            className="inline-flex size-6 items-center justify-center rounded-md border border-hairline bg-canvas/60 text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <MoreHorizontal size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
          {moreOpen && (
            <div
              role="menu"
              onMouseLeave={() => setMoreOpen(false)}
              className="ccode-float-surface absolute right-0 top-full z-50 mt-1.5 w-52 rounded-xl border border-field p-1 shadow-xl"
            >
              {onChangeViewMode && (
                <div className="mb-1 border-b border-hairline/70 pb-1">
                  <p className="px-2.5 py-1 text-micro text-l4">布局显示（不改成员）</p>
                  {(
                    [
                      { id: "auto", label: "按窗口宽度自动" },
                      { id: "multi", label: "固定多栏并排" },
                      { id: "list", label: "单栏列表视图" },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      role="menuitem"
                      data-desk-view-mode={opt.id}
                      onClick={() => {
                        setMoreOpen(false);
                        onChangeViewMode(opt.id);
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
                    >
                      <span>{opt.label}</span>
                      {viewMode === opt.id && <Check size={12} strokeWidth={2.1} className="text-cta" />}
                    </button>
                  ))}
                </div>
              )}
              <button
                type="button"
                role="menuitem"
                data-desk-allow-all="1"
                onClick={() => {
                  onToggleAllowAll();
                  setMoreOpen(false);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
              >
                {allowAllCommand ? (
                  <Crown size={13} strokeWidth={1.8} aria-hidden="true" className="text-cta" />
                ) : (
                  <Users size={13} strokeWidth={1.8} aria-hidden="true" className="text-l3" />
                )}
                <span className="flex-1">
                  {allowAllCommand ? "切回按皇冠指挥" : "开启全员自由互发"}
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMoreOpen(false);
                  onOpenLauncher();
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
              >
                <SlidersHorizontal size={13} strokeWidth={1.8} aria-hidden="true" className="text-l3" />
                <span className="flex-1">重新布桌 / 攻关编队…</span>
              </button>
              {onOpenSummary && (
                <button
                  type="button"
                  role="menuitem"
                  data-desk-open-summary="1"
                  onClick={() => {
                    setMoreOpen(false);
                    onOpenSummary();
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
                >
                  <FileText size={13} strokeWidth={1.8} aria-hidden="true" className="text-l3" />
                  <span className="flex-1">生成本桌决策纪要…</span>
                </button>
              )}
            </div>
          )}
        </div>

        {onToggleViewMode && (
          <button
            type="button"
            data-desk-toggle-view="1"
            aria-label={listMode ? "多栏视图" : "列表视图"}
            onClick={onToggleViewMode}
            title={
              listMode
                ? "仅切回多栏并排布局（成员、输入草稿、权限与在途消息保持不变）"
                : "仅切换为单栏列表布局（不结束协作，所有成员、输入草稿与在途消息后台保持运行）"
            }
            className="inline-flex h-6 items-center gap-1 rounded-md border border-hairline bg-canvas/80 px-2 text-micro text-l2 transition-colors hover:bg-hover hover:text-l1"
          >
            {listMode ? (
              <Columns3 size={11.5} strokeWidth={1.8} aria-hidden="true" />
            ) : (
              <List size={11.5} strokeWidth={1.8} aria-hidden="true" />
            )}
            <span className="ccode-desk-label">{listMode ? "多栏视图" : "列表视图"}</span>
          </button>
        )}
        {/* 结束协作（仅解除协作关系回到单栏，保留全部会话在侧栏继续运行，不开新分屏、不停进程） */}
        <button
          type="button"
          data-desk-exit="1"
          onClick={onExitDesk}
          aria-label="结束协作"
          title="结束本轮协作关系并回到单栏（所有对话保留在侧栏继续运行，不关闭会话、不停止任务）"
          className="inline-flex h-6 items-center gap-1 rounded-md border border-hairline bg-canvas/60 px-2 text-micro text-l3 transition-colors hover:border-warn-text/50 hover:bg-warn/30 hover:text-warn-text"
        >
          <X size={11.5} strokeWidth={1.8} aria-hidden="true" />
          <span className="ccode-desk-label">结束协作</span>
        </button>
      </div>

      {interruptedDeliveries.length > 0 && (
        <div
          data-desk-interrupted-banner="1"
          role="region"
          aria-label="上次中断的跨栏派活单恢复提醒"
          className="flex basis-full flex-wrap items-center gap-2 rounded-md border border-warn-text/30 bg-warn/35 px-2.5 py-1 text-micro text-l1"
        >
          <RotateCcw size={11.5} strokeWidth={1.9} aria-hidden="true" className="shrink-0 text-warn-text" />
          <span className="min-w-0 flex-1 truncate">
            上次关闭前有 <strong>{interruptedDeliveries.length}</strong> 张在途派活单未跑完（
            {interruptedDeliveries
              .slice(0, 2)
              .map((d) => `${d.fromAlias} → ${d.targetAlias}`)
              .join("、")}
            {interruptedDeliveries.length > 2 ? " 等" : ""}），是否重新派发？
          </span>
          {onResumeInterrupted && (
            <button
              type="button"
              data-desk-resume-interrupted="1"
              onClick={onResumeInterrupted}
              className="inline-flex items-center gap-1 rounded border border-cta-bd bg-cta px-2 py-0.5 text-micro font-medium text-cta-text hover:brightness-105"
            >
              <span>重新派发</span>
            </button>
          )}
          {onDismissInterrupted && (
            <button
              type="button"
              data-desk-dismiss-interrupted="1"
              onClick={onDismissInterrupted}
              className="rounded border border-hairline bg-canvas/80 px-2 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1"
            >
              <span>忽略清理</span>
            </button>
          )}
        </div>
      )}
      {undeliveredRecords.length > 0 && (
        <div className="basis-full">
          <UndeliveredMessagesBanner
            records={undeliveredRecords}
            onDismiss={onDismissUndelivered}
          />
        </div>
      )}
    </div>
  );
}

/** 供测试与父级引用的待放行过滤小工具 */
export function pendingForTab(
  deliveries: readonly DeskPendingDelivery[],
  tabId: string,
): DeskPendingDelivery | null {
  return deliveries.find((d) => d.targetTabId === tabId) ?? null;
}

/** 过滤发往当前栏（指挥栏）的待回答中途提问 */
export function questionForTab(
  questions: readonly DeskPendingQuestion[],
  tabId: string,
): DeskPendingQuestion | null {
  return questions.find((q) => q.targetTabId === tabId) ?? null;
}
