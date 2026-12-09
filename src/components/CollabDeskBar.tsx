import { useState } from "react";
import { Columns3, Crown, History, Pause, Play, Plus, ShieldCheck, Users, X, Zap } from "lucide-react";
import {
  DESK_ROUND_INCREMENT,
  MAX_DESK_PANES,
  type DeskActiveDelivery,
  type DeskHistoryEntry,
  type DeskMode,
  type DeskPendingDelivery,
} from "../collab-desk";
import CollabDeskHistoryPopover from "./CollabDeskHistoryPopover";

/**
 * 多栏协作桌顶部控制条（36px，仅在开启协作桌 ≥ 2 栏时渲染，单聊占 0 像素）。
 * 展示实时跨栏指挥动态、派活放行/自动档切换、指挥权模式、轮次计数与扩容、一键总暂停。
 */
export default function CollabDeskBar({
  paneCount,
  mode,
  allowAllCommand,
  paused,
  roundCount,
  maxRounds,
  pendingCount,
  activeDeliveries,
  history = [],
  onModeChange,
  onToggleAllowAll,
  onExtendRounds,
  onTogglePause,
  onFocusPane,
  onOpenLauncher,
  onExitDesk,
}: {
  paneCount: number;
  mode: DeskMode;
  allowAllCommand: boolean;
  paused: boolean;
  roundCount: number;
  maxRounds: number;
  pendingCount: number;
  activeDeliveries: readonly DeskActiveDelivery[];
  history?: readonly DeskHistoryEntry[];
  onModeChange: (mode: DeskMode) => void;
  onToggleAllowAll: () => void;
  onExtendRounds: () => void;
  onTogglePause: () => void;
  onFocusPane?: (tabId: string) => void;
  onOpenLauncher: () => void;
  onExitDesk: () => void;
}) {
  const [historyOpen, setHistoryOpen] = useState(false);
  if (paneCount < 2) return null;
  const activeOne = activeDeliveries[0] ?? null;
  const nearCap = roundCount >= maxRounds;

  return (
    <div
      data-collab-desk-bar="1"
      aria-label="多栏协作桌控制条"
      className="flex min-h-9 shrink-0 flex-wrap items-center gap-2 border-b border-hairline bg-strip/90 px-3 py-1 text-xs"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <Columns3 size={13.5} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-cta" />
        <span className="font-medium text-l1">协作桌 · {paneCount} 栏</span>
        {paused ? (
          <span className="rounded-full border border-warn-bd/60 bg-warn-bg/50 px-2 py-0.5 text-micro text-warn-text">
            已暂停
          </span>
        ) : pendingCount > 0 ? (
          <span className="inline-flex items-center gap-1 rounded-full border border-cta/40 bg-cta/12 px-2 py-0.5 text-micro font-medium text-cta">
            <span className="size-1.5 animate-pulse rounded-full bg-cta" aria-hidden="true" />
            <span>{pendingCount} 条跨栏指令待放行</span>
          </span>
        ) : activeOne ? (
          <span className="inline-flex items-center gap-1 rounded-full border border-hairline bg-canvas/80 px-2 py-0.5 text-micro text-l2">
            <span className="size-1.5 animate-pulse rounded-full bg-cta" aria-hidden="true" />
            <span>
              {activeOne.fromAlias} → {activeOne.targetAlias} · 第 {activeOne.roundNumber}/{activeOne.maxRounds} 轮
            </span>
          </span>
        ) : (
          <span className="hidden text-micro text-l4 md:inline">
            每栏独立完整对话 · 指挥栏可直接调同伴商讨与干活
          </span>
        )}
      </div>

      <div className="ml-auto flex flex-wrap items-center gap-1.5">
        {/* 审批档切换：派活先点放行 / 本桌自动指挥 */}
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
            title="其他栏收到跨栏指令前先在栏头亮出横幅，由你点放行才执行"
            className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors ${
              mode === "confirm" ? "bg-canvas font-medium text-l1 shadow-xs" : "text-l3 hover:text-l1"
            }`}
          >
            <ShieldCheck size={11} strokeWidth={1.8} aria-hidden="true" />
            <span>派活先放行</span>
          </button>
          <button
            type="button"
            data-desk-mode="auto"
            aria-pressed={mode === "auto"}
            onClick={() => onModeChange("auto")}
            title="在轮次上限内自动跨栏派活并回收结果（高风险操作仍会在目标栏弹审批卡）"
            className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors ${
              mode === "auto" ? "bg-canvas font-medium text-l1 shadow-xs" : "text-l3 hover:text-l1"
            }`}
          >
            <Zap size={11} strokeWidth={1.8} aria-hidden="true" />
            <span>自动指挥</span>
          </button>
        </div>

        {/* 指挥权范围：仅指挥可派 / 全员互发 */}
        <button
          type="button"
          data-desk-allow-all="1"
          aria-pressed={allowAllCommand}
          onClick={onToggleAllowAll}
          title={
            allowAllCommand
              ? "当前全员都可互相发跨栏指令；点此切回仅带皇冠的指挥栏可派发"
              : "当前仅带皇冠的指挥栏可主动派发（可点任意栏头皇冠单独开关）；点此开启全员互发"
          }
          className={`inline-flex h-6 items-center gap-1 rounded-md border px-2 text-micro transition-colors ${
            allowAllCommand
              ? "border-cta/45 bg-cta/12 font-medium text-cta"
              : "border-hairline bg-canvas/60 text-l2 hover:border-field hover:text-l1"
          }`}
        >
          {allowAllCommand ? (
            <Users size={11} strokeWidth={1.8} aria-hidden="true" />
          ) : (
            <Crown size={11} strokeWidth={1.8} aria-hidden="true" />
          )}
          <span>{allowAllCommand ? "全员互发" : "按栏指挥"}</span>
        </button>

        {/* 轮次计数（点开本桌往来记录）与一键扩容 */}
        <div className="relative inline-flex h-6 items-center rounded-md border border-hairline bg-canvas/60 text-micro">
          <button
            type="button"
            data-desk-rounds="1"
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen((v) => !v)}
            className={`inline-flex h-full items-center gap-1 rounded-l-md px-2 tabular-nums transition-colors hover:bg-hover ${
              nearCap ? "font-medium text-warn-text" : "text-l3 hover:text-l1"
            }`}
            title="查看本桌跨栏往来记录（含指令、回传摘要与对方目录改动）"
          >
            <History size={10.5} strokeWidth={1.8} aria-hidden="true" />
            <span>
              {roundCount}/{maxRounds} 轮
            </span>
            {history.length > 0 && (
              <span className="rounded bg-cta/12 px-1 text-[10px] font-medium text-cta">
                {history.length}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={onExtendRounds}
            title={`再增加 ${DESK_ROUND_INCREMENT} 轮跨栏额度`}
            className="h-full rounded-r-md border-l border-hairline px-1.5 py-0.5 text-l2 transition-colors hover:bg-hover hover:text-l1"
          >
            +{DESK_ROUND_INCREMENT}
          </button>
          {historyOpen && (
            <CollabDeskHistoryPopover
              entries={history}
              onFocusPane={(tid) => onFocusPane?.(tid)}
              onClose={() => setHistoryOpen(false)}
            />
          )}
        </div>

        {/* 一键总暂停 / 继续 */}
        <button
          type="button"
          data-desk-pause="1"
          onClick={onTogglePause}
          className={`inline-flex h-6 items-center gap-1 rounded-md border px-2 text-micro font-medium transition-colors ${
            paused
              ? "border-cta-bd bg-cta text-cta-text hover:brightness-105"
              : "border-hairline bg-canvas/60 text-l2 hover:border-warn-bd hover:text-warn-text"
          }`}
          title={paused ? "恢复本桌跨栏指挥" : "立即暂停所有自动跨栏派活并唤醒等待中的指挥栏"}
        >
          {paused ? (
            <>
              <Play size={10.5} strokeWidth={2} aria-hidden="true" />
              <span>继续</span>
            </>
          ) : (
            <>
              <Pause size={10.5} strokeWidth={2} aria-hidden="true" />
              <span>总暂停</span>
            </>
          )}
        </button>

        {/* 增加栏位 / 重新配置 */}
        {paneCount < MAX_DESK_PANES && (
          <button
            type="button"
            onClick={onOpenLauncher}
            className="inline-flex h-6 items-center gap-1 rounded-md border border-dashed border-hairline px-2 text-micro text-l3 transition-colors hover:border-field hover:bg-hover hover:text-l1"
            title="新增一栏对话或套用协作桌预设"
          >
            <Plus size={11} strokeWidth={2} aria-hidden="true" />
            <span>加栏</span>
          </button>
        )}

        {/* 退出协作桌（保留全部后台运行的会话，只回到单栏视图） */}
        <button
          type="button"
          onClick={onExitDesk}
          aria-label="退出协作桌"
          title="退出多栏并排，回到单栏视图（所有对话保持打开不关闭）"
          className="inline-flex size-6 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1"
        >
          <X size={13} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>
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
