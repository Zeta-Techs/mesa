import { AlertTriangle, ArrowRight, Mail, Play, Users, X } from "lucide-react";
import {
  summarizeOverlapsByPeer,
  type PeerFileOverlapDto,
  type PeerHeldMailDto,
  type PeerWorkerSummaryDto,
} from "../project-peer-coord";

export interface DeliveredPeerMailNotice {
  tabId: string;
  senders: string[];
  atMs: number;
}

/**
 * 普通项目对话顶部的轻量同伴协调提示条（仅在非协作桌单栏视图且命中以下任一情况时出现，单标签独自干活占 0 像素）：
 * 1. 文件撞车预警：当前对话与同项目并行对话同时修改或认领了同一文件；
 * 2. 留话暂停确认：两段对话自动来回满 4 条（`RELAY_CAP`），等待点「接着送」；
 * 3. 新收信轻提示：隔壁对话刚发来一条 `tell` 协调留话并已送入当前对话；
 * 4. 共用目录提醒：同项目 2 个以上对话正共用同一主目录未隔离分支（可点 × 收起）。
 */
export default function ProjectPeerCoordStrip({
  peers,
  overlappingFiles,
  heldMails,
  deliveredNotice,
  sharedHintDismissed,
  findOpenTabForRun,
  onJumpToTab,
  onSendCoordNote,
  onReleaseHeldMail,
  onDismissDelivered,
  onDismissSharedHint,
}: {
  peers: readonly PeerWorkerSummaryDto[];
  overlappingFiles: readonly PeerFileOverlapDto[];
  heldMails: readonly PeerHeldMailDto[];
  deliveredNotice: DeliveredPeerMailNotice | null;
  sharedHintDismissed: boolean;
  findOpenTabForRun?: (runId: string) => string | null;
  onJumpToTab?: (tabId: string) => void;
  onSendCoordNote?: (peerRunId: string, peerLabel: string, files: readonly string[]) => void;
  onReleaseHeldMail?: (mail: PeerHeldMailDto) => void;
  onDismissDelivered?: () => void;
  onDismissSharedHint?: () => void;
}) {
  const overlapGroups = summarizeOverlapsByPeer(overlappingFiles);
  const firstHeld = heldMails[0] ?? null;
  const sharedPeers = peers.filter((p) => p.sharedDir);
  const showSharedHint =
    !sharedHintDismissed &&
    overlapGroups.length === 0 &&
    !firstHeld &&
    !deliveredNotice &&
    sharedPeers.length > 0;

  if (
    overlapGroups.length === 0 &&
    !firstHeld &&
    !deliveredNotice &&
    !showSharedHint
  ) {
    return null;
  }

  return (
    <div
      data-project-peer-strip="1"
      aria-label="同项目并行对话协调提示"
      className="flex shrink-0 flex-col border-b border-hairline bg-strip/85 text-xs"
    >
      {overlapGroups.map((g) => {
        const peerTabId = findOpenTabForRun?.(g.peerRunId) ?? null;
        const shownFiles = g.files.slice(0, 3).join("、");
        const extra = g.files.length > 3 ? ` 等 ${g.files.length} 个文件` : "";
        return (
          <div
            key={g.peerRunId}
            data-peer-overlap-row={g.peerRunId}
            className="flex min-h-8 flex-wrap items-center justify-between gap-2 bg-warn-bg/45 px-3 py-1 text-warn-text"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <AlertTriangle size={13} strokeWidth={1.9} aria-hidden="true" className="shrink-0" />
              <span className="truncate">
                文件撞车预警：与同项目「{g.peerLabel}」（{g.peerAgentName}）同时涉及{" "}
                <code className="rounded bg-warn-bg/80 px-1 py-0.5 font-mono text-micro">
                  {shownFiles}
                  {extra}
                </code>
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {onSendCoordNote && (
                <button
                  type="button"
                  data-peer-coord-send={g.peerRunId}
                  onClick={() => onSendCoordNote(g.peerRunId, g.peerLabel, g.files)}
                  className="inline-flex items-center gap-1 rounded border border-warn-bd/70 bg-warn-bg/70 px-2 py-0.5 text-micro font-medium text-warn-text transition-colors hover:brightness-105"
                >
                  <span>发协调留话划边界</span>
                </button>
              )}
              {peerTabId && onJumpToTab && (
                <button
                  type="button"
                  data-peer-jump={peerTabId}
                  onClick={() => onJumpToTab(peerTabId)}
                  className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-micro font-medium text-warn-text hover:bg-warn-bg/80"
                >
                  <span>切去该对话</span>
                  <ArrowRight size={11} strokeWidth={1.9} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        );
      })}

      {firstHeld && (
        <div
          data-peer-held-mail={firstHeld.id}
          className="flex min-h-8 flex-wrap items-center justify-between gap-2 px-3 py-1"
        >
          <div className="flex min-w-0 items-center gap-1.5 text-l2">
            <Mail size={13} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-cta" />
            <span className="truncate">
              同项目「{firstHeld.fromLabel}」发来协调留话（已连续自动来回 4 条，暂停等你确认）：
              <span className="ml-1 text-l3">{firstHeld.text.slice(0, 60)}</span>
            </span>
          </div>
          {onReleaseHeldMail && (
            <button
              type="button"
              data-peer-release-mail={firstHeld.id}
              onClick={() => onReleaseHeldMail(firstHeld)}
              className="inline-flex shrink-0 items-center gap-1 rounded border border-cta/45 bg-cta/12 px-2 py-0.5 text-micro font-medium text-cta transition-colors hover:bg-cta/18"
            >
              <Play size={10.5} strokeWidth={2} aria-hidden="true" />
              <span>接着送</span>
            </button>
          )}
        </div>
      )}

      {deliveredNotice && (
        <div
          data-peer-delivered-notice="1"
          className="flex min-h-8 items-center justify-between gap-2 px-3 py-1 text-l2"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <Mail size={13} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-cta" />
            <span className="truncate">
              已收到同项目「{deliveredNotice.senders.join("、")}」发来的协调留话，已送入当前对话
            </span>
          </div>
          {onDismissDelivered && (
            <button
              type="button"
              aria-label="关闭收信提示"
              onClick={onDismissDelivered}
              className="rounded p-0.5 text-l4 transition-colors hover:bg-hover hover:text-l2"
            >
              <X size={12.5} strokeWidth={1.8} aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {showSharedHint && (
        <div
          data-peer-shared-hint="1"
          className="flex min-h-7 items-center justify-between gap-2 px-3 py-0.5 text-micro text-l3"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <Users size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l4" />
            <span className="truncate">
              同项目另有 {sharedPeers.length} 个对话正共用当前目录（
              {sharedPeers.map((p) => p.label).slice(0, 2).join("、")}
              ）· AI 可自动认清对方标题并留话协调分工
            </span>
          </div>
          {onDismissSharedHint && (
            <button
              type="button"
              aria-label="收起同目录提示"
              onClick={onDismissSharedHint}
              className="rounded p-0.5 text-l4 transition-colors hover:bg-hover hover:text-l2"
            >
              <X size={12} strokeWidth={1.8} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
