import { useEffect, useRef, useState } from "react";
import {
  Columns2,
  Columns3,
  FileText,
  History,
  List,
  Scale,
  SlidersHorizontal,
  UserPlus,
  Users,
} from "lucide-react";
import CollabDeskLauncher, { type DeskLaunchPlan, type DeskLaunchResult } from "./CollabDeskLauncher";
import CollabDeskSummaryModal from "./CollabDeskSummaryModal";
import IndependentReviewModal, {
  type CollabPrimaryAction,
  type InviteModelPlan,
  type JoinExistingPlan,
  type StartIndependentReviewPlan,
} from "./IndependentReviewModal";
import IndependentReviewPanel from "./IndependentReviewPanel";
import { LegacyConsultHistoryModal } from "./ReviewWritebackModal";
import type { SavedDeskPreset } from "../collab-desk";
import type {
  CollabCandidateTabRow,
  IndependentReviewRecordDto,
  ReviewOutcomeInputDto,
  UnifiedMessageRecordDto,
} from "../independent-review";

/**
 * 聊天与终端顶栏「协作」菜单按钮（T16a）：
 * - 主动作收敛为三项：加入已有对话、邀请新模型、独立会审；
 * - 现有的多栏预设与常用桌保留在次级分隔区；
 * - 有进行中或历史独立会审记录时，可在次级入口随时重新打开查看。
 */
