import { useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowLeftRight,
  Check,
  Crown,
  GitBranch,
  Globe,
  Maximize2,
  MessageCircleQuestion,
  Minimize2,
  Pencil,
  RefreshCw,
  Send,
  ShieldAlert,
  Square,
  X,
} from "lucide-react";
import {
  DESK_STALL_WARN_MS,
  formatDeskElapsed,
  type DeskPendingDelivery,
  type DeskPendingQuestion,
} from "../collab-desk";
import Select from "./Select";

export interface DeskPeerOption {
  tabId: string;
  alias: string;
}

/**
 * 多栏协作桌单个栏位的 32px 栏头 + 跨栏待放行横幅。
 * 支持：
 * - 点击昵称就地改名（同步作为 `mesa_helper desk send <昵称>` 的目标名）；
 * - 点击皇冠一键开关该栏的跨栏指挥权；
 * - 一键将本栏最新回复转给任意同伴栏（直接发或先填入对方输入框）；
 * - 「派活先放行」模式下在此栏正上方亮出放行/改一句/拒绝横幅。
 */
export default function CollabDeskPaneHead({
  tabId,
  paneIndex,
  focused,
  alias,
  canCommand,
  allowAllCommand,
  branch,
  gitStat,
  listeningPort,
  busy,
  awaitingConfirm,
  busySince = null,
  lastProgressAt = null,
  stalled = false,
  busyElapsedMs = 0,
  stalledMs = 0,
  zoomed = false,
  currentModel = "",
  availableModels = [],
  allTabs,
  usedTabIds,
  peers,
  hasLatestReply,
  pendingDelivery,
  pendingQuestion = null,
  onSelectTab,
  onSwapPane,
  onRenameAlias,
  onToggleCommand,
  onToggleZoom,
  onManualForward,
  onApproveDelivery,
  onRejectDelivery,
  onAnswerQuestion,
  onForwardQuestionToAgent,
  onInterruptPane,
  onSwitchModelRetry,
  onInspectBranch,
  onOpenPort,
  onClosePane,
}: {
  tabId: string;
  paneIndex: number;
  focused: boolean;
  alias: string;
  canCommand: boolean;
  allowAllCommand: boolean;
  branch?: string | null;
  gitStat?: { add: number; del: number } | null;
  listeningPort?: { port: number; url: string; label: string } | null;
  busy: boolean;
  awaitingConfirm: boolean;
  /** 本轮进入忙碌的时间戳（用于栏头局部 1s 计时，避免触发整页 TerminalPage 重绘） */
  busySince?: number | null;
  /** 最近一次产出进展的时间戳 */
  lastProgressAt?: number | null;
  /** 是否已由外层卡死监测判定为 90 秒静默 */
  stalled?: boolean;
  busyElapsedMs?: number;
  stalledMs?: number;
  zoomed?: boolean;
  currentModel?: string;
  availableModels?: readonly string[];
  allTabs: readonly { id: string; title: string }[];
  usedTabIds: ReadonlySet<string>;
  peers: readonly DeskPeerOption[];
  hasLatestReply: boolean;
  pendingDelivery: DeskPendingDelivery | null;
  pendingQuestion?: DeskPendingQuestion | null;
  onSelectTab: (nextTabId: string) => void;
  onSwapPane?: () => void;
  onRenameAlias: (nextAlias: string) => void;
  onToggleCommand: () => void;
  onToggleZoom?: () => void;
  onManualForward: (targetTabId: string, mode: "send" | "prefill", intent: "review" | "work" | "plain") => void;
  onApproveDelivery: (deliveryId: string, editedMessage?: string) => void;
  onRejectDelivery: (deliveryId: string) => void;
  onAnswerQuestion?: (questionId: string, answer: string) => void;
  onForwardQuestionToAgent?: (question: DeskPendingQuestion) => void;
  onInterruptPane?: () => void;
  onSwitchModelRetry?: (nextModel: string) => void;
  onInspectBranch?: () => void;
  onOpenPort?: (url: string) => void;
  onClosePane: () => void;
}) {
  const [editingAlias, setEditingAlias] = useState(false);
  const [aliasDraft, setAliasDraft] = useState(alias);
  const [forwardOpen, setForwardOpen] = useState(false);
  const [retryOpen, setRetryOpen] = useState(false);
  const [retryModelDraft, setRetryModelDraft] = useState("");
  const [editingDeliveryId, setEditingDeliveryId] = useState<string | null>(null);
  const [editedMsg, setEditedMsg] = useState("");
  const [answerDraft, setAnswerDraft] = useState("");
  const [localNow, setLocalNow] = useState(() => Date.now());
  const useLocalClock = busy && (busySince != null || lastProgressAt != null);
  useEffect(() => {
    if (!useLocalClock) return;
    setLocalNow(Date.now());
    const id = window.setInterval(() => setLocalNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [useLocalClock]);

  const effectiveBusyElapsedMs =
    busy && busySince != null ? Math.max(0, localNow - busySince) : busyElapsedMs;
  const effectiveStalledMs =
    busy && !awaitingConfirm && lastProgressAt != null
      ? Math.max(0, localNow - lastProgressAt)
      : stalledMs;
  const isStalled =
    busy && !awaitingConfirm && (stalled || effectiveStalledMs >= DESK_STALL_WARN_MS);

  const effectiveCommand = allowAllCommand || canCommand;
  const selectableTabs = allTabs.filter((t) => t.id === tabId || !usedTabIds.has(t.id));
  const currentTabTitle = allTabs.find((t) => t.id === tabId)?.title?.trim() ?? "";
  // 只有当真实会话标题与栏位昵称不同、或存在其他可切换标签时才露出切对话下拉，避免出现「Agy Agy」重复名字
  const titleDiffers = Boolean(
    currentTabTitle && currentTabTitle.toLowerCase() !== alias.trim().toLowerCase(),
  );
  const showTabSelect = titleDiffers || selectableTabs.length > 1;

  function commitAlias() {
    const clean = aliasDraft.trim();
    if (clean && clean !== alias) onRenameAlias(clean);
    setEditingAlias(false);
  }

  return (
    <div key="pane-head" className="shrink-0">
      <div
        data-desk-pane-head={tabId}
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement)?.closest("button, input, select, textarea")) return;
          onToggleZoom?.();
        }}
        title={onToggleZoom ? "双击栏头专注放大 / 恢复平铺" : undefined}
        className={`relative flex h-8 items-center gap-1.5 border-b border-hairline/70 px-2 transition-colors ${
          focused ? "bg-strip" : "bg-strip/65"
        }`}
      >
        {/* 栏位序号 + 状态点 */}
        <span
          aria-hidden="true"
          className={`size-1.5 shrink-0 rounded-full ${
            awaitingConfirm || isStalled
              ? "animate-pulse bg-warn-text"
              : busy
                ? "animate-pulse bg-cta"
                : "bg-done"
          }`}
        />

        {/* 可点击切换的指挥权皇冠 */}
        <button
          type="button"
          data-desk-crown={tabId}
          aria-pressed={effectiveCommand}
          onClick={onToggleCommand}
          title={
            effectiveCommand
              ? "该栏具备跨栏指挥权（可调动其他栏商讨或干活）；点击取消"
              : "点击赋予该栏跨栏指挥权"
          }
          className={`inline-flex h-5 shrink-0 items-center gap-0.5 rounded px-1 text-micro transition-colors ${
            effectiveCommand
              ? "bg-cta/15 font-medium text-cta"
              : "text-l4 hover:bg-hover hover:text-l2"
          }`}
        >
          <Crown size={11} strokeWidth={1.9} aria-hidden="true" />
          <span className="hidden sm:inline">{effectiveCommand ? "指挥" : `#${paneIndex + 1}`}</span>
        </button>

        {/* 可原地修改的栏位昵称（即跨栏 --to 目标名） */}
        {editingAlias ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              commitAlias();
            }}
            className="flex shrink-0 items-center gap-1"
          >
            <input
              autoFocus
              value={aliasDraft}
              onChange={(e) => setAliasDraft(e.target.value)}
              onBlur={commitAlias}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setEditingAlias(false);
                  setAliasDraft(alias);
                }
              }}
              aria-label="修改栏位昵称"
              className="h-5 w-20 rounded border border-cta bg-canvas px-1.5 text-micro font-medium text-l1 outline-none"
            />
          </form>
        ) : (
          <button
            type="button"
            onClick={() => {
              setAliasDraft(alias);
              setEditingAlias(true);
            }}
            title="点击修改该栏昵称（跨栏指挥时以此昵称称呼）"
            className="inline-flex max-w-[6.5rem] shrink-0 items-center gap-1 rounded px-1 py-0.5 text-xs font-medium text-l1 transition-colors hover:bg-hover"
          >
            <span className="truncate">{alias}</span>
          </button>
        )}

        {/* 切换该栏承载哪段已开对话（与昵称同名且无可切标签时隐藏，告别「Agy Agy」） */}
        {showTabSelect ? (
          <Select
            value={tabId}
            onChange={(e) => onSelectTab(e.target.value)}
            aria-label={`切换第 ${paneIndex + 1} 栏对话`}
            className={`h-5 min-w-0 flex-1 rounded-sm border border-transparent bg-transparent px-1 text-micro outline-none hover:border-hairline hover:bg-inset/60 focus:border-field focus:text-l1 ${
              titleDiffers ? "text-l3" : "text-l4/75"
            }`}
            title="切换这一栏显示哪段已打开的对话"
          >
            {selectableTabs.map((other) => (
              <option key={other.id} value={other.id}>
                {other.id === tabId && !titleDiffers ? "切换对话…" : other.title}
              </option>
            ))}
          </Select>
        ) : (
          <div className="min-w-0 flex-1" />
        )}

        {branch && (
          <button
            type="button"
            data-desk-branch={tabId}
            onClick={() => onInspectBranch?.()}
            className="hidden max-w-[10rem] shrink-0 items-center gap-1 truncate rounded bg-inset/80 px-1.5 py-0.5 font-mono text-micro text-l3 transition-colors hover:bg-hover hover:text-l1 lg:inline-flex"
            title={`当前分支：${branch}（点击在右侧打开这一栏的改动、逐行批注与合回主分支面板）`}
          >
            <GitBranch size={9.5} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
            <span className="truncate">{branch}</span>
            {gitStat && (gitStat.add > 0 || gitStat.del > 0) && (
              <span data-desk-git-stat={tabId} className="shrink-0 tabular-nums">
                {gitStat.add > 0 && <span className="text-done">+{gitStat.add}</span>}
                {gitStat.add > 0 && gitStat.del > 0 ? " " : ""}
                {gitStat.del > 0 && <span className="text-err-text">-{gitStat.del}</span>}
              </span>
            )}
          </button>
        )}

        {listeningPort && (
          <button
            type="button"
            data-desk-port={listeningPort.port}
            onClick={() => onOpenPort?.(listeningPort.url)}
            title={`这一栏正在监听本地端口 ${listeningPort.port}（${listeningPort.label}），点击打开预览`}
            className="hidden shrink-0 items-center gap-1 rounded bg-done/12 px-1.5 py-0.5 font-mono text-micro text-done transition-colors hover:bg-done/20 sm:inline-flex"
          >
            <Globe size={9.5} strokeWidth={2} aria-hidden="true" className="shrink-0" />
            <span>:{listeningPort.port}</span>
          </button>
        )}

        {awaitingConfirm ? (
          <span className="shrink-0 rounded bg-warn/60 px-1.5 py-0.5 text-micro font-medium text-warn-text">
            等你批准
          </span>
        ) : isStalled ? (
          <span className="shrink-0 rounded bg-warn/60 px-1.5 py-0.5 text-micro font-medium text-warn-text">
            可能卡住
          </span>
        ) : busy && effectiveBusyElapsedMs >= 3000 ? (
          <span className="shrink-0 text-micro tabular-nums text-l4" title="本轮已运行耗时">
            {formatDeskElapsed(effectiveBusyElapsedMs)}
          </span>
        ) : null}

        {busy && onInterruptPane && (
          <button
            type="button"
            data-desk-stop-pane={tabId}
            onClick={onInterruptPane}
            title="只停止本栏当前任务（不影响其他成员，不结束协作）"
            aria-label={`停止 ${alias} 栏当前任务`}
            className="inline-flex h-5 shrink-0 items-center gap-0.5 rounded border border-warn-text/30 bg-warn/40 px-1.5 text-micro font-medium text-warn-text transition-colors hover:bg-warn/70"
          >
            <Square size={8.5} strokeWidth={2.2} aria-hidden="true" />
            <span>停止任务</span>
          </button>
        )}

        {/* 手动转给同伴（轻量小图标，仅作自动指挥之外的备用捷径） */}
        {peers.length > 0 && (
          <div className="relative shrink-0">
            <button
              type="button"
              disabled={!hasLatestReply}
              onClick={() => setForwardOpen((v) => !v)}
              title={hasLatestReply ? "手动把本栏最新回复转给其他栏" : "本栏尚无助手回复可转发"}
              aria-label="把最新回复转给同伴"
              className="inline-flex size-5 items-center justify-center rounded text-l4 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-30"
            >
              <Send size={10.5} strokeWidth={1.8} aria-hidden="true" />
            </button>
            {forwardOpen && (
              <div
                role="menu"
                onMouseLeave={() => setForwardOpen(false)}
                className="ccode-float-surface absolute right-0 top-full z-40 mt-1 w-48 rounded-lg border border-field p-1 shadow-lg"
              >
                <p className="px-2 py-1 text-micro text-l4">手动转给同伴：</p>
                {peers.map((peer) => (
                  <div
                    key={peer.tabId}
                    className="flex items-center gap-1 rounded-md px-1.5 py-1 text-xs hover:bg-hover"
                  >
                    <span className="min-w-0 flex-1 truncate font-medium text-l1">{peer.alias}</span>
                    <button
                      type="button"
                      onClick={() => {
                        setForwardOpen(false);
                        onManualForward(peer.tabId, "send", "plain");
                      }}
                      className="rounded border border-cta/40 bg-cta/12 px-1.5 py-0.5 text-micro font-medium text-cta hover:bg-cta/20"
                      title={`直接发给 ${peer.alias}`}
                    >
                      直接发
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setForwardOpen(false);
                        onManualForward(peer.tabId, "prefill", "plain");
                      }}
                      className="rounded px-1 py-0.5 text-micro text-l3 hover:text-l1"
                      title={`填入 ${peer.alias} 输入框，改完再发`}
                    >
                      填框
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {onSwapPane && peers.length > 0 && (
          <button
            type="button"
            data-desk-swap-pane={tabId}
            onClick={onSwapPane}
            title="与相邻栏调换显示位置（不改变成员、权限或审批归属）"
            aria-label={`调换 ${alias} 栏位置`}
            className="flex size-5 shrink-0 items-center justify-center rounded-sm text-l4 transition-colors hover:bg-hover hover:text-l1"
          >
            <ArrowLeftRight size={11} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}

        {onToggleZoom && (
          <button
            type="button"
            data-desk-zoom={tabId}
            aria-pressed={zoomed}
            onClick={onToggleZoom}
            title={zoomed ? "恢复多栏等宽平铺" : "专注放大此栏（其余栏收为 44px 状态竖条）"}
            aria-label={zoomed ? `恢复 ${alias} 栏平铺` : `专注放大 ${alias} 栏`}
            className={`flex size-5 shrink-0 items-center justify-center rounded-sm transition-colors ${
              zoomed ? "bg-cta/15 text-cta" : "text-l4 hover:bg-hover hover:text-l1"
            }`}
          >
            {zoomed ? (
              <Minimize2 size={11} strokeWidth={1.8} aria-hidden="true" />
            ) : (
              <Maximize2 size={11} strokeWidth={1.8} aria-hidden="true" />
            )}
          </button>
        )}

        <button
          type="button"
          data-desk-remove-member={tabId}
          onClick={onClosePane}
          title="从协作桌移出此对话（对话本身保留在侧栏继续运行）"
          aria-label={`从协作桌移出 ${alias}`}
          className="flex size-5 shrink-0 items-center justify-center rounded-sm text-xs text-l4 hover:bg-hover hover:text-l1"
        >
          <X size={12} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>

      {/* 90 秒静默无进展急救条：一键停掉卡死回合或换模型原地重跑这句 */}
      {isStalled && (onInterruptPane || onSwitchModelRetry) && (
        <div
          data-desk-stall-bar={tabId}
          role="region"
          aria-label="长时间无输出急救条"
          className="relative flex flex-wrap items-center gap-1.5 border-b border-warn-text/30 bg-warn/45 px-2.5 py-1.5 text-micro"
        >
          <AlertTriangle size={12} strokeWidth={2} aria-hidden="true" className="shrink-0 text-warn-text" />
          <span className="min-w-0 flex-1 truncate text-warn-text">
            已静默 {formatDeskElapsed(stalledMs)} 无新输出
          </span>
          {onInterruptPane && (
            <button
              type="button"
              data-desk-stall-stop={tabId}
              onClick={() => {
                setRetryOpen(false);
                onInterruptPane();
              }}
              className="inline-flex items-center gap-1 rounded border border-warn-text/30 bg-canvas/85 px-2 py-0.5 text-micro font-medium text-warn-text hover:bg-canvas"
            >
              <Square size={9} strokeWidth={2.2} aria-hidden="true" />
              <span>停止这轮</span>
            </button>
          )}
          {onSwitchModelRetry && (
            <div className="relative">
              <button
                type="button"
                data-desk-stall-retry={tabId}
                onClick={() => {
                  setRetryModelDraft("");
                  setRetryOpen((v) => !v);
                }}
                className="inline-flex items-center gap-1 rounded border border-cta-bd bg-cta px-2 py-0.5 text-micro font-medium text-cta-text hover:brightness-105"
              >
                <RefreshCw size={10} strokeWidth={2} aria-hidden="true" />
                <span>换模型重跑</span>
              </button>
              {retryOpen && (
                <div
                  role="dialog"
                  aria-label="选择新模型重跑这句"
                  className="ccode-float-surface absolute right-0 top-full z-50 mt-1 w-56 rounded-lg border border-field p-2 shadow-xl"
                >
                  <p className="mb-1.5 text-micro text-l3">
                    挑个新模型，自动停掉旧轮并用新模型重发刚才这句：
                  </p>
                  {availableModels.length > 0 && (
                    <div className="mb-1.5 max-h-36 space-y-0.5 overflow-y-auto">
                      {availableModels.map((m) => {
                        const isCur = currentModel && m.toLowerCase() === currentModel.toLowerCase();
                        return (
                          <button
                            key={m}
                            type="button"
                            onClick={() => {
                              setRetryOpen(false);
                              onSwitchModelRetry(m);
                            }}
                            className="flex w-full items-center justify-between gap-1 rounded px-2 py-1 text-left font-mono text-micro text-l1 hover:bg-hover"
                          >
                            <span className="truncate">{m}</span>
                            {isCur && <span className="shrink-0 text-l4">当前</span>}
                          </button>
                        );
                      })}
                    </div>
                  )}
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      const clean = retryModelDraft.trim();
                      if (!clean) return;
                      setRetryOpen(false);
                      onSwitchModelRetry(clean);
                    }}
                    className="flex items-center gap-1"
                  >
                    <input
                      value={retryModelDraft}
                      onChange={(e) => setRetryModelDraft(e.target.value)}
                      placeholder="或手输模型名…"
                      aria-label="输入要切换的模型名"
                      className="h-6 min-w-0 flex-1 rounded border border-field bg-canvas px-1.5 font-mono text-micro text-l1 outline-none focus:border-cta"
                    />
                    <button
                      type="submit"
                      disabled={!retryModelDraft.trim()}
                      className="h-6 shrink-0 rounded bg-cta px-2 text-micro font-medium text-cta-text disabled:opacity-40"
                    >
                      重跑
                    </button>
                  </form>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* 派活先放行模式：跨栏指令待用户确认横幅 */}
      {pendingDelivery && (
        <div
          data-desk-pending-banner={pendingDelivery.deliveryId}
          role="region"
          aria-label="跨栏指令待放行"
          className="border-b border-cta/40 bg-cta/8 px-3 py-2 text-xs"
        >
          <div className="flex flex-wrap items-center gap-2">
            <ShieldAlert size={13} strokeWidth={1.9} aria-hidden="true" className="shrink-0 text-cta" />
            <span className="font-medium text-l1">
              来自「{pendingDelivery.fromAlias}」的跨栏指令
            </span>
            <span className="rounded bg-canvas/80 px-1.5 py-0.5 text-micro tabular-nums text-l3">
              第 {pendingDelivery.roundNumber}/{pendingDelivery.maxRounds} 轮
            </span>
          </div>

          {(Boolean(pendingDelivery.scope?.length) || Boolean(pendingDelivery.verify)) && (
            <div className="mt-1.5 flex flex-wrap gap-1.5 text-micro text-l3">
              {pendingDelivery.scope && pendingDelivery.scope.length > 0 && (
                <span className="rounded border border-hairline bg-canvas/80 px-1.5 py-0.5 font-mono">
                  范围：{pendingDelivery.scope.join(", ")}
                </span>
              )}
              {pendingDelivery.verify && (
                <span className="rounded border border-warn-text/30 bg-warn/40 px-1.5 py-0.5 font-mono text-warn-text">
                  完工自动跑验收：{pendingDelivery.verify}
                </span>
              )}
            </div>
          )}

          {editingDeliveryId === pendingDelivery.deliveryId ? (
            <textarea
              value={editedMsg}
              onChange={(e) => setEditedMsg(e.target.value)}
              rows={3}
              aria-label="修改跨栏指令后再放行"
              className="mt-1.5 w-full resize-y rounded-md border border-field bg-canvas px-2 py-1.5 text-xs leading-5 text-l1 outline-none focus:border-cta"
            />
          ) : (
            <p className="mt-1.5 max-h-24 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-hairline/70 bg-canvas/75 px-2.5 py-1.5 text-xs leading-5 text-l2">
              {pendingDelivery.message}
            </p>
          )}

          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              data-desk-approve={pendingDelivery.deliveryId}
              onClick={() => {
                const msg =
                  editingDeliveryId === pendingDelivery.deliveryId ? editedMsg.trim() : undefined;
                setEditingDeliveryId(null);
                onApproveDelivery(pendingDelivery.deliveryId, msg || undefined);
              }}
              className="inline-flex items-center gap-1 rounded-md border border-cta-bd bg-cta px-2.5 py-1 text-micro font-medium text-cta-text hover:brightness-105"
            >
              <Check size={11} strokeWidth={2.2} aria-hidden="true" />
              <span>{editingDeliveryId === pendingDelivery.deliveryId ? "按修改放行" : "放行执行"}</span>
            </button>
            {editingDeliveryId !== pendingDelivery.deliveryId ? (
              <button
                type="button"
                onClick={() => {
                  setEditingDeliveryId(pendingDelivery.deliveryId);
                  setEditedMsg(pendingDelivery.message);
                }}
                className="inline-flex items-center gap-1 rounded-md border border-field bg-canvas px-2 py-1 text-micro text-l2 hover:bg-hover hover:text-l1"
              >
                <Pencil size={10.5} strokeWidth={1.8} aria-hidden="true" />
                <span>改一句再发</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setEditingDeliveryId(null)}
                className="rounded-md px-2 py-1 text-micro text-l3 hover:bg-hover hover:text-l1"
              >
                取消编辑
              </button>
            )}
            <button
              type="button"
              data-desk-reject={pendingDelivery.deliveryId}
              onClick={() => {
                setEditingDeliveryId(null);
                onRejectDelivery(pendingDelivery.deliveryId);
              }}
              className="ml-auto rounded-md border border-hairline px-2 py-1 text-micro text-l3 hover:border-warn-text/50 hover:text-warn-text"
            >
              拒绝
            </button>
          </div>
        </div>
      )}

      {pendingQuestion && (
        <div
          data-desk-question-banner={pendingQuestion.questionId}
          role="region"
          aria-label="同伴中途提问待答"
          className="border-b border-cta/40 bg-cta/8 px-3 py-2 text-xs"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <MessageCircleQuestion size={13} strokeWidth={1.9} aria-hidden="true" className="shrink-0 text-cta" />
            <span className="font-medium text-l1">
              来自「{pendingQuestion.fromAlias}」的中途提问
            </span>
            <span className="rounded bg-canvas/80 px-1.5 py-0.5 font-mono text-micro text-l3">
              #{pendingQuestion.questionId}
            </span>
            {pendingQuestion.forwarded && (
              <span className="rounded bg-cta/12 px-1.5 py-0.5 text-micro text-cta">
                已同步转交 {alias}
              </span>
            )}
          </div>
          <p className="mt-1.5 max-h-20 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-hairline/70 bg-canvas/75 px-2.5 py-1.5 text-xs leading-5 text-l2">
            {pendingQuestion.question}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <input
              type="text"
              value={answerDraft}
              onChange={(e) => setAnswerDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && answerDraft.trim() && onAnswerQuestion) {
                  e.preventDefault();
                  const txt = answerDraft.trim();
                  setAnswerDraft("");
                  onAnswerQuestion(pendingQuestion.questionId, txt);
                }
              }}
              placeholder="直接替它拍板回复（回车立即唤醒对方继续干活）…"
              aria-label="直接回答同伴提问"
              className="h-7 min-w-40 flex-1 rounded-md border border-field bg-canvas px-2 text-xs text-l1 outline-none focus:border-cta"
            />
            <button
              type="button"
              data-desk-answer-submit={pendingQuestion.questionId}
              disabled={!answerDraft.trim()}
              onClick={() => {
                const txt = answerDraft.trim();
                if (!txt || !onAnswerQuestion) return;
                setAnswerDraft("");
                onAnswerQuestion(pendingQuestion.questionId, txt);
              }}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-cta-bd bg-cta px-2.5 text-micro font-medium text-cta-text hover:brightness-105 disabled:opacity-40"
            >
              <Check size={11} strokeWidth={2.2} aria-hidden="true" />
              <span>直接答复</span>
            </button>
            {!pendingQuestion.forwarded && onForwardQuestionToAgent && (
              <button
                type="button"
                data-desk-question-forward={pendingQuestion.questionId}
                onClick={() => onForwardQuestionToAgent(pendingQuestion)}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-field bg-canvas px-2 text-micro text-l2 hover:bg-hover hover:text-l1"
              >
                <span>交给 {alias} 答</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 专注放大某栏时，其余同伴栏收拢成的 44px 极简状态竖条：
 * 一眼看清状态灯、皇冠、昵称与等审批提醒，点击立刻切到该栏专注放大，点底部按钮恢复平铺。
 */
export function CollabDeskSlimStrip({
  tabId,
  alias,
  canCommand,
  busy,
  awaitingConfirm,
  stalled,
  hasPendingDelivery,
  onFocusZoom,
  onRestoreGrid,
}: {
  tabId: string;
  alias: string;
  canCommand: boolean;
  busy: boolean;
  awaitingConfirm: boolean;
  stalled: boolean;
  hasPendingDelivery: boolean;
  onFocusZoom: () => void;
  onRestoreGrid: () => void;
}) {
  const alertState = awaitingConfirm || stalled || hasPendingDelivery;
  return (
    <div
      data-desk-slim-strip={tabId}
      className="flex h-full w-11 shrink-0 flex-col items-center justify-between border-r border-hairline/70 bg-strip/75 py-2.5 select-none"
    >
      <button
        type="button"
        onClick={onFocusZoom}
        title={`点击切换到「${alias}」专注放大`}
        className="flex min-h-0 flex-1 flex-col items-center gap-2 rounded-md px-1 py-1 text-l2 transition-colors hover:bg-hover hover:text-l1"
      >
        <span
          aria-hidden="true"
          className={`size-2 shrink-0 rounded-full ${
            alertState ? "animate-pulse bg-warn-text" : busy ? "animate-pulse bg-cta" : "bg-done"
          }`}
        />
        {canCommand && (
          <Crown size={12} strokeWidth={1.9} aria-hidden="true" className="shrink-0 text-cta" />
        )}
        <span
          className="max-h-40 truncate text-xs font-medium tracking-wide"
          style={{ writingMode: "vertical-rl" }}
        >
          {alias}
        </span>
        {awaitingConfirm && (
          <span className="rounded bg-warn/80 px-1 py-0.5 text-micro font-medium text-warn-text">
            批
          </span>
        )}
        {!awaitingConfirm && hasPendingDelivery && (
          <span className="rounded bg-cta/15 px-1 py-0.5 text-micro font-medium text-cta">
            放
          </span>
        )}
        {!awaitingConfirm && !hasPendingDelivery && stalled && (
          <span className="rounded bg-warn/80 px-1 py-0.5 text-micro font-medium text-warn-text">
            卡
          </span>
        )}
      </button>
      <button
        type="button"
        data-desk-restore-grid={tabId}
        onClick={onRestoreGrid}
        title="恢复多栏平铺"
        aria-label="恢复多栏平铺"
        className="inline-flex size-6 shrink-0 items-center justify-center rounded text-l4 transition-colors hover:bg-hover hover:text-l1"
      >
        <Minimize2 size={11.5} strokeWidth={1.8} aria-hidden="true" />
      </button>
    </div>
  );
}