export default function CollabMenuButton({
  inCurrentScope,
  listMode = false,
  visiblePaneCount,
  memberCount,
  maxVisiblePanes,
  quickSplitPeerCount = 0,
  reviewRecordCount = 0,
  activeReviewStageLabel = null,
  legacyConsultCount = 0,
  onToggleViewMode,
  onQuickSplitPeers,
  onOpenPrimaryAction,
  onOpenPresetsLauncher,
  onOpenReviewPanel,
  onOpenConsultHistory,
  onExitDesk,
  onBeforeOpen,
}: {
  inCurrentScope: boolean;
  listMode?: boolean;
  visiblePaneCount: number;
  memberCount: number;
  maxVisiblePanes: number;
  quickSplitPeerCount?: number;
  reviewRecordCount?: number;
  activeReviewStageLabel?: string | null;
  legacyConsultCount?: number;
  onToggleViewMode?: () => void;
  onQuickSplitPeers?: () => void;
  onOpenPrimaryAction: (action: CollabPrimaryAction) => void;
  onOpenPresetsLauncher: () => void;
  onOpenReviewPanel?: () => void;
  onOpenConsultHistory?: () => void;
  onExitDesk?: () => void;
  onBeforeOpen?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (ev: MouseEvent) => {
      if (wrapRef.current && ev.target instanceof Node && !wrapRef.current.contains(ev.target)) {
        setOpen(false);
      }
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={wrapRef} className="relative inline-flex items-center">
      <button
        type="button"
        data-desk-open-btn="1"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-pressed={inCurrentScope}
        onClick={() => {
          onBeforeOpen?.();
          setOpen((v) => !v);
        }}
        title={
          inCurrentScope
            ? `协作（当前可见 ${visiblePaneCount} 栏 / 共 ${memberCount} 位成员 / 建议上限 ${maxVisiblePanes} 栏）`
            : "协作：加入已有对话、邀请新模型或发起独立会审"
        }
        aria-label="协作"
        className={`inline-flex h-7 items-center justify-center rounded-md transition-colors ${
          inCurrentScope
            ? "gap-1 bg-seg-sel px-1.5 text-cta"
            : open
              ? "w-7 bg-seg-sel text-l1"
              : "w-7 text-l2 hover:bg-hover hover:text-l1"
        }`}
      >
        <Columns3 size={15} strokeWidth={1.5} aria-hidden="true" />
        {inCurrentScope && memberCount > 0 && (
          <span className="text-micro font-medium tabular-nums">{memberCount}</span>
        )}
      </button>

      {open && (
        <div
          role="menu"
          data-collab-menu="1"
          aria-label="协作菜单"
          className="ccode-float-surface ccode-composer-popover absolute right-0 top-full z-50 mt-2.5 w-60 p-1.5"
        >
          {((inCurrentScope && onToggleViewMode) ||
            (!inCurrentScope && quickSplitPeerCount > 0 && onQuickSplitPeers)) && (
            <div
              data-collab-quick-layout="1"
              className="mb-1.5 space-y-0.5 border-b border-hairline/80 pb-1.5"
            >
              {inCurrentScope && onToggleViewMode ? (
                <button
                  type="button"
                  role="menuitem"
                  data-collab-toggle-view="1"
                  onClick={() => {
                    setOpen(false);
                    onToggleViewMode();
                  }}
                  className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
                >
                  {listMode ? (
                    <Columns3 size={14} strokeWidth={1.8} className="mt-0.5 shrink-0 text-cta" />
                  ) : (
                    <List size={14} strokeWidth={1.8} className="mt-0.5 shrink-0 text-cta" />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium text-l1">
                      {listMode ? "切回多栏视图" : "切到列表视图"}
                    </span>
                    <span className="block text-micro text-l4">
                      会话与传话协作保持互通，仅切换单栏 / 多栏排版
                    </span>
                  </span>
                </button>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  data-collab-quick-split="1"
                  onClick={() => {
                    setOpen(false);
                    onQuickSplitPeers?.();
                  }}
                  className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
                >
                  <Columns3 size={14} strokeWidth={1.8} className="mt-0.5 shrink-0 text-cta" />
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium text-l1">
                      一键并排同项目对话（{Math.min(3, quickSplitPeerCount + 1)} 栏）
                    </span>
                    <span className="block text-micro text-l4">
                      把当前项目已开的对话直接排成一排对照交互
                    </span>
                  </span>
                </button>
              )}
            </div>
          )}
          <div data-collab-primary-actions="1" className="space-y-0.5">
            <button
              type="button"
              role="menuitem"
              data-collab-action="join-existing"
              onClick={() => {
                setOpen(false);
                onOpenPrimaryAction("join-existing");
              }}
              className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
            >
              <Users size={14} strokeWidth={1.8} className="mt-0.5 shrink-0 text-cta" />
              <span className="min-w-0 flex-1">
                <span className="block font-medium text-l1">加入已有对话</span>
                <span className="block text-micro text-l4">锚定当前主对话，从本项目对话中选择</span>
              </span>
            </button>

            <button
              type="button"
              role="menuitem"
              data-collab-action="invite-model"
              onClick={() => {
                setOpen(false);
                onOpenPrimaryAction("invite-model");
              }}
              className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
            >
              <UserPlus size={14} strokeWidth={1.8} className="mt-0.5 shrink-0 text-cta" />
              <span className="min-w-0 flex-1">
                <span className="block font-medium text-l1">邀请新模型</span>
                <span className="block text-micro text-l4">指定问题、共享材料、模型与读写范围</span>
              </span>
            </button>

            <button
              type="button"
              role="menuitem"
              data-collab-action="independent-review"
              onClick={() => {
                setOpen(false);
                onOpenPrimaryAction("independent-review");
              }}
              className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
            >
              <Scale size={14} strokeWidth={1.8} className="mt-0.5 shrink-0 text-cta" />
              <span className="min-w-0 flex-1">
                <span className="block font-medium text-l1">独立会审</span>
                <span className="block text-micro text-l4">一位主持 + 两位只读盲审，首轮互不可见</span>
              </span>
            </button>
          </div>

          <div
            data-collab-secondary="1"
            className="mt-1.5 space-y-0.5 border-t border-hairline/80 pt-1.5"
          >
            {onOpenReviewPanel && reviewRecordCount > 0 && (
              <button
                type="button"
                role="menuitem"
                data-collab-open-review-panel="1"
                onClick={() => {
                  setOpen(false);
                  onOpenReviewPanel();
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
              >
                <FileText size={13} strokeWidth={1.8} className="shrink-0 text-l3" />
                <span className="min-w-0 flex-1 truncate">
                  会审记录与结果（{reviewRecordCount}）
                </span>
                {activeReviewStageLabel && (
                  <span className="shrink-0 rounded bg-cta/12 px-1.5 py-0.5 text-micro text-cta">
                    {activeReviewStageLabel}
                  </span>
                )}
              </button>
            )}

            {onOpenConsultHistory && (
              <button
                type="button"
                role="menuitem"
                data-collab-open-consult-history="1"
                onClick={() => {
                  setOpen(false);
                  onOpenConsultHistory();
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-l3 transition-colors hover:bg-hover hover:text-l1"
              >
                <History size={13} strokeWidth={1.8} className="shrink-0" />
                <span className="flex-1 truncate">
                  {legacyConsultCount > 0
                    ? `历史研讨记录（${legacyConsultCount}）`
                    : "历史研讨记录"}
                </span>
              </button>
            )}

            <button
              type="button"
              role="menuitem"
              data-collab-open-presets="1"
              onClick={() => {
                setOpen(false);
                onOpenPresetsLauncher();
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-l3 transition-colors hover:bg-hover hover:text-l1"
            >
              <SlidersHorizontal size={13} strokeWidth={1.8} className="shrink-0" />
              <span className="flex-1">预设与常用桌…</span>
            </button>

            {inCurrentScope && onExitDesk && (
              <button
                type="button"
                role="menuitem"
                data-collab-menu-exit="1"
                onClick={() => {
                  setOpen(false);
                  onExitDesk();
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-l3 transition-colors hover:bg-warn-bg/35 hover:text-warn-text"
              >
                <Columns2 size={13} strokeWidth={1.8} className="shrink-0" />
                <span className="flex-1">结束协作</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** 协作桌预设启动器、决策纪要、独立会审发起表单与意见台账面板集中挂载宿主 */
export function CollabDeskModalsHost({
  launcherOpen,
  defaultCwd,
  initialPreset,
  openTabs,
  currentPaneIds,
  initialMode,
  initialAllowAll,
  onCloseLauncher,
  onLaunchPreset,
  summaryOpen,
  summaryExitMode,
  summaryMarkdown,
  savingSummary,
  onCloseSummary,
  onExitWithoutSave,
  onSaveSummary,
  onCopySummarySuccess,
  primaryModalOpen,
  primaryAction,
  projectRoot,
  anchorTabId,
  currentDeskMemberIds,
  onChangePrimaryAction,
  onClosePrimaryModal,
  onSubmitJoinExisting,
  onSubmitInviteModel,
  onSubmitIndependentReview,
  reviewPanelOpen,
  reviewRecords,
  selectedReviewId,
  deliveries,
  onSelectReview,
  onCloseReviewPanel,
  onAuthorizeStage,
  onSaveOutcome,
  onWithdrawDelivery,
  onInsertToMainComposer,
  onReviewUpdated,
  consultHistoryOpen = false,
  onCloseConsultHistory,
}: {
  launcherOpen: boolean;
  defaultCwd: string;
  initialPreset?: SavedDeskPreset;
  openTabs: readonly CollabCandidateTabRow[];
  currentPaneIds: readonly string[];
  initialMode: "confirm" | "auto";
  initialAllowAll: boolean;
  onCloseLauncher: () => void;
  onLaunchPreset: (plan: DeskLaunchPlan) => Promise<DeskLaunchResult | void> | DeskLaunchResult | void;
  summaryOpen: boolean;
  summaryExitMode: boolean;
  summaryMarkdown: string;
  savingSummary: boolean;
  onCloseSummary: () => void;
  onExitWithoutSave: () => void;
  onSaveSummary: (md: string, shouldExit: boolean) => Promise<void> | void;
  onCopySummarySuccess: () => void;
  primaryModalOpen: boolean;
  primaryAction: CollabPrimaryAction;
  projectRoot: string | null;
  anchorTabId: string;
  currentDeskMemberIds: readonly string[];
  onChangePrimaryAction: (next: CollabPrimaryAction) => void;
  onClosePrimaryModal: () => void;
  onSubmitJoinExisting: (plan: JoinExistingPlan) => Promise<void> | void;
  onSubmitInviteModel: (plan: InviteModelPlan) => Promise<void> | void;
  onSubmitIndependentReview: (plan: StartIndependentReviewPlan) => Promise<unknown> | unknown;
  reviewPanelOpen: boolean;
  reviewRecords: readonly IndependentReviewRecordDto[];
  selectedReviewId: string | null;
  deliveries: readonly UnifiedMessageRecordDto[];
  onSelectReview: (id: string) => void;
  onCloseReviewPanel: () => void;
  onAuthorizeStage: (
    reviewId: string,
    nextStage: "cross_challenge" | "synthesizing" | "completed",
  ) => Promise<void> | void;
  onSaveOutcome: (
    reviewId: string,
    outcome: ReviewOutcomeInputDto,
    markCompleted: boolean,
  ) => Promise<void> | void;
  onWithdrawDelivery: (messageId: string) => Promise<void> | void;
  onInsertToMainComposer?: (review: IndependentReviewRecordDto, text: string) => void;
  onReviewUpdated?: (updated: IndependentReviewRecordDto) => void;
  consultHistoryOpen?: boolean;
  onCloseConsultHistory?: () => void;
}) {
  return (
    <>
      <CollabDeskLauncher
        open={launcherOpen}
        defaultCwd={defaultCwd}
        initialPreset={initialPreset}
        openTabs={openTabs}
        currentPaneIds={currentPaneIds}
        initialMode={initialMode}
        initialAllowAll={initialAllowAll}
        onClose={onCloseLauncher}
        onLaunch={onLaunchPreset}
      />
      <CollabDeskSummaryModal
        open={summaryOpen}
        initialMarkdown={summaryMarkdown}
        exitMode={summaryExitMode}
        saving={savingSummary}
        onClose={onCloseSummary}
        onExitWithoutSave={onExitWithoutSave}
        onSave={onSaveSummary}
        onCopySuccess={onCopySummarySuccess}
      />
      <IndependentReviewModal
        open={primaryModalOpen}
        action={primaryAction}
        projectRoot={projectRoot}
        anchorTabId={anchorTabId}
        openTabs={openTabs}
        currentDeskMemberIds={currentDeskMemberIds}
        onChangeAction={onChangePrimaryAction}
        onClose={onClosePrimaryModal}
        onSubmitJoinExisting={onSubmitJoinExisting}
        onSubmitInviteModel={onSubmitInviteModel}
        onSubmitIndependentReview={async (plan) => {
          await onSubmitIndependentReview(plan);
        }}
      />
      <IndependentReviewPanel
        open={reviewPanelOpen}
        projectRoot={projectRoot}
        records={reviewRecords}
        selectedReviewId={selectedReviewId}
        deliveries={deliveries}
        onSelectReview={onSelectReview}
        onClose={onCloseReviewPanel}
        onAuthorizeStage={onAuthorizeStage}
        onSaveOutcome={onSaveOutcome}
        onWithdrawDelivery={onWithdrawDelivery}
        onInsertToMainComposer={onInsertToMainComposer}
        onReviewUpdated={onReviewUpdated}
      />
      <LegacyConsultHistoryModal
        open={consultHistoryOpen}
        projectRoot={projectRoot}
        onClose={() => onCloseConsultHistory?.()}
      />
    </>
  );
}
